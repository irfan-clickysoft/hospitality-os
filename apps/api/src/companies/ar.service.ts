import { PmsPostingService } from '../finance/pms-posting.js';
import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { PaymentAccountsService } from '../payment-accounts/payment-accounts.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { CLEARING_DAYS, chequeView, expectedBy, hotelsToday, isInstrument, sameBank } from './cheques.js';
import { businessCurrency, CompaniesService, fail, fmt, type Trx } from './companies.service.js';
import type * as S from './schemas.js';

const BUCKETS = ['current', 'd1_30', 'd31_60', 'd61_90', 'd90plus'] as const;

@Injectable()
export class ArService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PmsPostingService) private readonly pms: PmsPostingService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(PaymentAccountsService) private readonly accounts: PaymentAccountsService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async requirePermission(userId: string, permission: string, propertyId: string) {
    if ((await this.authz.check(userId, { permission, scope: { propertyId } })).effect !== 'ALLOW') throw new ForbiddenException({ code: 'PERMISSION_DENIED', message: `This action needs the "${permission}" permission` });
  }

  // ───────────── billing a stay to a company ─────────────
  /** Moves part or all of a guest's balance onto a company's account. Needs an Idempotency-Key. */
  async bill(propertyId: string, reservationId: string, userId: string, key: string, i: z.infer<typeof S.BillToCompany>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/reservations/${reservationId}/bill-to-company`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.billIn(trx, propertyId, reservationId, userId, i) }));
      return { ...r.body, replayed: r.replayed };
    });
  }
  private async billIn(trx: Trx, propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.BillToCompany>) {
    const res = await trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['r.id', 'r.company_id', 'r.confirmation_no', 'g.full_name']).where('r.id', '=', reservationId).where('r.property_id', '=', propertyId).executeTakeFirst();
    if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
    if (i.folioId) {
      const w = await trx.selectFrom('folio').select(['id', 'company_id']).where('id', '=', i.folioId).where('reservation_id', '=', reservationId).where('folio_type', '=', 'WINDOW').where('status', '<>', 'VOID').executeTakeFirst();
      if (!w) throw fail(422, 'WINDOW_UNKNOWN', 'That is not one of this stay\'s windows');
      return this.billFolioIn(trx, { propertyId, folioId: w.id, reservationId, defaultCompanyId: w.company_id ?? res.company_id, confirmationNo: res.confirmation_no, guestName: res.full_name, userId, i });
    }
    const folio = await this.folios.ensureGuestFolio(trx, propertyId, reservationId);
    return this.billFolioIn(trx, { propertyId, folioId: folio.id, reservationId, defaultCompanyId: res.company_id, confirmationNo: res.confirmation_no, guestName: res.full_name, userId, i });
  }
  /** Bills a conference-room hire's own bill to a company on credit. */
  async billHire(propertyId: string, bookingId: string, userId: string, key: string, i: z.infer<typeof S.BillToCompany>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/spaces/bookings/${bookingId}/bill-to-company`, i);
    return this.tdb.tx(async (trx) => {
      const r = await this.idem.run(trx, key, hash, async () => {
        const h = await trx.selectFrom('space_booking').select(['number', 'host_name', 'folio_id', 'company_id', 'bill_to', 'status']).where('id', '=', bookingId).where('property_id', '=', propertyId).executeTakeFirst();
        if (!h) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
        if (h.bill_to === 'EVENT') throw fail(422, 'EVENT_FUNCTION', 'This hire is one of an event’s functions: its charge is on the event’s bill.');
        if (h.bill_to !== 'SEPARATE' || !h.folio_id) throw fail(422, 'NOT_A_SEPARATE_BILL', 'This hire is on a guest’s stay. Bill the stay to the company instead.');
        if (h.status !== 'COMPLETED') throw fail(409, 'HIRE_NOT_DONE', 'Mark the hire done first, so there is something on its bill.');
        return { statusCode: 201, body: await this.billFolioIn(trx, { propertyId, folioId: h.folio_id, reservationId: null, defaultCompanyId: h.company_id, confirmationNo: h.number, guestName: h.host_name, userId, i }) };
      });
      return { ...r.body, replayed: r.replayed };
    });
  }
  private async billFolioIn(trx: Trx, a: { propertyId: string; folioId: string; reservationId: string | null; defaultCompanyId: string | null; confirmationNo: string; guestName: string; userId: string; i: z.infer<typeof S.BillToCompany> }) {
    const { propertyId, reservationId, userId, i } = a;
    const p = await this.folios.property(trx, propertyId);
    const res = { company_id: a.defaultCompanyId, confirmation_no: a.confirmationNo, full_name: a.guestName };
    const companyId = i.companyId ?? res.company_id;
    // the desk bills the company that the booking already has; choosing one, and seeing how it stands with us, is for the people who may see companies
    const sees = await this.authz.holdsAnywhere(userId, 'company.view');
    if (!sees && companyId !== res.company_id) throw fail(403, 'PERMISSION_DENIED', 'Only the company on the booking can be billed here');
    if (!companyId) throw fail(422, 'COMPANY_REQUIRED', 'Choose the company to bill');
    const company = await this.companies.row(trx, companyId, true);                                // serialises credit checks for this company
    if (company.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'That company is archived');
    const f = await this.folios.folioRow(trx, propertyId, a.folioId, true);
    if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
    if (f.currency !== company.currency) throw fail(422, 'CURRENCY_MISMATCH', `The bill is in ${f.currency}; this company is billed in ${company.currency}`);
    const balance = BigInt(f.balance_minor);
    if (balance <= 0n) throw fail(422, 'NOTHING_TO_BILL', 'There is nothing owing on this bill');
    const amount = i.amount ? Money.parse(i.amount, f.currency).minor : balance;
    if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    if (amount > balance) throw fail(422, 'AMOUNT_TOO_LARGE', 'That is more than the bill', { balance: fmt(balance, f.currency) });

    const st = (await this.companies.standing(trx, [companyId])).get(companyId)!;
    const limit = BigInt(company.credit_limit_minor);
    const onHold = company.status === 'ON_HOLD';
    const over = st.owed + amount > limit;
    if (onHold || over) {
      const detail = { companyId, overridable: true, ...(sees ? { limit: fmt(limit, f.currency), owed: fmt(st.owed, f.currency), requested: fmt(amount, f.currency) } : {}) };
      if (!i.override) throw onHold
        ? fail(403, 'COMPANY_ON_HOLD', `${company.name} is on hold${sees && company.hold_reason ? `: ${company.hold_reason}` : ''}. A manager must approve billing it.`, detail)
        : fail(403, 'CREDIT_LIMIT_EXCEEDED', limit === 0n ? `${company.name} has no credit. A manager must approve billing it.` : `This would take ${company.name} over its credit limit. A manager must approve.`, detail);
      await this.requirePermission(userId, 'ar.override_credit', propertyId);
      this.companies.requireFreshMfa();
    }
    const postingId = await this.folios.post(trx, { folioId: f.id, propertyId, currency: f.currency, type: 'PAYMENT', txnCode: 'AR_TRANSFER', amount: -amount, businessDate: p.business_date, sourceType: 'AR',
      description: `Billed to ${company.name}`, note: i.note ?? undefined, userId });
    const item = await trx.insertInto('ar_item').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, company_id: companyId, folio_id: f.id, reservation_id: reservationId, posting_id: postingId, amount_minor: amount.toString(),
      currency: f.currency, item_date: p.business_date, due_date: sql`${p.business_date}::date + ${company.terms_days}::int` as never, confirmation_no: res.confirmation_no, guest_name: res.full_name, note: i.note ?? null,
      override_reason: (onHold || over) ? i.override!.reason : null, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
    await this.applyCredit(trx, companyId);
    await this.audit.record(trx, { action: 'ar.bill', resourceType: 'ar_item', resourceId: item.id, propertyId, after: { companyId, amount: amount.toString(), folioId: f.id, reservationId, overridden: onHold || over }, ...(i.override ? { reasonCode: 'CREDIT_OVERRIDE', note: i.override.reason } : {}) });
    await this.outbox.publish(trx, { aggregateType: 'ar_item', aggregateId: item.id, eventType: 'BilledToCompany', propertyId, businessDate: p.business_date, payload: { itemId: item.id, companyId, reservationId, folioId: f.id, amountMinor: amount.toString(), currency: f.currency } });
    return { item: (await this.itemsIn(trx, { itemId: item.id }))[0], balance: fmt((await this.folios.folioRow(trx, propertyId, f.id)).balance_minor, f.currency) };
  }

  /** Cancels a billing that was wrong: the amount goes back on the guest's bill. Only while nothing has been paid against it. */
  async voidItem(propertyId: string, itemId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      const it = await trx.selectFrom('ar_item').selectAll().where('id', '=', itemId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!it) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Receivable not found' });
      await this.companies.row(trx, it.company_id, true);
      if (await trx.selectFrom('ar_item_void').select('item_id').where('item_id', '=', itemId).executeTakeFirst()) throw fail(409, 'ALREADY_VOID', 'This billing was already cancelled');
      if (await trx.selectFrom('ar_allocation').select('id').where('item_id', '=', itemId).executeTakeFirst()) throw fail(409, 'ITEM_HAS_PAYMENTS', 'Money has already been applied to this billing');
      if (await trx.selectFrom('ar_adjustment').select('id').where('item_id', '=', itemId).where('status', 'in', ['PENDING', 'APPLIED']).executeTakeFirst()) throw fail(409, 'ITEM_HAS_ADJUSTMENTS', 'This billing has a write-off or credit note');
      const p = await this.folios.property(trx, propertyId);
      const f = await this.folios.folioRow(trx, propertyId, it.folio_id, true);
      if (f.status === 'CLOSED') await trx.updateTable('folio').set({ status: 'OPEN', closed_at: null }).where('id', '=', f.id).execute();
      else if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio cannot take the amount back');
      await this.folios.post(trx, { folioId: f.id, propertyId, currency: f.currency, type: 'REVERSAL', txnCode: 'AR_TRANSFER', amount: BigInt(it.amount_minor), businessDate: p.business_date, sourceType: 'REVERSAL',
        reversesId: it.posting_id, description: 'Reversal: billed to company', reasonCode: 'AR_VOID', note: reason, userId });
      await trx.insertInto('ar_item_void').values({ tenant_id: currentTenant().tenantId, item_id: itemId, reason, void_date: p.business_date, voided_by: userId } as never).execute();
      await this.audit.record(trx, { action: 'ar.void', resourceType: 'ar_item', resourceId: itemId, propertyId, before: { companyId: it.company_id, amount: it.amount_minor }, reasonCode: 'AR_VOID', note: reason });
      await this.outbox.publish(trx, { aggregateType: 'ar_item', aggregateId: itemId, eventType: 'CompanyBillingCancelled', propertyId, payload: { itemId, companyId: it.company_id, amountMinor: it.amount_minor, reason } });
      return (await this.itemsIn(trx, { itemId }))[0];
    });
  }

  // ───────────── receipts ─────────────
  private today(trx: Trx) { return hotelsToday(trx, this.clock.now()); }
  /** A day a cheque was paid in or cleared: today at the latest, on the clock of whichever hotel is furthest on (a branch may also already be on the next business day). */
  private async notFuture(trx: Trx, ...days: Array<string | null | undefined>) {
    const real = await this.today(trx); const bd = await this.asOfDefault(trx);
    if (days.some((d) => d && d > (bd > real ? bd : real))) throw fail(400, 'DATE_IN_FUTURE', 'The date cannot be in the future');
  }
  private receiptView(r: Selectable<DB['ar_receipt']>, today: string, allocated = 0n) {
    const total = BigInt(r.amount_minor) + BigInt(r.withheld_minor);
    return { id: r.id, companyId: r.company_id, method: r.method, amount: fmt(r.amount_minor, r.currency), withheld: fmt(r.withheld_minor, r.currency), withholdingRef: r.withholding_ref, total: fmt(total, r.currency), reference: r.reference, counterparty: r.counterparty,
      receivedOn: r.received_on, status: r.status, note: r.note, createdBy: r.created_by, depositedBy: r.deposited_by, verifiedBy: r.verified_by, decisionNote: r.decision_note, applied: fmt(allocated, r.currency), onAccount: fmt(r.status === 'CAPTURED' ? total - allocated : 0n, r.currency),
      accountId: r.payment_account_id, cheque: chequeView(r, today) };
  }
  /** Where a cheque was paid in and by when its money should be there. The day written on a cheque comes first: a bank does not take it earlier. */
  private async depositOf(trx: Trx, r: { method: 'CHEQUE' | 'PAY_ORDER'; receivedOn: string; chequeDate: string | null; drawnOn: string | null; currency: string }, i: { depositedOn: string; paymentAccountId?: string | null; expectedOn?: string | null }) {
    await this.notFuture(trx, i.depositedOn);
    if (i.depositedOn < r.receivedOn) throw fail(422, 'CHEQUE_BEFORE_RECEIVED', `It was received on ${r.receivedOn}, so it cannot have been paid in before that`);
    if (r.chequeDate && i.depositedOn < r.chequeDate) throw fail(422, 'CHEQUE_POST_DATED', `This cheque is dated ${r.chequeDate}: the bank takes it from that day on`);
    if (i.expectedOn && i.expectedOn < i.depositedOn) throw fail(422, 'CHEQUE_EXPECTED_EARLY', 'The money cannot be expected before the cheque was paid in');
    const accountId = await this.accounts.resolve(trx, null, r.method, i.paymentAccountId, r.currency);
    return { payment_account_id: accountId, deposited_on: i.depositedOn, expected_on: i.expectedOn ?? (await this.clearsBy(trx, i.depositedOn, r.drawnOn, accountId)).expectedOn };
  }
  private async clearsBy(trx: Trx, depositedOn: string, drawnOn: string | null, accountId: string | null) {
    const ours = accountId ? (await trx.selectFrom('payment_account').select('bank_name').where('id', '=', accountId).executeTakeFirst())?.bank_name ?? null : null;
    const same = sameBank(drawnOn, ours);
    return { expectedOn: expectedBy(depositedOn, same), sameBank: same, workingDays: same ? CLEARING_DAYS.sameBank : CLEARING_DAYS.otherBank };
  }
  async clearingDate(q: z.infer<typeof S.ClearingQuery>) { return this.tdb.tx((trx) => this.clearsBy(trx, q.depositedOn, q.drawnOn ?? null, q.accountId ?? null)); }

  async recordReceipt(companyId: string, userId: string, i: z.infer<typeof S.RecordReceipt>) {
    return this.tdb.tx(async (trx) => {
      const c = await this.companies.row(trx, companyId, true);
      if (c.status === 'ARCHIVED') throw fail(409, 'COMPANY_ARCHIVED', 'That company is archived');
      const amount = Money.parse(i.amount, c.currency).minor; const withheld = Money.parse(i.withheld, c.currency).minor;
      if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (withheld > 0n && !i.withholdingRef) throw fail(422, 'WITHHOLDING_REF_REQUIRED', 'Enter the certificate or challan number for the tax withheld');
      // a cheque still in the hotel's hands is in no account yet; any other money is in one already
      const paper = i.method === 'CHEQUE' || i.method === 'PAY_ORDER' ? { drawn_on: i.drawnOn || null, cheque_date: i.chequeDate ?? null,
        ...(i.depositedOn ? { ...await this.depositOf(trx, { method: i.method, receivedOn: i.receivedOn, chequeDate: i.chequeDate ?? null, drawnOn: i.drawnOn || null, currency: c.currency }, { ...i, depositedOn: i.depositedOn }), deposited_by: userId } : {}) }
        : { payment_account_id: await this.accounts.resolve(trx, null, i.method, i.paymentAccountId, c.currency) };
      // a cheque and a pay order are both a paper with a number: the same number for the same company is the same paper, whichever it was entered as
      if (isInstrument(i.method)) {
        const ref = i.reference.trim().toLowerCase();
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`ar-paper:${companyId}:${ref}`}))`.execute(trx);
        const same = await trx.selectFrom('ar_receipt').select('method').where('company_id', '=', companyId).where('method', 'in', ['CHEQUE', 'PAY_ORDER']).where('status', '<>', 'REJECTED')
          .where(sql<string>`lower(btrim(reference))`, '=', ref).executeTakeFirst();
        if (same) throw fail(409, 'DUPLICATE_REFERENCE', same.method === i.method ? 'This reference was already recorded for the company' : `This number was already recorded for the company as a ${same.method === 'CHEQUE' ? 'cheque' : 'pay order'}`);
      }
      let r;
      try {
        r = await trx.insertInto('ar_receipt').values({ payment_account_id: null, ...paper, tenant_id: currentTenant().tenantId, company_id: companyId, method: i.method, amount_minor: amount.toString(), withheld_minor: withheld.toString(), withholding_ref: i.withholdingRef || null,
          currency: c.currency, reference: i.reference, counterparty: i.counterparty || null, received_on: i.receivedOn, apply_to: sql`${i.applyTo}::uuid[]` as never, note: i.note || null, created_by: userId } as never).returningAll().executeTakeFirstOrThrow();
      } catch (e) { if ((e as { code?: string }).code === '23505') throw fail(409, 'DUPLICATE_REFERENCE', 'This reference was already recorded for the company'); throw e; }
      await this.audit.record(trx, { action: 'ar.receipt_record', resourceType: 'ar_receipt', resourceId: r.id, after: { companyId, method: i.method, amount: amount.toString(), withheld: withheld.toString(), reference: i.reference, ...(r.drawn_on ? { drawnOn: r.drawn_on } : {}), ...(r.deposited_on ? { depositedOn: r.deposited_on, account: r.payment_account_id, expectedOn: r.expected_on } : {}) } });
      await this.outbox.publish(trx, { aggregateType: 'ar_receipt', aggregateId: r.id, eventType: 'CompanyReceiptPendingVerification', payload: { receiptId: r.id, companyId, amountMinor: amount.toString() } });
      return this.receiptView(r, await this.today(trx));
    });
  }
  /** The payment, locked, while it still waits for its money. */
  private async waiting(trx: Trx, receiptId: string) {
    const found = await trx.selectFrom('ar_receipt').select(['company_id']).where('id', '=', receiptId).executeTakeFirst();
    if (!found) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Receipt not found' });
    await this.companies.row(trx, found.company_id, true);
    const r = await trx.selectFrom('ar_receipt').selectAll().where('id', '=', receiptId).forUpdate().executeTakeFirstOrThrow();
    if (r.status !== 'PENDING_VERIFICATION') throw fail(409, 'NOT_PENDING', 'This receipt is not waiting for verification');
    return r;
  }
  /** A cheque or pay order was paid into the bank. Its money still counts nowhere: it has to clear first. */
  async depositReceipt(receiptId: string, userId: string, i: z.infer<typeof S.DepositReceipt>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.waiting(trx, receiptId);
      if (r.method !== 'CHEQUE' && r.method !== 'PAY_ORDER') throw fail(409, 'NOT_A_CHEQUE', 'Only a cheque or a pay order is paid in at the bank');
      const set = await this.depositOf(trx, { method: r.method, receivedOn: r.received_on, chequeDate: r.cheque_date, drawnOn: r.drawn_on, currency: r.currency }, i);
      const u = await trx.updateTable('ar_receipt').set({ ...set, deposited_by: userId }).where('id', '=', receiptId).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'ar.receipt_deposit', resourceType: 'ar_receipt', resourceId: receiptId, ...(r.deposited_on ? { before: { depositedOn: r.deposited_on, account: r.payment_account_id, expectedOn: r.expected_on } } : {}), after: { companyId: r.company_id, depositedOn: u.deposited_on, account: u.payment_account_id, expectedOn: u.expected_on } });
      return this.receiptView(u, await this.today(trx));
    });
  }
  /** Someone other than the person who recorded it says what the bank statement shows: the money is there (a cheque: it cleared, on this day), or it is not (a cheque: it came back unpaid). */
  async verifyReceipt(receiptId: string, userId: string, i: z.infer<typeof S.VerifyReceipt>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.waiting(trx, receiptId); const paper = isInstrument(r.method);
      if (r.created_by === userId) throw fail(403, 'SELF_VERIFICATION', 'A different person must verify this entry');
      if (!i.approve && !i.note) throw fail(422, 'NOTE_REQUIRED', 'Say why the receipt is rejected');
      const returned = !i.approve && !!i.returned;
      // whoever paid it in chose the account: someone else says what the bank did with it
      if (paper && r.deposited_by === userId) throw fail(403, 'PAID_IN_BY_YOU', 'You marked this as paid in, so someone else must say what the bank did with it');
      if (paper && (i.approve || returned) && !r.deposited_on) throw fail(409, 'CHEQUE_NOT_DEPOSITED', 'Say first when and into which account it was paid in');
      if (returned && !paper) throw fail(409, 'NOT_A_CHEQUE', 'Only a cheque or a pay order can come back unpaid');
      if (paper && (i.approve || returned)) {
        if (!i.accountId) throw fail(422, 'ACCOUNT_REQUIRED', 'Say which account you checked it against');
        if (i.accountId !== r.payment_account_id) throw fail(409, 'CHEQUE_CHANGED', 'It was changed since you looked: it is now in another account. Check it again.', { accountId: r.payment_account_id });
      }
      if (paper && i.approve) {
        if (!i.clearedOn) throw fail(422, 'CLEARED_ON_REQUIRED', 'Enter the day the money arrived, from the bank statement');
        if (i.clearedOn < r.deposited_on!) throw fail(422, 'CLEARED_BEFORE_DEPOSIT', `It was paid in on ${r.deposited_on}, so the money cannot have arrived before that`);
        await this.notFuture(trx, i.clearedOn);
      }
      const clearedOn = paper && i.approve ? i.clearedOn! : null;
      const u = await trx.updateTable('ar_receipt').set({ status: i.approve ? 'CAPTURED' : 'REJECTED', cleared_on: clearedOn, returned, verified_by: userId, verified_at: new Date(), decision_note: i.note || null } as never).where('id', '=', receiptId).returningAll().executeTakeFirstOrThrow();
      if (i.approve) { await this.applyCredit(trx, r.company_id); await this.pms.onCompanyReceipt(trx, receiptId); }
      await this.audit.record(trx, { action: i.approve ? 'ar.receipt_verify' : returned ? 'ar.receipt_returned' : 'ar.receipt_reject', resourceType: 'ar_receipt', resourceId: receiptId, after: { companyId: r.company_id, amount: r.amount_minor, withheld: r.withheld_minor, ...(clearedOn ? { clearedOn } : {}) }, note: i.note ?? undefined });
      if (i.approve) await this.outbox.publish(trx, { aggregateType: 'ar_receipt', aggregateId: receiptId, eventType: 'CompanyReceiptCaptured', payload: { receiptId, companyId: r.company_id, amountMinor: r.amount_minor, withheldMinor: r.withheld_minor, currency: r.currency } });
      const al = await sql<{ s: string }>`SELECT coalesce(sum(applied_minor),0)::text AS s FROM ar_allocation WHERE tenant_id = ${currentTenant().tenantId} AND receipt_id = ${receiptId}`.execute(trx);
      return this.receiptView(u, await this.today(trx), BigInt(al.rows[0]!.s));
    });
  }
  async receipts(q: { companyId?: string; status?: string }) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('ar_receipt as r').innerJoin('company as c', 'c.id', 'r.company_id').leftJoin('payment_account as a', 'a.id', 'r.payment_account_id').leftJoin('staff_user as m', 'm.id', 'r.created_by').leftJoin('staff_user as v', 'v.id', 'r.verified_by')
        .selectAll('r').select(['c.name as company_name', 'a.name as account_name', 'm.full_name as entered_by', 'v.full_name as decided_by',
          sql<string>`coalesce((SELECT sum(x.applied_minor) FROM ar_allocation x WHERE x.tenant_id = r.tenant_id AND x.receipt_id = r.id), 0)::text`.as('applied'),
          sql<number>`(SELECT count(*) FROM finance_attachment f WHERE f.tenant_id = r.tenant_id AND f.owner_type = 'AR_RECEIPT' AND f.owner_id = r.id AND f.removed_at IS NULL)::int`.as('files')])
        .$if(!!q.companyId, (b) => b.where('r.company_id', '=', q.companyId!)).$if(!!q.status, (b) => b.where('r.status', '=', q.status as never)).orderBy('r.created_at', 'desc').limit(200).execute();
      const today = await this.today(trx);
      return { items: rows.map((r) => ({ ...this.receiptView(r, today, BigInt(r.applied)), companyName: r.company_name, account: r.account_name, enteredBy: r.entered_by, decidedBy: r.decided_by, files: r.files })) };
    });
  }

  /** Puts money that has been verified against what is owed: the receipt's chosen items first, then the oldest due. Runs again whenever something is billed, so credit on account is used. */
  private async applyCredit(trx: Trx, companyId: string) {
    const t = currentTenant().tenantId;
    const receipts = (await sql<{ id: string; apply_to: string[]; remaining: string }>`
      SELECT r.id, r.apply_to, (r.amount_minor + r.withheld_minor - coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a WHERE a.tenant_id = r.tenant_id AND a.receipt_id = r.id),0))::text AS remaining
      FROM ar_receipt r WHERE r.tenant_id = ${t} AND r.company_id = ${companyId} AND r.status = 'CAPTURED' ORDER BY r.verified_at, r.created_at, r.id`.execute(trx)).rows.filter((r) => BigInt(r.remaining) > 0n);
    if (!receipts.length) return;
    const items = (await sql<{ id: string; open: string }>`
      SELECT i.id, (i.amount_minor - coalesce((SELECT sum(j.amount_minor) FROM ar_item_adjust j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id), 0) - coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a WHERE a.tenant_id = i.tenant_id AND a.item_id = i.id),0))::text AS open
      FROM ar_item i WHERE i.tenant_id = ${t} AND i.company_id = ${companyId} AND NOT EXISTS (SELECT 1 FROM ar_item_void v WHERE v.tenant_id = i.tenant_id AND v.item_id = i.id) ORDER BY i.due_date, i.created_at, i.id`.execute(trx)).rows
      .map((x) => ({ id: x.id, open: BigInt(x.open) })).filter((x) => x.open > 0n);
    for (const r of receipts) {
      let left = BigInt(r.remaining);
      const order = [...items.filter((x) => r.apply_to.includes(x.id)).sort((a, b) => r.apply_to.indexOf(a.id) - r.apply_to.indexOf(b.id)), ...items.filter((x) => !r.apply_to.includes(x.id))];
      for (const it of order) {
        if (left === 0n) break;
        if (it.open === 0n) continue;
        const use = left < it.open ? left : it.open;
        await trx.insertInto('ar_allocation').values({ tenant_id: t, receipt_id: r.id, item_id: it.id, applied_minor: use.toString() } as never).execute();
        it.open -= use; left -= use;
      }
    }
  }

  // ───────────── reading ─────────────
  private async itemsIn(trx: Trx, q: { companyId?: string; reservationId?: string; itemId?: string; openOnly?: boolean }) {
    const t = currentTenant().tenantId;
    const rows = await sql<{ id: string; company_id: string; company_name: string; property_id: string; reservation_id: string | null; confirmation_no: string | null; guest_name: string | null; amount: string; applied: string; adjusted: string; currency: string; item_date: string; due_date: string; bd: string; note: string | null; override_reason: string | null; voided: boolean; void_reason: string | null; invoices: string[] | null }>`
      SELECT i.id, i.company_id, c.name AS company_name, i.property_id, i.reservation_id, i.confirmation_no, i.guest_name, i.amount_minor::text AS amount, coalesce((SELECT sum(j.amount_minor) FROM ar_item_adjust j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id), 0)::text AS adjusted, i.currency, i.item_date::text, i.due_date::text, p.business_date::text AS bd, i.note, i.override_reason,
        coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a WHERE a.tenant_id = i.tenant_id AND a.item_id = i.id),0)::text AS applied,
        (v.item_id IS NOT NULL) AS voided, v.reason AS void_reason,
        (SELECT array_agg(n.number ORDER BY n.number) FROM invoice n WHERE n.tenant_id = i.tenant_id AND n.folio_id = i.folio_id AND n.doc_type = 'TAX_INVOICE') AS invoices
      FROM ar_item i JOIN company c ON c.tenant_id = i.tenant_id AND c.id = i.company_id JOIN property p ON p.tenant_id = i.tenant_id AND p.id = i.property_id LEFT JOIN ar_item_void v ON v.tenant_id = i.tenant_id AND v.item_id = i.id
      WHERE i.tenant_id = ${t} ${q.companyId ? sql`AND i.company_id = ${q.companyId}` : sql``} ${q.reservationId ? sql`AND i.reservation_id = ${q.reservationId}` : sql``} ${q.itemId ? sql`AND i.id = ${q.itemId}` : sql``}
      ORDER BY i.due_date, i.created_at LIMIT 500`.execute(trx);
    return rows.rows.map((r) => {
      const open = r.voided ? 0n : BigInt(r.amount) - BigInt(r.applied) - BigInt(r.adjusted);
      return { id: r.id, companyId: r.company_id, companyName: r.company_name, propertyId: r.property_id, reservationId: r.reservation_id, confirmationNo: r.confirmation_no, guest: r.guest_name, amount: fmt(r.amount, r.currency), applied: fmt(r.applied, r.currency), adjusted: fmt(r.adjusted, r.currency),
        open: fmt(open, r.currency), billedOn: r.item_date, dueOn: r.due_date, overdue: open > 0n && r.due_date < r.bd, status: r.voided ? 'CANCELLED' : open === 0n ? (BigInt(r.adjusted) > 0n ? 'SETTLED' : 'PAID') : BigInt(r.applied) > 0n ? 'PART_PAID' : 'OPEN',
        note: r.note, overrideReason: r.override_reason, voidReason: r.void_reason, invoices: r.invoices ?? [] };
    }).filter((x) => !q.openOnly || x.status === 'OPEN' || x.status === 'PART_PAID');
  }
  /** What was billed to a company for a stay, and the company the booking is for. */
  async forReservation(reservationId: string) {
    return this.tdb.tx(async (trx) => ({
      items: await this.itemsIn(trx, { reservationId }),
      company: (await trx.selectFrom('reservation as r').innerJoin('company as c', 'c.id', 'r.company_id').select(['c.id', 'c.name']).where('r.id', '=', reservationId).executeTakeFirst()) ?? null,
    }));
  }
  async items(q: { companyId?: string; reservationId?: string; openOnly?: boolean }) { return this.tdb.tx(async (trx) => ({ items: await this.itemsIn(trx, q) })); }

  private async asOfDefault(trx: Trx): Promise<string> {
    const r = await sql<{ d: string | null }>`SELECT max(business_date)::text AS d FROM property WHERE tenant_id = ${currentTenant().tenantId}`.execute(trx);
    return r.rows[0]?.d ?? new Date().toISOString().slice(0, 10);
  }
  private async agingIn(trx: Trx, asOf: string, companyId?: string) {
    const t = currentTenant().tenantId;
    const rows = await sql<{ company_id: string; name: string; currency: string; b0: string; b1: string; b2: string; b3: string; b4: string; on_account: string }>`
      WITH open AS (
        SELECT i.company_id, i.due_date, i.amount_minor - coalesce((SELECT sum(j.amount_minor) FROM ar_item_adjust j WHERE j.tenant_id = i.tenant_id AND j.item_id = i.id), 0) - coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a WHERE a.tenant_id = i.tenant_id AND a.item_id = i.id),0) AS o
        FROM ar_item i WHERE i.tenant_id = ${t} AND NOT EXISTS (SELECT 1 FROM ar_item_void v WHERE v.tenant_id = i.tenant_id AND v.item_id = i.id) ${companyId ? sql`AND i.company_id = ${companyId}` : sql``})
      SELECT c.id AS company_id, c.name, c.currency,
        coalesce(sum(o) FILTER (WHERE due_date >= ${asOf}::date),0)::text AS b0,
        coalesce(sum(o) FILTER (WHERE ${asOf}::date - due_date BETWEEN 1 AND 30),0)::text AS b1,
        coalesce(sum(o) FILTER (WHERE ${asOf}::date - due_date BETWEEN 31 AND 60),0)::text AS b2,
        coalesce(sum(o) FILTER (WHERE ${asOf}::date - due_date BETWEEN 61 AND 90),0)::text AS b3,
        coalesce(sum(o) FILTER (WHERE ${asOf}::date - due_date > 90),0)::text AS b4,
        (coalesce((SELECT sum(r.amount_minor + r.withheld_minor) FROM ar_receipt r WHERE r.tenant_id = c.tenant_id AND r.company_id = c.id AND r.status = 'CAPTURED'),0)
         - coalesce((SELECT sum(a.applied_minor) FROM ar_allocation a JOIN ar_receipt r ON r.tenant_id = a.tenant_id AND r.id = a.receipt_id WHERE a.tenant_id = c.tenant_id AND r.company_id = c.id),0))::text AS on_account
      FROM company c LEFT JOIN open ON open.company_id = c.id AND open.o > 0
      WHERE c.tenant_id = ${t} ${companyId ? sql`AND c.id = ${companyId}` : sql``} GROUP BY c.tenant_id, c.id, c.name, c.currency ORDER BY c.name`.execute(trx);
    return rows.rows.map((r) => {
      const b = [r.b0, r.b1, r.b2, r.b3, r.b4].map(BigInt);
      const total = b.reduce((a, x) => a + x, 0n);
      return { companyId: r.company_id, company: r.name, currency: r.currency, buckets: Object.fromEntries(BUCKETS.map((k, n) => [k, fmt(b[n]!, r.currency)])), totalOpen: fmt(total, r.currency), onAccount: fmt(r.on_account, r.currency), net: fmt(total - BigInt(r.on_account), r.currency), _total: total, _onAccount: BigInt(r.on_account), _b: b };
    });
  }
  /** Every company that owes money, by how late it is. */
  async aging(asOfIn?: string) {
    return this.tdb.tx(async (trx) => {
      const asOf = asOfIn ?? await this.asOfDefault(trx);
      const rows = (await this.agingIn(trx, asOf)).filter((r) => r._total !== 0n || r._onAccount !== 0n);
      const cur = rows[0]?.currency ?? await businessCurrency(trx);
      const sum = (f: (r: typeof rows[number]) => bigint) => rows.reduce((a, r) => a + f(r), 0n);
      const totals = Object.fromEntries(BUCKETS.map((k, n) => [k, fmt(sum((r) => r._b[n]!), cur)]));
      return { asOf, items: rows.map(({ _total, _onAccount, _b, ...r }) => (void _total, void _onAccount, void _b, r)), totals, totalOpen: fmt(sum((r) => r._total), cur) };
    });
  }

  /** A company's account between two dates: what was billed, what was received, and where it stands. */
  async statement(companyId: string, fromIn?: string, toIn?: string) {
    return this.tdb.tx(async (trx) => {
      const c = await this.companies.row(trx, companyId);
      const t = currentTenant().tenantId;
      const to = toIn ?? await this.asOfDefault(trx);
      const from = fromIn ?? `${to.slice(0, 8)}01`;
      if (to < from) throw fail(400, 'VALIDATION_FAILED', 'The end date is before the start date');
      const ev = await sql<{ date: string; kind: string; ref: string | null; text: string | null; debit: string; credit: string; due: string | null; sort: string }>`
        SELECT i.item_date::text AS date, 'BILLED' AS kind, i.confirmation_no AS ref, i.guest_name AS text, i.amount_minor::text AS debit, '0' AS credit, i.due_date::text AS due, i.created_at::text AS sort
          FROM ar_item i WHERE i.tenant_id = ${t} AND i.company_id = ${companyId}
        UNION ALL SELECT v.void_date::text, 'CANCELLED', i.confirmation_no, i.guest_name, '0', i.amount_minor::text, NULL, v.voided_at::text
          FROM ar_item_void v JOIN ar_item i ON i.tenant_id = v.tenant_id AND i.id = v.item_id WHERE v.tenant_id = ${t} AND i.company_id = ${companyId}
        UNION ALL SELECT coalesce(r.cleared_on, r.received_on)::text, 'RECEIPT', r.reference, r.method, '0', r.amount_minor::text, NULL, r.verified_at::text FROM ar_receipt r WHERE r.tenant_id = ${t} AND r.company_id = ${companyId} AND r.status = 'CAPTURED'
        UNION ALL SELECT a.applied_on::text, a.kind, coalesce(a.doc_no, i.confirmation_no), a.reason, '0', a.amount_minor::text, NULL, a.decided_at::text
          FROM ar_adjustment a JOIN ar_item i ON i.tenant_id = a.tenant_id AND i.id = a.item_id WHERE a.tenant_id = ${t} AND a.company_id = ${companyId} AND a.status = 'APPLIED'
        UNION ALL SELECT coalesce(r.cleared_on, r.received_on)::text, 'WITHHELD', coalesce(r.withholding_ref, r.reference), 'tax withheld', '0', r.withheld_minor::text, NULL, r.verified_at::text FROM ar_receipt r WHERE r.tenant_id = ${t} AND r.company_id = ${companyId} AND r.status = 'CAPTURED' AND r.withheld_minor > 0
        ORDER BY 1, 8`.execute(trx);
      let opening = 0n; let run = 0n; let debit = 0n; let credit = 0n;
      const lines: Array<{ date: string; kind: string; ref: string | null; text: string | null; debit: ReturnType<typeof fmt>; credit: ReturnType<typeof fmt>; balance: ReturnType<typeof fmt>; due: string | null }> = [];
      for (const e of ev.rows) {
        if (e.date > to) continue;
        const d = BigInt(e.debit), cr = BigInt(e.credit);
        run += d - cr;
        if (e.date < from) { opening = run; continue; }
        debit += d; credit += cr;
        lines.push({ date: e.date, kind: e.kind, ref: e.ref, text: e.text, debit: fmt(d, c.currency), credit: fmt(cr, c.currency), balance: fmt(run, c.currency), due: e.due });
      }
      // paper the company has given us and the bank has not paid yet: named, so it is not asked for twice, and not counted
      const clearing = (await trx.selectFrom('ar_receipt').selectAll().where('company_id', '=', companyId).where('status', '=', 'PENDING_VERIFICATION').where('method', 'in', ['CHEQUE', 'PAY_ORDER']).where('received_on', '<=', to).orderBy('received_on').execute())
        .map((x) => ({ method: x.method, reference: x.reference, drawnOn: x.drawn_on, receivedOn: x.received_on, depositedOn: x.deposited_on, expectedOn: x.expected_on, amount: fmt(x.amount_minor, c.currency) }));
      const aging = (await this.agingIn(trx, to, companyId))[0];
      const { _total, _onAccount, _b, ...ag } = aging ?? { companyId, company: c.name, currency: c.currency, buckets: {}, totalOpen: fmt(0n, c.currency), onAccount: fmt(0n, c.currency), net: fmt(0n, c.currency), _total: 0n, _onAccount: 0n, _b: [] as bigint[] };
      void _total; void _onAccount; void _b;
      return { company: this.companies.view(c), from, to, opening: fmt(opening, c.currency), billed: fmt(debit, c.currency), received: fmt(credit, c.currency), closing: fmt(run, c.currency), lines, clearing, aging: ag };
    });
  }
}
