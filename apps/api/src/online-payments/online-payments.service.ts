import { HttpException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_ADMIN } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService, fmt, type Trx } from '../folio/folio.service.js';
import { PaymentsService } from '../folio/payments.service.js';
import { RateLimiter } from '../identity/rate-limiter.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { callbackUrl, GatewayMerchantsService, publicBase } from './merchants.service.js';
import { findRef, newRef, type Checkout, type Contact, type PaymentResult } from './provider.js';
import type * as S from './schemas.js';
import { TermsService } from '../revenue-protect/terms.service.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const OPEN = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];
const HOUR = 3_600_000;
/** A guest who went to pay is left in peace this long: no reminder, and the request is not changed under their hands. */
export const PAYING_MS = HOUR;
const MAX_MESSAGE = 16 * 1024;
type Row = Awaited<ReturnType<OnlinePaymentsService['row']>>;
type Review = NonNullable<Row['review_reason']>;
interface ReviewItem { reason: Review; providerRef: string; amountMinor: string; currency: string; at: string }
/** What a gateway's answer led to. SEEN: this very payment was already dealt with. */
export type Outcome = 'RECORDED' | 'SEEN' | 'REVIEW' | 'FAILED' | 'PENDING' | 'UNKNOWN';
export type How = 'EMAIL' | 'WHATSAPP' | 'OTHER';
interface NewRequest { userId: string; amount?: string; expiresAt?: Date; /** Made by the branch's rule, not by a person. */ automatic?: { remindHours: number | null }; /** Asked of many guests at once: the message waits in the staff inbox for the desk to send. */ batch?: boolean }

/**
 * Deposits paid online. Staff ask for the deposit; the guest pays it from their private booking page; the gateway confirms it to our server; the deposit goes on the bill and the booking is guaranteed.
 *
 * Two rules hold everything together. A payment is believed only from a message proved to be the gateway's, or from asking the gateway ourselves: never because a browser came back.
 * And money that arrived is never dropped: what cannot be entered on the bill by itself waits in a list for a person.
 */
@Injectable()
export class OnlinePaymentsService {
  private readonly log = new Logger('OnlinePayments');
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(DB_ADMIN) private readonly admin: Kysely<DB> | null, @Inject(GatewayMerchantsService) private readonly merchants: GatewayMerchantsService,
    @Inject(FolioService) private readonly folios: FolioService, @Inject(PaymentsService) private readonly payments: PaymentsService, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService, @Inject(RateLimiter) private readonly limiter: RateLimiter, @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(TermsService) private readonly terms: TermsService,
  ) {}
  private now() { return new Date(this.clock.now()); }

  private async row(trx: Trx, id: string, lock = false) {
    let q = trx.selectFrom('online_payment_request').selectAll().where('id', '=', id); if (lock) q = q.forUpdate();
    const r = await q.executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment request not found' });
    return r;
  }
  /** Every change here locks the booking first and the request second, so two of them never wait for each other. */
  private async booking(trx: Trx, id: string, propertyId?: string) {
    let q = trx.selectFrom('reservation').select(['id', 'property_id', 'status', 'guest_id', 'currency', 'residency', 'confirmation_no', 'guest_token', 'guarantee_deadline', 'deposit_required_minor', 'deposit_paid_minor']).where('id', '=', id).forUpdate();
    if (propertyId) q = q.where('property_id', '=', propertyId);
    const r = await q.executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
    return r;
  }
  private statusOf(r: Pick<Row, 'status' | 'expires_at'>) { return r.status === 'OPEN' && new Date(r.expires_at) <= this.now() ? 'EXPIRED' as const : r.status; }
  private view(r: Row) {
    return { id: r.id, reservationId: r.reservation_id, ref: r.ref, amount: fmt(r.amount_minor, r.currency), status: this.statusOf(r), expiresAt: r.expires_at, startedAt: r.started_at, lastCheckedAt: r.last_checked_at, lastResult: r.last_result, providerRef: r.provider_ref, paymentId: r.payment_id,
      review: r.review_reason ? { reason: r.review_reason, items: (r.review_detail as ReviewItem[]).map((x) => ({ reason: x.reason, providerRef: x.providerRef, amount: fmt(x.amountMinor, x.currency), at: x.at })), done: !!r.reviewed_at, note: r.review_note } : null,
      automatic: r.automatic, waitingFor: this.statusOf(r) === 'OPEN' ? r.waiting_for : null, toldAt: r.told_at, toldHow: r.told_how, remindAt: r.remind_at, remindedAt: r.reminded_at, remindedHow: r.reminded_how,
      createdBy: r.created_by, createdAt: r.created_at };
  }

  // ───────────── staff ─────────────
  async forReservation(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const res = await trx.selectFrom('reservation').select(['currency', 'status', 'residency', 'guarantee_deadline', 'deposit_required_minor', 'deposit_paid_minor']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!res) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Booking not found' });
      const gw = await this.merchants.forProperty(trx, propertyId, res.currency);
      const rows = await trx.selectFrom('online_payment_request').selectAll().where('reservation_id', '=', reservationId).orderBy('created_at', 'desc').execute();
      const ids = [...new Set(rows.flatMap((r) => [r.created_by, r.reviewed_by, r.told_by, r.reminded_by]).filter((x): x is string => !!x))];
      const staff = ids.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute() : [];
      const name = (id: string | null) => staff.find((x) => x.id === id)?.full_name ?? null;
      const usual = await this.usual(trx, propertyId, reservationId, res);
      return {
        available: !gw.why, why: gw.why, via: gw.via, /** Whether the gateway can be asked what became of a payment. */ canCheck: gw.canCheck, canAsk: !gw.why && OPEN.includes(res.status) && !rows.some((r) => this.statusOf(r) === 'OPEN' || (r.review_reason && !r.reviewed_at)),
        /** What is asked for unless staff say otherwise. */
        usual: { amount: usual.amount > 0n ? fmt(usual.amount, res.currency) : null, owed: fmt(usual.owed, res.currency), deadline: usual.deadline },
        items: rows.map((r) => ({ ...this.view(r), askedBy: r.automatic ? null : name(r.created_by), reviewedBy: name(r.reviewed_by), toldBy: name(r.told_by), remindedBy: name(r.reminded_by) })),
      };
    });
  }
  /** The advance the booking still needs (never more than is owed), and the booking's own deadline for it while that has not passed. */
  private async usual(trx: Trx, propertyId: string, reservationId: string, res: Pick<Awaited<ReturnType<OnlinePaymentsService['booking']>>, 'residency' | 'deposit_required_minor' | 'deposit_paid_minor' | 'guarantee_deadline'>) {
    const owed = await this.folios.bookingOwedIn(trx, propertyId, reservationId, res.residency);
    const missing = BigInt(res.deposit_required_minor) - BigInt(res.deposit_paid_minor);
    const deadline = res.guarantee_deadline ? new Date(res.guarantee_deadline) : null;
    return { owed, amount: missing < owed ? missing : owed, deadline: deadline && deadline > this.now() ? deadline : null };
  }
  /** The request the guest could pay now, if there is one. */
  async openFor(trx: Trx, reservationId: string) {
    const r = await trx.selectFrom('online_payment_request').selectAll().where('reservation_id', '=', reservationId).where('status', '=', 'OPEN').executeTakeFirst();
    return r && this.statusOf(r) === 'OPEN' && !(r.review_reason && !r.reviewed_at) ? r : null;
  }
  async create(propertyId: string, reservationId: string, userId: string, i: z.infer<typeof S.CreateRequest>) {
    return this.tdb.tx((trx) => this.createIn(trx, propertyId, reservationId, { userId, amount: i.amount, ...(i.expiresInHours ? { expiresAt: new Date(this.clock.now() + i.expiresInHours * HOUR) } : {}) }));
  }
  /** The branch's rule asks: exactly as a person would, for what the booking still needs and until its own deadline. */
  async createAutomatic(propertyId: string, reservationId: string, userId: string, remindHours: number | null) {
    return this.tdb.tx((trx) => this.createIn(trx, propertyId, reservationId, { userId, automatic: { remindHours } }));
  }
  /** Many bookings at once (D4 slice 4): a person's request like any other, whose message waits in the staff inbox with the others to be sent. */
  async createForBatch(propertyId: string, reservationId: string, userId: string, amount?: string) {
    return this.tdb.tx((trx) => this.createIn(trx, propertyId, reservationId, { userId, amount, batch: true }));
  }
  private async createIn(trx: Trx, propertyId: string, reservationId: string, i: NewRequest) {
    const res = await this.booking(trx, reservationId, propertyId);
    if (!(i.automatic ? ['CONFIRMED'] : OPEN).includes(res.status)) throw fail(409, 'BOOKING_CLOSED', 'This booking is no longer open');
    // the OTA's own rules and the booking's terms come first: never ask for money the OTA takes, where its contract forbids it, or before free cancellation ends (Revenue Protect)
    const may = await this.terms.mayAsk(trx, reservationId);
    if (!may.ok) throw new HttpException({ code: may.code, message: may.message, ...(may.from ? { from: may.from } : {}) }, 409);
    const gw = await this.merchants.forProperty(trx, propertyId, res.currency);
    if (gw.why) throw new HttpException({ code: 'ONLINE_PAYMENT_UNAVAILABLE', message: 'Online payment is not switched on for this branch', why: gw.why }, 409);
    const mine = await trx.selectFrom('online_payment_request').selectAll().where('reservation_id', '=', reservationId).where((e) => e.or([e('status', '=', 'OPEN'), e.and([e('review_reason', 'is not', null), e('reviewed_at', 'is', null)])])).forUpdate().execute();
    if (mine.some((r) => r.review_reason && !r.reviewed_at)) throw fail(409, 'REVIEW_FIRST', 'Money already arrived for this booking and is waiting to be looked at. Settle that first.');
    for (const r of mine) {
      if (this.statusOf(r) === 'OPEN') throw fail(409, 'ALREADY_OPEN', 'The guest has already been asked for a deposit. Cancel that request to change it.');
      await trx.updateTable('online_payment_request').set({ status: 'EXPIRED', waiting_for: null, closed_at: this.now() }).where('id', '=', r.id).execute();
    }
    const { owed, amount: usual, deadline } = await this.usual(trx, propertyId, reservationId, res);
    const amount = i.amount !== undefined ? Money.parse(i.amount, res.currency).minor : usual;
    if (amount <= 0n) throw fail(422, 'NOTHING_DUE', i.amount !== undefined ? 'The amount must be more than zero' : 'This booking needs no deposit. Enter an amount to ask for one anyway.');
    if (amount > owed) throw fail(422, 'AMOUNT_TOO_LARGE', `The guest only owes ${fmt(owed, res.currency).amount} on this booking`);
    const expires = i.expiresAt ?? deadline ?? new Date(this.clock.now() + 24 * HOUR);
    const remind = i.automatic?.remindHours ? new Date(expires.getTime() - i.automatic.remindHours * HOUR) : null;
    const auto = i.automatic ? { automatic: true, waiting_for: 'SEND' as const, remind_at: remind && remind.getTime() > this.clock.now() + HOUR ? remind : null } : i.batch ? { waiting_for: 'SEND' as const } : {};      // a reminder within the hour of asking would only be a nuisance
    const r = await trx.insertInto('online_payment_request').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, gateway_merchant_id: gw.id, ref: newRef(), amount_minor: amount.toString(), currency: res.currency, expires_at: expires, created_by: i.userId, ...auto } as never).returningAll().executeTakeFirstOrThrow();
    await this.audit.record(trx, { action: 'online_payment.request', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { requestId: r.id, ref: r.ref, amount: r.amount_minor, expiresAt: expires, ...(i.automatic ? { automatic: true } : {}) } });
    await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: reservationId, eventType: 'OnlinePaymentRequested', propertyId, payload: { requestId: r.id, confirmationNo: res.confirmation_no, amountMinor: r.amount_minor, currency: r.currency, expiresAt: expires, automatic: r.automatic } });
    return this.view(r);
  }
  /** Stops the guest from starting to pay. A payment they had already begun can still arrive, and is then entered on the bill like any other. */
  async cancel(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lockIn(trx, id, propertyId);
      if (r.status !== 'OPEN') throw fail(409, 'NOT_OPEN', 'This request is no longer open');
      await trx.updateTable('online_payment_request').set({ status: 'CANCELLED', waiting_for: null, closed_by: userId, closed_at: this.now() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'online_payment.cancel', resourceType: 'reservation', resourceId: r.reservation_id, propertyId, before: { requestId: id, amount: r.amount_minor, started: !!r.started_at } });
      return this.view(await this.row(trx, id));
    });
  }
  private paying(r: Pick<Row, 'started_at' | 'last_result'>) { return !!r.started_at && r.last_result !== 'FAILED' && new Date(r.started_at).getTime() > this.clock.now() - PAYING_MS; }
  /**
   * A request the rule made follows its booking: closed when the deposit is no longer needed (paid at the desk, arrived, cancelled), and made anew when another amount is needed. One a person made is theirs to change.
   */
  async follow(id: string, again: { userId: string; remindHours: number | null } | null): Promise<'KEPT' | 'CLOSED' | 'REPLACED'> {
    return this.tdb.tx(async (trx) => {
      const r = await this.lockIn(trx, id);
      if (!r.automatic || this.statusOf(r) !== 'OPEN' || r.review_reason || this.paying(r)) return 'KEPT';
      const res = await this.booking(trx, r.reservation_id); const { amount } = await this.usual(trx, r.property_id, r.reservation_id, res);
      const over = res.status !== 'CONFIRMED' || amount <= 0n;
      if (!over && (amount === BigInt(r.amount_minor) || !again)) return 'KEPT';
      await trx.updateTable('online_payment_request').set({ status: 'CANCELLED', waiting_for: null, closed_at: this.now() }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'online_payment.cancel', resourceType: 'reservation', resourceId: r.reservation_id, propertyId: r.property_id, before: { requestId: id, amount: r.amount_minor, started: !!r.started_at }, note: over ? 'The deposit is no longer needed' : 'Another amount is needed' });
      if (over) return 'CLOSED';
      await this.createIn(trx, r.property_id, r.reservation_id, { userId: again!.userId, expiresAt: new Date(r.expires_at), automatic: { remindHours: again!.remindHours } });
      return 'REPLACED';
    });
  }
  /** The guest was sent the request, or the reminder. Said twice, the first one counts. */
  async told(propertyId: string, id: string, userId: string | null, how: How, reminder: boolean) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lockIn(trx, id, propertyId); const again = reminder && !!r.told_at;
      if (this.statusOf(r) !== 'OPEN') throw fail(409, 'NOT_OPEN', 'This request is no longer open');
      if (again ? r.reminded_at : r.told_at) return this.view(r);
      await trx.updateTable('online_payment_request').set({ ...(again ? { reminded_at: this.now(), reminded_how: how, reminded_by: userId } : { told_at: this.now(), told_how: how, told_by: userId }), waiting_for: null }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: again ? 'online_payment.reminded' : 'online_payment.told', resourceType: 'reservation', resourceId: r.reservation_id, propertyId, after: { requestId: id, how } });
      return this.view(await this.row(trx, id));
    });
  }
  /** Booking first, then the request (see `booking`). */
  private async lockIn(trx: Trx, id: string, propertyId?: string) {
    const r = await this.row(trx, id);
    if (propertyId && r.property_id !== propertyId) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment request not found' });
    await this.booking(trx, r.reservation_id);
    return this.row(trx, id, true);
  }
  /** Asks the gateway now, for the guest at the desk who says they have paid. */
  async checkNow(propertyId: string, id: string) {
    const r = await this.tdb.tx((trx) => this.row(trx, id));
    if (r.property_id !== propertyId) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment request not found' });
    if (!this.merchants.canAsk((await this.tdb.tx((trx) => this.merchants.open(trx, r.gateway_merchant_id))).provider)) throw fail(409, 'CANNOT_ASK', 'The payment company cannot be asked from here. Look the order number up on its own website.');
    let outcome: Outcome = 'UNKNOWN';                                                  // the gateway has never heard of a payment the guest has not begun
    if (r.started_at) {
      try { outcome = await this.check(id); }
      catch (e) { if (e instanceof HttpException) throw e; this.log.warn(`could not ask the gateway about a payment: ${(e as Error).message}`); throw fail(502, 'GATEWAY_UNREACHABLE', 'The payment company did not answer. Try again in a few minutes.'); }
    }
    return { outcome, request: await this.tdb.tx(async (trx) => this.view(await this.row(trx, id))) };
  }
  async toReview(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('online_payment_request').selectAll().where('property_id', '=', propertyId).where('review_reason', 'is not', null).where('reviewed_at', 'is', null).orderBy('created_at').execute();
      const res = rows.length ? await trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['r.id', 'r.confirmation_no', 'g.full_name']).where('r.id', 'in', rows.map((r) => r.reservation_id)).execute() : [];
      return { items: rows.map((r) => { const b = res.find((x) => x.id === r.reservation_id)!; return { ...this.view(r), confirmationNo: b.confirmation_no, guestName: b.full_name }; }) };
    });
  }
  /**
   * A person has dealt with it (entered the payment by hand, or sent it back) and says what was done. This changes no money.
   * A request still open closes with it: money for it would only wait for a person again, so if the guest still owes some, they are asked again with a new request.
   */
  async reviewed(propertyId: string, id: string, userId: string, note: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lockIn(trx, id, propertyId);
      if (!r.review_reason || r.reviewed_at) throw fail(409, 'NOTHING_TO_REVIEW', 'There is nothing waiting to be looked at here');
      await trx.updateTable('online_payment_request').set({ reviewed_by: userId, reviewed_at: this.now(), review_note: note, ...(r.status === 'OPEN' ? { status: 'CANCELLED', waiting_for: null, closed_by: userId, closed_at: this.now() } : {}) }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'online_payment.reviewed', resourceType: 'reservation', resourceId: r.reservation_id, propertyId, before: { requestId: id, reason: r.review_reason, detail: r.review_detail }, note });
      return this.view(await this.row(trx, id));
    });
  }

  // ───────────── guest ─────────────
  /**
   * What the booking page says about paying online: what there is to pay, that money of theirs has arrived and is being looked at (so that nobody pays a second time), or nothing at all.
   */
  async forGuest(trx: Trx, reservationId: string) {
    const held = await trx.selectFrom('online_payment_request').select('id').where('reservation_id', '=', reservationId).where('review_reason', 'is not', null).where('reviewed_at', 'is', null).executeTakeFirst();
    if (held) return { state: 'CHECKING' as const };
    const r = await this.openFor(trx, reservationId); if (!r) return null;
    const gw = await this.merchants.forProperty(trx, r.property_id, r.currency); if (gw.why) return null;
    const { timezone } = await trx.selectFrom('property').select('timezone').where('id', '=', r.property_id).executeTakeFirstOrThrow();
    return { state: 'DUE' as const, amount: fmt(r.amount_minor, r.currency), payBy: r.expires_at, zone: timezone, via: gw.via, started: !!r.started_at, lastTryFailed: r.last_result === 'FAILED', missing: await this.missing(trx, reservationId, gw.needs) };
  }
  /** What the gateway insists on and the booking does not have. Only which of them: the page never shows a guest's own details. */
  private async missing(trx: Trx, reservationId: string, needs: readonly Contact[], given: Partial<Record<Contact, string>> = {}): Promise<Contact[]> {
    if (!needs.length) return [];
    const g = await trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['g.phone', 'g.email']).where('r.id', '=', reservationId).executeTakeFirstOrThrow();
    return needs.filter((k) => !g[k]?.trim() && !given[k]);
  }
  /**
   * The guest pressed Pay: opens the payment at the gateway and says where to send their browser.
   * `given`: an email address or phone number the booking lacks. It goes to the gateway and is not kept: whoever holds the link could have typed it, and the hotel would later write to it.
   */
  async start(reservationId: string, given: Partial<Record<Contact, string>> = {}): Promise<Checkout> {
    const base = publicBase();
    const s = await this.tdb.tx(async (trx) => {
      const res = await this.booking(trx, reservationId);
      const r = await trx.selectFrom('online_payment_request').selectAll().where('reservation_id', '=', reservationId).where('status', '=', 'OPEN').forUpdate().executeTakeFirst();
      if (!r || this.statusOf(r) !== 'OPEN' || !OPEN.includes(res.status)) throw fail(409, 'NOT_OPEN', 'There is nothing to pay online now. Please ask the hotel.');
      if (r.review_reason && !r.reviewed_at) throw fail(409, 'BEING_CHECKED', 'We have received a payment from you and are checking it. Please do not pay again.');
      const now = await this.merchants.forProperty(trx, r.property_id, r.currency);
      if (!base || now.why) throw fail(409, 'ONLINE_PAYMENT_UNAVAILABLE', 'Online payment is not available now. Please ask the hotel.');
      if (BigInt(r.amount_minor) > (await this.folios.bookingOwedIn(trx, r.property_id, reservationId, res.residency))) throw fail(409, 'NOTHING_DUE', 'This has already been paid. Please ask the hotel if you are not sure.');
      if ((await this.missing(trx, reservationId, now.needs, given)).length) throw fail(422, 'CONTACT_NEEDED', 'An email address and a mobile number are needed to pay online.');
      const g = await trx.selectFrom('guest').select(['full_name', 'phone', 'email']).where('id', '=', res.guest_id).executeTakeFirstOrThrow();
      const p = await trx.selectFrom('property').select('name').where('id', '=', r.property_id).executeTakeFirstOrThrow();
      const gw = await this.merchants.open(trx, r.gateway_merchant_id);
      await trx.updateTable('online_payment_request').set({ started_at: this.now(), last_result: null }).where('id', '=', r.id).execute();      // before the guest leaves, so the payment is asked about even if nothing is ever heard again
      return { r, gw, hotel: p.name, guest: { name: g.full_name, phone: g.phone?.trim() || given.phone || null, email: g.email?.trim() || given.email || null }, description: `Deposit for booking ${res.confirmation_no}, ${p.name}` };
    });
    try {
      const c = await s.gw.provider.startCheckout(s.gw.credentials, { ref: s.r.ref, amountMinor: BigInt(s.r.amount_minor), currency: s.r.currency, description: s.description, hotel: s.hotel, guest: s.guest, notifyUrl: callbackUrl()!, returnUrl: `${base}/v1/guest/pay-return` });
      if (!c.url.startsWith('https://')) throw new Error('the gateway gave an address that is not https');
      return c;
    } catch (e) {
      this.log.warn(`could not open a payment at ${s.gw.provider.name}: ${(e as Error).message}`);
      throw fail(502, 'GATEWAY_UNREACHABLE', 'We could not open the payment page. You have not been charged. Please try again in a few minutes.');
    }
  }

  // ───────────── what the gateway says ─────────────
  /**
   * A message from the gateway, and what to answer it. Null: not to be believed (the caller answers 403). Nothing is done on the strength of a message until the gateway's own signature on it has been checked.
   * A gateway sends a message again after a 5xx, but takes a 4xx for our last word: whatever may be better in a minute is a 503.
   */
  async receive(body: unknown, headers: Record<string, string | string[] | undefined>): Promise<Record<string, unknown> | null> {
    const ref = findRef(body);
    if (!ref || JSON.stringify(body).length > MAX_MESSAGE) return null;
    if (!this.limiter.allow(`gateway:${ref}`, 30, 600_000)) throw fail(503, 'RATE_LIMITED', 'Too many messages about this order');
    if (!this.admin) throw fail(503, 'UNAVAILABLE', 'Not available');
    // The message carries no tenant, so the platform connection finds whose order it is; everything after runs as that business, under row-level security.
    const own = await this.admin.selectFrom('online_payment_request').select(['tenant_id', 'id']).where('ref', '=', ref).executeTakeFirst();
    if (!own) return null;
    return runWithTenant({ tenantId: own.tenant_id, requestId: 'gateway-callback' }, async () => {
      let result: PaymentResult | null = null, broken: Error | null = null, answer: Record<string, unknown> = { ok: true };
      try {
        const gw = await this.tdb.tx(async (trx) => this.merchants.open(trx, (await this.row(trx, own.id)).gateway_merchant_id));
        result = await gw.provider.verifyCallback(gw.credentials, body, headers);
        if (result && gw.provider.acknowledge) answer = gw.provider.acknowledge(gw.credentials, body, this.now());
      }
      catch (e) { broken = e as Error; }
      if (result && result.ref !== ref) result = null;                                    // proved genuine, but about another order
      await this.logEvent(own.id, 'CALLBACK', result, body);
      if (broken) { this.log.warn(`could not check a gateway message: ${broken.message}`); throw fail(503, 'UNAVAILABLE', 'Not available now'); }     // so that it is sent again
      if (!result) return null;
      await this.settle(own.id, result);
      return answer;
    });
  }
  /** Asks the gateway what became of an order, where a gateway can be asked. */
  async check(id: string): Promise<Outcome> {
    const { r, gw } = await this.tdb.tx(async (trx) => {
      const r = await this.row(trx, id);
      await trx.updateTable('online_payment_request').set({ last_checked_at: this.now() }).where('id', '=', id).execute();
      return { r, gw: await this.merchants.open(trx, r.gateway_merchant_id) };
    });
    const result = await gw.provider.fetchStatus?.(gw.credentials, r.ref);
    if (!result || result.ref !== r.ref) return 'UNKNOWN';
    if (result.state !== r.last_result) await this.logEvent(id, 'STATUS_CHECK', result, { ...result, amountMinor: result.state === 'PAID' ? result.amountMinor.toString() : null });
    return this.settle(id, result);
  }
  /** Saved by itself, before anything is done with it: if what follows fails, what the gateway said is still there. */
  private async logEvent(requestId: string, source: 'CALLBACK' | 'STATUS_CHECK', r: PaymentResult | null, payload: unknown) {
    const paid = r?.state === 'PAID' ? r : null;
    await this.tdb.tx((trx) => trx.insertInto('online_payment_event').values({ tenant_id: currentTenant().tenantId, request_id: requestId, source, verified: !!r, state: r?.state ?? null, provider_ref: r?.providerRef ?? null, amount_minor: paid?.amountMinor.toString() ?? null, currency: paid?.currency ?? null, payload: JSON.stringify(payload) } as never).execute());
  }

  /**
   * Acts on what the gateway confirmed. Safe to repeat and safe at the same moment from two sides: each of the gateway's payments is dealt with once.
   * A gateway's signature may leave the amount and its own number out (PayFast's does), so two messages about one order that contradict each other are never settled here: once a person has to look, nothing more goes on the bill by itself.
   * That stays so after the person has said what they did: a request that has ever waited for a person never records money by itself again; more money for it waits for a person too.
   */
  private async settle(id: string, r: PaymentResult): Promise<Outcome> {
    return this.tdb.tx(async (trx) => {
      const q = await this.lockIn(trx, id);
      if (r.state !== 'PAID') { if (q.status !== 'PAID') await trx.updateTable('online_payment_request').set({ last_result: r.state }).where('id', '=', id).execute(); return r.state; }
      const known = (q.review_detail as ReviewItem[] | null) ?? [];
      const amount = r.amountMinor.toString(); const recorded = q.status === 'PAID' && q.provider_ref === r.providerRef;
      if ((recorded && amount === String(q.amount_minor) && r.currency === q.currency) || known.some((x) => x.providerRef === r.providerRef)) return 'SEEN';
      const res = await trx.selectFrom('reservation').select(['status', 'confirmation_no']).where('id', '=', q.reservation_id).executeTakeFirstOrThrow();
      const second = (q.status === 'PAID' && !recorded) || !!q.review_reason;
      const folio = q.status === 'PAID' || second || !OPEN.includes(res.status) ? null : await this.folios.ensureGuestFolio(trx, q.property_id, q.reservation_id);
      const why: Review | null = second ? 'PAID_TWICE' : r.currency !== q.currency ? 'WRONG_CURRENCY' : r.amountMinor !== BigInt(q.amount_minor) ? 'WRONG_AMOUNT' : !folio ? 'BOOKING_CLOSED' : folio.status !== 'OPEN' ? 'BILL_CLOSED' : null;
      if (why || !folio) {
        const reason = why ?? 'BOOKING_CLOSED';
        const item: ReviewItem = { reason, providerRef: r.providerRef, amountMinor: amount, currency: r.currency, at: this.now().toISOString() };
        await trx.updateTable('online_payment_request').set({ last_result: 'PAID', review_reason: reason, review_detail: JSON.stringify([...known, item]), reviewed_by: null, reviewed_at: null, review_note: null }).where('id', '=', id).execute();
        await this.audit.record(trx, { action: 'online_payment.needs_review', resourceType: 'reservation', resourceId: q.reservation_id, propertyId: q.property_id, after: { requestId: id, asked: q.amount_minor, ...item } });
        await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: q.reservation_id, eventType: 'OnlinePaymentNeedsReview', propertyId: q.property_id, payload: { requestId: id, confirmationNo: res.confirmation_no, ...item } });
        return 'REVIEW';
      }
      const gw = await this.merchants.open(trx, q.gateway_merchant_id);
      const paymentId = await this.payments.recordOnlineIn(trx, q.property_id, folio.id, { amountMinor: r.amountMinor, currency: r.currency, method: r.instrument === 'CARD' ? 'CARD_SLIP' : 'WALLET', accountId: gw.accountId, reference: r.providerRef, gateway: gw.provider.name, ref: q.ref, requestedBy: q.created_by });
      await trx.updateTable('online_payment_request').set({ status: 'PAID', waiting_for: null, last_result: 'PAID', provider_ref: r.providerRef, payment_id: paymentId, closed_at: this.now() }).where('id', '=', id).execute();
      return 'RECORDED';
    });
  }

  // ───────────── the regular round ─────────────
  /** For the business in context: closes requests whose time is up and, where the gateway can be asked, asks about payments that were begun and never heard of again. */
  async round(): Promise<{ expired: number; checked: number }> {
    const now = this.now(); const askable = this.merchants.askable();
    const { expired, due } = await this.tdb.tx(async (trx) => {
      // a booking that was cancelled, or whose guest never came, has nothing left to pay online: whoever asked, the request goes with it
      await sql`UPDATE online_payment_request q SET status = 'CANCELLED', waiting_for = NULL, closed_at = ${now} FROM reservation r
        WHERE q.tenant_id = ${currentTenant().tenantId} AND q.status = 'OPEN' AND r.tenant_id = q.tenant_id AND r.id = q.reservation_id AND r.status <> ALL (${OPEN}::text[])`.execute(trx);
      const e = await trx.updateTable('online_payment_request').set({ status: 'EXPIRED', waiting_for: null, closed_at: now }).where('status', '=', 'OPEN').where('expires_at', '<=', now).returning('id').execute();
      if (!askable.length) return { expired: e.length, due: [] };
      // for three days after the guest went to pay: every ten minutes at first, then less and less often. Taking the row marks it, so two servers never ask about the same one.
      const d = await sql<{ id: string }>`UPDATE online_payment_request SET last_checked_at = ${now} WHERE tenant_id = ${currentTenant().tenantId} AND id IN (
        SELECT id FROM online_payment_request WHERE tenant_id = ${currentTenant().tenantId} AND status <> 'PAID' AND gateway_merchant_id IN (SELECT id FROM gateway_merchant WHERE tenant_id = ${currentTenant().tenantId} AND provider = ANY (${askable}::text[])) AND started_at BETWEEN ${now}::timestamptz - interval '3 days' AND ${now}::timestamptz - interval '2 minutes'
          AND (last_checked_at IS NULL OR last_checked_at < started_at OR last_checked_at < ${now}::timestamptz - greatest(interval '10 minutes', (${now}::timestamptz - started_at) / 6)) ORDER BY last_checked_at NULLS FIRST LIMIT 50 FOR UPDATE SKIP LOCKED) RETURNING id`.execute(trx);
      return { expired: e.length, due: d.rows };
    });
    for (const d of due) { try { await this.check(d.id); } catch (e) { this.log.warn(`could not ask the gateway about a payment: ${(e as Error).message}`); } }
    return { expired, checked: due.length };
  }
}
