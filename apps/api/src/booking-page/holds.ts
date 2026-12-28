import { createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';
import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { AvailabilityError, HorizonError, InventoryService } from '../inventory/inventory.service.js';
import { QuoteSigner, type QuoteClaims } from '../rates/quote-signer.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { BookingPageService, closedFor, type Place } from './booking-page.service.js';
import { unpaidRoomsLeft } from './unpaid.js';
import { visitorAddress } from './visitor.js';

type Trx = Transaction<DB>;
/** At most this many open holds per visitor (F §F.3.5). */
export const HOLDS_PER_VISITOR = 3;
/**
 * Web holds never take more than this share of a room type's rooms on a night, and always at least one room, so a script cannot empty the hotel.
 * One hold alone may take every room the search offered it: the share limits holds made beside other guests' holds, not a guest booking several rooms.
 */
export const WEB_SHARE_PCT = 20;
/**
 * In one day, one visitor (one address, or one IPv6 /64) may hold rooms at one business this many times, and book this many times. Well above
 * what guests sharing a mobile network's address need, and far below what a script would use to fill the hotel or keep the web's share held
 * (docs/booking-page-security.md, T2 and T3).
 */
export const HOLDS_PER_VISITOR_PER_DAY = 40;
export const BOOKINGS_PER_VISITOR_PER_DAY = 10;
const DAY_MS = 86_400_000;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const GONE = () => new NotFoundException({ code: 'NOT_FOUND', message: 'This hold was not found. Search again.' });
const TAKEN = () => fail(409, 'NOT_AVAILABLE', 'Someone has just taken these rooms. Search again for what is free.');
/** The page's share of rooms for bookings with nothing paid is taken on these nights: only the hotel can still book them. */
const FULL_HERE = () => fail(409, 'FULL_ONLINE', 'These rooms cannot be booked online for these dates any more. Call us: we may still have a room.');
const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

export const HoldBody = z.object({ rooms: z.array(z.object({ priceToken: z.string().min(20).max(4000) }).strict()).min(1).max(10) }).strict();
export const HoldToken = z.string().regex(/^[A-Za-z0-9_-]{22}$/);

export interface HoldRow { id: string; property_id: string; status: string; expires_at: Date; currency: string; reservation_id: string | null; callback_id: string | null; ended_at: Date | null; visitor?: string | null;
  guest_name: string | null; guest_phone: string | null; guest_email: string | null; guest_nationality: string | null; requests: string | null; arrival_time: string | null; offers: boolean }
/** The guest's details on a hold, cleared once it ends. */
export const NO_GUEST = { guest_name: null, guest_phone: null, guest_email: null, guest_nationality: null, requests: null, arrival_time: null, offers: false } as const;
/** The words of the offers box, kept with the guest's yes. */
export const OFFERS_WORDS = 'Send me offers and news from this hotel by WhatsApp, SMS or email. I can ask you to stop at any time.';
/** The ways to reach the guest that OFFERS_WORDS names: a yes is kept for each. */
export const OFFERS_BY = ['WHATSAPP', 'SMS', 'EMAIL'] as const;
export const OFFERS_WORDS_UR = 'مجھے اس ہوٹل کی پیشکشیں اور خبریں واٹس ایپ، ایس ایم ایس یا ای میل پر بھیجیں۔ میں کسی بھی وقت بند کروا سکتا/سکتی ہوں۔';

/**
 * The booking page's hold: the rooms a visitor chose are taken from sale for a few minutes while they give their details (docs/booking-page.md,
 * step 2). The room count falls at the hold and comes back when it ends: released by the visitor, or run out, within a minute. A hold belongs to
 * whoever has its token; the database keeps only the token's hash, and the visitor only as a keyed hash of their address.
 */
@Injectable()
export class BookingHoldService {
  private readonly key = Buffer.from(hkdfSync('sha256', Buffer.from(process.env.APP_ENCRYPTION_KEY ?? '', 'base64'), Buffer.alloc(0), 'hos-booking-visitor-v1', 32));
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(InventoryService) private readonly inv: InventoryService,
    @Inject(QuoteSigner) private readonly signer: QuoteSigner,
    @Inject(BookingPageService) private readonly pages: BookingPageService,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  /** The same visitor at one business always gives the same value; it cannot be turned back into the address, nor matched across businesses. */
  private visitorOf(ip: string | undefined) { return createHmac('sha256', this.key).update(`${currentTenant().tenantId}|${visitorAddress(ip)}`).digest('hex'); }   // an IPv6 visitor by their /64

  /** Takes the rooms of the chosen price tokens, one room each, for the page's hold time. */
  async create(trx: Trx, at: Place, tokens: string[], ip: string | undefined) {
    const { propertyId, settings: s } = at; const now = this.clock.now();
    if (tokens.length > s.max_rooms) throw fail(422, 'TOO_MANY_ROOMS', `For more than ${s.max_rooms} room${s.max_rooms === 1 ? '' : 's'}, please call us.`);
    const plans = new Map((await this.pages.shownPlans(trx, propertyId, s)).map((x) => [x.id, x]));
    const invalid = () => fail(422, 'QUOTE_INVALID', 'These prices have expired. Search again.');
    const claims: QuoteClaims[] = tokens.map((t) => { try { return this.signer.verify(t, now); } catch { throw invalid(); } });
    // only prices this page offered: its own, public and direct, as the search priced them, with nothing taken off
    for (const c of claims) if (c.propertyId !== propertyId || c.channel !== 'DIRECT' || c.companyId || c.discountPct !== 0 || c.extraBeds !== 0 || c.approvalId || c.nightBp || c.discountAmountMinor || c.nightCutsMinor || !plans.has(c.planId)) throw invalid();
    const [first] = claims as [QuoteClaims];
    if (claims.some((c) => c.arrival !== first.arrival || c.departure !== first.departure || c.residency !== first.residency)) throw fail(422, 'MIXED_STAYS', 'All rooms of one booking are for the same dates. Book other dates separately.');
    const p = await trx.selectFrom('property').select(['timezone', 'business_date', 'currency']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const closed = closedFor(p, s, first.arrival, first.departure, now);
    if (closed) throw fail(409, closed.code, closed.message);

    // one visitor at a time, on every server: the count of their open holds cannot be raced past
    const visitor = this.visitorOf(ip);
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`booking-hold|${currentTenant().tenantId}|${visitor}`}, 0))`.execute(trx);
    const open = await trx.selectFrom('booking_hold').select(({ fn }) => fn.countAll<string>().as('n')).where('visitor', '=', visitor).where('status', '=', 'ACTIVE').where('expires_at', '>', new Date(now)).executeTakeFirstOrThrow();
    const today = await trx.selectFrom('booking_hold').select(({ fn }) => fn.countAll<string>().as('n')).where('visitor', '=', visitor).where('created_at', '>', new Date(now - DAY_MS)).executeTakeFirstOrThrow();
    if (Number(today.n) >= HOLDS_PER_VISITOR_PER_DAY) throw fail(429, 'HOLDS_TODAY', 'You have held rooms here many times today. Call us to book, or try again tomorrow.');
    if (Number(open.n) >= HOLDS_PER_VISITOR) throw fail(429, 'TOO_MANY_HOLDS', 'You are already holding rooms in other windows. Finish or cancel one of those bookings first, or wait a few minutes.');

    const types = [...new Set(claims.map((c) => c.roomTypeId))];
    await this.inv.lockNights(trx, propertyId, types, first.arrival, first.departure);            // every room type of the stay at once, in a fixed order: no deadlocks between holds
    const token = randomBytes(16).toString('base64url'); const expiresAt = new Date(now + s.hold_minutes * 60_000);
    const hold = await trx.insertInto('booking_hold').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, token_hash: hashOf(token), expires_at: expiresAt, visitor, currency: p.currency, created_at: new Date(now) })
      .returning('id').executeTakeFirstOrThrow();
    await trx.insertInto('booking_hold_line').values(claims.map((c, k) => ({ tenant_id: currentTenant().tenantId, hold_id: hold.id, line_no: k + 1, property_id: propertyId, room_type_id: c.roomTypeId, rate_plan_id: c.planId,
      arrival: c.arrival, departure: c.departure, adults: c.adults, children: c.children, residency: c.residency as 'RESIDENT' | 'NON_RESIDENT', subtotal_minor: c.subtotalMinor, deposit_minor: c.depositDueMinor, nights_hash: c.nightsHash }))).execute();
    try {
      for (const c of claims) await this.inv.hold(trx, { propertyId, roomTypeId: c.roomTypeId, arrival: c.arrival, departure: c.departure, rooms: 1, ref: { type: 'booking_hold', id: hold.id } });
    } catch (e) { if (e instanceof AvailabilityError || e instanceof HorizonError) throw TAKEN(); throw e; }
    await this.withinShare(trx, propertyId, hold.id, types, first.arrival, first.departure);
    // with this hold counted: bookings with nothing paid, and open holds, keep within the manager's share of each room type (T2). Unlike the
    // share above, a guest's own several rooms count here too: the owner's share is of bookings not yet paid, whoever makes them.
    const unpaid = await unpaidRoomsLeft(trx, propertyId, types, first.arrival, first.departure, s.unpaid_share_pct);
    if (types.some((t) => (unpaid.get(t) ?? 0) < 0)) throw FULL_HERE();
    return { token, ...(await this.view(trx, { id: hold.id, property_id: propertyId, status: 'ACTIVE', expires_at: expiresAt, currency: p.currency, reservation_id: null, callback_id: null, ended_at: null, ...NO_GUEST })) };
  }

  /**
   * After the hold: on no night may open web holds take more than their share of the room type's rooms, unless this hold is the only one there
   * (a guest's several rooms are not held against each other). So a hold is refused only when other guests' holds are there too. The nights
   * are locked, so this holds across servers.
   */
  private async withinShare(trx: Trx, propertyId: string, holdId: string, types: string[], from: string, to: string) {
    const over = await sql<{ d: string }>`
      WITH web AS (
        SELECT l.room_type_id, l.arrival + g AS d, count(*)::int AS n, (count(*) FILTER (WHERE h.id = ${holdId}))::int AS mine
        FROM booking_hold_line l JOIN booking_hold h ON h.tenant_id = l.tenant_id AND h.id = l.hold_id
          CROSS JOIN LATERAL generate_series(0, l.departure - l.arrival - 1) g
        WHERE h.tenant_id = ${currentTenant().tenantId} AND h.property_id = ${propertyId} AND h.status = 'ACTIVE' AND l.room_type_id IN (${sql.join(types)}) AND l.arrival < ${to}::date AND l.departure > ${from}::date
        GROUP BY 1, 2)
      SELECT w.d::text AS d FROM web w JOIN inventory_day i ON i.tenant_id = ${currentTenant().tenantId} AND i.property_id = ${propertyId} AND i.room_type_id = w.room_type_id AND i.business_date = w.d
      WHERE w.d >= ${from}::date AND w.d < ${to}::date AND w.n > greatest(1, w.mine, ceil((i.physical - i.out_of_order - i.out_of_service) * ${WEB_SHARE_PCT} / 100.0)::int) LIMIT 1`.execute(trx);
    if (over.rows.length) throw fail(409, 'ROOMS_BUSY', 'Other guests are booking these rooms right now. Try again in a few minutes, or call us.');
  }

  /** What the page shows of a hold: its rooms, dates and prices, how long it has left, and the details the guest has given so far. */
  async view(trx: Trx, h: HoldRow) {
    const lines = await trx.selectFrom('booking_hold_line as l').innerJoin('room_type as t', (j) => j.onRef('t.tenant_id', '=', 'l.tenant_id').onRef('t.id', '=', 'l.room_type_id'))
      .innerJoin('rate_plan as r', (j) => j.onRef('r.tenant_id', '=', 'l.tenant_id').onRef('r.id', '=', 'l.rate_plan_id'))
      .select(['l.line_no', 'l.room_type_id', 't.name as room', 'r.name as price', 'r.meal_plan', 'l.arrival', 'l.departure', 'l.adults', 'l.children', 'l.subtotal_minor', 'l.deposit_minor'])
      .where('l.hold_id', '=', h.id).orderBy('l.line_no').execute();
    const now = this.clock.now(); const ended = h.status !== 'ACTIVE' || h.expires_at.getTime() <= now;
    const dec = (m: string | bigint) => Money.ofMinor(BigInt(m), h.currency).toDecimalString();
    return {
      status: h.status === 'ACTIVE' && ended ? 'EXPIRED' : h.status, expiresAt: h.expires_at.toISOString(), secondsLeft: ended ? 0 : Math.ceil((h.expires_at.getTime() - now) / 1000), currency: h.currency,
      rooms: lines.map((l) => ({ roomType: { id: l.room_type_id, name: l.room }, price: { name: l.price, meals: l.meal_plan }, arrival: l.arrival, departure: l.departure, adults: l.adults, children: l.children,
        beforeTax: dec(l.subtotal_minor), deposit: BigInt(l.deposit_minor) > 0n ? dec(l.deposit_minor) : null })),
      guest: h.guest_name ? { fullName: h.guest_name, phone: h.guest_phone, email: h.guest_email, nationality: h.guest_nationality, requests: h.requests, arrivalTime: h.arrival_time ? String(h.arrival_time).slice(0, 5) : null, offers: h.offers } : null,
      offersWords: { en: OFFERS_WORDS, ur: OFFERS_WORDS_UR },
    };
  }

  async find(trx: Trx, propertyId: string, token: string, lock = false) {
    let q = trx.selectFrom('booking_hold').select(['id', 'property_id', 'status', 'expires_at', 'currency', 'visitor', 'reservation_id', 'callback_id', 'ended_at', 'guest_name', 'guest_phone', 'guest_email', 'guest_nationality', 'requests', 'arrival_time', 'offers'])
      .where('token_hash', '=', hashOf(token)).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const h = await q.executeTakeFirst();
    if (!h) throw GONE();
    return h as HoldRow;
  }

  async read(trx: Trx, at: Place, token: string) { return this.view(trx, await this.find(trx, at.propertyId, token)); }

  /** The visitor goes back or leaves: the rooms return to sale at once. An ended hold stays ended. */
  async release(trx: Trx, at: Place, token: string) {
    const h = await this.find(trx, at.propertyId, token, true);
    if (h.status === 'ACTIVE') await this.end(trx, h, 'RELEASED');
  }

  /** Gives the hold's rooms back to sale; the hold itself is left as it is. The caller has locked the hold. */
  async giveBack(trx: Trx, h: { id: string; property_id: string }) {
    const lines = await trx.selectFrom('booking_hold_line').select(['room_type_id', 'arrival', 'departure']).where('hold_id', '=', h.id).orderBy('line_no').execute();
    if (lines.length) await this.inv.lockNights(trx, h.property_id, lines.map((l) => l.room_type_id), lines.map((l) => l.arrival).sort()[0]!, lines.map((l) => l.departure).sort()[lines.length - 1]!);
    for (const l of lines) await this.inv.releaseHold(trx, { propertyId: h.property_id, roomTypeId: l.room_type_id, arrival: l.arrival, departure: l.departure, rooms: 1, ref: { type: 'booking_hold', id: h.id } });
  }
  /** Before a hold is booked: the visitor who held it may book only so many times a day here. One visitor at a time, as for holding. */
  async mayBook(trx: Trx, h: { visitor?: string | null }) {
    if (!h.visitor) return;
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`booking-hold|${currentTenant().tenantId}|${h.visitor}`}, 0))`.execute(trx);
    const booked = await trx.selectFrom('booking_hold').select(({ fn }) => fn.countAll<string>().as('n')).where('visitor', '=', h.visitor).where('status', '=', 'CONVERTED')
      .where('ended_at', '>', new Date(this.clock.now() - DAY_MS)).executeTakeFirstOrThrow();
    if (Number(booked.n) >= BOOKINGS_PER_VISITOR_PER_DAY) throw fail(429, 'BOOKINGS_TODAY', 'You have made several bookings here today. To book more, call us.');
  }
  /** Gives the hold's rooms back and closes it, forgetting the guest's details. The caller has locked the hold. */
  private async end(trx: Trx, h: { id: string; property_id: string }, status: 'RELEASED' | 'EXPIRED') {
    await this.giveBack(trx, h);
    await trx.updateTable('booking_hold').set({ status, ended_at: new Date(this.clock.now()), ...NO_GUEST }).where('id', '=', h.id).execute();
  }

  /**
   * For the 30-second job, inside one business: holds whose time is up give their rooms back, each in its own transaction. A hold another
   * server is ending at the same moment is skipped; one that cannot be ended does not stop the others, and the first error is thrown at the end.
   */
  async expire(): Promise<{ expired: number }> {
    const now = new Date(this.clock.now());
    const due = await this.tdb.tx((trx) => trx.selectFrom('booking_hold').select('id').where('status', '=', 'ACTIVE').where('expires_at', '<=', now).orderBy('expires_at').orderBy('id').limit(500).execute());
    let expired = 0; let failure: unknown = null;
    for (const d of due) {
      try {
        await this.tdb.tx(async (trx) => {
          const h = await trx.selectFrom('booking_hold').select(['id', 'property_id', 'status', 'expires_at']).where('id', '=', d.id).forUpdate().skipLocked().executeTakeFirst();
          if (!h || h.status !== 'ACTIVE' || h.expires_at > now) return;
          await this.end(trx, h, 'EXPIRED'); expired++;
        });
      } catch (e) { failure ??= e; }
    }
    // the keyed hash of each visitor's address is kept one day after their hold ends, for the day's limits, and then forgotten
    await this.tdb.tx((trx) => trx.updateTable('booking_hold').set({ visitor: null }).where('visitor', 'is not', null).where('status', '<>', 'ACTIVE')
      .where('ended_at', '<', new Date(now.getTime() - DAY_MS)).execute());
    if (failure) throw failure;
    return { expired };
  }
}
