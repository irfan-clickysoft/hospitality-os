import { createHmac, hkdfSync } from 'node:crypto';
import { ConflictException, HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import { resolveTenantBySlug, type DB } from '@hos/db';
import { Money, addDays, civilDateIn, diffDays, zonedToUtcMs } from '@hos/domain-types';
import { policyWords, policyWordsUr, type CancellationRule, type DepositRule, type NoShowRule } from '@hos/rates';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { DB_APP } from '../db/db.module.js';
import { TenantDb } from '../db/tenant-db.js';
import { MailService } from '../mail/mail.service.js';
import { mediaUrl } from '../media/media.service.js';
import { usableAt } from '../payment-accounts/payment-accounts.service.js';
import { forGuests } from '../property-setup/features.js';
import { readGuestInfo, rulesForGuests } from '../property-setup/guest-info.js';
import { RatesService } from '../rates/rates.service.js';
import { endOfDateIn } from '../reservations/reservations.service.js';
import { TermsService } from '../revenue-protect/terms.service.js';
import { currentTenant, runWithTenant } from '../tenancy/tenant-context.js';
import { WHY } from './emails.js';
import type { ChangeSettingsT, OfferSearchT } from './schemas.js';
import { liveHostIn, pageLinks } from './hotel-address.js';
import { CLOSED_BUSINESS, bookSite } from './site.js';
import { unpaidRoomsLeft } from './unpaid.js';
import { visitorAddress } from './visitor.js';

export type Trx = Transaction<DB>;
/** Whether a search is counted for the day (not the manager's preview, nor a test booking's), and the name the visitor's browser gives itself today, if it sent one. */
export type Count = { visit: string | null } | false;
/** One branch's day on the booking page, for the pilot (docs/booking-page-pilot.md). */
export interface PilotDay {
  day: string; searches: number; soldOut: number; visitors: number;
  /** Holds made that day, and how they ended: booked, ran out, the guest went back, the desk is to call. `open`: still holding rooms. */
  holds: number; booked: number; ranOut: number; wentBack: number; callBacks: number; open: number;
  /** Of that day's bookings paid by bank transfer: paid, lapsed (no transfer in time), still waiting, cancelled for another reason. */
  transfers: { made: number; paid: number; lapsed: number; waiting: number; cancelled: number };
}
const pct = (a: number, b: number) => (b > 0 ? Math.round((a * 1000) / b) / 10 : null);
/**
 * One answer for every address that has no open page: an unknown business or branch, a page that is OFF, in TEST or PAUSED, a branch not yet
 * live. The two page addresses of a business that is there then say whose it is and how to call it instead (notOnline).
 */
export const NO_PAGE = () => new NotFoundException({ code: 'NOT_FOUND', message: 'There is no booking page at this address.' });
/** The answer NO_PAGE gives: a page address that takes no bookings, for whatever reason. */
export const isNoPage = (e: unknown) => e instanceof NotFoundException && (e.getResponse() as { code?: string }).code === 'NOT_FOUND';
/** How to reach a hotel whose page does not take bookings: its name, and each branch's numbers (docs/booking-page-security.md, T12). */
export interface NotOnline {
  business: string;
  branches: Array<{ name: string; city: string | null; phone: string | null; landline: string | null; whatsapp: string | null }>;
  /** Another of its branches takes bookings online: the page of all branches has it. */
  elsewhere: boolean;
}
const CACHE_MS = 30_000, CACHE_MAX = 2_000, BOOK_AHEAD_DAYS = 365;
const SOLD_OUT = { code: 'SOLD_OUT', message: 'Nothing is free for these dates and guests. Try other dates, or call us.' };

export interface Settings {
  state: 'OFF' | 'TEST' | 'ON' | 'PAUSED'; hidden_plan_ids: string[]; hold_minutes: number; pay_at_hotel: boolean; bank_transfer: boolean; transfer_hours: number; transfer_min_days: number;
  same_day_until: string | null; max_rooms: number; max_nights: number; unpaid_share_pct: number; welcome: string | null; welcome_ur: string | null; direct_benefit: string | null; direct_benefit_ur: string | null; version: number;
  /** Not a setting: whether Finance has chosen a bank account this branch's guests can pay into by transfer (change 6). Without one, transfer is not offered. */
  transfer_account: boolean;
}
/** The settings of a branch that has never saved any: the founder's defaults of 26 December 2026 (B-2, B-7, B-8, B-9). */
const DEFAULTS: Settings = { state: 'OFF', hidden_plan_ids: [], hold_minutes: 15, pay_at_hotel: true, bank_transfer: true, transfer_hours: 24, transfer_min_days: 2, same_day_until: '18:00',
  max_rooms: 3, max_nights: 30, unpaid_share_pct: 50, welcome: null, welcome_ur: null, direct_benefit: null, direct_benefit_ur: null, version: 0, transfer_account: false };

const hhmm = (t: string | null) => (t ? String(t).slice(0, 5) : null);
const dec = (m: bigint, cur: string) => Money.ofMinor(m, cur).toDecimalString();
const plain = (s: Settings) => ({ state: s.state, hiddenPlanIds: s.hidden_plan_ids, holdMinutes: s.hold_minutes, payAtHotel: s.pay_at_hotel, bankTransfer: s.bank_transfer, transferHours: s.transfer_hours,
  transferMinDays: s.transfer_min_days, sameDayUntil: hhmm(s.same_day_until), maxRooms: s.max_rooms, maxNights: s.max_nights, unpaidSharePct: s.unpaid_share_pct, welcome: s.welcome, welcomeUr: s.welcome_ur,
  directBenefit: s.direct_benefit, directBenefitUr: s.direct_benefit_ur, version: s.version });

/**
 * The bank account this branch's guests pay into by transfer, in full, if Finance has chosen one and it can still take their money: a bank
 * account, open, used at this branch, in the branch's currency, with a title and an account number or IBAN to type. Otherwise null.
 */
export async function transferAccountOf(trx: Trx, propertyId: string) {
  const a = await trx.selectFrom('guest_bank_account as g').innerJoin('payment_account', (j) => j.onRef('payment_account.tenant_id', '=', 'g.tenant_id').onRef('payment_account.id', '=', 'g.payment_account_id'))
    .innerJoin('property as p', (j) => j.onRef('p.tenant_id', '=', 'g.tenant_id').onRef('p.id', '=', 'g.property_id'))
    .select(['payment_account.id', 'payment_account.name', 'payment_account.bank_name', 'payment_account.account_title', 'payment_account.account_number', 'payment_account.iban', 'payment_account.branch',
      'payment_account.kind', 'payment_account.status', 'payment_account.currency', 'p.currency as property_currency', usableAt(propertyId).as('usable')])
    .where('g.property_id', '=', propertyId).executeTakeFirst();
  if (!a || a.kind !== 'BANK' || a.status !== 'ACTIVE' || a.currency !== a.property_currency || !a.usable || !a.account_title || !(a.account_number || a.iban)) return null;
  return { id: a.id, bank: a.bank_name ?? a.name, branch: a.branch, title: a.account_title, accountNumber: a.account_number, iban: a.iban };
}


/** The least time a guest is given to pay by transfer: the least a manager can set (transfer_hours). With less time left, transfer is not offered. */
export const MIN_TRANSFER_MINUTES = 120;
/**
 * When a transfer the guest chooses now must have arrived: `transfer_hours` from now, but no later than the end of the day before arrival, as
 * for any hold. The page shows this time, and the booking lapses at it.
 */
export const transferDeadline = (s: Settings, timezone: string, arrival: string, now: number) => Math.min(now + s.transfer_hours * 3_600_000, endOfDateIn(timezone, addDays(arrival, -1)));
/** Bank transfer only when there is time for the money to arrive (B-7): arrival far enough ahead, and at least MIN_TRANSFER_MINUTES left to pay. */
export const transferOk = (s: Settings, timezone: string, arrival: string, now: number) => s.bank_transfer && s.transfer_account && diffDays(arrival, civilDateIn(timezone, now)) >= s.transfer_min_days
  && transferDeadline(s, timezone, arrival, now) - now >= MIN_TRANSFER_MINUTES * 60_000;

/**
 * Why a stay cannot be booked on the page right now, or null if it can: the same rules for the search and for a hold. The answer names no
 * internal reason, only what the visitor can do.
 */
export function closedFor(p: { timezone: string; business_date: string }, s: Settings, arrival: string, departure: string, now: number): { code: string; message: string } | null {
  const today = civilDateIn(p.timezone, now); const first = today > p.business_date ? today : p.business_date;
  if (arrival < first) return { code: 'DATE_CLOSED', message: 'Bookings for that date have closed. Choose a later date, or call us.' };
  if (diffDays(departure, arrival) > s.max_nights) return { code: 'TOO_LONG', message: `For stays longer than ${s.max_nights} nights, please call us: we will quote a long-stay price.` };
  if (arrival === today && (!s.same_day_until || now >= zonedToUtcMs(today, hhmm(s.same_day_until)!, p.timezone)))
    return { code: 'SAME_DAY_CLOSED', message: s.same_day_until ? `Bookings for tonight close at ${hhmm(s.same_day_until)}. Please call us.` : 'Bookings for tonight are not taken online. Please call us.' };
  if (!s.pay_at_hotel && !transferOk(s, p.timezone, arrival, now)) return { code: 'CALL_US', message: 'For arrivals this soon, please call us to book.' };
  return null;
}

/** Where a page is: the business, its branch and its settings. */
/** A rate plan's rules in words: English, with the Urdu alongside for a guest reading in Urdu. */
const bothWords = (r: Parameters<typeof policyWords>[0], currency: string, byPolicy = false) => {
  const en = policyWords(r, currency), ur = policyWordsUr(r, currency);
  // the branch's payment policies (Revenue Protect) decide the advance of each booking, which the next step shows: a price's own rule alone
  // would say "no deposit" where a policy asks for one, or name another amount (D-110)
  return byPolicy ? { ...en, deposit: POLICY_DEPOSIT.en, ur: { ...ur, deposit: POLICY_DEPOSIT.ur } } : { ...en, ur };
};
const POLICY_DEPOSIT = {
  en: 'Any advance this booking needs is shown on the next step, before you book.',
  ur: 'اس بُکنگ کے لیے کوئی پیشگی رقم درکار ہو تو وہ اگلے مرحلے میں، بُکنگ سے پہلے دکھائی جاتی ہے۔',
};

export interface Place { tenantId: string; propertyId: string; slug: string; settings: Settings }
/** One thing selling online needs (see `readiness`): its code, whether it is done, and how many things are missing and which. */
export interface OnlineCheck { code: string; done: boolean; count?: number; detail?: string }

/**
 * Each branch's public booking page (docs/booking-page.md). Staff set it up; anyone may read an ON page and search its prices without
 * signing in. Public answers carry only what a guest would see on the branch's own page: never notes, reasons, other plans or other businesses.
 */
@Injectable()
export class BookingPageService {
  private readonly cache = new Map<string, { at: number; value: unknown }>();
  private readonly seenKey = Buffer.from(hkdfSync('sha256', Buffer.from(process.env.APP_ENCRYPTION_KEY ?? '', 'base64'), Buffer.alloc(0), 'hos-booking-seen-v1', 32));
  constructor(
    @Inject(DB_APP) private readonly db: Kysely<DB>,
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(RatesService) private readonly rates: RatesService,
    @Inject(CLOCK) private readonly clock: ClockLike,
    @Inject(MailService) private readonly mail: MailService,
    @Inject(TermsService) private readonly terms: TermsService,
  ) {}

  /** Whether the branch's published payment policies decide each booking's advance (Revenue Protect), not only the price's own rule. */
  private async advanceByPolicy(trx: Trx, propertyId: string): Promise<boolean> {
    return (await this.terms.features(trx)).has('RP_POLICIES') && (await this.terms.publishedPolicies(trx, propertyId)).length > 0;
  }

  // ───────── staff: the branch's settings ─────────

  private async settingsOf(trx: Trx, propertyId: string): Promise<Settings> {
    const r = await trx.selectFrom('booking_page').selectAll().where('property_id', '=', propertyId).executeTakeFirst();
    return { ...((r ?? DEFAULTS) as Settings), transfer_account: !!(await transferAccountOf(trx, propertyId)) };
  }
  /** The prices the page shows: its public prices, less those the manager left off. */
  async shownPlans(trx: Trx, propertyId: string, s: Settings) { return (await this.publicPlans(trx, propertyId)).filter((x) => !s.hidden_plan_ids.includes(x.id)); }
  /** The public prices a page can offer: active, for everyone, sold direct, not tied to a company, and not one only a promotion code opens (the page has no box for a code). */
  private publicPlans(trx: Trx, propertyId: string) {
    return trx.selectFrom('rate_plan').select(['id', 'name', 'meal_plan', 'residency', 'cancellation_rule', 'no_show_rule', 'deposit_rule'])
      .where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('audience', '=', 'PUBLIC').where(sql<boolean>`'DIRECT' = ANY(channels)`).where(sql<boolean>`cardinality(company_ids) = 0`).where('promo_only', '=', false)
      .orderBy('sort_order').orderBy('code').execute();
  }
  private async branchOf(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['id', 'code', 'name', 'status']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }

  /** What the manager sees: the settings, the page's address, and which public prices it shows. */
  async settings(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.branchOf(trx, propertyId); const s = await this.settingsOf(trx, propertyId);
      const slug = (await trx.selectFrom('tenant').select('slug').where('id', '=', currentTenant().tenantId).executeTakeFirstOrThrow()).slug;
      const plans = await this.publicPlans(trx, propertyId);
      const acct = await transferAccountOf(trx, propertyId);
      // for the button on the hotel's website (step 7): the guests the branch's rooms take, and the page of all branches with how many are open on it
      const g = await trx.selectFrom('room_type').select((eb) => [eb.fn.max('max_adults').as('adults'), eb.fn.max('max_children').as('children')])
        .where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').executeTakeFirst();
      let open = 0;
      for (const x of await trx.selectFrom('property').select('id').where('status', '=', 'LIVE').execute()) if ((await this.settingsOf(trx, x.id)).state === 'ON') open++;
      // site: the page's own address, if it has one (site.ts); the staff app adds its own otherwise. hotel: the business's own address, once
      // LIVE (hotel-address.ts), where guests' links lead; the manager's preview stays at `address`, on the staff app's own address.
      const own = await liveHostIn(trx);
      const links = own ? pageLinks(own, String(slug).toLowerCase()) : null;
      return { ...plain(s), site: bookSite(), address: `/book/${slug}/${p.code.toLowerCase()}`, branchLive: p.status === 'LIVE',
        hotel: links ? { host: own, url: links.branch(p.code), all: links.all() } : null,
        color: (await trx.selectFrom('property').select('brand_color').where('id', '=', propertyId).executeTakeFirstOrThrow()).brand_color,
        all: { address: `/book/${slug}`, open }, guests: { adults: Math.max(1, Number(g?.adults ?? 2)), children: Math.max(0, Number(g?.children ?? 0)) },
        transferAccount: acct ? { id: acct.id, bank: acct.bank, title: acct.title, last4: (acct.accountNumber ?? acct.iban ?? '').slice(-4) } : null,
        prices: plans.map((x) => ({ id: x.id, name: x.name, meals: x.meal_plan, residency: x.residency, shown: !s.hidden_plan_ids.includes(x.id) })),
        checks: (await this.readiness(trx, propertyId)).items, emailOn: this.mail.status().configured, unsent: await this.unsent(trx, propertyId) };
    });
  }

  /**
   * The booking emails guests at this branch did not get in the last 30 days, newest first (docs/booking-page.md, step 5): skipped with a reason or
   * failed at the mail service. One skipped because the booking changed before it went was not missed, so it is left out.
   */
  private async unsent(trx: Trx, propertyId: string) {
    const since = new Date(this.clock.now() - 30 * 86_400_000);
    const rows = await trx.selectFrom('booking_email as e').innerJoin('reservation as r', 'r.id', 'e.reservation_id').innerJoin('guest as g', 'g.id', 'r.guest_id')
      .select(['e.id', 'e.kind', 'e.status', 'e.reason', 'e.created_at', 'r.id as reservationId', 'r.confirmation_no', 'g.full_name'])
      .where('e.property_id', '=', propertyId).where('e.status', 'in', ['SKIPPED', 'FAILED']).where('e.created_at', '>=', since)
      .where((w) => w.or([w('e.reason', 'is', null), w('e.reason', '!=', WHY.NOT_NEEDED)]))
      .orderBy('e.created_at', 'desc').limit(20).execute();
    const known = Object.entries(WHY).filter(([k]) => k !== 'NOT_NEEDED');
    return rows.map((x) => ({ id: x.id, kind: x.kind, status: x.status, why: known.find(([, v]) => v === x.reason)?.[0] ?? null, reason: x.reason, at: x.created_at,
      reservationId: x.reservationId, confirmationNo: x.confirmation_no, guest: x.full_name }));
  }

  /**
   * What selling online needs at this branch (G §S12; docs/booking-page.md, step 6), each item done or not: a picture of every room type, a
   * public price to show, a price on every night of the next year, a tax rate in force, a cancellation rule on every price shown, and, if
   * guests may pay by transfer, the bank account they pay into. Guest limits are not checked: a room type cannot be saved without them.
   * Read by the Setup check and the manager's screen; it changes nothing.
   */
  async readiness(trx: Trx, propertyId: string): Promise<{ state: Settings['state']; items: OnlineCheck[] }> {
    const s = await this.settingsOf(trx, propertyId); const t = currentTenant().tenantId;
    const p = await trx.selectFrom('property').select(['timezone', 'tax_jurisdiction']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const today = civilDateIn(p.timezone, this.clock.now());
    const names = (xs: Array<{ name: string }>) => xs.slice(0, 10).map((x) => x.name).join(', ') + (xs.length > 10 ? ', …' : '');
    const types = await trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
    const pictured = new Set(types.length ? (await trx.selectFrom('room_type_media').select('room_type_id').where('room_type_id', 'in', types.map((x) => x.id)).where('kind', '=', 'IMAGE').execute()).map((m) => m.room_type_id) : []);
    const bare = types.filter((x) => !pictured.has(x.id));
    const items: OnlineCheck[] = [{ code: 'WEB_PHOTOS', done: types.length > 0 && bare.length === 0, count: bare.length, detail: names(bare) }];
    const plans = await this.shownPlans(trx, propertyId, s);
    items.push({ code: 'WEB_PRICE', done: plans.length > 0 });
    if (plans.length) {
      const gaps = await this.rates.unpricedNights(trx, propertyId, plans.map((x) => x.id), today, addDays(today, BOOK_AHEAD_DAYS));
      items.push({ code: 'WEB_YEAR', done: gaps.length === 0, count: gaps.length, detail: gaps.slice(0, 10).map((g) => `${types.find((x) => x.id === g.roomTypeId)?.name ?? ''} ${g.first}`).join('; ') + (gaps.length > 10 ? '; …' : '') });
      const loose = plans.filter((x) => !x.cancellation_rule);
      items.push({ code: 'WEB_POLICY', done: loose.length === 0, count: loose.length, detail: names(loose) });
    }
    const taxed = p.tax_jurisdiction ? Number((await sql<{ n: string }>`SELECT count(*)::text AS n FROM tax_code c JOIN tax_code_version v ON v.tenant_id = c.tenant_id AND v.tax_code_id = c.id
      WHERE c.tenant_id = ${t} AND c.jurisdiction = ${p.tax_jurisdiction} AND v.status = 'ACTIVE'`.execute(trx)).rows[0]!.n) : 0;
    items.push({ code: 'WEB_TAX', done: taxed > 0 });
    if (s.bank_transfer) items.push({ code: 'WEB_TRANSFER', done: s.transfer_account });
    return { state: s.state, items };
  }

  /** Someone at the desk has looked at a new web booking, so it leaves the inbox. Saying so twice changes nothing. */
  async deskSeen(propertyId: string, holdId: string, userId: string) {
    await this.tdb.tx(async (trx) => {
      const h = await trx.selectFrom('booking_hold').select(['status', 'desk_seen_at']).where('id', '=', holdId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!h || h.status !== 'CONVERTED') throw new NotFoundException({ code: 'NOT_FOUND', message: 'There is no web booking with this id at this branch.' });
      if (!h.desk_seen_at) await trx.updateTable('booking_hold').set({ desk_seen_at: new Date(this.clock.now()), desk_seen_by: userId }).where('id', '=', holdId).execute();
    });
  }

  async change(propertyId: string, i: ChangeSettingsT) {
    await this.tdb.tx(async (trx) => {
      const p = await this.branchOf(trx, propertyId);
      const row = await trx.selectFrom('booking_page').selectAll().where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      const before = (row ?? DEFAULTS) as Settings;
      if (i.version !== before.version) throw new HttpException({ code: 'VERSION_CONFLICT', message: 'Someone else changed this booking page. Reload and try again.' }, 412);
      const next: Settings = { ...before,
        ...(i.state !== undefined && { state: i.state }), ...(i.hiddenPlanIds !== undefined && { hidden_plan_ids: [...new Set(i.hiddenPlanIds)] }), ...(i.holdMinutes !== undefined && { hold_minutes: i.holdMinutes }),
        ...(i.payAtHotel !== undefined && { pay_at_hotel: i.payAtHotel }), ...(i.bankTransfer !== undefined && { bank_transfer: i.bankTransfer }), ...(i.transferHours !== undefined && { transfer_hours: i.transferHours }),
        ...(i.transferMinDays !== undefined && { transfer_min_days: i.transferMinDays }), ...(i.sameDayUntil !== undefined && { same_day_until: i.sameDayUntil }),
        ...(i.maxRooms !== undefined && { max_rooms: i.maxRooms }), ...(i.maxNights !== undefined && { max_nights: i.maxNights }), ...(i.unpaidSharePct !== undefined && { unpaid_share_pct: i.unpaidSharePct }),
        ...(i.welcome !== undefined && { welcome: i.welcome }), ...(i.welcomeUr !== undefined && { welcome_ur: i.welcomeUr }),
        ...(i.directBenefit !== undefined && { direct_benefit: i.directBenefit }), ...(i.directBenefitUr !== undefined && { direct_benefit_ur: i.directBenefitUr }) };
      if (!next.pay_at_hotel && !next.bank_transfer) throw new ConflictException({ code: 'NO_WAY_TO_PAY', message: 'Leave at least one way to pay: at the hotel or by bank transfer.' });
      if (next.state === 'ON' && !next.pay_at_hotel && !(await transferAccountOf(trx, propertyId)))
        throw new ConflictException({ code: 'NO_WAY_TO_PAY', message: 'Guests could not pay: paying at the hotel is off and Finance has not chosen the bank account they transfer to.' });
      const plans = await this.publicPlans(trx, propertyId);
      const unknown = next.hidden_plan_ids.filter((id) => !plans.some((x) => x.id === id) && !before.hidden_plan_ids.includes(id));
      if (unknown.length) throw new ConflictException({ code: 'NOT_A_PUBLIC_PRICE', message: 'Only this branch\'s public prices can be left off its page.' });
      if (next.state === 'ON' && before.state !== 'ON') {
        if (p.status !== 'LIVE') throw new ConflictException({ code: 'BRANCH_NOT_LIVE', message: 'The branch must be live before its booking page can be turned on.' });
        if (!plans.some((x) => !next.hidden_plan_ids.includes(x.id))) throw new ConflictException({ code: 'NO_PUBLIC_PRICE', message: 'The page has no public price to offer. Add one, sold direct, or show one that is left off.' });
      }
      const values = { state: next.state, hidden_plan_ids: next.hidden_plan_ids, hold_minutes: next.hold_minutes, pay_at_hotel: next.pay_at_hotel, bank_transfer: next.bank_transfer, transfer_hours: next.transfer_hours,
        transfer_min_days: next.transfer_min_days, same_day_until: next.same_day_until, max_rooms: next.max_rooms, max_nights: next.max_nights, unpaid_share_pct: next.unpaid_share_pct, welcome: next.welcome, welcome_ur: next.welcome_ur,
        direct_benefit: next.direct_benefit, direct_benefit_ur: next.direct_benefit_ur, version: before.version + 1, updated_by: currentTenant().actorId ?? null, updated_at: new Date(this.clock.now()) };
      if (row) await trx.updateTable('booking_page').set(values).where('property_id', '=', propertyId).execute();
      else await trx.insertInto('booking_page').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, ...values }).execute();
      await this.audit.record(trx, { action: 'booking_page.change', resourceType: 'booking_page', resourceId: propertyId, propertyId, before: plain(before), after: plain({ ...next, version: before.version + 1 }) });
    });
    this.forget(currentTenant().tenantId, propertyId);
    return this.settings(propertyId);
  }

  /**
   * The bank account this branch's guests are shown in full to pay into by transfer, and the accounts that could be chosen: Finance's choice
   * (B-7, change 6). An account that cannot take guests' money (closed, not used at this branch, another currency, no number) cannot be chosen.
   */
  async transferAccount(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.branchOf(trx, propertyId);
      const chosen = await transferAccountOf(trx, propertyId);
      const choices = await trx.selectFrom('payment_account').select(['id', 'name', 'bank_name', 'account_title', 'owner_type', sql<string | null>`coalesce(last4, right(account_number, 4), right(iban, 4))`.as('last4')])
        .where('kind', '=', 'BANK').where('status', '=', 'ACTIVE').where(usableAt(propertyId)).where('account_title', 'is not', null)
        .where((eb) => eb.or([eb('account_number', 'is not', null), eb('iban', 'is not', null)])).orderBy('name').execute();
      return { chosen, choices: choices.map((a) => ({ id: a.id, name: a.name, bank: a.bank_name ?? a.name, title: a.account_title, owner: a.owner_type, last4: a.last4 })) };
    });
  }
  async chooseTransferAccount(propertyId: string, paymentAccountId: string | null) {
    await this.tdb.tx(async (trx) => {
      await this.branchOf(trx, propertyId);
      const before = await trx.selectFrom('guest_bank_account').select('payment_account_id').where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (paymentAccountId === null) {
        const s = await this.settingsOf(trx, propertyId);
        if (s.state === 'ON' && !s.pay_at_hotel) throw new ConflictException({ code: 'NO_WAY_TO_PAY', message: 'The page takes payment by transfer only. Allow paying at the hotel, or choose another account, first.' });
        await trx.deleteFrom('guest_bank_account').where('property_id', '=', propertyId).execute();
      } else {
        await trx.insertInto('guest_bank_account').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, payment_account_id: paymentAccountId, chosen_by: currentTenant().actorId ?? null, chosen_at: new Date(this.clock.now()) })
          .onConflict((oc) => oc.columns(['tenant_id', 'property_id']).doUpdateSet({ payment_account_id: paymentAccountId, chosen_by: currentTenant().actorId ?? null, chosen_at: new Date(this.clock.now()) })).execute()
          .catch((e: { code?: string }) => { if (e.code === '23503') throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment account not found' }); throw e; });
        if (!(await transferAccountOf(trx, propertyId))) throw new ConflictException({ code: 'ACCOUNT_NOT_USABLE',
          message: 'Guests cannot pay into this account: it must be an open bank account used at this branch, in its currency, with the account title and the account number or IBAN filled in.' });
      }
      await this.audit.record(trx, { action: 'booking_page.transfer_account', resourceType: 'booking_page', resourceId: propertyId, propertyId, before: { paymentAccountId: before?.payment_account_id ?? null }, after: { paymentAccountId } });
    });
    this.forget(currentTenant().tenantId, propertyId);
    return this.transferAccount(propertyId);
  }

  // ───────── public: the page and its prices ─────────

  /** The business and branch at an address, if its page is open to the public; otherwise the same "not found" as an address that never existed. */
  async open<T>(business: string, branch: string, ip: string | undefined, fn: (trx: Trx, at: Place) => Promise<T>): Promise<T> {
    const t = await resolveTenantBySlug(this.db, business.toLowerCase());
    if (!t || CLOSED_BUSINESS.includes(t.status)) throw NO_PAGE();
    return runWithTenant({ tenantId: t.id, ip }, () => this.tdb.tx(async (trx) => {
      const ps = await trx.selectFrom('property').select(['id', 'status']).where(sql<string>`lower(code)`, '=', branch.toLowerCase()).execute();
      if (ps.length !== 1 || ps[0]!.status !== 'LIVE') throw NO_PAGE();
      const s = await this.settingsOf(trx, ps[0]!.id);
      if (s.state !== 'ON') throw NO_PAGE();
      return fn(trx, { tenantId: t.id, propertyId: ps[0]!.id, slug: business.toLowerCase(), settings: s });
    }));
  }
  /**
   * Every branch of a business whose page is open to the public, for the page of all its branches, /book/<business> (CHM-BE-007; step 7).
   * A business with none answers exactly as an address that never existed.
   */
  async openBusiness<T>(business: string, ip: string | undefined, fn: (trx: Trx, at: Place[]) => Promise<T>): Promise<T> {
    const t = await resolveTenantBySlug(this.db, business.toLowerCase());
    if (!t || CLOSED_BUSINESS.includes(t.status)) throw NO_PAGE();
    return runWithTenant({ tenantId: t.id, ip }, () => this.tdb.tx(async (trx) => {
      const ps = await trx.selectFrom('property').select('id').where('status', '=', 'LIVE').orderBy('name').orderBy('code').execute();
      const open: Place[] = [];
      for (const p of ps) { const s = await this.settingsOf(trx, p.id); if (s.state === 'ON') open.push({ tenantId: t.id, propertyId: p.id, slug: business.toLowerCase(), settings: s }); }
      if (!open.length) throw NO_PAGE();
      return fn(trx, open);
    }));
  }
  /**
   * Why a page address of an open business takes no bookings (its page is off, in test or paused, or the branch is not there), with how to
   * call the hotel instead: the business's name, which the guest app's front door already gives for its code, and the name and numbers of
   * each of its open branches that has a number; at a branch's address, that branch's alone. Which state a page is in is not said. Null for
   * a business that is unknown or closed: those answer exactly as an address that never existed. Only the two page addresses ask; searches,
   * holds and bookings still say "not found".
   */
  async notOnline(business: string, branch: string | null): Promise<NotOnline | null> {
    const t = await resolveTenantBySlug(this.db, business.toLowerCase());
    if (!t || CLOSED_BUSINESS.includes(t.status)) return null;
    return runWithTenant({ tenantId: t.id }, () => this.tdb.tx(async (trx) => {
      const name = (await trx.selectFrom('tenant').select('name').where('id', '=', t.id).executeTakeFirstOrThrow()).name;
      const ps = await trx.selectFrom('property').select(['id', 'code', 'name', 'city', 'phone', 'landline', 'guest_info']).where('status', '=', 'LIVE').orderBy('name').orderBy('code').execute();
      const asked = branch === null ? [] : ps.filter((p) => p.code.toLowerCase() === branch.toLowerCase());
      let elsewhere = false;
      for (const p of ps) if (!asked.some((x) => x.id === p.id) && (await this.settingsOf(trx, p.id)).state === 'ON') { elsewhere = true; break; }
      const branches = (asked.length ? asked : ps).map((p) => ({ name: p.name, city: p.city, phone: p.phone, landline: p.landline, whatsapp: readGuestInfo(p.guest_info).whatsapp }))
        .filter((b) => b.phone || b.landline || b.whatsapp);              // a branch with no number to call is not named
      return { business: name, branches, elsewhere };
    }));
  }
  /** The answer to a page address of an open business whose page takes no bookings; NO_PAGE for any other. */
  async notOnlineError(business: string, branch: string | null) {
    const n = await this.notOnline(business, branch);
    return n ? new NotFoundException({ code: 'NOT_ONLINE', message: `${n.business} is not taking bookings online at the moment. Call the hotel to book.`, hotel: n }) : NO_PAGE();
  }
  /** The page of all branches: the business, and each branch's own page as /book/<business>/<branch> shows it. */
  async businessPage(trx: Trx, at: Place[]) {
    const branches = [];
    for (const p of at) branches.push(await this.page(trx, p));
    return { business: branches[0]!.business, branches };
  }
  /**
   * One search across the branches: each branch's answer as its own page gives it, counted at that branch. A branch that cannot take the search
   * (a date past its year ahead, say) says why beside its name; the others still answer.
   */
  async businessOffers(trx: Trx, at: Place[], i: OfferSearchT, count: Count = { visit: null }) {
    if (i.departure <= i.arrival) throw new HttpException({ code: 'VALIDATION_FAILED', message: 'The departure date must be after the arrival date.' }, 400);
    const branches: Array<{ code: string; found: Awaited<ReturnType<BookingPageService['offers']>> | null; problem: { code: string; message: string } | null }> = [];
    for (const p of at) {
      const code = (await trx.selectFrom('property').select('code').where('id', '=', p.propertyId).executeTakeFirstOrThrow()).code.toLowerCase();
      try { branches.push({ code, found: await this.offers(trx, p, i, count), problem: null }); }
      catch (e) {
        if (!(e instanceof HttpException) || e.getStatus() !== 400) throw e;
        const r = e.getResponse() as { code?: string; message?: string };
        branches.push({ code, found: null, problem: { code: r.code ?? 'VALIDATION_FAILED', message: r.message ?? e.message } });
      }
    }
    return { arrival: i.arrival, departure: i.departure, nights: diffDays(i.departure, i.arrival), adults: i.adults, children: i.children, abroad: i.abroad, branches };
  }

  /** The same, for staff looking at their own branch's page before it is ON (TEST). */
  preview<T>(propertyId: string, fn: (trx: Trx, at: Place) => Promise<T>): Promise<T> {
    return this.tdb.tx(async (trx) => {
      await this.branchOf(trx, propertyId);
      const slug = (await trx.selectFrom('tenant').select('slug').where('id', '=', currentTenant().tenantId).executeTakeFirstOrThrow()).slug;
      return fn(trx, { tenantId: currentTenant().tenantId, propertyId, slug, settings: await this.settingsOf(trx, propertyId) });
    });
  }

  /** What the page shows before any search: the branch, its pictures and common areas, its rooms, times, rules and how booking works. */
  async page(trx: Trx, at: Place) {
    const { tenantId, propertyId, settings: s } = at;
    const p = await trx.selectFrom('property').select(['code', 'name', 'city', 'address', 'phone', 'landline', 'maps_url', 'timezone', 'currency', 'check_in_time', 'check_out_time', 'brand_color', 'logo_file',
      'terms_text', 'guest_info', 'house_rules', 'house_rules_file', 'registration_rules', 'business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const business = (await trx.selectFrom('tenant').select('name').where('id', '=', tenantId).executeTakeFirstOrThrow()).name;
    const types = await trx.selectFrom('room_type').select(['id', 'name', 'description', 'bed_config', 'size_sqm', 'max_adults', 'max_children', 'max_occupancy']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE')
      .orderBy('sort_order').orderBy('code').execute();
    const ids = types.map((t) => t.id);
    const [media, ams] = await Promise.all([
      ids.length ? trx.selectFrom('room_type_media').select(['room_type_id', 'kind', 'file_name', 'caption']).where('room_type_id', 'in', ids).orderBy('sort_order').orderBy('created_at').execute() : [],
      ids.length ? trx.selectFrom('room_type_amenity as x').innerJoin('amenity as a', (j) => j.onRef('a.id', '=', 'x.amenity_id').onRef('a.tenant_id', '=', 'x.tenant_id')).select(['x.room_type_id', 'a.name_en', 'a.name_ur', 'a.category'])
        .where('x.room_type_id', 'in', ids).orderBy('a.name_en').execute() : [],
    ]);
    const branch = await forGuests(trx, propertyId, []);
    const plans = (await this.publicPlans(trx, propertyId)).filter((x) => !s.hidden_plan_ids.includes(x.id));
    const usual = plans.find((x) => x.residency !== 'NON_RESIDENT') ?? plans[0];
    const country = await homeCountry(trx); const rules = rulesForGuests(p); const today = civilDateIn(p.timezone, this.clock.now());
    return {
      business: { name: business, address: at.slug },
      branch: { code: p.code.toLowerCase(), name: p.name, city: p.city, address: p.address, phone: p.phone, landline: p.landline, whatsapp: readGuestInfo(p.guest_info).whatsapp, mapsUrl: p.maps_url,
        checkInTime: hhmm(p.check_in_time), checkOutTime: hhmm(p.check_out_time), currency: p.currency, country, color: p.brand_color, logoUrl: p.logo_file ? mediaUrl(tenantId, p.logo_file, '') : null, photos: branch.photos },
      welcome: { en: s.welcome, ur: s.welcome_ur }, directBenefit: s.direct_benefit || s.direct_benefit_ur ? { en: s.direct_benefit, ur: s.direct_benefit_ur } : null,
      features: branch.features.map((f) => ({ name: f.name, nameUr: f.nameUr, description: f.description, capacity: f.capacity, hours: f.hours, media: f.media })),
      rooms: types.map((t) => ({ id: t.id, name: t.name, description: t.description, beds: t.bed_config, sizeSqm: t.size_sqm ? Number(t.size_sqm) : null, maxAdults: t.max_adults, maxChildren: t.max_children, maxGuests: t.max_occupancy,
        amenities: ams.filter((a) => a.room_type_id === t.id).map((a) => ({ en: a.name_en, ur: a.name_ur, category: a.category })),
        media: media.filter((m) => m.room_type_id === t.id).map((m) => ({ kind: m.kind, url: mediaUrl(tenantId, m.file_name, ''), caption: m.caption })) })),
      rules: { list: rules.list, text: rules.text }, terms: p.terms_text,
      policy: usual ? bothWords({ cancellationRule: usual.cancellation_rule as CancellationRule | null, noShowRule: usual.no_show_rule as NoShowRule | null, depositRule: usual.deposit_rule as DepositRule | null }, p.currency, await this.advanceByPolicy(trx, propertyId)) : null,
      booking: { firstDate: today > p.business_date ? today : p.business_date, lastDate: addDays(today, BOOK_AHEAD_DAYS), maxRooms: s.max_rooms, maxNights: s.max_nights, holdMinutes: s.hold_minutes,
        sameDayUntil: hhmm(s.same_day_until), payAtHotel: s.pay_at_hotel, bankTransfer: s.bank_transfer && s.transfer_account ? { payWithinHours: s.transfer_hours, onlyIfArrivalInDays: s.transfer_min_days } : null },
    };
  }

  /**
   * The rooms a visitor can book for their dates, each on every public price the page shows, with tax and a signed price token.
   * An answer is kept 30 seconds for the same search. Every search is counted for the day; one that finds nothing is counted as sold out.
   * Each visitor is counted once a day: by the random name their browser gives itself for the day, or else by their address.
   */
  async offers(trx: Trx, at: Place, i: OfferSearchT, count: Count = { visit: null }) {
    const { tenantId, propertyId, settings: s } = at;
    const p = await trx.selectFrom('property').select(['timezone', 'currency', 'business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow();
    const now = this.clock.now(); const today = civilDateIn(p.timezone, now);
    const bad = (message: string) => new HttpException({ code: 'VALIDATION_FAILED', message }, 400);
    if (i.departure <= i.arrival) throw bad('The departure date must be after the arrival date.');
    if (i.arrival > addDays(today, BOOK_AHEAD_DAYS)) throw bad('Bookings open a year ahead. Choose an earlier date.');
    const nights = diffDays(i.departure, i.arrival);
    const base = { arrival: i.arrival, departure: i.departure, nights, adults: i.adults, children: i.children, abroad: i.abroad, currency: p.currency };
    const callUs = (code: string, message: string) => ({ ...base, offers: [], unavailable: { code, message } });

    let answer: { offers: unknown[] } & Record<string, unknown>;
    const closed = closedFor(p, s, i.arrival, i.departure, now);
    if (closed) answer = callUs(closed.code, closed.message);
    else {
      const key = `${tenantId}:${propertyId}:${s.version}:${s.transfer_account ? 1 : 0}:${i.arrival}:${i.departure}:${i.adults}:${i.children}:${i.abroad ? 1 : 0}`;
      const hit = this.cache.get(key);
      if (hit && now - hit.at < CACHE_MS) answer = hit.value as typeof answer;
      else {
        answer = await this.priced(trx, propertyId, s, i, base, p.timezone, now);
        if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
        this.cache.set(key, { at: now, value: answer });
      }
      answer = await this.unpaidShare(trx, propertyId, s, i, answer);
    }
    if (count) {
      // a keyed hash of who searched, new each day: it cannot be turned back into an address or a name, nor matched across days
      const who = count.visit ? `v:${count.visit}` : `a:${visitorAddress(currentTenant().ip)}`;
      const visitor = createHmac('sha256', this.seenKey).update(`${tenantId}|${propertyId}|${today}|${who}`).digest('base64url');
      const first = await trx.insertInto('booking_page_seen').values({ tenant_id: tenantId, property_id: propertyId, day: today, visitor }).onConflict((oc) => oc.doNothing()).returning('day').executeTakeFirst();
      const v = first ? 1 : 0, out = answer.offers.length ? 0 : 1;
      await trx.insertInto('booking_page_day').values({ tenant_id: tenantId, property_id: propertyId, day: today, searches: 1, sold_out: out, visitors: v })
        .onConflict((oc) => oc.columns(['tenant_id', 'property_id', 'day']).doUpdateSet((eb) => ({ searches: eb('booking_page_day.searches', '+', 1), sold_out: eb('booking_page_day.sold_out', '+', out), visitors: eb('booking_page_day.visitors', '+', v) }))).execute();
    }
    return answer;
  }

  private async priced(trx: Trx, propertyId: string, s: Settings, i: OfferSearchT, base: { arrival: string; departure: string; nights: number; currency: string; [k: string]: unknown }, timezone: string, now: number) {
    const plans = await this.shownPlans(trx, propertyId, s);
    const r = await this.rates.publicOffers(trx, propertyId, plans.map((x) => x.id), { arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, residency: i.abroad ? 'NON_RESIDENT' : 'RESIDENT' });
    const cur = r.currency; const types = new Map((await trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).execute()).map((t) => [t.id, t.name]));
    const transfer = transferOk(s, timezone, i.arrival, now);
    const byPolicy = await this.advanceByPolicy(trx, propertyId);
    const offers = r.options.map((o) => {
      const plan = plans.find((x) => x.id === o.planId)!;
      const total = o.subtotalMinor + o.taxMinor;
      return {
        roomType: { id: o.roomTypeId, name: types.get(o.roomTypeId) ?? '' }, price: { name: plan.name, meals: plan.meal_plan },
        roomsLeft: Math.min(o.roomsLeft, s.max_rooms), fewLeft: o.roomsLeft <= 2,
        perNight: o.nights.map((n) => ({ date: n.date, amount: dec(n.totalMinor, cur) })),
        beforeTax: dec(o.subtotalMinor, cur), taxes: o.taxes.map((t) => ({ name: t.code, percent: t.rateBp / 100, amount: dec(t.taxMinor, cur) })), tax: dec(o.taxMinor, cur), total: dec(total, cur),
        deposit: o.depositDueMinor > 0n && !byPolicy ? dec(o.depositDueMinor, cur) : null,
        policy: bothWords({ cancellationRule: o.policy.cancellationRule, noShowRule: o.policy.noShowRule, depositRule: o.policy.depositRule }, cur, byPolicy),
        pay: { atHotel: s.pay_at_hotel, bankTransfer: transfer },
        priceToken: o.quoteToken, sort: total,
      };
    }).sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0)).map(({ sort: _sort, ...o }) => o);
    return { ...base, offers, unavailable: offers.length ? null : SOLD_OUT };
  }

  /**
   * Bookings with nothing paid, and open holds, have their share of each room type (T2): past it, a room is full on the page and only the hotel
   * sells it. Applied to every search, kept or new, so a room shows as full at once; "few left" still counts the hotel's own rooms only.
   */
  private async unpaidShare<A extends { offers: unknown[]; unavailable?: unknown }>(trx: Trx, propertyId: string, s: Settings, i: OfferSearchT, answer: A): Promise<A> {
    const offers = answer.offers as Array<{ roomType: { id: string }; roomsLeft: number }>;
    if (!offers.length) return answer;
    const left = await unpaidRoomsLeft(trx, propertyId, [...new Set(offers.map((o) => o.roomType.id))], i.arrival, i.departure, s.unpaid_share_pct);
    const kept = offers.filter((o) => (left.get(o.roomType.id) ?? 0) > 0).map((o) => ({ ...o, roomsLeft: Math.min(o.roomsLeft, left.get(o.roomType.id)!) }));
    return { ...answer, offers: kept, unavailable: kept.length ? answer.unavailable : SOLD_OUT };
  }

  /** A change to the page's settings shows at once, not after the 30 seconds an answer is kept. */
  private forget(tenantId: string, propertyId: string) {
    for (const k of this.cache.keys()) if (k.startsWith(`${tenantId}:${propertyId}:`)) this.cache.delete(k);
  }

  /**
   * How the page is doing, for the branch's manager and the pilot (docs/booking-page-pilot.md): each day from `from` to `to` (at most 93), and
   * the period's totals. Searches and visitors are counted as they happen. Holds are read by the day they were made, and each as it stands now:
   * booked, ran out, the guest went back, or the desk is to call; a booking paid by bank transfer as paid, lapsed, still waiting or cancelled.
   */
  async days(propertyId: string, from: string, to: string) {
    if (to < from) throw new HttpException({ code: 'VALIDATION_FAILED', message: 'The last day must not be before the first.' }, 400);
    if (diffDays(to, from) > 92) throw new HttpException({ code: 'VALIDATION_FAILED', message: 'Choose at most 93 days.' }, 400);
    return this.tdb.tx(async (trx) => {
      await this.branchOf(trx, propertyId);
      const { timezone: tz } = await trx.selectFrom('property').select('timezone').where('id', '=', propertyId).executeTakeFirstOrThrow();
      const counted = await trx.selectFrom('booking_page_day').select(['day', 'searches', 'sold_out', 'visitors']).where('property_id', '=', propertyId).where('day', '>=', from).where('day', '<=', to).execute();
      const holds = (await sql<{ day: string; status: string; transfer: string | null; waiting_call: boolean | null }>`
        SELECT to_char(h.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day, h.status,
          CASE WHEN r.id IS NULL OR NOT r.confirm_on_payment THEN NULL
               WHEN r.status = 'OPTION' THEN 'WAITING'
               WHEN EXISTS (SELECT 1 FROM reservation_room x WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.cancel_code = 'OPTION_EXPIRED') THEN 'LAPSED'
               -- cancelled after the money came (the booking was confirmed once): paid; cancelled while it waited: never confirmed
               WHEN r.status = 'CANCELLED' AND NOT EXISTS (SELECT 1 FROM reservation_history y WHERE y.tenant_id = r.tenant_id AND y.reservation_id = r.id AND y.action = 'CONFIRM') THEN 'CANCELLED'
               ELSE 'PAID' END AS transfer,
          c.status = 'NEW' AS waiting_call
        FROM booking_hold h
        LEFT JOIN reservation r ON r.tenant_id = h.tenant_id AND r.id = h.reservation_id
        LEFT JOIN callback_request c ON c.tenant_id = h.tenant_id AND c.id = h.callback_id
        WHERE h.property_id = ${propertyId} AND h.created_at >= ${new Date(zonedToUtcMs(from, '00:00', tz))} AND h.created_at < ${new Date(zonedToUtcMs(addDays(to, 1), '00:00', tz))}`.execute(trx)).rows;
      const byDay = new Map<string, PilotDay>();
      for (let d = from; d <= to; d = addDays(d, 1)) {
        byDay.set(d, { day: d, searches: 0, soldOut: 0, visitors: 0, holds: 0, booked: 0, ranOut: 0, wentBack: 0, callBacks: 0, open: 0, transfers: { made: 0, paid: 0, lapsed: 0, waiting: 0, cancelled: 0 } });
      }
      for (const c of counted) { const x = byDay.get(String(c.day)); if (x) { x.searches = c.searches; x.soldOut = c.sold_out; x.visitors = c.visitors; } }
      let callsWaiting = 0;
      for (const h of holds) {
        const x = byDay.get(h.day); if (!x) continue;
        x.holds++;
        if (h.status === 'CONVERTED') x.booked++; else if (h.status === 'EXPIRED') x.ranOut++; else if (h.status === 'RELEASED') x.wentBack++; else if (h.status === 'ACTIVE') x.open++;
        else if (h.status === 'CALL_BACK') { x.callBacks++; if (h.waiting_call) callsWaiting++; }
        if (h.transfer) { x.transfers.made++; x.transfers[h.transfer.toLowerCase() as 'paid' | 'lapsed' | 'waiting' | 'cancelled']++; }
      }
      const items = [...byDay.values()];
      const sum = (f: (x: PilotDay) => number) => items.reduce((a, x) => a + f(x), 0);
      const t = {
        searches: sum((x) => x.searches), soldOut: sum((x) => x.soldOut), visitors: sum((x) => x.visitors), holds: sum((x) => x.holds), booked: sum((x) => x.booked),
        ranOut: sum((x) => x.ranOut), wentBack: sum((x) => x.wentBack), callBacks: sum((x) => x.callBacks), open: sum((x) => x.open),
        transfers: { made: sum((x) => x.transfers.made), paid: sum((x) => x.transfers.paid), lapsed: sum((x) => x.transfers.lapsed), waiting: sum((x) => x.transfers.waiting), cancelled: sum((x) => x.transfers.cancelled) },
      };
      // confirmed: booked, less bank transfers that lapsed, are still waiting, or were cancelled before they were paid (a booking paid at the hotel
      // is confirmed when made; one paid by transfer and cancelled later was confirmed, and counts as paid)
      const confirmed = t.booked - t.transfers.lapsed - t.transfers.waiting - t.transfers.cancelled;
      return {
        from, to, items,
        totals: {
          ...t, confirmed, callBacksWaiting: callsWaiting,
          // the pilot's figures, as I §I.7 defines them: booking page conversion, confirmed bookings for every 100 visitors who searched with dates;
          // hold abandonment, holds that ran out of every 100 made. Also bookings for every 100 searches, and transfers that lapsed of every 100
          // that ended (paid or lapsed). Null when there is nothing to divide by.
          conversionPct: pct(confirmed, t.visitors), ranOutPct: pct(t.ranOut, t.holds), bookedPerSearchPct: pct(t.booked, t.searches),
          lapsedPct: pct(t.transfers.lapsed, t.transfers.paid + t.transfers.lapsed),
        },
      };
    });
  }
}
