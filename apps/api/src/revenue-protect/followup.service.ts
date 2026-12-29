import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { dueSteps, followUpSettings, isOtaSource, segmentOf, stepsFor, type FollowUpSettings } from '@hos/revenue-protect';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { PaymentHooks } from '../folio/payment-hooks.js';
import { MailService } from '../mail/mail.service.js';
import { Send } from '../mail/schemas.js';
import { MessagesService } from '../messages/messages.service.js';
import { OnlinePaymentsService } from '../online-payments/online-payments.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { RevenueProtectService } from './revenue-protect.service.js';
import { OTA_MAY_NOT_ASK, TermsService } from './terms.service.js';

const MINUTE = 60_000;

/**
 * Follow-up of outstanding advances, every five minutes (jobs/platform-jobs.ts; off with REVENUE_PROTECT_SCHEDULER=0), at the branches that switched it on:
 * the steps that fell due become tasks for the desk; a reminder goes by email by itself only where the guest has an address, email is set up, the guest's link is
 * still open and the guest was not written to recently. The deadline step is a review by a person: nothing here cancels a booking or releases a room.
 */
@Injectable()
export class FollowUpService {
  private readonly log = new Logger('RevenueProtect');
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(TermsService) private readonly terms: TermsService, @Inject(RevenueProtectService) private readonly rp: RevenueProtectService,
    @Inject(MessagesService) private readonly messages: MessagesService, @Inject(MailService) private readonly mail: MailService, @Inject(OnlinePaymentsService) private readonly online: OnlinePaymentsService, @Inject(CLOCK) private readonly clock: ClockLike) {}
  private at(ms = 0) { return new Date(this.clock.now() + ms); }

  async round(): Promise<Record<string, number>> {
    const done = { planned: 0, closed: 0, emailed: 0 };
    if (!(await this.tdb.tx((trx) => this.terms.features(trx))).has('RP_FOLLOW_UP')) return done;
    done.closed = await this.close();
    const branches = await this.tdb.tx((trx) => trx.selectFrom('rp_settings').select(['property_id', 'follow_up']).where(sql<boolean>`coalesce((follow_up ->> 'active')::boolean, false)`).execute());
    for (const b of branches) {
      const s = followUpSettings(b.follow_up as Partial<FollowUpSettings>);
      done.planned += await this.plan(b.property_id, s);
      if (s.autoEmail && this.mail.status().configured) done.emailed += await this.email(b.property_id, s);
    }
    return done;
  }

  /** Follow-up that is no longer needed: the advance came, the booking closed or arrived, a manager waived it, or the branch's terms with the OTA do not allow asking its guest. */
  async close(): Promise<number> {
    return this.tdb.tx(async (trx) => (await sql`
      UPDATE rp_task k SET status = 'SKIPPED', done_at = ${this.at()}, skip_reason = CASE
          WHEN r.status = 'CHECKED_IN' OR r.status = 'CHECKED_OUT' THEN 'ARRIVED'
          WHEN r.status NOT IN ('OPTION','CONFIRMED') THEN 'BOOKING_CLOSED'
          WHEN r.deposit_required_minor = 0 THEN 'NO_LONGER_DUE'
          WHEN r.deposit_paid_minor >= r.deposit_required_minor THEN 'PAID'
          WHEN ${OTA_MAY_NOT_ASK} THEN 'TERMS_CHANGED'
          ELSE 'EXCEPTION' END
      FROM reservation r
      WHERE k.tenant_id = ${currentTenant().tenantId} AND k.status = 'OPEN' AND r.tenant_id = k.tenant_id AND r.id = k.reservation_id
        AND (r.status NOT IN ('OPTION','CONFIRMED') OR r.deposit_paid_minor >= r.deposit_required_minor OR ${OTA_MAY_NOT_ASK}
          OR (SELECT x.kind FROM rp_exception x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id ORDER BY x.created_at DESC LIMIT 1) = 'WAIVE')`.execute(trx)).numAffectedRows ?? 0n).then(Number);
  }

  /** The steps that fell due for each booking still owing its advance. Several due at once (follow-up just switched on): only the latest is kept, so the desk is not asked to do what is already late twice. */
  async plan(propertyId: string, s: FollowUpSettings): Promise<number> {
    const now = this.clock.now();
    return this.tdb.tx(async (trx) => {
      const p = await this.rp.prop(trx, propertyId);
      const rows = (await sql<{ id: string; source: string; company_id: string | null; created_at: Date; deadline: Date | null; arrival: string; nights: number; rooms: number; value: string; told_at: Date | null; asked_at: Date | null; request_from: Date | null; risk_level: string | null; done: string[] }>`
        SELECT r.id, r.source, r.company_id, r.guarantee_deadline AS deadline,
          -- when the booking was made by the application's clock (its first terms), else when it was stored
          coalesce((SELECT (t.terms ->> 'evaluatedAt')::timestamptz FROM reservation_payment_terms t WHERE t.tenant_id = r.tenant_id AND t.reservation_id = r.id AND t.version = 1), r.created_at) AS created_at, l.arrival, l.nights, l.rooms, l.value, q.told_at, q.created_at AS asked_at, tm.risk_level, tm.request_from,
          ARRAY(SELECT k.step_key FROM rp_task k WHERE k.tenant_id = r.tenant_id AND k.reservation_id = r.id) AS done
        FROM reservation r
        JOIN LATERAL (SELECT min(arrival)::text AS arrival, max(departure - arrival)::int AS nights, count(*)::int AS rooms, sum(total_minor)::text AS value
          FROM reservation_room WHERE tenant_id = r.tenant_id AND reservation_id = r.id AND status IN ('OPTION','CONFIRMED')) l ON l.arrival IS NOT NULL
        LEFT JOIN LATERAL (SELECT told_at, created_at FROM online_payment_request WHERE tenant_id = r.tenant_id AND reservation_id = r.id ORDER BY created_at DESC LIMIT 1) q ON true
        LEFT JOIN LATERAL (SELECT request_from, terms -> 'risk' ->> 'level' AS risk_level FROM reservation_payment_terms WHERE tenant_id = r.tenant_id AND reservation_id = r.id ORDER BY version DESC LIMIT 1) tm ON true
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.property_id = ${propertyId} AND (r.status = 'CONFIRMED' OR (r.status = 'OPTION' AND r.confirm_on_payment))
          AND r.deposit_required_minor > r.deposit_paid_minor AND r.guarantee_type <> 'COMPANY' AND l.arrival >= ${p.business_date}
          AND coalesce((SELECT x.kind FROM rp_exception x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id ORDER BY x.created_at DESC LIMIT 1), 'REVOKE') <> 'WAIVE'
        ORDER BY l.arrival LIMIT 500`.execute(trx)).rows;
      let n = 0;
      for (const r of rows) {
        let from = r.request_from ? new Date(r.request_from).getTime() : null;
        if (isOtaSource(r.source)) {                                                                                 // an OTA's guest: only where the branch's saved terms allow asking, and from when they do
          const a = await this.terms.askState(trx, r.id);
          if (!a.ok) continue;
          from = a.fromMs;
        }
        if (from !== null && from > now) continue;                                                                   // not before the booking's terms allow asking
        const base = Math.max(new Date(r.told_at ?? r.asked_at ?? r.created_at).getTime(), from ?? 0);
        const seg = segmentOf({ arrival: r.arrival, businessDate: p.business_date, nights: r.nights, rooms: r.rooms, valueMinor: BigInt(r.value), companyId: r.company_id, riskLevel: r.risk_level }, s);
        const due = dueSteps(stepsFor(s, seg), { baseMs: base, deadlineMs: r.deadline ? new Date(r.deadline).getTime() : null, nowMs: now, done: new Set(r.done) });
        if (!due.length) continue;
        const keep = new Set([due.filter((d) => d.action !== 'DEADLINE_REVIEW').at(-1)?.key, due.find((d) => d.action === 'DEADLINE_REVIEW')?.key].filter(Boolean));
        for (const d of due) {
          const kept = keep.has(d.key);
          const ins = await trx.insertInto('rp_task').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: r.id, step_key: d.key, action: d.action, segment: seg, due_at: new Date(d.at),
            for_manager: d.action === 'ESCALATE' || d.action === 'DEADLINE_REVIEW', ...(kept ? {} : { status: 'SKIPPED' as const, skip_reason: 'NO_LONGER_DUE' as const, done_at: new Date(now) }) })
            .onConflict((c) => c.columns(['tenant_id', 'reservation_id', 'step_key']).doNothing()).executeTakeFirst();
          if (kept && Number(ins.numInsertedOrUpdatedRows ?? 0n) > 0) n++;
        }
      }
      return n;
    });
  }

  /** Reminders that can go by email by themselves. Noted before sending, as the deposit rule does: a server that dies in between leaves the reminder to a person, never sends it twice. */
  async email(propertyId: string, s: FollowUpSettings): Promise<number> {
    const now = this.clock.now();
    const due = await this.tdb.tx(async (trx) => (await sql<{ id: string; reservation_id: string; request_id: string }>`
      SELECT k.id, k.reservation_id, q.id AS request_id FROM rp_task k
        JOIN reservation r ON r.tenant_id = k.tenant_id AND r.id = k.reservation_id JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id
        JOIN online_payment_request q ON q.tenant_id = r.tenant_id AND q.reservation_id = r.id AND q.status = 'OPEN' AND q.expires_at > ${new Date(now)} AND (q.review_reason IS NULL OR q.reviewed_at IS NOT NULL)
      WHERE k.tenant_id = ${currentTenant().tenantId} AND k.property_id = ${propertyId} AND k.status = 'OPEN' AND k.action IN ('REMIND','FINAL_REMINDER') AND k.due_at <= ${new Date(now)} AND k.email_tried_at IS NULL
        AND btrim(coalesce(g.email, '')) <> ''
        AND coalesce(greatest(q.told_at, q.reminded_at, (SELECT max(k2.email_tried_at) FROM rp_task k2 WHERE k2.tenant_id = k.tenant_id AND k2.reservation_id = k.reservation_id)), '-infinity'::timestamptz) <= ${new Date(now - s.minGapMinutes * MINUTE)}
      ORDER BY k.due_at LIMIT 50`.execute(trx)).rows);
    let sent = 0;
    for (const t of due) {
      try { if (await this.write(propertyId, t)) sent++; } catch (e) { this.log.warn(`a follow-up reminder could not be emailed: ${(e as Error).message}`); }
    }
    return sent;
  }
  private async write(propertyId: string, t: { id: string; reservation_id: string; request_id: string }): Promise<boolean> {
    const claimed = await this.tdb.tx(async (trx) => (await trx.updateTable('rp_task').set({ email_tried_at: this.at() }).where('id', '=', t.id).where('status', '=', 'OPEN').where('email_tried_at', 'is', null).returning('id').executeTakeFirst()));
    if (!claimed) return false;
    const m = await this.messages.compose(propertyId, { event: 'DEPOSIT_REMINDER', channel: 'EMAIL', reservationId: t.reservation_id, extra: {} });
    const mail = Send.safeParse({ purpose: 'GUEST', refId: t.reservation_id, to: m.email ?? '', subject: (m.subject ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200), text: m.text });
    if (!mail.success) return false;
    await this.mail.send(propertyId, null, mail.data);
    await this.tdb.tx((trx) => trx.updateTable('rp_task').set({ status: 'DONE', done_how: 'EMAIL', done_at: this.at(), note: 'Sent by email by itself' }).where('id', '=', t.id).where('status', '=', 'OPEN').execute());
    await this.online.told(propertyId, t.request_id, null, 'EMAIL', true).catch(() => undefined);                // shown on the payment request too (only its first reminder is kept there)
    return true;
  }
}

/** A hold that waits for its advance (confirm on payment) becomes a confirmed booking, in the same transaction as the payment that completes the advance. */
@Injectable()
export class RpHoldConfirmer implements OnModuleInit {
  constructor(@Inject(PaymentHooks) private readonly hooks: PaymentHooks, @Inject(ReservationsService) private readonly reservations: ReservationsService) {}
  onModuleInit() { this.hooks.onAdvancePaid((trx, propertyId, id) => this.confirm(trx, propertyId, id)); }
  async confirm(trx: Transaction<DB>, propertyId: string, id: string) {
    const r = await trx.selectFrom('reservation').select(['status', 'confirm_on_payment']).where('id', '=', id).executeTakeFirst();
    if (!r?.confirm_on_payment || r.status !== 'OPTION') return;
    await this.reservations.transition(trx, propertyId, id, 'CONFIRM', { reason: 'The advance was paid: the hold confirmed itself', userId: null });
  }
}

/** For each business where a branch has follow-up switched on. */
@Injectable()
export class RevenueProtectScheduler {
  private running = false;
  private readonly log = new Logger('RevenueProtectScheduler');
  constructor(@Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(FollowUpService) private readonly svc: FollowUpService) {}
  async round() {
    if (this.running) return {};
    this.running = true;
    let first: unknown = null; const sum: Record<string, number> = {};
    try {
      const tenants = (await sql<{ tenant_id: string }>`SELECT DISTINCT s.tenant_id FROM rp_settings s JOIN tenant t ON t.id = s.tenant_id
        WHERE coalesce((s.follow_up ->> 'active')::boolean, false) AND t.status IN ('ACTIVE','TRIALING')`.execute(this.admin!)).rows;
      for (const t of tenants) {
        try { for (const [k, v] of Object.entries(await runWithTenant({ tenantId: t.tenant_id, requestId: 'revenue-protect' }, () => this.svc.round()))) sum[k] = (sum[k] ?? 0) + v; }
        catch (e) { first ??= e; this.log.warn(`round failed for one business: ${(e as Error).message}`); }
      }
    } finally { this.running = false; }
    if (first) throw first;
    return sum;
  }
}
