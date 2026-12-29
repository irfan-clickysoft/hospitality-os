import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, Controller, Get, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { PaymentsService } from '../folio/payments.service.js';
import { openRefundTotal } from '../folio/refund-request-view.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { money, programmeCurrency } from './earning.js';

/**
 * Spending points (Phase 2 D9 slice 3, docs/opera-gap-analysis/03-phase-2-plan.md#d9).
 *
 * A member spends points two ways, each a line taken off their history (REDEEM): on a reward from the catalogue the owner keeps (a dinner, a late
 * check-out), which the desk hands over; or on their bill, where the points pay part of what they owe at the value the owner gives a point. On the bill
 * the points are a payment line of their own (PAY_POINTS), never money in: the books take it as the programme's cost. A line spent is given back whole
 * at most once (REVERSAL), with a reason: points used on a bill go back while the bill is open, the bill owing that much again.
 *
 * Nothing here works while the programme is switched off, and points never go below zero: the member's row is locked while they are spent.
 */

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId ?? null;
const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const optText = (max: number) => z.string().trim().max(max).nullish().transform((x) => x || null);
const needKey = (key: string | undefined) => { if (!key || key.length < 8 || key.length > 200) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header (8–200 characters) with every money request' }); return key; };

export const AddReward = z.object({
  name: text(2, 60), nameUr: optText(60), description: optText(300), descriptionUr: optText(300), points: z.number().int().min(1).max(10_000_000), propertyId: z.string().uuid().nullish(),
}).strict();
export const EditReward = z.object({
  name: text(2, 60).optional(), nameUr: optText(60), description: optText(300), descriptionUr: optText(300), points: z.number().int().min(1).max(10_000_000).optional(),
  active: z.boolean().optional(), version: z.number().int().positive(),
}).strict();
export const GiveReward = z.object({ rewardId: z.string().uuid(), reservationId: z.string().uuid().nullish(), note: optText(300) }).strict();
export const PayWithPoints = z.object({ points: z.number().int().min(1).max(10_000_000), note: optText(300) }).strict();
export const GiveBack = z.object({ reason: text(3, 300) }).strict();

// ───────────── shared with rates and the booking screens ─────────────
type Member = Selectable<DB['loyalty_member']>;
/** A guest's membership: theirs, or that of the profile they were merged into (a merge moves the membership across). */
export async function memberOfGuest(trx: Trx, guestId: string | null | undefined, lock = false): Promise<Member | null> {
  if (!guestId) return null;
  const r = await sql<{ id: string }>`SELECT m.id FROM guest g JOIN loyalty_member m ON m.tenant_id = g.tenant_id AND m.guest_id = coalesce(g.merged_into, g.id)
    WHERE g.tenant_id = ${currentTenant().tenantId} AND g.id = ${guestId}`.execute(trx);
  if (!r.rows[0]) return null;
  let q = trx.selectFrom('loyalty_member').selectAll().where('id', '=', r.rows[0].id);
  if (lock) q = q.forUpdate();
  return (await q.executeTakeFirst()) ?? null;
}
/** Whether rates sold to members only open to this guest: the programme is on and their membership is open. */
export async function isMember(trx: Trx, guestId: string | null | undefined): Promise<boolean> {
  if (!guestId) return false;
  const p = await trx.selectFrom('loyalty_programme').select('active').executeTakeFirst();
  if (!p?.active) return false;
  return (await memberOfGuest(trx, guestId))?.status === 'ACTIVE';
}
/** The open membership a member number names, with its guest and tier, while the programme is on. */
export async function memberByNumber(trx: Trx, memberNo: string) {
  const p = await trx.selectFrom('loyalty_programme').select('active').executeTakeFirst();
  if (!p?.active) throw err(409, 'PROGRAMME_OFF', 'The loyalty programme is switched off');
  const m = await trx.selectFrom('loyalty_member as m').innerJoin('guest as g', 'g.id', 'm.guest_id').innerJoin('loyalty_tier as t', 't.id', 'm.tier_id')
    .select(['m.id', 'm.member_no', 'm.status', 'm.guest_id', 'g.full_name', 'g.residency', 't.name as tier', 't.name_ur as tier_ur']).where('m.member_no', '=', memberNo.trim().toUpperCase()).executeTakeFirst();
  if (!m || m.status !== 'ACTIVE') throw err(422, 'MEMBER_NOT_FOUND', 'No open membership has this number');
  return { id: m.id, memberNo: m.member_no, guestId: m.guest_id, name: m.full_name, residency: m.residency, tier: { name: m.tier, nameUr: m.tier_ur } };
}

async function balanceOf(trx: Trx, memberId: string): Promise<number> {
  const r = await trx.selectFrom('loyalty_points').select(sql<string>`coalesce(sum(points), 0)`.as('b')).where('member_id', '=', memberId).executeTakeFirstOrThrow();
  return Number(r.b);
}
type RewardRow = Selectable<DB['loyalty_reward']>;
const rewardView = (r: RewardRow, branch: string | null) => ({ id: r.id, name: r.name, nameUr: r.name_ur, description: r.description, descriptionUr: r.description_ur, points: r.points, propertyId: r.property_id, branch, active: r.active, version: r.version });

@Injectable()
export class LoyaltyRedemption {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(FolioService) private readonly folios: FolioService, @Inject(PaymentsService) private readonly payments: PaymentsService) {}

  private async on(trx: Trx) {
    const p = await trx.selectFrom('loyalty_programme').selectAll().executeTakeFirst();
    if (!p?.active) throw err(409, 'PROGRAMME_OFF', 'The loyalty programme is switched off');
    return p;
  }

  // ───────────── the catalogue of rewards ─────────────
  rewards() {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('loyalty_reward as r').leftJoin('property as p', 'p.id', 'r.property_id').selectAll('r').select('p.name as branch').orderBy('r.active', 'desc').orderBy('r.points').orderBy('r.name').execute();
      return { items: rows.map((r) => rewardView(r, r.branch)) };
    });
  }

  addReward(body: unknown) {
    const i = parse(AddReward, body);
    return this.tdb.tx(async (trx) => {
      if (!(await trx.selectFrom('loyalty_programme').select('tenant_id').executeTakeFirst())) throw err(409, 'NO_PROGRAMME', 'Set up the programme first');
      const branch = i.propertyId ? await trx.selectFrom('property').select('name').where('id', '=', i.propertyId).executeTakeFirst() : null;
      if (i.propertyId && !branch) throw err(404, 'NOT_FOUND', 'No such branch');
      const r = await trx.insertInto('loyalty_reward').values({ tenant_id: currentTenant().tenantId, name: i.name, name_ur: i.nameUr, description: i.description, description_ur: i.descriptionUr, points: i.points, property_id: i.propertyId ?? null, created_by: me() })
        .returningAll().executeTakeFirstOrThrow();
      const view = rewardView(r, branch?.name ?? null);
      await this.audit.record(trx, { action: 'loyalty.reward.add', resourceType: 'loyalty_reward', resourceId: r.id, after: view });
      return view;
    });
  }

  editReward(id: string, body: unknown) {
    const i = parse(EditReward, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('loyalty_reward').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such reward');
      if (before.version !== i.version) throw err(409, 'VERSION_CONFLICT', 'Someone else changed this reward: reload and try again');
      const m: Record<string, unknown> = { version: sql`version + 1` };
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr; if (i.description !== undefined) m.description = i.description;
      if (i.descriptionUr !== undefined) m.description_ur = i.descriptionUr; if (i.points !== undefined) m.points = i.points; if (i.active !== undefined) m.active = i.active;
      const r = await trx.updateTable('loyalty_reward').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      const branch = r.property_id ? (await trx.selectFrom('property').select('name').where('id', '=', r.property_id).executeTakeFirstOrThrow()).name : null;
      await this.audit.record(trx, { action: 'loyalty.reward.update', resourceType: 'loyalty_reward', resourceId: id, before: rewardView(before, branch), after: rewardView(r, branch) });
      return rewardView(r, branch);
    });
  }

  /** The desk hands a member a reward at its branch: its points come off their history at once. */
  giveReward(propertyId: string, memberId: string, body: unknown) {
    const i = parse(GiveReward, body);
    return this.tdb.tx(async (trx) => {
      await this.on(trx);
      const m = await trx.selectFrom('loyalty_member').selectAll().where('id', '=', memberId).forUpdate().executeTakeFirst();
      if (!m) throw err(404, 'NOT_FOUND', 'No such member');
      if (m.status !== 'ACTIVE') throw err(409, 'MEMBERSHIP_CLOSED', 'This membership is closed');
      const w = await trx.selectFrom('loyalty_reward').selectAll().where('id', '=', i.rewardId).executeTakeFirst();
      if (!w?.active) throw err(422, 'REWARD_NOT_OFFERED', 'This reward is not offered');
      if (w.property_id && w.property_id !== propertyId) throw err(422, 'REWARD_OTHER_BRANCH', 'This reward is given at another branch');
      if (i.reservationId && !(await trx.selectFrom('reservation').select('id').where('id', '=', i.reservationId).where('property_id', '=', propertyId).executeTakeFirst())) throw err(422, 'REFERENCE_INVALID', 'No such booking at this branch');
      const before = await balanceOf(trx, m.id);
      if (before < w.points) throw err(409, 'POINTS_SHORT', `The member has ${before} points; this reward needs ${w.points}`, { points: before, needs: w.points });
      const line = await trx.insertInto('loyalty_points').values({ tenant_id: currentTenant().tenantId, member_id: m.id, kind: 'REDEEM', points: -w.points, note: i.note, property_id: propertyId, reservation_id: i.reservationId ?? null, reward_id: w.id, created_by: me() })
        .returning(['id', 'created_at']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'loyalty.reward.give', resourceType: 'loyalty_member', resourceId: m.id, propertyId, after: { reward: w.name, points: -w.points, balance: before - w.points, lineId: line.id } });
      return { lineId: line.id, reward: { name: w.name, nameUr: w.name_ur }, points: before - w.points };
    });
  }

  // ───────────── points on a bill ─────────────
  private async folioOf(trx: Trx, propertyId: string, o: { folioId?: string; reservationId?: string }, create: boolean) {
    if (o.folioId) return this.folios.folioRow(trx, propertyId, o.folioId);
    if (!(await trx.selectFrom('reservation').select('id').where('id', '=', o.reservationId!).where('property_id', '=', propertyId).executeTakeFirst())) throw err(404, 'NOT_FOUND', 'Reservation not found');
    if (create) return this.folios.ensureGuestFolio(trx, propertyId, o.reservationId!);
    return (await trx.selectFrom('folio').selectAll().where('reservation_id', '=', o.reservationId!).where('folio_type', '=', 'GUEST').where('status', '<>', 'VOID').executeTakeFirst()) ?? null;
  }

  /** What the bill's guest may pay with points now, and the points already used on this bill. `reason` says why points cannot pay it. */
  billPoints(propertyId: string, o: { folioId?: string; reservationId?: string }) {
    return this.tdb.tx(async (trx) => {
      const f = await this.folioOf(trx, propertyId, o, false);
      const p = await trx.selectFrom('loyalty_programme').selectAll().executeTakeFirst();
      const cur = await programmeCurrency(trx);
      const m = f?.guest_id ? await memberOfGuest(trx, f.guest_id) : null;
      const used = f ? await trx.selectFrom('loyalty_points as x').innerJoin('loyalty_member as lm', 'lm.id', 'x.member_id').innerJoin('folio_posting as fp', 'fp.id', 'x.posting_id').leftJoin('staff_user as s', 's.id', 'x.created_by')
        .leftJoin('loyalty_points as back', 'back.reverses_id', 'x.id')
        .select(['x.id', 'x.points', 'x.created_at', 'fp.amount_minor', 'fp.currency', 'lm.member_no', 's.full_name as by', 'back.id as back_id']).where('fp.folio_id', '=', f.id).where('x.kind', '=', 'REDEEM').orderBy('x.created_at').execute() : [];
      const owed = f ? BigInt(f.balance_minor) : 0n;
      const reason = !p?.active ? 'PROGRAMME_OFF' : !p.point_value_minor ? 'NO_POINT_VALUE' : !m ? 'NOT_A_MEMBER' : m.status !== 'ACTIVE' ? 'MEMBERSHIP_CLOSED'
        : f && f.currency !== cur ? 'OTHER_CURRENCY' : f && f.status !== 'OPEN' ? 'BILL_NOT_OPEN' : null;                 // no bill yet (before arrival): nothing is owed
      const points = m ? await balanceOf(trx, m.id) : 0;
      const value = p?.point_value_minor ? BigInt(p.point_value_minor) : null;
      const most = !reason && value && owed > 0n ? Math.min(points, Number(owed / value)) : 0;
      return {
        reason, member: m && m.status === 'ACTIVE' && p?.active ? { id: m.id, memberNo: m.member_no } : null, points,
        pointValue: value ? money(value, cur) : null, owed: money(owed > 0n ? owed : 0n, f?.currency ?? cur), most, mostWorth: value ? money(value * BigInt(most), cur) : null,
        used: used.map((u) => ({ id: u.id, points: -u.points, amount: money(-BigInt(u.amount_minor), u.currency), at: u.created_at, by: u.by, memberNo: u.member_no, givenBack: !!u.back_id })),
      };
    });
  }

  /** The bill's guest pays part of it with points. Every money request carries a key, so a retry never spends them twice. */
  payWithPoints(propertyId: string, o: { folioId?: string; reservationId?: string }, key: string, body: unknown) {
    const i = parse(PayWithPoints, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.on(trx);
      if (!p.point_value_minor) throw err(409, 'NO_POINT_VALUE', 'The programme does not give points a value on the bill');
      const found = await this.folioOf(trx, propertyId, o, true);
      const f = await this.folios.folioRow(trx, propertyId, found!.id, true);                      // the bill, locked: one payment at a time
      const idem = `points:${key}`;
      const done = await trx.selectFrom('loyalty_points as x').innerJoin('folio_posting as fp', 'fp.id', 'x.posting_id').select(['x.id', 'x.points', 'x.member_id', 'fp.folio_id']).where('fp.idempotency_key', '=', idem).executeTakeFirst();
      if (done) {
        if (done.folio_id !== f.id || -done.points !== i.points) throw err(422, 'IDEMPOTENCY_KEY_REUSED', 'This key was used for a different payment');
        return { replayed: true, lineId: done.id, points: await balanceOf(trx, done.member_id), balance: money(BigInt((await this.folios.folioRow(trx, propertyId, f.id)).balance_minor), f.currency) };
      }
      if (f.status !== 'OPEN') throw err(409, 'FOLIO_NOT_OPEN', 'This bill is closed');
      const cur = await programmeCurrency(trx);
      if (f.currency !== cur) throw err(422, 'OTHER_CURRENCY', `Points are worth ${cur}; this bill is in ${f.currency}`);
      const m = await memberOfGuest(trx, f.guest_id, true);
      if (!m) throw err(422, 'NOT_A_MEMBER', 'The guest on this bill is not a member');
      if (m.status !== 'ACTIVE') throw err(409, 'MEMBERSHIP_CLOSED', 'This membership is closed');
      const before = await balanceOf(trx, m.id);
      if (before < i.points) throw err(409, 'POINTS_SHORT', `The member has ${before} points`, { points: before });
      const amount = BigInt(p.point_value_minor) * BigInt(i.points);
      if (amount > BigInt(f.balance_minor)) throw err(409, 'POINTS_EXCEED_OWED', 'That is more than the guest owes on this bill', { owed: money(BigInt(f.balance_minor) > 0n ? f.balance_minor : 0n, f.currency) });
      const bd = (await this.folios.property(trx, propertyId)).business_date;
      const lineId = randomUUID();
      const posting = await this.folios.post(trx, { folioId: f.id, propertyId, currency: f.currency, type: 'PAYMENT', txnCode: 'PAY_POINTS', amount: -amount, businessDate: String(bd), sourceType: 'LOYALTY', sourceRef: lineId,
        idempotencyKey: idem, description: `Paid with ${i.points} loyalty points (${m.member_no})`, note: i.note ?? undefined, userId: me() ?? undefined });
      await trx.insertInto('loyalty_points').values({ tenant_id: currentTenant().tenantId, id: lineId, member_id: m.id, kind: 'REDEEM', points: -i.points, note: i.note, property_id: propertyId, reservation_id: f.reservation_id, posting_id: posting, created_by: me() } as never).execute();
      await this.audit.record(trx, { action: 'loyalty.points.pay', resourceType: 'folio', resourceId: f.id, propertyId, after: { memberNo: m.member_no, points: i.points, amount: money(amount, f.currency), lineId } });
      if ((await openRefundTotal(trx, f.id)) === 0n) await this.payments.closeIfSettled(trx, propertyId, f.id, me()!);   // a bill settled after everyone left closes, as with any payment
      return { replayed: false, lineId, points: before - i.points, balance: money(BigInt((await this.folios.folioRow(trx, propertyId, f.id)).balance_minor), f.currency) };
    });
  }

  /** Points spent at this branch go back to the member, once and with a reason. Points used on a bill go back only while the bill is open: it then owes that much again. */
  giveBack(propertyId: string, lineId: string, body: unknown) {
    const i = parse(GiveBack, body);
    return this.tdb.tx(async (trx) => {
      const x = await trx.selectFrom('loyalty_points').selectAll().where('id', '=', lineId).executeTakeFirst();
      if (!x || x.property_id !== propertyId) throw err(404, 'NOT_FOUND', 'No such line at this branch');
      if (x.kind !== 'REDEEM') throw err(422, 'NOT_SPENT', 'Only points spent can be given back');
      const m = await trx.selectFrom('loyalty_member').selectAll().where('id', '=', x.member_id).forUpdate().executeTakeFirstOrThrow();
      if (await trx.selectFrom('loyalty_points').select('id').where('reverses_id', '=', x.id).executeTakeFirst()) throw err(409, 'ALREADY_GIVEN_BACK', 'These points were given back already');
      let posting: string | null = null;
      if (x.posting_id) {
        const paid = await trx.selectFrom('folio_posting').selectAll().where('id', '=', x.posting_id).executeTakeFirstOrThrow();
        const f = await this.folios.folioRow(trx, propertyId, paid.folio_id, true);
        if (f.status !== 'OPEN') throw err(409, 'FOLIO_NOT_OPEN', 'This bill is closed: reopen it first');
        const bd = (await this.folios.property(trx, propertyId)).business_date;
        // a refund line of the same kind, not a reversal: the books and the day's figures take it as the points coming off the bill, never as a charge
        posting = await this.folios.post(trx, { folioId: f.id, propertyId, currency: paid.currency, type: 'REFUND', txnCode: 'PAY_POINTS', amount: -BigInt(paid.amount_minor), businessDate: String(bd), sourceType: 'LOYALTY', sourceRef: x.id,
          idempotencyKey: `points-back:${x.id}`, description: `Loyalty points given back (${m.member_no})`, note: i.reason, reasonCode: 'POINTS_BACK', userId: me() ?? undefined });
      }
      await trx.insertInto('loyalty_points').values({ tenant_id: currentTenant().tenantId, member_id: m.id, kind: 'REVERSAL', points: -x.points, note: i.reason, property_id: propertyId, reservation_id: x.reservation_id, reward_id: x.reward_id, posting_id: posting, reverses_id: x.id, created_by: me() }).execute();
      const after = await balanceOf(trx, m.id);
      await this.audit.record(trx, { action: 'loyalty.points.give_back', resourceType: 'loyalty_member', resourceId: m.id, propertyId, after: { lineId: x.id, points: -x.points, balance: after, reason: i.reason, bill: !!posting } });
      return { points: after };
    });
  }
}

@Controller('v1')
export class LoyaltyRedemptionController {
  constructor(@Inject(LoyaltyRedemption) private readonly svc: LoyaltyRedemption) {}
  @Get('loyalty/rewards') @RequirePermission('guest.view', ANY) rewards() { return this.svc.rewards(); }
  @Post('loyalty/rewards') @RequirePermission('loyalty.manage') addReward(@Body() b: unknown) { return this.svc.addReward(b); }
  @Patch('loyalty/rewards/:id') @RequirePermission('loyalty.manage') editReward(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editReward(id, b); }
  @Post('properties/:propertyId/loyalty/members/:id/rewards') @RequirePermission('payment.take', P)
  give(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.giveReward(pid, id, b); }
  @Get('properties/:propertyId/folios/:folioId/points') @RequirePermission('folio.view', P)
  onFolio(@Param('propertyId', uuid()) pid: string, @Param('folioId', uuid()) id: string) { return this.svc.billPoints(pid, { folioId: id }); }
  @Get('properties/:propertyId/reservations/:id/points') @RequirePermission('folio.view', P)
  onStay(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.billPoints(pid, { reservationId: id }); }
  @Post('properties/:propertyId/folios/:folioId/points') @RequirePermission('payment.take', P)
  async payFolio(@Param('propertyId', uuid()) pid: string, @Param('folioId', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const r = await this.svc.payWithPoints(pid, { folioId: id }, needKey(key), b); reply.status(r.replayed ? 200 : 201); return r;
  }
  @Post('properties/:propertyId/reservations/:id/points') @RequirePermission('payment.take', P)
  async payStay(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    const r = await this.svc.payWithPoints(pid, { reservationId: id }, needKey(key), b); reply.status(r.replayed ? 200 : 201); return r;
  }
  @Post('properties/:propertyId/loyalty/points/:lineId/give-back') @RequirePermission('payment.void', P) @HttpCode(200)
  giveBack(@Param('propertyId', uuid()) pid: string, @Param('lineId', uuid()) id: string, @Body() b: unknown) { return this.svc.giveBack(pid, id, b); }
}
