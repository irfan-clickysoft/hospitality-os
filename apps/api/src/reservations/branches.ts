import { Body, Controller, Headers, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { DiscountReason } from '../discounts/schemas.js';
import { FolioService, fmt } from '../folio/folio.service.js';
import { PaymentsService } from '../folio/payments.service.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { businessDate, uuid } from '../property-setup/schemas.js';
import { QuoteSigner } from '../rates/quote-signer.js';
import { RatesService } from '../rates/rates.service.js';
import * as RS from '../rates/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { AgentsService } from './agents.js';
import { INITIATORS } from './cancel-reasons.js';
import { onOversoldNight } from './oversold.js';
import { ReservationsService } from './reservations.service.js';

/**
 * Phase 1, work package A6 (docs/opera-gap-analysis/01-phase-1-plan.md): one screen that prices a stay at every branch the person may book at, and moving a
 * booking to another branch with its guest, notes and deposit. Booking itself goes through each branch's own booking route, so the right to book is checked there.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const me = () => currentTenant().actorId!;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const ANY = { anyScope: true } as const;

export const CentralQuote = z.object({
  arrival: businessDate, departure: businessDate, adults: z.number().int().min(1).max(20), children: z.number().int().min(0).max(20).default(0), extraBeds: z.number().int().min(0).max(5).default(0),
  residency: z.enum(['RESIDENT', 'NON_RESIDENT']).default('RESIDENT'), companyId: uuid.nullish(),
  /** Only these branches; left out, every branch the person may book at. */
  propertyIds: z.array(uuid).min(1).max(50).optional(),
}).strict();
export const MoveBranch = z.object({
  toPropertyId: uuid,
  /** A quote at the new branch for each room of the booking still to come, for the same dates and guests. */
  lines: z.array(z.object({ lineId: uuid, quoteToken: z.string().min(40).max(4000) }).strict()).min(1).max(10),
  reason: z.string().trim().min(3).max(300),
  initiator: z.enum(INITIATORS).default('GUEST'),
  discountReason: DiscountReason.optional(),
}).strict();

@Injectable()
export class BranchesService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(FolioService) private readonly folios: FolioService, @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner, @Inject(IdempotencyService) private readonly idem: IdempotencyService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(CLOCK) private readonly clock: ClockLike, @Inject(AgentsService) private readonly agents: AgentsService,
  ) {}

  private async mayBook(userId: string, propertyId: string) {
    return (await this.authz.check(userId, { permission: 'reservation.create', scope: { propertyId } })).effect === 'ALLOW';
  }

  /** The same stay priced at each branch the person may book at, side by side. A branch that cannot quote says why; branches without the right to book are only counted. */
  async quotes(userId: string, body: unknown) {
    const i = parse(CentralQuote, body);
    const props = await this.tdb.tx((trx) => trx.selectFrom('property').select(['id', 'code', 'name', 'currency', 'business_date', 'status']).where('status', '=', 'LIVE').orderBy('name').execute());
    const wanted = props.filter((p) => !i.propertyIds || i.propertyIds.includes(p.id));
    const branches = []; let withoutRights = 0;
    for (const p of wanted) {
      if (!(await this.mayBook(userId, p.id))) { withoutRights++; continue; }
      const head = { id: p.id, code: p.code, name: p.name, currency: p.currency, businessDate: String(p.business_date).slice(0, 10) };
      try {
        const q = parse(RS.QuoteRequest, { arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: i.extraBeds, residency: i.residency, ...(i.companyId ? { companyId: i.companyId } : {}) });
        const r = await this.rates.quote(p.id, userId, q) as { options: unknown[] } & Record<string, unknown>;
        branches.push({ ...head, options: r.options, problem: null });
      } catch (e) {
        const b = (e as { getResponse?: () => unknown }).getResponse?.() as { code?: string; message?: string } | undefined;
        branches.push({ ...head, options: [], problem: { code: b?.code ?? 'QUOTE_FAILED', message: b?.message ?? 'This branch could not price the stay' } });
      }
    }
    return { arrival: i.arrival, departure: i.departure, branches, withoutRights };
  }

  /**
   * A booking that has not started moves to another branch: booked there afresh on the quotes given (same dates, same guests), with its guest, notes and booking alerts;
   * the deposit held goes with it (the branch that took the money now owes it to the other, in the books as Due To / Due From); the booking here is cancelled without a fee,
   * and both bookings' histories point to each other. Only someone who may book at the new branch can move a booking there.
   */
  async move(fromPid: string, id: string, userId: string, key: string | undefined, body: unknown) {
    if (!key) throw fail(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8–200 characters) with every booking request');
    const i = parse(MoveBranch, body);
    if (i.toPropertyId === fromPid) throw fail(422, 'SAME_BRANCH', 'The booking is already at this branch');
    if (!(await this.mayBook(userId, i.toPropertyId))) throw fail(403, 'NO_RIGHTS_AT_BRANCH', 'You may not make bookings at that branch');
    const hash = hashRequest('POST', `/v1/properties/${fromPid}/reservations/${id}/move-branch`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 200, body: await this.moveIn(trx, fromPid, id, userId, i) }));
      return { ...(r.body as object), replayed: r.replayed };
    });
  }

  private async moveIn(trx: Trx, fromPid: string, id: string, userId: string, i: z.infer<typeof MoveBranch>) {
    const t = currentTenant().tenantId;
    const from = await trx.selectFrom('property').select(['id', 'code', 'name', 'currency', 'business_date']).where('id', '=', fromPid).executeTakeFirstOrThrow();
    const to = await trx.selectFrom('property').select(['id', 'code', 'name', 'currency', 'business_date', 'status']).where('id', '=', i.toPropertyId).executeTakeFirst();
    if (!to || to.status !== 'LIVE') throw fail(404, 'BRANCH_UNKNOWN', 'That branch does not exist or is not taking bookings');
    const { res, lines } = await this.res.load(trx, fromPid, id, true);
    if (res.group_id) throw fail(409, 'IN_GROUP', 'A booking of a group moves with its group; take it out of the group first');
    const live = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'OPTION');
    if (lines.some((l) => l.status === 'CHECKED_IN' || l.status === 'CHECKED_OUT') || !live.length) throw fail(409, 'NOT_MOVABLE', 'Only a booking whose guests have not arrived can move to another branch');
    // every room still to come, each with a quote at the new branch for the same stay
    const byLine = new Map(i.lines.map((l) => [l.lineId, l.quoteToken]));
    if (byLine.size !== i.lines.length || live.some((l) => !byLine.has(l.id)) || i.lines.some((l) => !live.find((x) => x.id === l.lineId))) throw fail(422, 'LINES_MISMATCH', 'Give one quote for each room of the booking still to come');
    const now = this.clock.now();
    for (const l of live) {
      const c = this.signer.verify(byLine.get(l.id)!, now);
      if (c.propertyId !== to.id) throw fail(422, 'QUOTE_INVALID', 'A quote is not for the branch the booking moves to');
      if (c.arrival !== String(l.arrival).slice(0, 10) || c.departure !== String(l.departure).slice(0, 10) || c.adults !== l.adults || c.children !== l.children) {
        throw fail(422, 'LINES_MISMATCH', 'A move keeps the dates and guests of each room: change the booking first, then move it', { lineId: l.id });
      }
    }
    // the bill: nothing charged yet; what was paid in advance goes along
    const bills = await trx.selectFrom('folio').select(['id', 'folio_type', 'balance_minor', 'status']).where('reservation_id', '=', id).where('status', '<>', 'VOID').execute();
    const charged = await sql<{ n: string }>`SELECT coalesce(sum(p.amount_minor), 0)::text AS n FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
      WHERE p.tenant_id = ${t} AND f.reservation_id = ${id} AND p.posting_type IN ('CHARGE','TAX','DISCOUNT','ADJUSTMENT','REVERSAL') AND p.txn_code NOT LIKE 'BRANCH_TRANSFER%'`.execute(trx);
    if (BigInt(charged.rows[0]!.n) !== 0n) throw fail(409, 'HAS_CHARGES', 'This booking has charges on its bill. Settle or reverse them before moving it');
    if (bills.some((b) => b.folio_type === 'WINDOW' && BigInt(b.balance_minor) !== 0n)) throw fail(409, 'HAS_CHARGES', 'A bill window of this booking has a balance');
    // the booking here ends without a fee. Where cancelling it now would carry one (inside its cancellation window, or a rate that cannot be refunded), the move
    // waives that fee, so it needs what waiving it on a cancellation needs: the right to waive fees here, with a fresh code
    const pFrom = await this.res.prop(trx, fromPid);
    let fee = 0n; for (const l of live) fee += (await this.res.lineFee(trx, pFrom, l, 'CANCEL', now)).fee;
    // the hotel moves the guest because it has no room for them: nobody pays a fee for that, and no right is needed to say so (05.09)
    const ours = fee > 0n && i.initiator === 'PROPERTY' && await onOversoldNight(trx, fromPid, live.map((l) => ({ room_type_id: l.room_type_id, arrival: String(l.arrival).slice(0, 10), departure: String(l.departure).slice(0, 10) })));
    if (fee > 0n && !ours) {
      if ((await this.authz.check(userId, { permission: 'reservation.waive_fee', scope: { propertyId: fromPid } })).effect !== 'ALLOW') {
        throw fail(403, 'MOVE_WAIVES_FEE', `Cancelling this booking here now carries a fee of ${fmt(fee, res.currency).amount}. Moving it waives that fee, so it needs someone who may waive fees.`, { fee: fmt(fee, res.currency), permission: 'reservation.waive_fee' });
      }
      await this.res.requireFreshMfa();
    }
    // a bank transfer still being checked is not yet money held, so it cannot go with the booking; checked later here, it would land on the cancelled booking
    const checking = bills.length ? await trx.selectFrom('payment').select(['id', 'amount_minor']).where('folio_id', 'in', bills.map((b) => b.id)).where('status', '=', 'PENDING_VERIFICATION').execute() : [];
    if (checking.length) throw fail(409, 'PAYMENT_BEING_CHECKED', `A payment of ${fmt(checking.reduce((a, x) => a + BigInt(x.amount_minor), 0n), res.currency).amount} on this booking is still being checked. Verify or reject it before moving the booking.`, { payments: checking.map((x) => x.id) });
    const guestBill = bills.find((b) => b.folio_type === 'GUEST');
    const held = guestBill && BigInt(guestBill.balance_minor) < 0n ? -BigInt(guestBill.balance_minor) : 0n;
    if (held > 0n && from.currency !== to.currency) throw fail(409, 'CURRENCY_MISMATCH', `The deposit is in ${from.currency} and ${to.name} works in ${to.currency}. Refund it here and take it again there`);

    // 1. booked at the new branch, on its own prices, as the same guest from the same source
    const made = await this.res.createIn(trx, to.id, userId, {
      guestId: res.guest_id, lines: live.map((l) => ({ quoteToken: byLine.get(l.id)! })), source: res.source as never,
      marketSegment: res.market_segment, companyId: res.company_id, externalRef: res.external_ref, ...(i.discountReason ? { discountReason: i.discountReason } : {}),
    } as never) as { id: string; confirmationNo: string };
    const newId = made.id; const newConf = made.confirmationNo;
    await trx.updateTable('reservation').set({ notes_internal: res.notes_internal, notes_guest: res.notes_guest, special_requests: res.special_requests, expected_arrival: res.expected_arrival } as never).where('id', '=', newId).execute();
    // the guest's VIP alert is not copied: booking them at the new branch made it there
    const alerts = await trx.selectFrom('reservation_alert').select(['moment', 'message', 'created_by']).where('vip', '=', false).where('reservation_id', '=', id).where('done_at', 'is', null).where('removed_at', 'is', null).execute();
    if (alerts.length) await trx.insertInto('reservation_alert').values(alerts.map((a) => ({ tenant_id: t, property_id: to.id, reservation_id: newId, moment: a.moment, message: a.message, created_by: a.created_by }))).execute();

    // an agent paid a fixed amount in this branch's money cannot go to a branch in another: left behind, and the move says so (D-112)
    const agentLeft = await this.agents.carry(trx, id, { propertyId: to.id, reservationId: newId }, from.currency === to.currency);

    // 2. the deposit moves: off this bill, onto the new one; the books see one branch owing the other
    if (held > 0n) {
      await this.folios.post(trx, { folioId: guestBill!.id, propertyId: from.id, currency: from.currency, type: 'ADJUSTMENT', txnCode: 'BRANCH_TRANSFER_OUT', amount: held, businessDate: String(from.business_date).slice(0, 10),
        description: `Deposit moved to ${to.name} with booking ${newConf}`, sourceType: 'BRANCH_MOVE', sourceRef: to.id, userId, noRoute: true });
      const nb = await this.folios.ensureGuestFolio(trx, to.id, newId);
      await this.folios.post(trx, { folioId: nb.id, propertyId: to.id, currency: to.currency, type: 'ADJUSTMENT', txnCode: 'BRANCH_TRANSFER_IN', amount: -held, businessDate: String(to.business_date).slice(0, 10),
        description: `Deposit moved from ${from.name} with booking ${res.confirmation_no}`, sourceType: 'BRANCH_MOVE', sourceRef: from.id, userId, noRoute: true });
    }

    // 3. the booking here ends without a fee: the stay goes on at the other branch
    await this.res.transition(trx, from.id, id, 'CANCEL', { reason: `Moved to ${to.name} as ${newConf}: ${i.reason}`.slice(0, 300), waive: true, userId, code: 'MOVED_BRANCH', initiator: i.initiator });
    await this.payments.syncGuarantee(trx, from.id, id);
    await this.payments.syncGuarantee(trx, to.id, newId);
    const deposit = held > 0n ? fmt(held, from.currency) : null;
    const agentNote = agentLeft ? { agentLeft: { agentId: agentLeft.agentId, name: agentLeft.name, amount: agentLeft.amount.amount, currency: agentLeft.amount.currency } } : {};
    await this.res.history(trx, from.id, id, { action: 'MOVED_TO_BRANCH', reason: i.reason, details: { propertyId: to.id, branch: to.name, reservationId: newId, confirmationNo: newConf, deposit: deposit?.amount ?? null, ...agentNote } });
    await this.res.history(trx, to.id, newId, { action: 'MOVED_FROM_BRANCH', reason: i.reason, details: { propertyId: from.id, branch: from.name, reservationId: id, confirmationNo: res.confirmation_no, deposit: deposit?.amount ?? null, ...agentNote } });
    for (const [pid, rid, other] of [[from.id, id, newConf], [to.id, newId, res.confirmation_no]] as const) {
      await this.audit.record(trx, { action: 'reservation.moved_branch', resourceType: 'reservation', resourceId: rid, propertyId: pid, after: { from: from.code, to: to.code, other, deposit: deposit?.amount ?? '0', reason: i.reason, ...agentNote } });
    }
    return { from: { propertyId: from.id, branch: from.name, reservationId: id, confirmationNo: res.confirmation_no }, to: { propertyId: to.id, branch: to.name, reservationId: newId, confirmationNo: newConf }, deposit,
      agentLeft: agentLeft ? { name: agentLeft.name, amount: agentLeft.amount } : null };
  }
}

@Controller('v1')
export class BranchesController {
  constructor(@Inject(BranchesService) private readonly svc: BranchesService) {}
  @Post('central/quotes') @RequirePermission('reservation.create', ANY) @HttpCode(200) quotes(@Body() b: unknown) { return this.svc.quotes(me(), b); }
  @Post('properties/:propertyId/reservations/:id/move-branch') @RequirePermission('reservation.modify', P) @HttpCode(200)
  move(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() b: unknown) { return this.svc.move(pid, id, me(), key, b); }
}
