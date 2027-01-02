import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { PaymentMethod } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { PaymentAccountsService } from '../payment-accounts/payment-accounts.service.js';
import { FolioService, fmt, type Trx } from './folio.service.js';
import { PaymentHooks } from './payment-hooks.js';
import { openRefundTotal } from './refund-request-view.js';
import type * as S from './schemas.js';
import { loadVoidFacts, movedTo } from './void-facts.js';
import { drawerFigures } from './drawer.js';
import { fxToday } from '../rates/currencies.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
type PaymentRow = Awaited<ReturnType<PaymentsService['row']>>;

@Injectable()
export class PaymentsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PaymentAccountsService) private readonly accounts: PaymentAccountsService,
    @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(PaymentHooks) private readonly hooks: PaymentHooks,
  ) {}

  async row(trx: Trx, propertyId: string, id: string, lock = false) {
    let q = trx.selectFrom('payment').selectAll().where('id', '=', id).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const r = await q.executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment not found' });
    return r;
  }
  /**
   * The cashier's open drawer, held while the money is recorded in it: a close (which locks the drawer, then counts it) waits for this
   * payment, or this payment waits for the close and finds no open drawer. Never cash in a drawer already counted (D-111).
   */
  private async openSession(trx: Trx, propertyId: string, userId: string) {
    return trx.selectFrom('cashier_session').select(['id']).where('property_id', '=', propertyId).where('user_id', '=', userId).where('status', '=', 'OPEN').forShare().executeTakeFirst();
  }
  private async limit(userId: string, permission: string, propertyId: string, amount: bigint) {
    const d = await this.authz.check(userId, { permission, scope: { propertyId }, amountMinor: amount });
    if (d.effect !== 'ALLOW') throw fail(403, 'APPROVAL_REQUIRED', 'This amount is above your limit and needs a manager');
  }
  private needs(method: PaymentMethod, i: { reference?: string | null; counterparty?: string | null; approvalCode?: string | null }) {
    if (method === 'BANK_TRANSFER' && !i.reference) throw fail(422, 'REFERENCE_REQUIRED', 'Enter the bank transfer reference');
    if (method === 'BANK_TRANSFER' && !i.counterparty) throw fail(422, 'COUNTERPARTY_REQUIRED', 'Enter the bank the money came from');
    if (method === 'CARD_SLIP' && (!i.reference || !i.approvalCode)) throw fail(422, 'REFERENCE_REQUIRED', 'Enter the slip reference (RRN) and approval code');
    if (method === 'WALLET' && !i.reference) throw fail(422, 'REFERENCE_REQUIRED', 'Enter the wallet transaction id');
  }

  // ───────────── record ─────────────
  async record(propertyId: string, reservationId: string, userId: string, key: string, i: z.infer<typeof S.RecordPayment>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/reservations/${reservationId}/payments`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.recordIn(trx, propertyId, reservationId, userId, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  /** Receipt numbers run per property and year and are never reused: RCT-BLVD-26-00012 (RFD- for refunds). */
  private async nextReceiptNo(trx: Trx, propertyId: string, code: string, businessDate: string, prefix: 'RCT' | 'RFD') {
    const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, ${`receipt-${prefix}-${businessDate.slice(0, 4)}`}, 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
    return `${prefix}-${code}-${businessDate.slice(2, 4)}-${seq.padStart(5, '0')}`;
  }
  /** Takes a payment on any open bill by its id — the bill of a conference-room hire has no reservation. */
  async recordOnFolio(propertyId: string, folioId: string, userId: string, key: string, i: z.infer<typeof S.RecordPayment>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/folios/${folioId}/payments`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.recordOnFolioIn(trx, propertyId, await this.folios.folioRow(trx, propertyId, folioId), userId, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  /** The same inside the caller's transaction (a walk-in is booked, checked in and paid as one step). The caller has checked the right to take payments. */
  async recordIn(trx: Trx, propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.RecordPayment>) {
    return this.recordOnFolioIn(trx, propertyId, await this.folios.ensureGuestFolio(trx, propertyId, reservationId), userId, i);
  }
  private async recordOnFolioIn(trx: Trx, propertyId: string, folio: { id: string; status: string; currency: string }, userId: string, i: z.infer<typeof S.RecordPayment>) {
    const p = await this.folios.property(trx, propertyId);
    await this.folios.folioRow(trx, propertyId, folio.id, true);
    if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
    const fx = i.foreign ? await this.foreignCash(trx, propertyId, p, folio.currency, i) : null;
    const amount = fx ? fx.amount : Money.parse(i.amount!, folio.currency).minor;
    if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    await this.limit(userId, 'payment.take', propertyId, amount);
    this.needs(i.method, i);
    const session = await this.openSession(trx, propertyId, userId);
    if (i.method === 'CASH' && !session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session before taking cash');
    if (fx && fx.change > 0n && session) {                                                 // the change comes out of the drawer's own currency: it must be there
      const f = await drawerFigures(trx, session.id, (await trx.selectFrom('cashier_session').select('opening_float_minor').where('id', '=', session.id).executeTakeFirstOrThrow()).opening_float_minor);
      if (fx.change > f.expected) throw fail(422, 'NOT_ENOUGH_CASH', 'There is not that much in the drawer to give as change.', { inDrawer: fmt(f.expected, folio.currency) });
    }
    const status = i.method === 'BANK_TRANSFER' ? 'PENDING_VERIFICATION' : 'CAPTURED';
    const accountId = await this.accounts.resolve(trx, propertyId, i.method, i.paymentAccountId, folio.currency);
    const receiptNo = await this.nextReceiptNo(trx, propertyId, p.code, p.business_date, 'RCT');
    const pay = await trx.insertInto('payment').values({ receipt_no: receiptNo, payment_account_id: accountId, tenant_id: currentTenant().tenantId, property_id: propertyId, folio_id: folio.id, kind: i.kind, method: i.method, status, amount_minor: amount.toString(),
      currency: folio.currency, reference: i.reference ?? null, card_last4: i.cardLast4 ?? null, approval_code: i.approvalCode ?? null, counterparty: i.counterparty ?? null, note: i.note ?? null,
      cashier_session_id: session?.id ?? null, business_date: p.business_date, created_by: userId,
      ...(fx ? { tendered_currency: fx.currency, tendered_minor: fx.tendered.toString(), fx_rate_id: fx.rateId, fx_rate: fx.rate, change_minor: fx.change.toString() } : {}) } as never).returningAll().executeTakeFirstOrThrow();
    if (status === 'CAPTURED') { await this.capture(trx, propertyId, pay, folio.currency, userId); await this.closeSettledBill(trx, propertyId, folio.id, userId); }
    else await this.outbox.publish(trx, { aggregateType: 'payment', aggregateId: pay.id, eventType: 'PaymentPendingVerification', propertyId, payload: { paymentId: pay.id, folioId: folio.id, amountMinor: amount.toString(), method: i.method } });
    await this.audit.record(trx, { action: 'payment.record', resourceType: 'payment', resourceId: pay.id, propertyId, after: { kind: i.kind, method: i.method, amount: amount.toString(), status, folioId: folio.id,
      ...(fx ? { foreign: { currency: fx.currency, tendered: fx.tendered.toString(), rate: fx.rate, rateId: fx.rateId, change: fx.change.toString() } } : {}) } });
    return { payment: this.folios.paymentView(pay, folio.currency), balance: fmt((await this.folios.folioRow(trx, propertyId, folio.id)).balance_minor, folio.currency), folioId: folio.id };
  }

  /**
   * Cash in a foreign currency (D6): taken at today's rate for that currency, which must be the rate the desk showed the guest, and less any change given
   * back in the bill's currency. Only cash: a card or a transfer reaches the hotel in its own currency.
   */
  private async foreignCash(trx: Trx, propertyId: string, p: { currency: string; business_date: string }, billCurrency: string, i: z.infer<typeof S.RecordPayment>) {
    const f = i.foreign!;
    if (i.method !== 'CASH') throw fail(422, 'FOREIGN_CASH_ONLY', 'Only cash can be taken in another currency; a card or a transfer is taken in the bill\'s currency.');
    if (billCurrency !== p.currency || f.currency === billCurrency) throw fail(422, 'CURRENCY_NOT_ACCEPTED', 'This bill is in that currency already.');
    const fx = await fxToday(trx, propertyId, f.currency, p.business_date);
    let tendered: Money;
    try { tendered = Money.parse(f.amount, fx.currency); } catch { throw fail(422, 'AMOUNT_INVALID', `That is not an amount in ${fx.currency}.`); }
    if (tendered.minor <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    const value = tendered.byRate(billCurrency, fx.rate).minor;
    if (fx.id !== f.rateId) throw fail(409, 'RATE_CHANGED', `Today's rate for ${fx.currency} changed after it was shown: it is now ${fx.rate}. Tell the guest the new amount and take it again.`, { rate: fx.rate, rateId: fx.id, value: fmt(value, billCurrency) });
    const change = Money.parse(f.change, billCurrency).minor;
    if (change >= value) throw fail(422, 'CHANGE_TOO_LARGE', 'The change cannot be as much as the cash handed over.', { value: fmt(value, billCurrency) });
    const amount = value - change;
    if (i.amount !== undefined && Money.parse(i.amount, billCurrency).minor !== amount) throw fail(422, 'FX_AMOUNT_MISMATCH', 'The amount does not match the cash at today\'s rate less the change.', { amount: fmt(amount, billCurrency) });
    return { currency: fx.currency, tendered: tendered.minor, rateId: fx.id, rate: fx.rate, change, amount };
  }

  /**
   * Enters a deposit the guest paid online, once the gateway has confirmed it (see online-payments). The gateway's word is the check, so it counts at once and no cashier's drawer is involved.
   * It is entered in the name of whoever asked the guest for it. The caller holds the transaction and has made sure the bill is open.
   */
  async recordOnlineIn(trx: Trx, propertyId: string, folioId: string, i: { amountMinor: bigint; currency: string; method: 'CARD_SLIP' | 'WALLET'; accountId: string; reference: string; gateway: string; ref: string; requestedBy: string }) {
    const p = await this.folios.property(trx, propertyId);
    const pay = await trx.insertInto('payment').values({ receipt_no: await this.nextReceiptNo(trx, propertyId, p.code, p.business_date, 'RCT'), payment_account_id: i.accountId, tenant_id: currentTenant().tenantId, property_id: propertyId, folio_id: folioId,
      kind: 'DEPOSIT', method: i.method, status: 'CAPTURED', amount_minor: i.amountMinor.toString(), currency: i.currency, reference: i.reference, counterparty: i.gateway, note: `Paid online by the guest (${i.ref})`, business_date: p.business_date, created_by: i.requestedBy } as never).returningAll().executeTakeFirstOrThrow();
    await this.capture(trx, propertyId, pay, i.currency, i.requestedBy);
    await this.audit.record(trx, { action: 'payment.record', resourceType: 'payment', resourceId: pay.id, propertyId, after: { kind: 'DEPOSIT', method: i.method, amount: i.amountMinor.toString(), status: 'CAPTURED', folioId, online: i.gateway, ref: i.ref } });
    return pay.id;
  }

  /** Puts a verified payment on the ledger. Idempotent per payment. */
  private async capture(trx: Trx, propertyId: string, pay: PaymentRow, currency: string, userId: string) {
    const p = await this.folios.property(trx, propertyId);
    const type = pay.kind === 'DEPOSIT' ? 'DEPOSIT_RECEIVED' : pay.kind === 'REFUND' ? 'REFUND' : 'PAYMENT';
    const txn = pay.kind === 'DEPOSIT' ? 'DEPOSIT' : pay.kind === 'REFUND' ? 'REFUND' : `PAY_${pay.method}`;
    const amt = BigInt(pay.amount_minor);
    await this.folios.post(trx, { folioId: pay.folio_id, propertyId, currency, type, txnCode: txn, amount: type === 'REFUND' ? amt : -amt, businessDate: p.business_date, sourceType: 'PAYMENT',
      paymentId: pay.id, sessionId: pay.cashier_session_id, idempotencyKey: `payment:${pay.id}:capture`, description: `${pay.kind === 'REFUND' ? 'Refund' : pay.kind === 'DEPOSIT' ? 'Deposit' : 'Payment'} (${pay.method.replace('_', ' ').toLowerCase()})${pay.reference ? ' ' + pay.reference : ''}`, userId });
    const folio = await this.folios.folioRow(trx, propertyId, pay.folio_id);
    if (folio.reservation_id) {
      await this.syncGuarantee(trx, propertyId, folio.reservation_id);
      const res = await trx.selectFrom('reservation').select('residency').where('id', '=', folio.reservation_id).executeTakeFirst();
      if (res) await trx.updateTable('payment').set({ balance_after_minor: (await this.folios.bookingOwedIn(trx, propertyId, folio.reservation_id, res.residency)).toString() } as never).where('id', '=', pay.id).execute();   // what the booking still owes right after this payment, for the receipt
    }
    await this.outbox.publish(trx, { aggregateType: 'payment', aggregateId: pay.id, eventType: pay.kind === 'REFUND' ? 'PaymentRefunded' : 'PaymentCaptured', propertyId, businessDate: p.business_date,
      payload: { paymentId: pay.id, folioId: pay.folio_id, reservationId: folio.reservation_id, kind: pay.kind, method: pay.method, amountMinor: pay.amount_minor, currency } });
  }

  /** Deposits received (net of refunds) decide whether an unguaranteed booking is secured — this is where the "guaranteed by deposit" rule lands. */
  async syncGuarantee(trx: Trx, propertyId: string, reservationId: string) {
    const res = await trx.selectFrom('reservation').select(['id', 'status', 'guarantee_type', 'at_risk', 'deposit_required_minor', 'confirmation_no']).where('id', '=', reservationId).executeTakeFirstOrThrow();
    const sums = await sql<{ dep: string; ref: string }>`
      SELECT coalesce(sum(p.amount_minor) FILTER (WHERE p.kind = 'DEPOSIT'),0)::text AS dep,
             coalesce(sum(p.amount_minor) FILTER (WHERE p.kind = 'REFUND' AND o.kind = 'DEPOSIT'),0)::text AS ref
      FROM payment p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id LEFT JOIN payment o ON o.tenant_id = p.tenant_id AND o.id = p.refund_of_payment_id
      WHERE p.tenant_id = ${currentTenant().tenantId} AND f.reservation_id = ${reservationId} AND p.status = 'CAPTURED'`.execute(trx);
    // a deposit that came with the booking from another branch counts as paid here, and no longer counts at the branch it left (Phase 1 A6)
    const moved = BigInt((await sql<{ m: string }>`SELECT coalesce(sum(p.amount_minor), 0)::text AS m FROM folio_posting p JOIN folio f ON f.tenant_id = p.tenant_id AND f.id = p.folio_id
      WHERE p.tenant_id = ${currentTenant().tenantId} AND f.reservation_id = ${reservationId} AND p.txn_code IN ('BRANCH_TRANSFER_IN','BRANCH_TRANSFER_OUT')`.execute(trx)).rows[0]!.m);
    const paid = BigInt(sums.rows[0]!.dep) - BigInt(sums.rows[0]!.ref) - moved;
    const required = BigInt(res.deposit_required_minor);
    const set: Record<string, unknown> = { deposit_paid_minor: (paid < 0n ? 0n : paid).toString() };
    let secured = false;
    if (res.guarantee_type !== 'COMPANY') {
      if (required > 0n && paid >= required) { if (res.guarantee_type !== 'DEPOSIT') secured = true; set.guarantee_type = 'DEPOSIT'; set.at_risk = false; }
      else if (res.guarantee_type === 'DEPOSIT') { set.guarantee_type = 'NONE'; set.at_risk = required > 0n && res.status === 'CONFIRMED'; }
    }
    await trx.updateTable('reservation').set({ ...set, version: sql`version + 1` as never } as never).where('id', '=', reservationId).execute();
    if (secured) await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: reservationId, eventType: 'GuaranteeSecured', propertyId, payload: { reservationId, confirmationNo: res.confirmation_no, depositPaidMinor: paid.toString() } });
    if (res.status === 'OPTION' && required > 0n && paid >= required) await this.hooks.advancePaid(trx, propertyId, reservationId);      // a hold waiting for its advance confirms itself (Revenue Protect)
  }

  // ───────────── verify (maker–checker) ─────────────
  async verify(propertyId: string, paymentId: string, userId: string, i: z.infer<typeof S.VerifyPayment>) {
    return this.tdb.tx(async (trx) => {
      const pay = await this.row(trx, propertyId, paymentId, true);
      if (pay.status !== 'PENDING_VERIFICATION') throw fail(409, 'NOT_PENDING', 'This payment is not waiting for verification');
      if (pay.created_by === userId) throw fail(403, 'SELF_VERIFICATION', 'A different person must verify this entry');
      const duplicate = !i.approve && i.duplicate; const note = i.note || (duplicate ? 'Duplicate entry' : null);
      if (!i.approve && !note) throw fail(422, 'NOTE_REQUIRED', 'Say why the payment is rejected');
      if (duplicate && !(await this.anotherOnBill(trx, pay))) throw fail(422, 'NO_OTHER_PAYMENT', 'There is no other payment on this bill, so this is not a duplicate here. Reject it with the reason, and the front desk is told to put it right.');
      const folio = await this.folios.folioRow(trx, propertyId, pay.folio_id, true);
      if (i.approve) {
        if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
        if (pay.kind === 'REFUND') await this.assertRefundable(trx, pay.refund_of_payment_id!, BigInt(pay.amount_minor), pay.id);
        const upd = await trx.updateTable('payment').set({ status: 'CAPTURED', verified_by: userId, verified_at: new Date(this.clock.now()), note: i.note ?? pay.note })
          .where('id', '=', paymentId).where('status', '=', 'PENDING_VERIFICATION').returningAll().executeTakeFirstOrThrow();
        await this.capture(trx, propertyId, upd, folio.currency, userId);
        await this.closeSettledBill(trx, propertyId, pay.folio_id, userId);
      } else {
        await trx.updateTable('payment').set({ status: 'REJECTED', verified_by: userId, verified_at: new Date(this.clock.now()), note, ...(duplicate ? { reject_cleared_at: new Date(this.clock.now()), reject_cleared_by: userId } : {}) }).where('id', '=', paymentId).execute();
        await this.outbox.publish(trx, { aggregateType: 'payment', aggregateId: paymentId, eventType: 'PaymentRejected', propertyId, payload: { paymentId, folioId: pay.folio_id, reason: note } });
      }
      await this.audit.record(trx, { action: i.approve ? 'payment.verify' : 'payment.reject', resourceType: 'payment', resourceId: paymentId, propertyId, after: { amount: pay.amount_minor, kind: pay.kind, ...(duplicate ? { duplicate: true } : {}) }, note: note ?? undefined });
      return { payment: this.folios.paymentView(await this.row(trx, propertyId, paymentId), folio.currency), balance: fmt((await this.folios.folioRow(trx, propertyId, pay.folio_id)).balance_minor, folio.currency) };
    });
  }
  /** Another payment that counts, or waits to be verified, on the same bill. */
  private async anotherOnBill(trx: Trx, pay: { id: string; folio_id: string }) {
    return !!(await trx.selectFrom('payment').select('id').where('folio_id', '=', pay.folio_id).where('id', '<>', pay.id).where('kind', '<>', 'REFUND').where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']).executeTakeFirst());
  }
  /** Nothing more has to be done about a rejected payment. Said by whoever is told of it: the person who recorded it, or those who verify payments. The payment stays rejected and is never counted. */
  async clearRejection(propertyId: string, paymentId: string, userId: string) {
    const verifies = (await this.authz.check(userId, { permission: 'payment.verify', scope: { propertyId } })).effect === 'ALLOW';
    return this.tdb.tx(async (trx) => {
      const pay = await this.row(trx, propertyId, paymentId, true);
      if (!verifies && pay.created_by !== userId) throw fail(403, 'FORBIDDEN', 'Only the person who recorded this payment, or someone who verifies payments, can do this');
      if (pay.status !== 'REJECTED') throw fail(409, 'NOT_REJECTED', 'This payment was not rejected');
      if (pay.reject_cleared_at) return { id: paymentId, cleared: true };
      await trx.updateTable('payment').set({ reject_cleared_at: new Date(this.clock.now()), reject_cleared_by: userId }).where('id', '=', paymentId).execute();
      await this.audit.record(trx, { action: 'payment.reject_clear', resourceType: 'payment', resourceId: paymentId, propertyId, after: { amount: pay.amount_minor, kind: pay.kind }, note: pay.note ?? undefined });
      return { id: paymentId, cleared: true };
    });
  }
  async pending(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.folios.property(trx, propertyId);
      const rows = await trx.selectFrom('payment as p').innerJoin('folio as f', 'f.id', 'p.folio_id').leftJoin('reservation as r', 'r.id', 'f.reservation_id')
        .leftJoin('payment_account as pa', 'pa.id', 'p.payment_account_id').select(['p.id', 'p.kind', 'p.method', 'p.amount_minor', 'p.currency', 'p.reference', 'p.counterparty', 'p.created_by', 'p.created_at', 'f.folio_no', 'r.confirmation_no', 'pa.name as account_name', 'pa.owner_type as account_owner'])
        .where('p.property_id', '=', propertyId).where('p.status', '=', 'PENDING_VERIFICATION').orderBy('p.created_at').execute();
      const slips = rows.length ? await trx.selectFrom('payment_slip').select(['payment_id']).where('payment_id', 'in', rows.map((x) => x.id)).execute() : [];
      return { items: rows.map((x) => ({ slipCount: slips.filter((y) => y.payment_id === x.id).length, id: x.id, kind: x.kind, method: x.method, amount: fmt(x.amount_minor, x.currency), reference: x.reference, counterparty: x.counterparty, account: x.account_name ? { name: x.account_name, flagged: x.account_owner !== 'COMPANY' } : null, createdBy: x.created_by, createdAt: x.created_at, folioNo: x.folio_no, confirmationNo: x.confirmation_no })) };
    });
  }

  // ───────────── cancel a payment entered by mistake (void) ─────────────
  async void(propertyId: string, paymentId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const requests = () => trx.selectFrom('refund_request').select(['id', 'kind']).where('payment_id', '=', paymentId).where('status', 'in', ['REQUESTED', 'APPROVED']).forUpdate().execute();
      await requests();                                                                    // locked before the payment, as an approval does, so the two cannot wait for each other
      const r = await this.voidIn(trx, propertyId, paymentId, userId, reason);
      // the desk may already have asked for this: its request is answered by the cancellation, and a refund asked for from this payment has nothing left to come from
      const open = await requests();
      const now = new Date(this.clock.now());
      for (const q of open) await trx.updateTable('refund_request').set(q.kind === 'VOID' ? { status: 'DONE', decided_by: userId, decided_at: now, decision_note: reason, done_by: userId, done_at: now }
        : { status: 'REJECTED', decided_by: userId, decided_at: now, decision_note: `The payment itself was cancelled: ${reason}`.slice(0, 500) }).where('id', '=', q.id).execute();
      if (open.length) await this.closeSettledBill(trx, propertyId, r.folioId, userId);         // a refund that was waiting kept the bill open
      return { payment: r.payment, balance: r.balance };
    });
  }
  /** What cancelling this payment would do now: whether it can be, what happens to the drawer its cash was counted in, and what the bill comes to. For those who may cancel it. */
  async voidCheck(propertyId: string, paymentId: string, userId: string) {
    if ((await this.authz.check(userId, { permission: 'payment.void', scope: { propertyId } })).effect !== 'ALLOW') throw fail(403, 'PERMISSION_DENIED', 'You do not have permission to perform this action');
    return this.tdb.tx(async (trx) => { const pay = await this.row(trx, propertyId, paymentId); return (await loadVoidFacts(trx, [pay.id], userId)).get(pay.id)!; });
  }
  /** Checks a payment could be cancelled now, without doing it: never one the guest paid online, never once part of it was refunded, and cash only until the night run closes the day it was taken on. `decider`: see loadVoidFacts. */
  async assertVoidable(trx: Trx, pay: Pick<PaymentRow, 'id'>, decider: string | null) {
    const f = (await loadVoidFacts(trx, [pay.id], decider)).get(pay.id)!;
    if (f.why === 'NOT_VOIDABLE') throw fail(409, 'NOT_VOIDABLE', 'Only a captured payment or deposit can be voided');
    if (f.why === 'MOVED') await this.assertNotMoved(trx, pay.id);
    if (f.why === 'PAID_ONLINE') throw fail(409, 'PAID_ONLINE', 'The guest paid this online, so it can only be refunded');
    if (f.why === 'HAS_REFUNDS') throw fail(409, 'HAS_REFUNDS', 'This payment already has a refund against it');
    if (f.why === 'REFUND_APPROVED') throw fail(409, 'REFUND_APPROVED', 'A refund from this payment is approved and may already have been sent. Finance records it as sent or turns it down first.');
    if (f.why === 'SETTLED') throw fail(409, 'SETTLED', `The bank has already paid this into the hotel's bank account (settlement ${f.settledIn}). Refund it instead, or ask finance to undo the settlement first.`);
    if (f.why === 'USE_REFUND') throw fail(409, 'USE_REFUND', 'The day this cash was taken on is closed. Refund it instead.');
    if (f.why === 'OWN_DRAWER') throw fail(403, 'OWN_DRAWER', 'This cash was counted in your own drawer, so someone else must cancel it');
  }
  async voidIn(trx: Trx, propertyId: string, paymentId: string, userId: string, reason: string) {
    const p = await this.folios.property(trx, propertyId);
    const pay = await this.row(trx, propertyId, paymentId, true);
    const folio = await this.folios.folioRow(trx, propertyId, pay.folio_id, true);
    // the drawer is locked, so it cannot be closed (and its expected cash fixed) while this payment is on its way out of it
    const drawer = pay.method === 'CASH' && pay.cashier_session_id ? await trx.selectFrom('cashier_session').selectAll().where('id', '=', pay.cashier_session_id).forUpdate().executeTakeFirst() : null;
    await this.assertVoidable(trx, pay, userId);
    if (folio.status === 'VOID') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
    if (folio.status === 'CLOSED') {                                                       // the guest had settled: with this payment gone they owe it again, so the bill opens (as it does when a company or OTA settlement is taken back)
      await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null, version: sql`version + 1` as never }).where('id', '=', folio.id).execute();
      await this.audit.record(trx, { action: 'folio.reopen', resourceType: 'folio', resourceId: folio.id, propertyId, reasonCode: 'PAYMENT_VOID', note: reason });
    }
    const posting = await trx.selectFrom('folio_posting').selectAll().where('payment_id', '=', paymentId).where('posting_type', 'in', ['PAYMENT', 'DEPOSIT_RECEIVED']).executeTakeFirstOrThrow();
    await this.folios.post(trx, { folioId: pay.folio_id, propertyId, currency: folio.currency, type: 'REVERSAL', txnCode: posting.txn_code, amount: -BigInt(posting.amount_minor), businessDate: p.business_date, sourceType: 'REVERSAL',
      reversesId: posting.id, paymentId, sessionId: pay.cashier_session_id, description: `Void: ${posting.description ?? posting.txn_code}`, reasonCode: 'PAYMENT_VOID', note: reason, userId });
    await trx.updateTable('payment').set({ status: 'VOIDED', void_reason: reason, voided_at: new Date(this.clock.now()), voided_by: userId }).where('id', '=', paymentId).execute();
    if (drawer && drawer.status !== 'OPEN') await this.correctDrawer(trx, propertyId, drawer, pay, reason);
    if (folio.reservation_id) await this.syncGuarantee(trx, propertyId, folio.reservation_id);
    await this.audit.record(trx, { action: 'payment.void', resourceType: 'payment', resourceId: paymentId, propertyId, before: { amount: pay.amount_minor, method: pay.method }, reasonCode: 'PAYMENT_VOID', note: reason });
    await this.outbox.publish(trx, { aggregateType: 'payment', aggregateId: paymentId, eventType: 'PaymentVoided', propertyId, payload: { paymentId, folioId: pay.folio_id, amountMinor: pay.amount_minor, reason } });
    await this.closeSettledBill(trx, propertyId, pay.folio_id, userId);
    return { folioId: pay.folio_id, payment: this.folios.paymentView(await this.row(trx, propertyId, paymentId), folio.currency), balance: fmt((await this.folios.folioRow(trx, propertyId, pay.folio_id)).balance_minor, folio.currency) };
  }
  /**
   * Cash cancelled after its drawer was closed: what was counted stays, what should have been there goes down by the payment, so the difference moves with it.
   * A drawer a manager had already checked goes back to them, because its figures are no longer the ones they saw.
   */
  private async correctDrawer(trx: Trx, propertyId: string, s: { id: string; status: string; expected_minor: string | null; counted_minor: string | null; variance_minor: string | null }, pay: PaymentRow, reason: string) {
    // foreign cash (D6): the foreign currency's count loses what the guest handed over, and the change given back for it returns to the drawer's own currency
    const foreign = pay.tendered_currency ? { currency: pay.tendered_currency, tendered: BigInt(pay.tendered_minor!), change: BigInt(pay.change_minor ?? '0') } : null;
    if (foreign) {
      const c = await trx.selectFrom('cashier_session_count').selectAll().where('cashier_session_id', '=', s.id).where('currency', '=', foreign.currency).forUpdate().executeTakeFirst();
      if (c) { const e = BigInt(c.expected_minor) - foreign.tendered; await trx.updateTable('cashier_session_count').set({ expected_minor: e.toString(), variance_minor: (BigInt(c.counted_minor) - e).toString() }).where('cashier_session_id', '=', s.id).where('currency', '=', foreign.currency).execute(); }
    }
    const expected = BigInt(s.expected_minor ?? '0') - (foreign ? -foreign.change : BigInt(pay.amount_minor)); const variance = BigInt(s.counted_minor ?? '0') - expected;
    await trx.updateTable('cashier_session').set({ expected_minor: expected.toString(), variance_minor: variance.toString(), ...(s.status === 'REVIEWED' ? { status: 'CLOSED' as const, reviewed_by: null, reviewed_at: null } : {}) }).where('id', '=', s.id).execute();
    await this.audit.record(trx, { action: 'cashier.correct', resourceType: 'cashier_session', resourceId: s.id, propertyId, before: { expected: s.expected_minor, variance: s.variance_minor, status: s.status },
      after: { expected: expected.toString(), variance: variance.toString(), status: 'CLOSED', paymentId: pay.id, ...(foreign ? { foreign: { currency: foreign.currency, tendered: foreign.tendered.toString() } } : {}) }, reasonCode: 'PAYMENT_VOID', note: reason });
  }

  // ───────────── refund ─────────────
  /** What of a payment can still be refunded: its amount less the refunds made or waiting to be checked. */
  async refundableLeft(trx: Trx, originalId: string): Promise<bigint> {
    const orig = await trx.selectFrom('payment').select('amount_minor').where('id', '=', originalId).executeTakeFirstOrThrow();
    const taken = (await trx.selectFrom('payment').select('amount_minor').where('refund_of_payment_id', '=', originalId).where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']).execute()).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
    return BigInt(orig.amount_minor) - taken;
  }
  /**
   * Pays a refund that finance has approved (a refund request). The approval is the authority, so the payer's own refund limit does not apply:
   * cash comes out of the payer's open drawer; a bank or wallet refund is recorded by the finance person who sent it, with its reference, and is final
   * (entered in the name of whoever asked for it and checked by finance, so it needs no second check).
   * Once the money is back and nobody is still staying, the bill closes.
   */
  async payApprovedRefund(trx: Trx, propertyId: string, r: { payment_id: string; amount_minor: string; method: PaymentMethod; counterparty: string | null; reason: string; seq: number; requested_by: string }, userId: string, i: { reference?: string | null; paymentAccountId?: string | null }) {
    const p = await this.folios.property(trx, propertyId);
    const orig = await this.row(trx, propertyId, r.payment_id, true);
    if (orig.status !== 'CAPTURED' || orig.kind === 'REFUND') throw fail(409, 'NOT_REFUNDABLE', 'Only a captured payment or deposit can be refunded');
    const folio = await this.folios.folioRow(trx, propertyId, orig.folio_id, true);
    if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed. Reopen it to refund.');
    const amount = BigInt(r.amount_minor);
    await this.assertNotMoved(trx, orig.id);
    await this.assertRefundable(trx, orig.id, amount);
    await this.assertWithinCredit(trx, folio, amount, 'NONE');
    const cash = r.method === 'CASH';
    const session = await this.openSession(trx, propertyId, userId);
    if (cash && !session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session to pay cash out');
    if (!cash && !i.reference?.trim()) throw fail(422, 'REFERENCE_REQUIRED', 'Enter the reference of the transfer you sent');
    const accountId = await this.accounts.resolve(trx, propertyId, r.method, i.paymentAccountId ?? undefined, folio.currency);
    const now = new Date(this.clock.now());
    const pay = await trx.insertInto('payment').values({ receipt_no: await this.nextReceiptNo(trx, propertyId, p.code, p.business_date, 'RFD'), payment_account_id: accountId, tenant_id: currentTenant().tenantId, property_id: propertyId, folio_id: orig.folio_id,
      kind: 'REFUND', method: r.method, status: 'CAPTURED', amount_minor: amount.toString(), currency: folio.currency, reference: cash ? null : i.reference!.trim(), counterparty: r.counterparty, note: `${r.reason} (RFR-${String(r.seq).padStart(4, '0')})`,
      refund_of_payment_id: orig.id, cashier_session_id: cash ? session!.id : null, business_date: p.business_date,
      // cash: whoever hands it over enters it; a transfer: the desk asked for it, finance sent and checked it (two people, as for every transfer)
      ...(cash ? { created_by: userId } : { created_by: r.requested_by, verified_by: userId, verified_at: now }) } as never).returningAll().executeTakeFirstOrThrow();
    await this.capture(trx, propertyId, pay, folio.currency, userId);
    await this.audit.record(trx, { action: 'payment.refund', resourceType: 'payment', resourceId: pay.id, propertyId, before: { originalPayment: orig.id }, after: { amount: amount.toString(), method: r.method, status: 'CAPTURED', request: r.seq }, reasonCode: 'REFUND', note: r.reason });
    await this.closeIfSettled(trx, propertyId, orig.folio_id, userId);
    return pay;
  }
  /** The same after a payment is put right on a bill that was reopened. It stays open while a refund is still to be paid from it. */
  private async closeSettledBill(trx: Trx, propertyId: string, folioId: string, userId: string) {
    if ((await openRefundTotal(trx, folioId)) === 0n) await this.closeIfSettled(trx, propertyId, folioId, userId);
  }
  /** Closes a settled bill by hand: whoever may add to a bill, or may correct one (finance, after reopening it). */
  async closeBill(propertyId: string, folioId: string, userId: string) {
    const may = async (permission: string) => (await this.authz.check(userId, { permission, scope: { propertyId } })).effect === 'ALLOW';
    if (!(await may('folio.post')) && !(await may('folio.adjust'))) throw fail(403, 'PERMISSION_DENIED', 'You do not have permission to perform this action');
    return this.folios.close(propertyId, folioId, userId);
  }
  /** A guest's bill that is back to zero after everyone has left (a refund paid after check-out) closes, as it would have at check-out. */
  async closeIfSettled(trx: Trx, propertyId: string, folioId: string, userId: string) {
    const f = await this.folios.folioRow(trx, propertyId, folioId);
    if (f.status !== 'OPEN' || BigInt(f.balance_minor) !== 0n || !f.reservation_id) return false;
    const staying = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', f.reservation_id).where('status', 'in', ['CHECKED_IN', 'CONFIRMED', 'OPTION']).executeTakeFirst();
    if (staying) return false;
    const anyOut = await trx.selectFrom('reservation_room').select('id').where('reservation_id', '=', f.reservation_id).where('status', '=', 'CHECKED_OUT').executeTakeFirst();
    if (!anyOut) return false;
    await this.folios.closeIn(trx, propertyId, folioId, userId);
    return true;
  }
  /**
   * A refund gives back the guest's credit on the bill (what was paid beyond what was charged), and never more. The credit is less refunds sent and
   * still waiting to be checked, and less refunds already asked for and not yet paid or turned down: all of them when a new refund is made, only the
   * approved ones when a request is approved, and none when an approved request is paid (it was counted when it was asked for).
   * Without this the same credit could be given back twice: once on each payment of the bill, or once by a request and once directly.
   * The caller holds the bill's row lock, so two refunds cannot both count the same credit.
   */
  async assertWithinCredit(trx: Trx, folio: { id: string; balance_minor: string | number | bigint; currency: string }, amount: bigint, asked: 'ALL' | 'APPROVED' | 'NONE', exceptRequestId?: string) {
    const credit = -BigInt(folio.balance_minor);
    const waiting = (await trx.selectFrom('payment').select('amount_minor').where('folio_id', '=', folio.id).where('kind', '=', 'REFUND').where('status', '=', 'PENDING_VERIFICATION').execute())
      .reduce((a, x) => a + BigInt(x.amount_minor), 0n);
    let held = 0n; const requests: string[] = [];
    if (asked !== 'NONE') {
      let q = trx.selectFrom('refund_request').select(['seq', 'amount_minor']).where('folio_id', '=', folio.id).where('kind', '=', 'REFUND').where('status', 'in', asked === 'ALL' ? ['REQUESTED', 'APPROVED'] : ['APPROVED']);
      if (exceptRequestId) q = q.where('id', '<>', exceptRequestId);
      for (const r of await q.orderBy('seq').execute()) { held += BigInt(r.amount_minor); requests.push(`RFR-${String(r.seq).padStart(4, '0')}`); }
    }
    const left = credit - waiting - held;
    if (amount <= left) return;
    const room = left > 0n ? left : 0n;
    const also = requests.length ? ` (${requests.join(', ')} already ask${requests.length === 1 ? 's' : ''} for some of it)` : waiting > 0n ? ' (a refund sent is still waiting to be checked)' : '';
    throw fail(409, 'REFUND_EXCEEDS_CREDIT', room > 0n
      ? `Only ${fmt(room, folio.currency).amount} of the guest’s credit on this bill is left to refund${also}.`
      : `Nothing on this bill is left to refund: the guest’s credit is already refunded or asked for${also}.`, { creditLeft: fmt(room, folio.currency), requests });
  }
  /** A payment whose money went to another branch with the booking is the guest's credit there now: it is neither cancelled nor refunded here, or the guest would have it twice. */
  async assertNotMoved(trx: Trx, paymentId: string) {
    const to = await movedTo(trx, paymentId);
    if (to) throw fail(409, 'MOVED_TO_BRANCH', `This money went to ${to} with the booking and is the guest’s credit on the booking there, so it cannot be cancelled or refunded here.`, { branch: to });
  }
  private async assertRefundable(trx: Trx, originalId: string, amount: bigint, excludingId?: string) {
    const orig = await trx.selectFrom('payment').selectAll().where('id', '=', originalId).executeTakeFirstOrThrow();
    let q = trx.selectFrom('payment').select('amount_minor').where('refund_of_payment_id', '=', originalId).where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']);
    if (excludingId) q = q.where('id', '<>', excludingId);
    const taken = (await q.execute()).reduce((a, x) => a + BigInt(x.amount_minor), 0n);
    const left = BigInt(orig.amount_minor) - taken;
    if (amount > left) throw fail(422, 'REFUND_TOO_LARGE', `Only ${fmt(left, orig.currency).amount} of this payment can still be refunded`, { refundable: fmt(left, orig.currency) });
  }
  async refund(propertyId: string, paymentId: string, userId: string, key: string, i: z.infer<typeof S.RefundPayment>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/payments/${paymentId}/refund`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.refundIn(trx, propertyId, paymentId, userId, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  private async refundIn(trx: Trx, propertyId: string, paymentId: string, userId: string, i: z.infer<typeof S.RefundPayment>) {
    const p = await this.folios.property(trx, propertyId);
    const orig = await this.row(trx, propertyId, paymentId, true);
    if (orig.status !== 'CAPTURED' || orig.kind === 'REFUND') throw fail(409, 'NOT_REFUNDABLE', 'Only a captured payment or deposit can be refunded');
    const folio = await this.folios.folioRow(trx, propertyId, orig.folio_id, true);
    if (folio.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed. Reopen it to refund.');
    const amount = Money.parse(i.amount, folio.currency).minor;
    if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    await this.limit(userId, 'payment.refund', propertyId, amount);
    await this.assertNotMoved(trx, paymentId);
    await this.assertRefundable(trx, paymentId, amount);
    await this.assertWithinCredit(trx, folio, amount, 'ALL');
    const method = (i.method ?? orig.method) as PaymentMethod;
    const session = await this.openSession(trx, propertyId, userId);
    if (method === 'CASH' && !session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session to pay cash out');
    if (method !== 'CASH' && !i.counterparty) throw fail(422, 'COUNTERPARTY_REQUIRED', 'Enter the beneficiary (bank account / wallet) the refund goes to');
    const status = method === 'CASH' ? 'CAPTURED' : 'PENDING_VERIFICATION';
    const accountId = await this.accounts.resolve(trx, propertyId, method, i.paymentAccountId, folio.currency);
    const pay = await trx.insertInto('payment').values({ receipt_no: await this.nextReceiptNo(trx, propertyId, (await this.folios.property(trx, propertyId)).code, p.business_date, 'RFD'), payment_account_id: accountId, tenant_id: currentTenant().tenantId, property_id: propertyId, folio_id: orig.folio_id, kind: 'REFUND', method, status, amount_minor: amount.toString(),
      currency: folio.currency, reference: i.reference ?? null, counterparty: i.counterparty ?? null, note: i.reason, refund_of_payment_id: paymentId, cashier_session_id: session?.id ?? null,
      business_date: p.business_date, created_by: userId } as never).returningAll().executeTakeFirstOrThrow();
    if (status === 'CAPTURED') await this.capture(trx, propertyId, pay, folio.currency, userId);
    else await this.outbox.publish(trx, { aggregateType: 'payment', aggregateId: pay.id, eventType: 'PaymentPendingVerification', propertyId, payload: { paymentId: pay.id, folioId: orig.folio_id, amountMinor: amount.toString(), method, refund: true } });
    await this.audit.record(trx, { action: 'payment.refund', resourceType: 'payment', resourceId: pay.id, propertyId, before: { originalPayment: paymentId }, after: { amount: amount.toString(), method, status }, reasonCode: 'REFUND', note: i.reason });
    return { payment: this.folios.paymentView(pay, folio.currency), balance: fmt((await this.folios.folioRow(trx, propertyId, orig.folio_id)).balance_minor, folio.currency), folioId: orig.folio_id };
  }
}
