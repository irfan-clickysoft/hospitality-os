import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { homeCountry, localGuest } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { guestTokenIn } from '../guest-portal/guest-portal.service.js';
import { normalizePhone, phoneExample } from '../guests/phone.js';
import { residencyOf } from '../guests/schemas.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { RatesService } from '../rates/rates.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import type { CreateReservation } from '../reservations/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { closedFor, transferAccountOf, transferDeadline, transferOk, type Place } from './booking-page.service.js';
import { BookingHoldService, NO_GUEST, OFFERS_BY, OFFERS_WORDS, OFFERS_WORDS_UR, type HoldRow } from './holds.js';
import { guestPageLink } from './site.js';

type Trx = Transaction<DB>;
type Residency = 'RESIDENT' | 'NON_RESIDENT';
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const GONE = () => new NotFoundException({ code: 'NOT_FOUND', message: 'This hold was not found. Search again.' });
const ENDED = () => fail(409, 'HOLD_ENDED', 'The rooms are no longer held for you: the time ran out. Search again.');
/** A booking made from a hold can be asked for again with the hold's token for this long (a lost answer, a second tap); after that, the guest page has it. */
const REPLAY_MS = 60 * 60_000;
/** What the guest typed, as B-6 asks: full name, mobile, email and nationality. No ID number. */
export const GuestBody = z.object({
  fullName: z.string().trim().min(2).max(160),
  phone: z.string().trim().min(7).max(25).regex(/^[+(\d][\d\s\-()+]{5,24}$/, 'phone number'),
  email: z.string().trim().email().max(254),
  nationality: z.string().regex(/^[A-Za-z]{2}$/, 'two-letter country code like PK').transform((v) => v.toUpperCase()),
  requests: z.string().trim().max(1000).nullish(),
  arrivalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a time like 14:30').nullish(),
  offers: z.boolean().default(false),
}).strict();
export const ConfirmBody = z.object({ pay: z.enum(['AT_HOTEL', 'TRANSFER']), total: z.string().trim().regex(/^\d{1,12}(\.\d{1,2})?$/, 'the total shown, like 23000.00'),
  /** The language the guest used on the page: their emails are written in it (step 5). */
  language: z.enum(['en', 'ur']).default('en') }).strict();
type Guest = { name: string; phone: string; email: string; nationality: string; requests: string | null; arrivalTime: string | null; offers: boolean };
type Priced = Array<{ line: { line_no: number; room_type_id: string; rate_plan_id: string; arrival: string; departure: string; adults: number; children: number; residency: string; subtotal_minor: string };
  residency: Residency; price: Extract<Awaited<ReturnType<RatesService['pagePrice']>>, { sellable: true }> }>;

/** Why an error from making the booking means the desk must finish it by phone (B-10), in words for staff only; null for any other error. */
function deskMustCall(e: unknown): string | null {
  if (!(e instanceof HttpException)) return null;
  const r = e.getResponse() as { code?: string; message?: string; hits?: Array<{ name: string }> };
  if (r.code === 'COMPLIANCE_BLOCKED') return `A compliance rule blocks this booking: ${(r.hits ?? []).map((h) => h.name).join(', ')}.`;
  if (r.code === 'COMPLIANCE_APPROVAL_REQUIRED') return `A compliance rule needs a manager's approval: ${(r.hits ?? []).map((h) => h.name).join(', ')}.`;
  return null;
}
const codeOf = (e: unknown) => (e instanceof HttpException ? (e.getResponse() as { code?: string }).code : undefined);
/** An error from making the booking, as the guest is told it: its code and words only, never what else the booking code put with it for staff. */
const plain = (e: unknown) => {
  if (!(e instanceof HttpException)) return e;
  const r = e.getResponse() as { code?: string; message?: string | string[] } | string;
  return typeof r === 'string' ? new HttpException(r, e.getStatus()) : new HttpException({ code: r.code, message: r.message }, e.getStatus());
};

/**
 * The booking page's last steps (docs/booking-page.md, step 3): the guest's details, what they will pay and how, and the booking itself. A hold
 * becomes at most one booking: a second confirm of the same hold, at the same moment or later, answers with that booking and never makes another.
 * Nobody at the hotel is involved: the booking's history says the guest made it on the website. A booking that needs the desk (a "do not rent"
 * match, a compliance rule) becomes a call-back request instead, and the guest is told only that we will call.
 */
@Injectable()
export class BookingConfirmService {
  constructor(
    @Inject(BookingHoldService) private readonly holds: BookingHoldService,
    @Inject(ReservationsService) private readonly res: ReservationsService,
    @Inject(RatesService) private readonly rates: RatesService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  /**
   * The guest's details are kept on the hold, then the page shows what they will pay: the stay priced again for the guest's own residency, and the
   * advance the branch's payment rules ask for, worked out by making the booking and undoing it, so it is exactly what confirming would give.
   */
  async details(trx: Trx, at: Place, token: string, i: z.infer<typeof GuestBody>) {
    const h = await this.open(trx, at, token);
    const home = await homeCountry(trx);
    if (!normalizePhone(i.phone, home)) throw fail(422, 'PHONE_INVALID', `Give a mobile number we can call, with the area or country code, like ${phoneExample(home)}.`);
    const g: Guest = { name: i.fullName, phone: i.phone, email: i.email.toLowerCase(), nationality: i.nationality, requests: i.requests || null, arrivalTime: i.arrivalTime ?? null, offers: i.offers };
    await trx.updateTable('booking_hold').set({ guest_name: g.name, guest_phone: g.phone, guest_email: g.email, guest_nationality: g.nationality, requests: g.requests, arrival_time: g.arrivalTime, offers: g.offers }).where('id', '=', h.id).execute();
    const held = { ...h, guest_name: g.name, guest_phone: g.phone, guest_email: g.email, guest_nationality: g.nationality, requests: g.requests, arrival_time: g.arrivalTime, offers: g.offers };
    // not here whether the guest is marked "do not rent": the answer would tell anyone who typed a number or email whether that person is on the
    // list. Confirming checks it (docs/booking-page-security.md, T5).
    const priced = await this.price(trx, at, h, residencyOf(g.nationality, await homeCountry(trx)));
    const trial = await this.trial(trx, at, h, priced, g);
    if (typeof trial === 'string') return this.callBack(trx, at, held, g, trial);
    return { ...(await this.holds.view(trx, held)), summary: await this.summary(trx, at, priced, trial) };
  }

  /** Books the held rooms for the guest, paid at the hotel or by bank transfer, at the total the guest last saw. */
  async confirm(trx: Trx, at: Place, token: string, i: z.infer<typeof ConfirmBody>) {
    const now = this.clock.now();
    const h = await this.holds.find(trx, at.propertyId, token, true);
    if (h.status === 'CONVERTED') {
      if (!h.reservation_id || !h.ended_at || now - h.ended_at.getTime() > REPLAY_MS) throw GONE();
      return { ...(await this.answer(trx, at, h.reservation_id)), replayed: true };
    }
    if (h.status === 'CALL_BACK') return { ...(await this.callUs(trx, at, h)), replayed: true };
    if (h.status !== 'ACTIVE' || h.expires_at.getTime() <= now) throw ENDED();
    if (!h.guest_name || !h.guest_phone || !h.guest_email || !h.guest_nationality) throw fail(422, 'DETAILS_NEEDED', 'Give your details first.');
    const g: Guest = { name: h.guest_name, phone: h.guest_phone, email: h.guest_email, nationality: h.guest_nationality, requests: h.requests, arrivalTime: h.arrival_time ? String(h.arrival_time).slice(0, 5) : null, offers: h.offers };

    const p = await trx.selectFrom('property').select(['timezone', 'business_date', 'currency']).where('id', '=', at.propertyId).executeTakeFirstOrThrow();
    const stay = await trx.selectFrom('booking_hold_line').select(['arrival', 'departure']).where('hold_id', '=', h.id).orderBy('line_no').executeTakeFirstOrThrow();
    const closed = closedFor(p, at.settings, stay.arrival, stay.departure, now);
    if (closed) throw fail(409, closed.code, closed.message);
    if (i.pay === 'AT_HOTEL' ? !at.settings.pay_at_hotel : !transferOk(at.settings, p.timezone, stay.arrival, now))
      throw fail(422, 'PAYMENT_NOT_OFFERED', i.pay === 'AT_HOTEL' ? 'This hotel asks for payment by bank transfer.' : 'Bank transfer is not offered for these dates. Pay at the hotel, or call us.');

    await this.holds.mayBook(trx, h);
    const blocked = await this.doNotRent(trx, g);
    if (blocked) return this.callBack(trx, at, h, g, blocked);
    const priced = await this.price(trx, at, h, residencyOf(g.nationality, await homeCountry(trx)));
    const total = priced.reduce((a, x) => a + x.price.subtotalMinor + x.price.taxMinor, 0n);
    if (Money.parse(i.total, p.currency).minor !== total) {
      const trial = await this.trial(trx, at, h, priced, g);
      if (typeof trial === 'string') return this.callBack(trx, at, h, g, trial);
      throw fail(409, 'PRICE_CHANGED', `The price has changed since you saw it: the total is now ${Money.ofMinor(total, p.currency).toDecimalString()} ${p.currency}. Check it, and confirm again.`,
        { summary: await this.summary(trx, at, priced, trial) });
    }

    // the transfer must arrive by the time the page showed: within the branch's hours, and by the end of the day before arrival at the latest
    const minutes = Math.floor((transferDeadline(at.settings, p.timezone, stay.arrival, now) - now) / 60_000);
    const book = (transfer: boolean) => this.undoable(trx, 'booking_page_book', async () => {
      await this.holds.giveBack(trx, h);
      return this.res.createIn(trx, at.propertyId, null, this.input(priced, g, transfer ? minutes : null));
    });
    let made: Awaited<ReturnType<ReservationsService['createIn']>>;
    try {
      try { made = await book(i.pay === 'TRANSFER'); }
      catch (e) { if (i.pay !== 'TRANSFER' || codeOf(e) !== 'NO_ADVANCE_NEEDED') throw e; made = await book(false); }   // nothing to wait for: confirmed at once
    } catch (e) {
      const why = deskMustCall(e);
      if (why) return this.callBack(trx, at, h, g, why);
      throw plain(e);
    }
    await trx.updateTable('booking_hold').set({ status: 'CONVERTED', reservation_id: made.id, ended_at: new Date(now), language: i.language, ...NO_GUEST }).where('id', '=', h.id).execute();
    if (g.offers) {                                                         // a yes to offers by each way the words name; the guest's latest word stands
      const yes = { granted: true, source: 'BOOKING_PAGE' as const, recorded_by: null, recorded_at: new Date(now), words: i.language === 'ur' ? OFFERS_WORDS_UR : OFFERS_WORDS, reservation_id: made.id };
      await trx.insertInto('guest_consent').values(OFFERS_BY.map((channel) => ({ tenant_id: currentTenant().tenantId, guest_id: made.guest.id, channel, purpose: 'MARKETING' as const, ...yes })))
        .onConflict((oc) => oc.columns(['tenant_id', 'guest_id', 'channel', 'purpose']).doUpdateSet(yes)).execute();
    }
    return { ...(await this.answer(trx, at, made.id)), replayed: false };
  }

  // ───────── the parts ─────────

  /** The hold, locked, if it is still open. */
  private async open(trx: Trx, at: Place, token: string) {
    const h = await this.holds.find(trx, at.propertyId, token, true);
    if (h.status !== 'ACTIVE' || h.expires_at.getTime() <= this.clock.now()) throw ENDED();
    return h;
  }

  /** A guest marked "do not rent" with the same mobile or email. The reason is for staff; the guest never sees it. */
  private async doNotRent(trx: Trx, g: Guest) {
    const norm = normalizePhone(g.phone, await homeCountry(trx));
    const hit = await trx.selectFrom('guest').select('id').where('do_not_rent', '=', true)
      .where((eb) => eb.or([...(norm ? [eb('phone_norm', '=', norm)] : []), eb(sql<string>`lower(email)`, '=', g.email.toLowerCase())])).limit(1).executeTakeFirst();
    return hit ? 'The mobile number or email matches a guest marked "do not rent".' : null;
  }

  /** Each held room priced again today for the guest's residency. A price that no longer sells, or is for other guests, sends them back to search. */
  private async price(trx: Trx, at: Place, h: { id: string }, residency: Residency): Promise<Priced> {
    const lines = await trx.selectFrom('booking_hold_line').select(['line_no', 'room_type_id', 'rate_plan_id', 'arrival', 'departure', 'adults', 'children', 'residency', 'subtotal_minor']).where('hold_id', '=', h.id).orderBy('line_no').execute();
    const out: Priced = [];
    for (const l of lines) {
      const r = await this.rates.pagePrice(trx, at.propertyId, l.rate_plan_id, { roomTypeId: l.room_type_id, arrival: l.arrival, departure: l.departure, adults: l.adults, children: l.children, residency });
      if (!r.sellable) {
        const local = r.reasons.includes('RESIDENCY_MISMATCH') ? localGuest(await homeCountry(trx)) : '';
        if (local) throw fail(409, 'RESIDENCY_CHANGED', residency === 'NON_RESIDENT'
          ? `The prices you chose are for ${local} guests. Guests of other nationalities have their own prices: go back and search again as a guest from abroad.`
          : `The prices you chose are for guests from abroad. Go back and search again as a ${local} guest.`, { residency });
        throw fail(409, 'NOT_SELLABLE', 'This price is no longer available for your dates. Go back and search again.');
      }
      out.push({ line: { ...l, subtotal_minor: String(l.subtotal_minor) }, residency, price: r });
    }
    return out;
  }

  /** What the guest will pay, room by room and in all; whether it differs from what they held; and how each way to pay would go. */
  private async summary(trx: Trx, at: Place, priced: Priced, trial: { requiredMinor: bigint; dueAt: Date | null }) {
    const p = await trx.selectFrom('property').select(['timezone', 'currency', 'phone']).where('id', '=', at.propertyId).executeTakeFirstOrThrow();
    const cur = p.currency; const dec = (m: bigint) => Money.ofMinor(m, cur).toDecimalString();
    const now = this.clock.now(); const arrival = priced[0]!.line.arrival;
    const beforeTax = priced.reduce((a, x) => a + x.price.subtotalMinor, 0n), tax = priced.reduce((a, x) => a + x.price.taxMinor, 0n);
    const held = priced.reduce((a, x) => a + BigInt(x.line.subtotal_minor), 0n);
    const otherResidency = priced.some((x) => x.line.residency !== x.residency);
    const changed = beforeTax !== held || otherResidency;
    const transfer = transferOk(at.settings, p.timezone, arrival, now);
    const transferBy = transfer ? transferDeadline(at.settings, p.timezone, arrival, now) : null;
    const advance = trial.requiredMinor > 0n ? dec(trial.requiredMinor) : null;
    return {
      currency: cur,
      rooms: priced.map((x) => ({ lineNo: x.line.line_no, beforeTax: dec(x.price.subtotalMinor), tax: dec(x.price.taxMinor), total: dec(x.price.subtotalMinor + x.price.taxMinor),
        taxes: x.price.taxes.map((t) => ({ name: t.code, percent: t.rateBp / 100, amount: dec(t.taxMinor) })) })),
      beforeTax: dec(beforeTax), tax: dec(tax), total: dec(beforeTax + tax),
      priceChanged: changed ? { heldBeforeTax: dec(held), message: otherResidency ? 'The price is for your nationality, so it differs from the one you chose.' : 'The price has changed since you chose these rooms.' } : null,
      pay: {
        atHotel: at.settings.pay_at_hotel ? { advance, payBy: advance ? trial.dueAt?.toISOString() ?? null : null } : null,
        // the time the transfer must arrive by, as the booking will have it: sooner than the branch's hours when arrival is near
        bankTransfer: transferBy !== null ? { amount: advance, payBy: new Date(transferBy).toISOString(), payWithinHours: Math.floor((transferBy - now) / 3_600_000), confirmedWhenPaid: !!advance } : null,
      },
    };
  }

  /**
   * The booking made and undone: the advance the branch's payment rules would ask of this guest for this stay, exactly as confirming would decide it.
   * A string instead when the desk must finish the booking (B-10).
   */
  private async trial(trx: Trx, at: Place, h: { id: string; property_id: string }, priced: Priced, g: Guest): Promise<{ requiredMinor: bigint; dueAt: Date | null } | string> {
    await sql`SAVEPOINT booking_page_trial`.execute(trx);
    try {
      await this.holds.giveBack(trx, h);
      const made = await this.res.createIn(trx, at.propertyId, null, this.input(priced, g, null));
      const t = await trx.selectFrom('reservation_payment_terms').select(['required_minor', 'due_at']).where('reservation_id', '=', made.id).orderBy('version', 'desc').limit(1).executeTakeFirstOrThrow();
      return { requiredMinor: BigInt(t.required_minor), dueAt: t.due_at ? new Date(t.due_at) : null };
    } catch (e) {
      const why = deskMustCall(e);
      if (why) return why;
      throw plain(e);
    } finally {
      await sql`ROLLBACK TO SAVEPOINT booking_page_trial`.execute(trx);
    }
  }

  /** Runs `fn` so that, if it fails, everything it wrote is undone and the transaction can go on. */
  private async undoable<T>(trx: Trx, name: string, fn: () => Promise<T>): Promise<T> {
    await sql.raw(`SAVEPOINT ${name}`).execute(trx);
    try { const r = await fn(); await sql.raw(`RELEASE SAVEPOINT ${name}`).execute(trx); return r; }
    catch (e) { await sql.raw(`ROLLBACK TO SAVEPOINT ${name}`).execute(trx); throw e; }
  }

  private input(priced: Priced, g: Guest, transferMinutes: number | null): z.infer<typeof CreateReservation> {
    return {
      // a new guest record each time: a web booking never sees, or is stopped by, another guest's details (change 4)
      guest: { fullName: g.name, phone: g.phone, email: g.email, nationality: g.nationality, vip: false, allowDuplicate: true },
      lines: priced.map((x) => ({ quoteToken: x.price.quoteToken })), source: 'WEBSITE',
      ...(transferMinutes !== null ? { hold: { minutes: transferMinutes }, confirmOnPayment: true } : {}),
      ...(g.requests ? { specialRequests: g.requests } : {}), ...(g.arrivalTime ? { expectedArrival: g.arrivalTime } : {}),
    } as z.infer<typeof CreateReservation>;
  }

  /** What the guest is told once booked, and again if they ask with the same hold: the number, the stay, and how to pay. */
  private async answer(trx: Trx, at: Place, reservationId: string) {
    const r = await trx.selectFrom('reservation').select(['id', 'confirmation_no', 'status', 'currency', 'deposit_required_minor', 'deposit_paid_minor', 'guarantee_deadline', 'option_expires_at', 'confirm_on_payment', 'at_risk'])
      .where('id', '=', reservationId).executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('reservation_room as l').innerJoin('room_type as t', (j) => j.onRef('t.tenant_id', '=', 'l.tenant_id').onRef('t.id', '=', 'l.room_type_id'))
      .select(['l.line_no', 't.name', 'l.arrival', 'l.departure', 'l.adults', 'l.children', 'l.total_minor']).where('l.reservation_id', '=', reservationId).orderBy('l.line_no').execute();
    const dec = (m: string | bigint) => Money.ofMinor(BigInt(m), r.currency).toDecimalString();
    const due = BigInt(r.deposit_required_minor) - BigInt(r.deposit_paid_minor);
    const waiting = r.status === 'OPTION' && r.confirm_on_payment;
    const account = due > 0n ? await transferAccountOf(trx, at.propertyId) : null;
    const token = await guestTokenIn(trx, at.propertyId, reservationId, new Date(this.clock.now()));
    return {
      status: r.status === 'OPTION' ? 'AWAITING_TRANSFER' : r.status, confirmationNo: r.confirmation_no, currency: r.currency,
      rooms: lines.map((l) => ({ roomType: l.name, arrival: l.arrival, departure: l.departure, adults: l.adults, children: l.children, beforeTax: dec(l.total_minor) })),
      // how to pay what is asked in advance: the amount, by when, and the account in full with the booking number to quote
      advance: due > 0n ? { amount: dec(due), payBy: (waiting ? r.option_expires_at : r.guarantee_deadline)?.toISOString() ?? null, confirmsBooking: waiting,
        transferTo: account ? { bank: account.bank, branch: account.branch, title: account.title, accountNumber: account.accountNumber, iban: account.iban, reference: r.confirmation_no } : null } : null,
      guestPage: token ? guestPageLink(token) : null,     // in the staff app: in full once the page has an address of its own
    };
  }

  /** The desk finishes this one by phone (B-10): a call-back request with the guest's details and, for staff only, why. The rooms go back to sale. */
  private async callBack(trx: Trx, at: Place, h: HoldRow, g: Guest, why: string) {
    const lines = await trx.selectFrom('booking_hold_line as l').innerJoin('room_type as t', (j) => j.onRef('t.tenant_id', '=', 'l.tenant_id').onRef('t.id', '=', 'l.room_type_id'))
      .select(['t.name', 'l.arrival', 'l.departure', 'l.adults', 'l.children']).where('l.hold_id', '=', h.id).orderBy('l.line_no').execute();
    const first = lines[0]!;
    const rooms = lines.map((l) => l.name).join(', ');
    const topic = `Booking page: ${lines.length} room${lines.length === 1 ? '' : 's'} (${rooms}), ${first.arrival} to ${first.departure}, ${g.email}, nationality ${g.nationality}. Not booked: ${why}`.slice(0, 500);
    const row = await trx.insertInto('callback_request').values({ tenant_id: currentTenant().tenantId, property_id: at.propertyId, connection_id: null, name: g.name.slice(0, 120), phone: normalizePhone(g.phone, await homeCountry(trx)) ?? g.phone,
      phone_source: 'GIVEN', topic, preferred_time: null, arrival: first.arrival, departure: first.departure, guests: lines.reduce((a, l) => a + l.adults + l.children, 0), language: null }).returning(['id']).executeTakeFirstOrThrow();
    await this.audit.record(trx, { action: 'callback.request', resourceType: 'callback_request', resourceId: row.id, propertyId: at.propertyId, after: { source: 'BOOKING_PAGE' } });
    await this.outbox.publish(trx, { aggregateType: 'callback_request', aggregateId: row.id, eventType: 'CallbackRequested', propertyId: at.propertyId, payload: { callbackId: row.id } });
    await this.holds.giveBack(trx, h);
    await trx.updateTable('booking_hold').set({ status: 'CALL_BACK', callback_id: row.id, ended_at: new Date(this.clock.now()), ...NO_GUEST }).where('id', '=', h.id).execute();
    return { ...(await this.callUs(trx, at, { callback_id: row.id })), replayed: false };
  }
  /** The same words for every reason: the guest is never told why. */
  private async callUs(trx: Trx, at: Place, h: { callback_id: string | null }) {
    const cb = h.callback_id ? await trx.selectFrom('callback_request').select(['id', 'phone']).where('id', '=', h.callback_id).executeTakeFirst() : undefined;
    const p = await trx.selectFrom('property').select(['phone']).where('id', '=', at.propertyId).executeTakeFirstOrThrow();
    return {
      status: 'CALL_US' as const, reference: cb ? cb.id.slice(0, 8).toUpperCase() : null, phoneEnding: cb ? cb.phone.slice(-4) : null, hotelPhone: p.phone,
      message: `Thank you. We need to finish this booking with you ourselves: we will call you soon${cb ? ` on the number ending ${cb.phone.slice(-4)}` : ''}. Nothing has been booked or charged yet.${p.phone ? ` You can also call us on ${p.phone}.` : ''}`,
    };
  }
}
