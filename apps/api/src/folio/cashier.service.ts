import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FolioService, fmt, type Trx } from './folio.service.js';
import { waitingVoids } from './refund-request-view.js';
import type * as S from './schemas.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);

/**
 * A paid-out's entry on the bill and, if it was moved to another window, the entries it became (each move reverses the old one and posts a new one).
 * The cash stands as paid out while one of them is not reversed; once the last is reversed it was taken back as a mistake and is in the drawer again.
 */
const paidOutChain = sql`(WITH RECURSIVE c AS (SELECT p.id FROM folio_posting p WHERE p.tenant_id = o.tenant_id AND p.id = o.posting_id
  UNION ALL SELECT n.id FROM c JOIN folio_posting n ON n.tenant_id = o.tenant_id AND n.source_type = 'WINDOW_MOVE' AND n.source_ref = c.id::text) SELECT id FROM c)`;
const paidOutStands = sql`EXISTS (SELECT 1 FROM ${paidOutChain} k WHERE NOT EXISTS (SELECT 1 FROM folio_posting x WHERE x.tenant_id = o.tenant_id AND x.reverses_posting_id = k.id))`;

@Injectable()
export class CashierService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async can(userId: string, permission: string, propertyId: string) { return (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW'; }
  private canReview(userId: string, propertyId: string) { return this.can(userId, 'cashier.review', propertyId); }
  /** Who may count and close a drawer its cashier left open: a manager, or whoever runs the night audit, which an open drawer stops. */
  private async canCloseForAnother(userId: string, propertyId: string) { return (await this.canReview(userId, propertyId)) || this.can(userId, 'nightaudit.run', propertyId); }
  /** The names of the drawers' cashiers, and of whoever closed them. */
  private async names(trx: Trx, rows: Array<{ user_id: string; closed_by: string | null }>) {
    const ids = [...new Set(rows.flatMap((r) => [r.user_id, r.closed_by]).filter((x): x is string => !!x))];
    return new Map(ids.length ? (await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute()).map((u) => [u.id, u.full_name]) : []);
  }
  private async load(trx: Trx, propertyId: string, id: string, lock = false) {
    let q = trx.selectFrom('cashier_session').selectAll().where('id', '=', id).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Cashier session not found' });
    return s;
  }
  /**
   * What the last drawer at this desk left in it: the opening float of the latest closed drawer with the same register name
   * (ignoring case and spaces), because a closed drawer's envelope takes out everything but that float. Null when the desk has no closed drawer yet.
   */
  private async leftAtDesk(trx: Trx, propertyId: string, registerName: string) {
    const r = await sql<{ left: string }>`SELECT opening_float_minor::text AS left FROM cashier_session WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId}
      AND lower(btrim(register_name)) = lower(btrim(${registerName})) AND status <> 'OPEN' ORDER BY closed_at DESC LIMIT 1`.execute(trx);
    return r.rows[0]?.left ?? null;
  }
  /** The same, for drawers already open or closed: what the drawer before each of them left at its desk. */
  private async leftBefore(trx: Trx, rows: Array<{ id: string; property_id: string; register_name: string; opened_at: Date }>) {
    const out = new Map<string, string | null>();
    if (!rows.length) return out;
    const r = await sql<{ id: string; left: string | null }>`SELECT s.id, (SELECT p.opening_float_minor::text FROM cashier_session p WHERE p.tenant_id = s.tenant_id AND p.property_id = s.property_id
        AND lower(btrim(p.register_name)) = lower(btrim(s.register_name)) AND p.id <> s.id AND p.status <> 'OPEN' AND p.closed_at <= s.opened_at ORDER BY p.closed_at DESC LIMIT 1) AS left
      FROM cashier_session s WHERE s.tenant_id = ${currentTenant().tenantId} AND s.id = ANY(${rows.map((x) => x.id)}::uuid[])`.execute(trx);
    for (const x of r.rows) out.set(x.id, x.left);
    return out;
  }
  /** Each desk's last closed drawer and what it left, so the person opening the next one can see what should be there. */
  private async desks(trx: Trx, propertyId: string, cur: string) {
    const r = await sql<{ name: string; left: string; closed_at: Date }>`SELECT DISTINCT ON (lower(btrim(register_name))) register_name AS name, opening_float_minor::text AS left, closed_at
      FROM cashier_session WHERE tenant_id = ${currentTenant().tenantId} AND property_id = ${propertyId} AND status <> 'OPEN' ORDER BY lower(btrim(register_name)), closed_at DESC`.execute(trx);
    return r.rows.map((x) => ({ name: x.name, left: fmt(x.left, cur), closedAt: x.closed_at }));
  }
  /** Everything that moved in this session, by tender. */
  private async figures(trx: Trx, sessionId: string, openingFloat: string) {
    const rows = await sql<{ method: string; kind: string; n: number; total: string }>`SELECT method, kind, count(*)::int AS n, sum(amount_minor)::text AS total FROM payment
      WHERE tenant_id = ${currentTenant().tenantId} AND cashier_session_id = ${sessionId} AND status = 'CAPTURED' GROUP BY method, kind ORDER BY method, kind`.execute(trx);
    const drops = (await trx.selectFrom('cash_drop').select('amount_minor').where('cashier_session_id', '=', sessionId).execute()).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
    // security deposits are not payments, but cash taken or handed back for them is in the drawer all the same
    const hold = await sql<{ method: string; kind: string; n: number; total: string }>`SELECT method, 'DEPOSIT_HELD' AS kind, count(*)::int AS n, sum(amount_minor)::text AS total FROM security_deposit WHERE tenant_id = ${currentTenant().tenantId} AND cashier_session_id = ${sessionId} GROUP BY method
      UNION ALL SELECT method, 'DEPOSIT_RETURNED', count(*)::int, sum(amount_minor)::text FROM security_deposit_event WHERE tenant_id = ${currentTenant().tenantId} AND cashier_session_id = ${sessionId} AND kind = 'REFUND' GROUP BY method
      UNION ALL SELECT 'CASH', 'PAID_OUT', count(*)::int, sum(o.amount_minor)::text FROM paid_out o WHERE o.tenant_id = ${currentTenant().tenantId} AND o.cashier_session_id = ${sessionId} AND ${paidOutStands} HAVING count(*) > 0`.execute(trx);   // cash paid out for guests (15.21), less any taken back as a mistake
    rows.rows.push(...hold.rows);
    let cashIn = 0n, cashOut = 0n;
    for (const r of rows.rows) if (r.method === 'CASH') { if (r.kind === 'REFUND' || r.kind === 'DEPOSIT_RETURNED' || r.kind === 'PAID_OUT') cashOut += BigInt(r.total); else cashIn += BigInt(r.total); }
    const expected = BigInt(openingFloat) + cashIn - cashOut - drops;
    return { tenders: rows.rows, cashIn, cashOut, drops, expected, dropCount: (await trx.selectFrom('cash_drop').select('id').where('cashier_session_id', '=', sessionId).execute()).length };
  }
  /** Cash cancelled after the drawer was closed, and paid-outs taken back after it: why its expected amount is no longer the one it was closed with. */
  private async corrections(trx: Trx, s: { id: string; closed_at: Date | string | null }, cur: string) {
    if (!s.closed_at) return [];
    const back = await sql<{ amount: string; payee: string; reason: string | null; at: Date; by: string | null }>`SELECT o.amount_minor::text AS amount, o.payee, x.note AS reason, x.created_at AS at, u.full_name AS by
      FROM paid_out o JOIN LATERAL (SELECT y.note, y.posted_at AS created_at, y.created_by FROM folio_posting y WHERE y.tenant_id = o.tenant_id AND y.reverses_posting_id IN (SELECT id FROM ${paidOutChain}) ORDER BY y.seq DESC LIMIT 1) x ON true
        LEFT JOIN staff_user u ON u.tenant_id = o.tenant_id AND u.id = x.created_by
      WHERE o.tenant_id = ${currentTenant().tenantId} AND o.cashier_session_id = ${s.id} AND NOT ${paidOutStands} AND x.created_at > ${s.closed_at} ORDER BY x.created_at`.execute(trx);
    const r = await sql<{ receipt_no: string | null; amount: string; reason: string | null; at: Date; by: string | null; guest: string | null }>`SELECT p.receipt_no, p.amount_minor::text AS amount, p.void_reason AS reason, p.voided_at AS at, u.full_name AS by, coalesce(g.full_name, fg.full_name) AS guest
      FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id LEFT JOIN reservation r ON r.tenant_id = f.tenant_id AND r.id = f.reservation_id LEFT JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id LEFT JOIN guest fg ON fg.tenant_id = f.tenant_id AND fg.id = f.guest_id
        LEFT JOIN staff_user u ON u.tenant_id = p.tenant_id AND u.id = p.voided_by
      WHERE p.tenant_id = ${currentTenant().tenantId} AND p.cashier_session_id = ${s.id} AND p.method = 'CASH' AND p.status = 'VOIDED' AND p.voided_at > ${s.closed_at} ORDER BY p.voided_at`.execute(trx);
    return [...r.rows.map((x) => ({ kind: 'VOID' as const, receiptNo: x.receipt_no, guest: x.guest, amount: fmt(x.amount, cur), reason: x.reason, at: x.at, by: x.by })),
      ...back.rows.map((x) => ({ kind: 'PAID_OUT' as const, receiptNo: null, guest: x.payee, amount: fmt(x.amount, cur), reason: x.reason, at: x.at, by: x.by }))];
  }
  private view(s: Awaited<ReturnType<CashierService['load']>>, cur: string, reveal: boolean, f: Awaited<ReturnType<CashierService['figures']>> | undefined, left: string | null, who: Map<string, string>) {
    const base = { id: s.id, registerName: s.register_name, userId: s.user_id, cashier: who.get(s.user_id) ?? null,
      // closedForCashier: the name of whoever counted and closed it, when that was not its cashier
      closedBy: s.closed_by, closedForCashier: s.closed_by && s.closed_by !== s.user_id ? who.get(s.closed_by) ?? '' : null,
      status: s.status, openedAt: s.opened_at, openedBusinessDate: s.opened_business_date, openingFloat: fmt(s.opening_float_minor, cur), closedAt: s.closed_at,
      reviewedBy: s.reviewed_by, reviewedAt: s.reviewed_at, reviewNote: s.review_note, closeNote: s.close_note, openNote: s.open_note,
      // what the drawer before it left at this desk; when the two differ, cash came or went between drawers and the manager is told
      floatLeftBefore: left === null ? null : fmt(left, cur), floatDiffers: left !== null && BigInt(left) !== BigInt(s.opening_float_minor) };
    const closed = s.status !== 'OPEN';
    return {
      ...base,
      // blind close: until the count is submitted the cashier sees activity, never the drawer total they should be counting against
      ...(reveal || closed ? { counted: s.counted_minor === null ? null : fmt(s.counted_minor, cur), expected: s.expected_minor === null ? (f ? fmt(f.expected, cur) : null) : fmt(s.expected_minor, cur), variance: s.variance_minor === null ? null : fmt(s.variance_minor, cur) } : {}),
      ...(f ? { tenders: f.tenders.map((t) => ({ method: t.method, kind: t.kind, count: t.n, ...(reveal || closed || t.method !== 'CASH' ? { total: fmt(t.total, cur) } : {}) })),
        ...(reveal || closed ? { cash: { receipts: fmt(f.cashIn, cur), refunds: fmt(f.cashOut, cur), drops: fmt(f.drops, cur) } } : {}), dropCount: f.dropCount } : {}),
    };
  }

  async open(propertyId: string, userId: string, i: z.infer<typeof S.OpenSession>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const float = Money.parse(i.openingFloat, p.currency).minor;
      const left = await this.leftAtDesk(trx, propertyId, i.registerName);
      if (left !== null && BigInt(left) !== float && !i.note) throw fail(422, 'FLOAT_NOTE_REQUIRED', 'The last session at this desk left a different amount in the drawer. Count again, or write why the cash is different.', { left: fmt(left, p.currency) });
      let s;
      try {
        s = await trx.insertInto('cashier_session').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, register_name: i.registerName, user_id: userId, opened_business_date: p.business_date,
          opening_float_minor: float.toString(), open_note: i.note ?? null } as never).returningAll().executeTakeFirstOrThrow();
      } catch (e) {
        if ((e as { code?: string }).code === '23505') throw fail(409, 'SESSION_ALREADY_OPEN', 'You already have an open cashier session at this property. Close it first.');
        throw e;
      }
      await this.audit.record(trx, { action: 'cashier.open', resourceType: 'cashier_session', resourceId: s.id, propertyId, after: { float: float.toString(), register: i.registerName, leftBefore: left }, note: i.note ?? undefined });
      return this.view(s, p.currency, false, await this.figures(trx, s.id, s.opening_float_minor), left, await this.names(trx, [s]));
    });
  }
  async current(propertyId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const s = await trx.selectFrom('cashier_session').selectAll().where('property_id', '=', propertyId).where('user_id', '=', userId).where('status', '=', 'OPEN').executeTakeFirst();
      if (s) return { waitingVoids: await waitingVoids(trx, s.id), session: this.view(s, p.currency, false, await this.figures(trx, s.id, s.opening_float_minor), (await this.leftBefore(trx, [s])).get(s.id) ?? null, await this.names(trx, [s])) };
      return { session: null, registers: await this.desks(trx, propertyId, p.currency), closedForYou: await this.closedForYou(trx, propertyId, userId, p.currency) };
    });
  }
  /** The cashier's last drawer, when someone else counted and closed it: they are told by whom, why, and what was counted. */
  private async closedForYou(trx: Trx, propertyId: string, userId: string, cur: string) {
    const s = await trx.selectFrom('cashier_session').selectAll().where('property_id', '=', propertyId).where('user_id', '=', userId).orderBy('opened_at', 'desc').limit(1).executeTakeFirst();
    if (!s || !s.closed_by || s.closed_by === userId) return null;
    return { id: s.id, registerName: s.register_name, by: (await this.names(trx, [s])).get(s.closed_by) ?? '', at: s.closed_at, note: s.close_note, counted: fmt(s.counted_minor ?? '0', cur) };
  }
  async drop(propertyId: string, id: string, userId: string, i: z.infer<typeof S.CashDrop>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const s = await this.load(trx, propertyId, id, true);
      if (s.user_id !== userId) throw fail(403, 'NOT_YOUR_SESSION', 'Only the cashier who owns this session can record a drop');
      if (s.status !== 'OPEN') throw fail(409, 'SESSION_NOT_OPEN', 'This session is closed');
      const amount = Money.parse(i.amount, p.currency).minor;
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      const f = await this.figures(trx, id, s.opening_float_minor);
      if (amount > f.expected) throw fail(422, 'DROP_EXCEEDS_CASH', 'That is more cash than the drawer should hold');
      const d = await trx.insertInto('cash_drop').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, cashier_session_id: id, amount_minor: amount.toString(), note: i.note ?? null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'cashier.drop', resourceType: 'cashier_session', resourceId: id, propertyId, after: { dropId: d.id, amount: amount.toString() } });
      return { dropId: d.id, amount: fmt(amount, p.currency) };
    });
  }
  async close(propertyId: string, id: string, userId: string, i: z.infer<typeof S.CloseSession>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const s = await this.load(trx, propertyId, id, true);
      const own = s.user_id === userId;
      if (!own && !(await this.canCloseForAnother(userId, propertyId))) throw fail(403, 'NOT_YOUR_SESSION', 'Only the cashier who owns this session, a manager, or whoever runs the night audit can close it');
      if (s.status !== 'OPEN') throw fail(409, 'SESSION_NOT_OPEN', 'This session is already closed');
      if (!own && (i.note ?? '').trim().length < 3) throw fail(422, 'CLOSE_NOTE_REQUIRED', 'This is someone else’s drawer. Write why you are closing it.', { field: 'note' });
      // whoever counts another's drawer may not cancel its cash once it is closed (void-facts.ts, OWN_DRAWER); nor first, while it is open, and then
      // count what is left: the count would match and the reviewer would see nothing (D-102)
      if (!own && await trx.selectFrom('payment').select('id').where('cashier_session_id', '=', id).where('method', '=', 'CASH').where('status', '=', 'VOIDED').where('voided_by', '=', userId).limit(1).executeTakeFirst())
        throw fail(403, 'CANCELLED_IN_DRAWER', 'You cancelled cash in this drawer, so someone else must count it: its cashier, another manager or whoever runs the night audit');
      const counted = Money.parse(i.counted, p.currency).minor;
      const f = await this.figures(trx, id, s.opening_float_minor);
      const variance = counted - f.expected;
      const upd = await trx.updateTable('cashier_session').set({ status: 'CLOSED', closed_at: new Date(this.clock.now()), closed_by: userId, counted_minor: counted.toString(), expected_minor: f.expected.toString(), variance_minor: variance.toString(), close_note: i.note ?? null })
        .where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'cashier.close', resourceType: 'cashier_session', resourceId: id, propertyId, after: { counted: counted.toString(), expected: f.expected.toString(), variance: variance.toString(), closedBy: userId, ...(own ? {} : { cashier: s.user_id }) }, note: i.note ?? undefined });
      await this.outbox.publish(trx, { aggregateType: 'cashier_session', aggregateId: id, eventType: 'CashierSessionClosed', propertyId, payload: { sessionId: id, userId: s.user_id, varianceMinor: variance.toString(), currency: p.currency } });
      return this.view(upd, p.currency, true, f, (await this.leftBefore(trx, [upd])).get(id) ?? null, await this.names(trx, [upd]));
    });
  }
  async review(propertyId: string, id: string, userId: string, i: z.infer<typeof S.ReviewSession>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const s = await this.load(trx, propertyId, id, true);
      if (s.status !== 'CLOSED') throw fail(409, 'NOT_REVIEWABLE', 'Only a closed session can be reviewed');
      if (s.user_id === userId) throw fail(403, 'SELF_REVIEW', 'A manager other than the cashier must review the session');
      if (s.closed_by === userId) throw fail(403, 'SELF_REVIEW', 'You counted this drawer, so someone else must review it');
      const left = (await this.leftBefore(trx, [s])).get(id) ?? null;
      const floatDiffers = left !== null && BigInt(left) !== BigInt(s.opening_float_minor);
      if ((BigInt(s.variance_minor ?? '0') !== 0n || floatDiffers) && !i.note) throw fail(422, 'NOTE_REQUIRED', floatDiffers ? 'This session opened with different cash than the last session at this desk left in the drawer. Write what you found.' : 'This session has a cash variance. Write what you found.');
      const upd = await trx.updateTable('cashier_session').set({ status: 'REVIEWED', reviewed_by: userId, reviewed_at: new Date(this.clock.now()), review_note: i.note ?? null }).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'cashier.review', resourceType: 'cashier_session', resourceId: id, propertyId, after: { variance: s.variance_minor }, note: i.note ?? undefined });
      return this.view(upd, p.currency, true, await this.figures(trx, id, s.opening_float_minor), left, await this.names(trx, [upd]));
    });
  }
  async get(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const s = await this.load(trx, propertyId, id);
      const reviewer = await this.canReview(userId, propertyId);
      if (s.user_id !== userId && !reviewer) throw fail(403, 'PERMISSION_DENIED', 'You can only see your own cashier sessions');
      return { ...this.view(s, p.currency, reviewer && s.user_id !== userId, await this.figures(trx, id, s.opening_float_minor), (await this.leftBefore(trx, [s])).get(id) ?? null, await this.names(trx, [s])), corrections: await this.corrections(trx, s, p.currency),
        ...(s.status === 'OPEN' ? { waitingVoids: await waitingVoids(trx, id) } : {}) };
    });
  }
  async list(propertyId: string, userId: string, q: z.infer<typeof S.SessionsQuery>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const reviewer = await this.canReview(userId, propertyId);
      let b = trx.selectFrom('cashier_session').selectAll().where('property_id', '=', propertyId).orderBy('opened_at', 'desc').limit(q.limit);
      if (!reviewer) b = b.where('user_id', '=', userId);
      if (q.status) b = b.where('status', '=', q.status);
      if (q.date) b = b.where('opened_business_date', '=', q.date);
      const rows = await b.execute();
      const left = await this.leftBefore(trx, rows), who = await this.names(trx, rows);
      return { items: rows.map((s) => this.view(s, p.currency, false, undefined, left.get(s.id) ?? null, who)) };
    });
  }
}
