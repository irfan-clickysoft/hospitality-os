import { HttpException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import type { Trx } from '../folio/folio.service.js';
import { MailService } from '../mail/mail.service.js';
import { Send } from '../mail/schemas.js';
import { MessagesService } from '../messages/messages.service.js';
import { OTA_MAY_NOT_ASK } from '../revenue-protect/terms.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GatewayMerchantsService } from './merchants.service.js';
import { OnlinePaymentsService, PAYING_MS } from './online-payments.service.js';
import { checkSource, isOta } from '../reservations/sources.js';
import type * as S from './schemas.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const MINUTE = 60_000;
/** The desk often takes the deposit while the guest is still on the phone, or corrects the booking right after making it: the guest is not written to before that is over. */
export const SETTLE_MS = 10 * MINUTE;
/** Too little time left to ask for, or remind of, a payment. */
const MIN_LEFT_MS = 30 * MINUTE;
interface Due { id: string; property_id: string; user_id: string; remind_hours: number | null }

/**
 * Asks for unpaid deposits without anyone at the desk doing it, where a branch has switched that on: a request like any other, an email to guests who have an address, and one reminder before the time is up.
 * WhatsApp cannot be sent by the server, so for other guests the message waits in the staff's inbox (`waiting_for` on the request). Nobody is ever written to twice for the same thing: when a mail fails, a person takes over.
 */
@Injectable()
export class DepositRuleService {
  private readonly log = new Logger('DepositRule');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(GatewayMerchantsService) private readonly merchants: GatewayMerchantsService, @Inject(OnlinePaymentsService) private readonly online: OnlinePaymentsService,
    @Inject(MessagesService) private readonly messages: MessagesService, @Inject(MailService) private readonly mail: MailService, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}
  private at(ms = 0) { return new Date(this.clock.now() + ms); }

  // ───────────── the branch's rule ─────────────
  private async gateway(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return this.merchants.forProperty(trx, propertyId, p.currency);
  }
  async get(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const gw = await this.gateway(trx, propertyId);
      const r = await trx.selectFrom('online_deposit_rule').selectAll().where('property_id', '=', propertyId).executeTakeFirst();
      return { available: !gw.why, why: gw.why, via: gw.via, canEmail: this.mail.status().configured, rule: r ? { active: r.active, sources: Object.keys(r.sources).sort(), email: r.email, remindHours: r.remind_hours } : null };
    });
  }
  async save(propertyId: string, userId: string, i: z.infer<typeof S.SaveRule>) {
    await this.tdb.tx(async (trx) => {
      const gw = await this.gateway(trx, propertyId);
      if (i.active && gw.why) throw new HttpException({ code: 'ONLINE_PAYMENT_UNAVAILABLE', message: 'Online payment is not switched on for this branch', why: gw.why }, 409);
      const old = await trx.selectFrom('online_deposit_rule').selectAll().where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      const since: Record<string, string> = old?.active ? old.sources : {};
      if (i.active && !i.otaTermsRead && i.sources.some((s) => isOta(s) && !since[s])) throw fail(422, 'OTA_TERMS_UNREAD', 'Read the terms of this booking site first: some forbid asking their guests for a payment directly');
      for (const s of i.sources) if (!since[s]) await checkSource(trx, s);
      // the database's own clock, because it also stamps the bookings this is compared with
      const now = (await sql<{ now: Date }>`SELECT now() AS now`.execute(trx)).rows[0]!.now.toISOString();
      const row = { active: i.active, sources: JSON.stringify(Object.fromEntries(i.sources.map((s) => [s, since[s] ?? now]))), email: i.email, remind_hours: i.remindHours, updated_by: userId, updated_at: sql`now()` as never };
      await trx.insertInto('online_deposit_rule').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...row }).onConflict((c) => c.columns(['tenant_id', 'property_id']).doUpdateSet(row)).execute();
      const say = (r: { active: boolean; sources: readonly string[]; email: boolean; remindHours: number | null }) => ({ ...r, sources: [...r.sources].sort() });
      await this.audit.record(trx, { action: 'online_deposit_rule.save', resourceType: 'property', resourceId: propertyId, propertyId, before: old ? say({ active: old.active, sources: Object.keys(old.sources), email: old.email, remindHours: old.remind_hours }) : undefined,
        after: { ...say({ active: i.active, sources: i.sources, email: i.email, remindHours: i.remindHours }), ...(i.otaTermsRead ? { otaTermsRead: true } : {}) } });
    });
    return this.get(propertyId);
  }

  // ───────────── whom to ask ─────────────
  /**
   * Bookings whose guest should be asked: confirmed, still to come, waiting for their deposit, from a source the branch ticked, and made after it was ticked.
   * Never one that was already asked for (also when a person withdrew that), one with a payment on it (somebody is dealing with it), or one of a group (its organiser pays).
   */
  private async toAsk(trx: Trx, o: { reservationId?: string; madeBefore: Date }) {
    return (await sql<Due>`
      SELECT r.id, r.property_id, u.updated_by AS user_id, u.remind_hours FROM online_deposit_rule u
      JOIN property p ON p.tenant_id = u.tenant_id AND p.id = u.property_id AND p.status = 'LIVE'
      JOIN reservation r ON r.tenant_id = u.tenant_id AND r.property_id = u.property_id
      WHERE u.tenant_id = ${currentTenant().tenantId} AND u.active AND r.status = 'CONFIRMED' AND r.at_risk AND r.deposit_required_minor > r.deposit_paid_minor AND r.group_id IS NULL AND r.company_id IS NULL
        AND r.created_at >= (u.sources ->> r.source)::timestamptz AND r.created_at <= ${o.madeBefore} ${o.reservationId ? sql`AND r.id = ${o.reservationId}` : sql``}
        AND (r.guarantee_deadline IS NULL OR r.guarantee_deadline > ${this.at(MIN_LEFT_MS)})
        AND (SELECT min(l.arrival) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.status = 'CONFIRMED') > p.business_date
        AND NOT EXISTS (SELECT 1 FROM online_payment_request q WHERE q.tenant_id = r.tenant_id AND q.reservation_id = r.id)
        -- Revenue Protect: an OTA's guest only where the branch has saved its terms with that OTA and they allow asking (never where the OTA takes the money),
        -- nor before the booking's terms allow it (a flexible OTA booking waits for its free cancellation to end; the request itself checks that again)
        AND NOT ${OTA_MAY_NOT_ASK}
        AND coalesce((SELECT t.request_from FROM reservation_payment_terms t WHERE t.tenant_id = r.tenant_id AND t.reservation_id = r.id ORDER BY t.version DESC LIMIT 1), '-infinity'::timestamptz) <= ${this.at()}
        AND NOT EXISTS (SELECT 1 FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND y.status IN ('PENDING_VERIFICATION','CAPTURED'))
      ORDER BY r.created_at LIMIT 100`.execute(trx)).rows;
  }
  /** Will this booking's guest be asked in the next minutes? So that the desk knows it need not. */
  async soon(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => (await this.toAsk(trx, { reservationId, madeBefore: this.at(MINUTE) })).length > 0 && !(await this.gateway(trx, propertyId)).why);
  }

  // ───────────── the regular round ─────────────
  /** For the business in context. Each guest is handled alone: trouble with one does not stop the others. */
  async round() {
    const done = { asked: 0, changed: 0, closed: 0, emailed: 0 }; const t = currentTenant().tenantId;
    const rules = await this.tdb.tx(async (trx) => {
      const all = await trx.selectFrom('online_deposit_rule').selectAll().where('active', '=', true).execute(); const out = [];
      for (const r of all) if (!(await this.gateway(trx, r.property_id)).why) out.push(r);      // nobody is sent to a payment page that does not work
      return out;
    });
    const each = async (what: string, ids: string[], fn: (id: string) => Promise<void>) => {
      for (const id of ids) {
        try { await fn(id); }
        catch (e) {
          const refused = e instanceof HttpException && e.getStatus() < 500;            // something changed in the meantime (the next round looks again), or this guest's address may not be written to (a person takes over)
          this.log[refused ? 'log' : 'warn'](`${what} ${id}: ${refused ? (e.getResponse() as { code?: string }).code : (e as Error).message}`);
        }
      }
    };

    // 1. requests whose booking changed since: the deposit was paid at the desk, the guest arrived, or another amount is needed
    const moved = await this.tdb.tx(async (trx) => (await sql<{ id: string; property_id: string }>`
      SELECT q.id, q.property_id FROM online_payment_request q JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id
      WHERE q.tenant_id = ${t} AND q.automatic AND q.status = 'OPEN' AND (r.status <> 'CONFIRMED' OR r.deposit_required_minor - r.deposit_paid_minor <> q.amount_minor) LIMIT 200`.execute(trx)).rows);
    await each('request', moved.map((m) => m.id), async (id) => {
      const rule = rules.find((r) => r.property_id === moved.find((m) => m.id === id)!.property_id);
      const r = await this.online.follow(id, rule ? { userId: rule.updated_by, remindHours: rule.remind_hours } : null);
      if (r === 'REPLACED') done.changed++; else if (r === 'CLOSED') done.closed++;
    });

    // 2. new ones
    const due = rules.length ? (await this.tdb.tx((trx) => this.toAsk(trx, { madeBefore: this.at(-SETTLE_MS) }))).filter((d) => rules.some((r) => r.property_id === d.property_id)) : [];
    await each('booking', due.map((d) => d.id), async (id) => { const d = due.find((x) => x.id === id)!; await this.online.createAutomatic(d.property_id, id, d.user_id, d.remind_hours); done.asked++; });

    // 3. the reminder: only to a guest who was told, still has to pay, is not paying at this moment, and whose bank transfer is not waiting to be checked
    for (const rule of rules.filter((r) => r.remind_hours)) await this.tdb.tx((trx) => sql`
      UPDATE online_payment_request q SET waiting_for = 'REMIND' FROM reservation r
      WHERE q.tenant_id = ${t} AND q.property_id = ${rule.property_id} AND q.automatic AND q.status = 'OPEN' AND q.waiting_for IS NULL AND q.told_at IS NOT NULL AND q.reminded_at IS NULL AND q.review_reason IS NULL
        AND q.remind_at <= ${this.at()} AND q.expires_at > ${this.at(MIN_LEFT_MS)} AND (q.started_at IS NULL OR q.last_result = 'FAILED' OR q.started_at < ${this.at(-PAYING_MS)})
        AND r.tenant_id = q.tenant_id AND r.id = q.reservation_id AND r.status = 'CONFIRMED' AND r.deposit_required_minor > r.deposit_paid_minor
        AND NOT EXISTS (SELECT 1 FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND y.status = 'PENDING_VERIFICATION')`.execute(trx));

    // 4. an email that was accepted and came back later (a mistyped address, mostly): the guest does not know after all, so a person tells them. Only the latest email counts: the desk may have written to the right address since
    await this.tdb.tx((trx) => sql`
      UPDATE online_payment_request q SET waiting_for = 'SEND', told_at = NULL, told_how = NULL, told_by = NULL
      WHERE q.tenant_id = ${t} AND q.automatic AND q.status = 'OPEN' AND q.told_how = 'EMAIL' AND q.reminded_at IS NULL
        AND (SELECT m.status FROM email_message m WHERE m.tenant_id = q.tenant_id AND m.purpose = 'GUEST' AND m.ref_id = q.reservation_id AND m.created_at >= q.created_at ORDER BY m.created_at DESC LIMIT 1) = 'BOUNCED'`.execute(trx));

    // 5. what can go by email goes; the rest stays for a person
    if (this.mail.status().configured) for (const rule of rules.filter((r) => r.email)) {
      const ids = await this.tdb.tx(async (trx) => (await sql<{ id: string }>`
        SELECT q.id FROM online_payment_request q JOIN reservation r ON r.tenant_id = q.tenant_id AND r.id = q.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        WHERE q.tenant_id = ${t} AND q.property_id = ${rule.property_id} AND ${this.untried()} AND btrim(coalesce(g.email, '')) <> '' ORDER BY q.expires_at LIMIT 50`.execute(trx)).rows.map((x) => x.id));
      await each('message', ids, async (id) => { if (await this.write(rule.property_id, id)) done.emailed++; });
    }
    return done;
  }
  /** A message is waiting, and the server has not tried to send this one yet. */
  private untried() { return sql`q.status = 'OPEN' AND q.waiting_for IS NOT NULL AND q.expires_at > ${this.at()} AND (q.email_tried_at IS NULL OR (q.waiting_for = 'REMIND' AND q.email_tried_at < q.remind_at))`; }

  /** Writes to the guest. It is noted before it is sent: a server that dies in between leaves the message to a person, and the guest never gets it twice. */
  private async write(propertyId: string, id: string): Promise<boolean> {
    const q = await this.tdb.tx(async (trx) => (await sql<{ reservation_id: string; waiting_for: 'SEND' | 'REMIND' }>`UPDATE online_payment_request q SET email_tried_at = ${this.at()} WHERE q.tenant_id = ${currentTenant().tenantId} AND q.id = ${id} AND ${this.untried()} RETURNING q.reservation_id, q.waiting_for`.execute(trx)).rows[0]);
    if (!q) return false;
    const reminder = q.waiting_for === 'REMIND';
    const m = await this.messages.compose(propertyId, { event: reminder ? 'DEPOSIT_REMINDER' : 'DEPOSIT_REQUEST', channel: 'EMAIL', reservationId: q.reservation_id, extra: {} });
    const mail = Send.safeParse({ purpose: 'GUEST', refId: q.reservation_id, to: m.email ?? '', subject: (m.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200), text: m.text });
    if (!mail.success) return false;                                                    // no usable address
    await this.mail.send(propertyId, null, mail.data);
    await this.online.told(propertyId, id, null, 'EMAIL', reminder);
    return true;
  }
}
