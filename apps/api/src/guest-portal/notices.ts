import { Controller, HttpCode, Inject, Injectable, Logger, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { DB } from '@hos/db';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { GuestOccasionsService } from '../guests/occasions.js';
import { MailService } from '../mail/mail.service.js';
import { Send } from '../mail/schemas.js';
import { MessagesService } from '../messages/messages.service.js';
import { readGuestInfo } from '../property-setup/guest-info.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): what the system tells the desk and the guest by itself.
 * - Special occasions (14.10): a booking with a guest's date in the stay reminds the desk a few days before arrival.
 * - Departure instructions (14.08): where the branch switches it on, a guest who leaves tomorrow gets the departure message by email in the evening
 *   (from 17:00 at the branch), once a booking; unless they said no to emails about their stay. The message is the hotel's own "Before you leave" template.
 */
const FROM_HOUR = 17, TO_HOUR = 22;
const P = { scope: (req: { params: { propertyId: string } }) => ({ propertyId: req.params.propertyId }) };
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

@Injectable()
export class GuestNoticesService {
  private readonly log = new Logger('GuestNotices');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CLOCK) private readonly clock: ClockLike, @Inject(GuestOccasionsService) private readonly occasions: GuestOccasionsService,
    @Inject(MessagesService) private readonly messages: MessagesService, @Inject(MailService) private readonly mail: MailService) {}

  private hour(tz: string) { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hour12: false }).format(new Date(this.clock.now()))) % 24; }

  /** One round for this business's live branches (or one branch, by hand, whatever the hour). */
  async round(force = false, onlyPropertyId?: string) {
    const out = { reminders: 0, departures: 0, sent: 0, failed: 0, noAddress: 0, declined: 0 };
    let props = await this.tdb.tx((trx) => trx.selectFrom('property').select(['id', 'timezone', 'business_date', 'guest_info']).where('status', '=', 'LIVE').execute());
    if (onlyPropertyId) props = props.filter((p) => p.id === onlyPropertyId);
    for (const p of props) {
      const bd = String(p.business_date);
      try { out.reminders += await this.tdb.tx((trx) => this.occasions.remindIn(trx, p.id, bd)); } catch (e) { this.log.warn(`occasion reminders at ${p.id}: ${(e as Error).message}`); }
      if (!readGuestInfo(p.guest_info).departureEmail || !this.mail.status().configured) continue;
      if (!force) { const h = this.hour(p.timezone); if (h < FROM_HOUR || h >= TO_HOUR) continue; }
      const due = await this.tdb.tx(async (trx) => (await sql<{ id: string }>`
        SELECT r.id FROM reservation r
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${p.id} AND r.status = 'CHECKED_IN'
          AND (SELECT max(l.departure) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status IN ('CHECKED_IN', 'CONFIRMED')) = ${addDays(bd, 1)}::date
          AND NOT EXISTS (SELECT 1 FROM departure_notice n WHERE n.tenant_id = r.tenant_id AND n.reservation_id = r.id)
        ORDER BY r.id LIMIT 200`.execute(trx)).rows);
      for (const r of due) {
        try {
          const s = await this.departure(p.id, r.id);
          if (!s) continue;
          out.departures++;
          if (s === 'SENT') out.sent++; else if (s === 'NO_ADDRESS') out.noAddress++; else if (s === 'DECLINED') out.declined++; else out.failed++;
        } catch (e) { out.failed++; this.log.warn(`departure message for ${r.id}: ${(e as Error).message}`); }
      }
    }
    return out;
  }

  /** Claims the booking (one message a booking, whoever runs first), then writes and sends it. */
  private async departure(propertyId: string, reservationId: string) {
    const claim = await this.tdb.tx(async (trx) => {
      const row = await trx.insertInto('departure_notice').values({ tenant_id: currentTenant().tenantId, reservation_id: reservationId, property_id: propertyId, status: 'SENDING' })
        .onConflict((oc) => oc.doNothing()).returning('reservation_id').executeTakeFirst();
      if (!row) return null;
      const g = await trx.selectFrom('reservation as r').innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
        .select(['g.id', 'g.email']).where('r.id', '=', reservationId).executeTakeFirstOrThrow();
      const no = await trx.selectFrom('guest_consent').select('granted').where('guest_id', '=', g.id).where('channel', '=', 'EMAIL').where('purpose', '=', 'SERVICE').executeTakeFirst();
      return { email: g.email, declined: no?.granted === false };
    });
    if (!claim) return null;
    const finish = (status: 'SENT' | 'FAILED' | 'NO_ADDRESS' | 'DECLINED', x: { sentTo?: string | null; emailId?: string | null; error?: string | null } = {}) =>
      this.tdb.tx((trx) => trx.updateTable('departure_notice').set({ status, sent_to: x.sentTo ?? null, email_id: x.emailId ?? null, error: x.error?.slice(0, 300) ?? null }).where('reservation_id', '=', reservationId).execute()).then(() => status);
    if (claim.declined) return finish('DECLINED');
    if (!claim.email) return finish('NO_ADDRESS');
    try {
      const m = await this.messages.compose(propertyId, { event: 'DEPARTURE', channel: 'EMAIL', reservationId, extra: {} });
      const mail = Send.safeParse({ purpose: 'GUEST', refId: reservationId, to: m.email ?? '', subject: (m.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200), text: m.text });
      if (!mail.success) return finish('NO_ADDRESS');
      const sent = await this.mail.send(propertyId, null, mail.data) as { id?: string } | undefined;
      return finish('SENT', { sentTo: mail.data.to, emailId: sent?.id ?? null });
    } catch (e) { return finish('FAILED', { sentTo: claim.email, error: (e as Error).message }); }
  }
}

/** For each business that is in use. */
@Injectable()
export class GuestNoticesScheduler {
  private readonly log = new Logger('GuestNoticesScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(GuestNoticesService) private readonly svc: GuestNoticesService) {}
  async round() {
    const tenants = await this.admin!.selectFrom('tenant').select('id').where('status', 'in', ['ACTIVE', 'TRIALING']).execute();
    const total = { businesses: 0, reminders: 0, sent: 0 };
    for (const t of tenants) {
      try { const r = await runWithTenant({ tenantId: t.id, requestId: 'guest-notices' }, () => this.svc.round()); total.businesses++; total.reminders += r.reminders; total.sent += r.sent; }
      catch (e) { this.log.warn(`business ${t.id}: ${(e as Error).message}`); }
    }
    return total;
  }
}

@Controller('v1')
export class GuestNoticesController {
  constructor(@Inject(GuestNoticesService) private readonly svc: GuestNoticesService) {}
  /** The branch's round now, whatever the hour: occasion reminders, and departure messages to guests leaving tomorrow (the automatic round runs in the evening). */
  @Post('properties/:propertyId/guest-notices/run') @HttpCode(200) @RequirePermission('property.guest_info', P)
  run(@Param('propertyId', new ParseUUIDPipe()) p: string) { return this.svc.round(true, p); }
}
