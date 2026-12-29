import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import type { PaymentMethod } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FinanceScope } from '../finance/scope.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FolioService, fmt, type Trx } from './folio.service.js';
import { PaymentsService } from './payments.service.js';
import { loadRefundRequests, requestNo } from './refund-request-view.js';
import { money } from './schemas.js';
import { loadVoidFacts } from './void-facts.js';

const err = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const ANY = { anyScope: true } as const;
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const id = () => new ParseUUIDPipe();
const METHODS = ['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET'] as const;
const FRESH_MFA_MS = 15 * 60_000;                                                       // as for every other second-factor decision

const RequestIn = z.object({
  kind: z.enum(['REFUND', 'VOID']),
  amount: money.optional(),
  method: z.enum(METHODS).optional(),
  counterparty: z.string().trim().max(200).optional(),
  reason: z.string().trim().min(3, 'Say why').max(500),
});
const NoteIn = z.object({ note: z.string().trim().max(500).optional() });
const RejectIn = z.object({ note: z.string().trim().min(3, 'Say why it is turned down').max(500) });
const SentIn = z.object({ reference: z.string().trim().min(3).max(100), paymentAccountId: z.string().uuid().optional() });
const ListQ = z.object({ status: z.enum(['open', 'closed']).default('open') });

/**
 * Refund and void requests. The desk asks, finance (or a manager) approves, and only then does money move:
 * an approved cash refund is paid out of the desk's own drawer, an approved bank or wallet refund is sent by finance with its reference,
 * and an approved void is made at once. Whoever asks cannot approve their own request.
 */
@Injectable()
export class RefundRequestsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(FinanceScope) private readonly scope: FinanceScope,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async can(userId: string, permission: string, propertyId: string) { return (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW'; }
  private async one(trx: Trx, requestId: string, userId: string) {
    const v = (await loadRefundRequests(trx, sql`AND q.id = ${requestId}`, userId, 1))[0];
    if (!v) throw err(404, 'NOT_FOUND', 'Request not found');
    return v;
  }
  private async lock(trx: Trx, requestId: string) {
    const r = await trx.selectFrom('refund_request').selectAll().where('id', '=', requestId).forUpdate().executeTakeFirst();
    if (!r) throw err(404, 'NOT_FOUND', 'Request not found');
    return r;
  }

  // ───────────── ask ─────────────
  async create(propertyId: string, paymentId: string, userId: string, i: z.infer<typeof RequestIn>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const pay = await this.payments.row(trx, propertyId, paymentId, true);
      const folio = await this.folios.folioRow(trx, propertyId, pay.folio_id, true);
      if (folio.status !== 'OPEN' && !(i.kind === 'VOID' && folio.status === 'CLOSED')) throw err(409, 'FOLIO_NOT_OPEN', 'This bill is closed');      // cancelling a payment opens a closed bill again; a refund needs it open first
      if (pay.status !== 'CAPTURED' || pay.kind === 'REFUND') throw err(409, 'NOT_REFUNDABLE', 'Only a payment or deposit that was received can be refunded or voided');
      const open = await trx.selectFrom('refund_request').select('seq').where('payment_id', '=', paymentId).where('status', 'in', ['REQUESTED', 'APPROVED']).executeTakeFirst();
      if (open) throw err(409, 'REQUEST_OPEN', `${requestNo(open.seq)} is already open for this payment`, { no: requestNo(open.seq) });
      let amount: bigint; let method: PaymentMethod | null = null; let counterparty: string | null = null;
      if (i.kind === 'VOID') {
        await this.payments.assertVoidable(trx, pay, null);                              // cash can be cancelled only until the night run: say so now, not after approval
        amount = BigInt(pay.amount_minor);
      } else {
        if (!i.amount) throw err(422, 'AMOUNT_REQUIRED', 'Enter the amount to refund', { field: 'amount' });
        amount = Money.parse(i.amount, folio.currency).minor;
        if (amount <= 0n) throw err(422, 'AMOUNT_INVALID', 'The amount must be more than zero', { field: 'amount' });
        await this.payments.assertNotMoved(trx, pay.id);
        const left = await this.payments.refundableLeft(trx, pay.id);
        if (amount > left) throw err(422, 'REFUND_TOO_LARGE', `Only ${fmt(left, folio.currency).amount} of this payment can still be refunded`, { refundable: fmt(left, folio.currency) });
        await this.payments.assertWithinCredit(trx, folio, amount, 'ALL');               // two requests, or a request and a direct refund, never give the same credit back twice
        method = (i.method ?? pay.method) as PaymentMethod;
        counterparty = i.counterparty?.trim() || null;
        if (method !== 'CASH' && !counterparty) throw err(422, 'COUNTERPARTY_REQUIRED', 'Enter the guest’s account or wallet the refund is sent to', { field: 'counterparty' });
      }
      const seq = Number((await trx.selectFrom('refund_request').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const row = await trx.insertInto('refund_request').values({ tenant_id: currentTenant().tenantId, seq, property_id: propertyId, folio_id: folio.id, payment_id: pay.id, kind: i.kind, amount_minor: amount.toString(),
        currency: folio.currency, method, counterparty, reason: i.reason, requested_by: userId, requested_at: new Date(this.clock.now()) }).returning(['id']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: i.kind === 'VOID' ? 'payment.void_requested' : 'payment.refund_requested', resourceType: 'payment', resourceId: pay.id, propertyId, after: { request: requestNo(seq), amount: amount.toString(), method }, note: i.reason });
      await this.outbox.publish(trx, { aggregateType: 'refund_request', aggregateId: row.id, eventType: 'RefundRequested', propertyId, businessDate: p.business_date,
        payload: { requestId: row.id, no: requestNo(seq), kind: i.kind, paymentId: pay.id, folioId: folio.id, reservationId: folio.reservation_id, amountMinor: amount.toString(), currency: folio.currency, method } });
      return this.one(trx, row.id, userId);
    });
  }

  // ───────────── finance's list ─────────────
  async list(userId: string, q: z.infer<typeof ListQ>) {
    const sc = await this.scope.of('refund.approve');
    return this.tdb.tx(async (trx) => {
      const status = q.status === 'open' ? sql`AND q.status IN ('REQUESTED','APPROVED')` : sql`AND q.status IN ('DONE','REJECTED','CANCELLED')`;
      const items = await loadRefundRequests(trx, sql`${status} ${this.scope.filter(sc, 'q.property_id')}`, userId, q.status === 'open' ? 500 : 100);
      // for a payment to cancel, what it would do: a closed drawer whose count says whether the cash was ever there, a closed bill that opens, or a day that closed before anyone answered
      const facts = await loadVoidFacts(trx, items.filter((q) => q.kind === 'VOID' && q.status === 'REQUESTED').map((q) => q.payment.id), userId);
      return { items: items.map((q) => (facts.has(q.payment.id) && q.kind === 'VOID' ? { ...q, cancel: facts.get(q.payment.id)! } : q)) };
    });
  }

  // ───────────── decide ─────────────
  async approve(userId: string, requestId: string, i: z.infer<typeof NoteIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      await this.scope.assert('refund.approve', [r.property_id]);
      if (r.status !== 'REQUESTED') throw err(409, 'REQUEST_DECIDED', 'This request is not waiting for approval');
      if (r.requested_by === userId) throw err(403, 'OWN_REQUEST', 'Someone else must approve a request you made');
      const now = new Date(this.clock.now());
      if (r.kind === 'VOID') {
        await this.payments.voidIn(trx, r.property_id, r.payment_id, userId, `${r.reason} (${requestNo(r.seq)})`);
        await trx.updateTable('refund_request').set({ status: 'DONE', decided_by: userId, decided_at: now, decision_note: i.note || null, done_by: userId, done_at: now }).where('id', '=', r.id).execute();
      } else {
        const folio = await this.folios.folioRow(trx, r.property_id, r.folio_id, true);
        await this.payments.assertNotMoved(trx, r.payment_id);                         // the booking may have moved branch since it was asked for
        await this.payments.assertWithinCredit(trx, folio, BigInt(r.amount_minor), 'APPROVED', r.id);   // the credit may have been refunded or charged since it was asked for
        await trx.updateTable('refund_request').set({ status: 'APPROVED', decided_by: userId, decided_at: now, decision_note: i.note || null }).where('id', '=', r.id).execute();
      }
      await this.audit.record(trx, { action: r.kind === 'VOID' ? 'payment.void_approved' : 'payment.refund_approved', resourceType: 'payment', resourceId: r.payment_id, propertyId: r.property_id, after: { request: requestNo(r.seq), amount: r.amount_minor }, note: i.note });
      await this.outbox.publish(trx, { aggregateType: 'refund_request', aggregateId: r.id, eventType: r.kind === 'VOID' ? 'VoidApproved' : 'RefundApproved', propertyId: r.property_id, payload: { requestId: r.id, no: requestNo(r.seq), method: r.method, amountMinor: r.amount_minor, currency: r.currency } });
      return this.one(trx, r.id, userId);
    });
  }
  async reject(userId: string, requestId: string, i: z.infer<typeof RejectIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      await this.scope.assert('refund.approve', [r.property_id]);
      if (r.status !== 'REQUESTED' && r.status !== 'APPROVED') throw err(409, 'REQUEST_CLOSED', 'This request is already closed');
      if (r.requested_by === userId) throw err(403, 'OWN_REQUEST', 'Withdraw your own request instead');
      await trx.updateTable('refund_request').set({ status: 'REJECTED', decided_by: userId, decided_at: new Date(this.clock.now()), decision_note: i.note }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'payment.refund_rejected', resourceType: 'payment', resourceId: r.payment_id, propertyId: r.property_id, after: { request: requestNo(r.seq) }, note: i.note });
      await this.outbox.publish(trx, { aggregateType: 'refund_request', aggregateId: r.id, eventType: 'RefundRejected', propertyId: r.property_id, payload: { requestId: r.id, no: requestNo(r.seq), reason: i.note } });
      return this.one(trx, r.id, userId);
    });
  }
  /**
   * The person who asked takes it back (the guest changed their mind, the amount was wrong).
   * Once the guest has left on the strength of this refund, taking it back leaves them gone with money owed to them: that is a check-out with a
   * balance, so it needs the same authority (the permission, a fresh second factor and a reason) and is recorded as one.
   */
  async cancel(userId: string, requestId: string, i: z.infer<typeof NoteIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      if (r.requested_by !== userId) throw err(403, 'NOT_YOURS', 'Only the person who asked can withdraw it. Finance can turn it down.');
      if (r.status !== 'REQUESTED' && r.status !== 'APPROVED') throw err(409, 'REQUEST_CLOSED', 'This request is already closed');
      const left = r.kind === 'REFUND' ? await this.leftOnCredit(trx, r.property_id, r.folio_id) : null;
      if (left) {
        if (!(await this.can(userId, 'folio.checkout_with_balance', r.property_id))) throw err(403, 'GUEST_LEFT', 'The guest has already left on this refund. Finance can turn it down, or a manager can withdraw it.');
        const m = currentTenant().mfaVerifiedAt;
        if (!m || this.clock.now() - m.getTime() > FRESH_MFA_MS) throw err(403, 'MFA_REQUIRED', 'Verify your second factor (step-up) to perform this action');
        if (!i.note || i.note.length < 3) throw err(422, 'NOTE_REQUIRED', 'The guest has left: say why their credit is not to be given back', { field: 'note' });
        await this.audit.record(trx, { action: 'frontdesk.checkout_with_balance', resourceType: 'reservation', resourceId: left.reservationId, propertyId: r.property_id, after: { balance: left.balance.toString(), request: requestNo(r.seq), refundWithdrawn: true }, reasonCode: 'CHECKOUT_WITH_BALANCE', note: i.note });
        await this.outbox.publish(trx, { aggregateType: 'folio', aggregateId: r.folio_id, eventType: 'CheckedOutWithBalance', propertyId: r.property_id, payload: { folioId: r.folio_id, reservationId: left.reservationId, balanceMinor: left.balance.toString(), currency: r.currency, reason: i.note } });
      }
      await trx.updateTable('refund_request').set({ status: 'CANCELLED', decided_by: userId, decided_at: new Date(this.clock.now()), decision_note: i.note || 'Withdrawn' }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'payment.refund_withdrawn', resourceType: 'payment', resourceId: r.payment_id, propertyId: r.property_id, after: { request: requestNo(r.seq) }, note: i.note });
      return this.one(trx, r.id, userId);
    });
  }

  /** A guest's bill still in credit after everyone on the booking has left (nobody in the house or still to come): what the guest is owed. */
  private async leftOnCredit(trx: Trx, propertyId: string, folioId: string): Promise<{ reservationId: string; balance: bigint } | null> {
    const f = await this.folios.folioRow(trx, propertyId, folioId, true);
    if (f.status !== 'OPEN' || !f.reservation_id || BigInt(f.balance_minor) >= 0n) return null;
    const lines = await trx.selectFrom('reservation_room').select('status').where('reservation_id', '=', f.reservation_id).execute();
    if (!lines.some((l) => l.status === 'CHECKED_OUT') || lines.some((l) => ['CHECKED_IN', 'CONFIRMED', 'OPTION'].includes(l.status))) return null;
    return { reservationId: f.reservation_id, balance: BigInt(f.balance_minor) };
  }

  // ───────────── pay ─────────────
  /** The desk pays an approved cash refund out of its own open drawer. */
  async payCash(userId: string, requestId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      if (!(await this.can(userId, 'refund.request', r.property_id)) && !(await this.can(userId, 'cashier.operate', r.property_id))) throw err(403, 'PERMISSION_DENIED', 'Paying out a refund needs a cash drawer at this branch');
      if (r.kind !== 'REFUND' || r.method !== 'CASH') throw err(409, 'NOT_CASH', 'This refund is not paid in cash. Finance sends it.');
      return this.finish(trx, r, userId, {});
    });
  }
  /** Finance records an approved bank or wallet refund as sent, with the transfer's reference. */
  async markSent(userId: string, requestId: string, i: z.infer<typeof SentIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      await this.scope.assert('refund.approve', [r.property_id]);
      if (r.kind !== 'REFUND' || r.method === 'CASH') throw err(409, 'IS_CASH', 'A cash refund is paid out at the desk');
      if (r.requested_by === userId) throw err(403, 'OWN_REQUEST', 'Someone other than the person who asked must record the refund as sent');
      return this.finish(trx, r, userId, i);
    });
  }
  private async finish(trx: Trx, r: Awaited<ReturnType<RefundRequestsService['lock']>>, userId: string, i: { reference?: string; paymentAccountId?: string }) {
    if (r.status !== 'APPROVED') throw err(409, r.status === 'REQUESTED' ? 'REFUND_NOT_APPROVED' : 'REQUEST_CLOSED', r.status === 'REQUESTED' ? 'This refund is still waiting for approval' : 'This request is already closed');
    const pay = await this.payments.payApprovedRefund(trx, r.property_id, { payment_id: r.payment_id, amount_minor: r.amount_minor, method: r.method as PaymentMethod, counterparty: r.counterparty, reason: r.reason, seq: r.seq, requested_by: r.requested_by }, userId, i);
    await trx.updateTable('refund_request').set({ status: 'DONE', done_by: userId, done_at: new Date(this.clock.now()), refund_payment_id: pay.id }).where('id', '=', r.id).execute();
    return this.one(trx, r.id, userId);
  }
}

@Controller('v1/properties/:propertyId/payments/:paymentId/requests')
export class PaymentRequestsController {
  constructor(@Inject(RefundRequestsService) private readonly svc: RefundRequestsService) {}
  @Post() @RequirePermission('refund.request', P)
  create(@Param('propertyId', id()) pid: string, @Param('paymentId', id()) payId: string, @Body() b: unknown) { return this.svc.create(pid, payId, currentTenant().actorId!, parse(RequestIn, b)); }
}

@Controller('v1/refund-requests')
export class RefundRequestsController {
  constructor(@Inject(RefundRequestsService) private readonly svc: RefundRequestsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('refund.approve', ANY) list(@Query() q: unknown) { return this.svc.list(this.me(), parse(ListQ, q)); }
  @Post(':id/approve') @HttpCode(200) @RequirePermission('refund.approve', ANY) approve(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.approve(this.me(), x, parse(NoteIn, b ?? {})); }
  @Post(':id/reject') @HttpCode(200) @RequirePermission('refund.approve', ANY) reject(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.reject(this.me(), x, parse(RejectIn, b)); }
  @Post(':id/sent') @HttpCode(200) @RequirePermission('refund.approve', ANY) sent(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.markSent(this.me(), x, parse(SentIn, b)); }
  @Post(':id/cancel') @HttpCode(200) @RequirePermission('refund.request', ANY) cancel(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.cancel(this.me(), x, parse(NoteIn, b ?? {})); }
  @Post(':id/pay-cash') @HttpCode(200) @RequirePermission('refund.request', ANY) payCash(@Param('id', id()) x: string) { return this.svc.payCash(this.me(), x); }
}
