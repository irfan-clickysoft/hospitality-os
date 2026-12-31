import { Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, Money, nightsOf } from '@hos/domain-types';
import { policyWords, type CancellationRule, type DepositRule, type NoShowRule } from '@hos/rates';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { parseTimingRule } from '../front-desk/timing-fees.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { RatesService } from '../rates/rates.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { GuestFacingError, type CallInfo, type Reach } from './reach.js';

type Trx = Transaction<DB>;
const money = (minor: bigint | string | number, cur: string) => `${cur} ${Number(Money.ofMinor(BigInt(minor), cur).toDecimalString()).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const MEAL: Record<string, string> = { ROOM_ONLY: 'room only', BREAKFAST: 'breakfast included', HALF_BOARD: 'breakfast and dinner included', FULL_BOARD: 'all meals included' };
const STOP = new Set(['the', 'a', 'an', 'is', 'are', 'do', 'does', 'you', 'your', 'we', 'i', 'can', 'there', 'any', 'of', 'to', 'in', 'at', 'for', 'and', 'or', 'it', 'have', 'has', 'what', 'how', 'when', 'where', 'which', 'with', 'on', 'my', 'me', 'please', 'hotel']);
/** A rough stem, so "park", "parking" and "parked" meet. */
const stem = (w: string) => (w.length > 5 && w.endsWith('ing') ? w.slice(0, -3) : w.length > 4 && w.endsWith('ed') ? w.slice(0, -2) : w.length > 4 && w.endsWith('es') ? w.slice(0, -2) : w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9\u0600-\u06ff\s-]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * The date on the calendar at a branch right now, in its own time zone: what a caller means by "today" and "tomorrow".
 * Not the business date, which stays on yesterday until that night's audit is closed.
 */
function calendarToday(timezone: string): string {
  const fmt = (tz: string) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  try { return fmt(timezone); } catch { return fmt('Asia/Karachi'); }          // a time zone name the runtime does not know: the default branches are set up with
}

/** today: the calendar date at the branch; businessDate: the day its books are open on (internal, never shown to the app). */
export interface Branch { id: string; code: string; name: string; city: string | null; address: string | null; phone: string | null; mapsUrl: string | null; checkInTime: string; checkOutTime: string; currency: string; today: string; businessDate: string; timezone: string }

/**
 * The one place that reads data for outside apps. Every query names its columns: nothing about guests, bookings, staff, money taken,
 * corporate or agent prices, or internal notes can come out of here. Prices come from the same engine the front desk uses, on the public website rates only.
 */
@Injectable()
export class CatalogService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  async branches(reach: Reach): Promise<Branch[]> {
    return this.tdb.tx(async (trx) => {
      const rows = await trx.selectFrom('property').select(['id', 'code', 'name', 'city', 'address', 'phone', 'landline', 'maps_url', 'check_in_time', 'check_out_time', 'currency', 'business_date', 'timezone'])
        .where('id', 'in', reach.propertyIds).where('status', '=', 'LIVE').orderBy('name').execute();
      return rows.map((p) => ({ id: p.id, code: p.code, name: p.name, city: p.city, address: p.address, phone: [p.phone, p.landline].filter(Boolean).join(' or ') || null, mapsUrl: p.maps_url, checkInTime: p.check_in_time.slice(0, 5), checkOutTime: p.check_out_time.slice(0, 5), currency: p.currency, today: calendarToday(p.timezone), businessDate: p.business_date, timezone: p.timezone }));
    });
  }

  /** "Creek", "sunset creek", a code or an id, among the branches this app may see. With one branch, it may be left out. */
  async branch(reach: Reach, input?: string | null): Promise<Branch> {
    const all = await this.branches(reach);
    if (!all.length) throw new GuestFacingError('No branch is open for bookings right now.');
    const q = (input ?? '').trim();
    if (!q) { if (all.length === 1) return all[0]!; throw new GuestFacingError(`Which branch? We have ${all.map((b) => short(b)).join(', ')}.`); }
    const n = norm(q);
    const hit = all.filter((b) => b.id === q || norm(b.code) === n || norm(b.name) === n || norm(short(b)) === n || (n.length >= 3 && (norm(b.name).includes(n) || norm(b.city ?? '') === n)));
    if (hit.length === 1) return hit[0]!;
    throw new GuestFacingError(hit.length > 1 ? `Did you mean ${hit.map((b) => short(b)).join(' or ')}?` : `We don't have a branch called "${q.slice(0, 40)}". Our branches are ${all.map((b) => short(b)).join(', ')}.`);
  }

  async branchDetails(reach: Reach, input?: string | null) {
    const b = await this.branch(reach, input);
    const [outlets, areas] = await this.tdb.tx(async (trx) => [
      await trx.selectFrom('outlet').select(['name', 'kind', 'description', 'opening_note']).where('property_id', '=', b.id).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('name').execute(),
      await trx.selectFrom('property_feature').select(['name', 'description', 'capacity', 'hours']).where('property_id', '=', b.id).where('shown', '=', true).orderBy('sort_order').orderBy('created_at').execute(),
    ] as const);
    return { ...b, commonAreas: areas.map((a) => ({ name: a.name, description: a.description, people: a.capacity, hours: a.hours })), dining: outlets.map((o) => ({ name: o.name, kind: o.kind.toLowerCase().replace('_', ' '), description: o.description, hours: o.opening_note })) };
  }

  async roomTypes(reach: Reach, input?: string | null) {
    const b = await this.branch(reach, input);
    return this.tdb.tx(async (trx) => {
      const types = await trx.selectFrom('room_type').select(['id', 'name', 'description', 'bed_config', 'size_sqm', 'max_adults', 'max_children', 'max_occupancy']).where('property_id', '=', b.id).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute();
      const am = types.length ? await trx.selectFrom('room_type_amenity as x').innerJoin('amenity as a', (j) => j.onRef('a.id', '=', 'x.amenity_id').onRef('a.tenant_id', '=', 'x.tenant_id')).select(['x.room_type_id', 'a.name_en']).where('x.room_type_id', 'in', types.map((t) => t.id)).execute() : [];
      return { branch: short(b), roomTypes: types.map((t) => ({ name: t.name, description: t.description, beds: t.bed_config, sizeSqm: t.size_sqm ? Number(t.size_sqm) : null, maxAdults: t.max_adults, maxChildren: t.max_children, maxGuests: t.max_occupancy,
        amenities: am.filter((a) => a.room_type_id === t.id).map((a) => a.name_en) })) };
    });
  }

  /** The public plan a walk-in or website guest is offered: active, public, sold direct, not tied to a company, not one only a promotion code opens. */
  private async publicPlans(trx: Trx, propertyId: string) {
    return trx.selectFrom('rate_plan').select(['id', 'kind', 'parent_rate_plan_id', 'name', 'meal_plan', 'residency', 'cancellation_rule', 'no_show_rule', 'deposit_rule', 'extra_bed_minor', 'sort_order'])
      .where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').where('audience', '=', 'PUBLIC').where(sql<boolean>`'DIRECT' = ANY(channels)`).where(sql<boolean>`cardinality(company_ids) = 0`).where('promo_only', '=', false).orderBy('sort_order').orderBy('code').execute();
  }

  async policies(reach: Reach, input?: string | null) {
    const b = await this.branch(reach, input);
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['timing_fee_rule', 'registration_rules', 'nicop_alone_ok', 'terms_text']).where('id', '=', b.id).executeTakeFirstOrThrow();
      const home = await homeCountry(trx); const plans = await this.publicPlans(trx, b.id); const plan = plans.find((x) => x.residency !== 'NON_RESIDENT') ?? plans[0];
      const rules = plan ? policyWords({ cancellationRule: plan.cancellation_rule as CancellationRule | null, noShowRule: plan.no_show_rule as NoShowRule | null, depositRule: plan.deposit_rule as DepositRule | null }, b.currency) : null;
      const baseId = plan ? (plan.kind === 'DERIVED' ? plan.parent_rate_plan_id! : plan.id) : null;
      const extras = baseId ? await trx.selectFrom('rate_base as r').innerJoin('room_type as t', (j) => j.onRef('t.id', '=', 'r.room_type_id').onRef('t.tenant_id', '=', 'r.tenant_id')).select(['t.name', 'r.extra_adult_minor', 'r.extra_child_minor'])
        .where('r.rate_plan_id', '=', baseId).where('t.status', '=', 'ACTIVE').orderBy('t.sort_order').orderBy('t.code').execute() : [];
      const timing = parseTimingRule(p.timing_fee_rule);
      const tier = (t: { upToMinutes: number; percent: number }) => `${t.percent === 0 ? 'free' : `${t.percent}% of a night`} if up to ${t.upToMinutes >= 60 ? `${t.upToMinutes / 60} hour${t.upToMinutes === 60 ? '' : 's'}` : `${t.upToMinutes} minutes`}`;
      return {
        branch: short(b), checkInTime: b.checkInTime, checkOutTime: b.checkOutTime,
        cancellation: rules?.cancellation ?? null, noShow: rules?.noShow ?? null, deposit: rules?.deposit ?? null, meals: plan ? MEAL[plan.meal_plan] ?? null : null,
        earlyCheckIn: timing.early.length ? `Early check-in before ${b.checkInTime}: ${timing.early.map(tier).join('; ')}; earlier than that, a full night.` : `Early check-in before ${b.checkInTime} depends on the room being ready; ask the front desk.`,
        lateCheckOut: timing.late.length ? `Late check-out after ${b.checkOutTime}: ${timing.late.map(tier).join('; ')}; later than that, a full night.` : `Late check-out after ${b.checkOutTime} depends on the next booking; ask the front desk.`,
        extraBed: plan && BigInt(plan.extra_bed_minor) > 0n ? `${money(plan.extra_bed_minor, b.currency)} a night` : null,
        extraGuests: extras.filter((x) => BigInt(x.extra_adult_minor) > 0n || BigInt(x.extra_child_minor) > 0n).map((x) => `${x.name}: extra adult ${money(x.extra_adult_minor, b.currency)}, extra child ${money(x.extra_child_minor, b.currency)} a night`),
        identification: `${home === 'PK' ? `Every adult shows a CNIC (Pakistani nationals) or a passport (foreign guests) at check-in.${p.nicop_alone_ok ? ' A NICOP is accepted.' : ''}` : 'The main guest shows a photo ID (a driving licence or a passport; foreign guests a passport) at check-in.'}${p.registration_rules ? ` ${p.registration_rules.slice(0, 600)}` : ''}`,
        terms: p.terms_text ? p.terms_text.slice(0, 1500) : null,
      };
    });
  }

  /** Rooms free for the dates, priced on the public rate, cheapest plan per room type. Taxes are shown apart, as on the invoice. */
  async availability(reach: Reach, i: { branch?: string | null; arrival: string; departure: string; adults: number; children: number; foreignGuest: boolean }) {
    const all = await this.branches(reach);
    const list = i.branch ? [await this.branch(reach, i.branch)] : all;
    if (!list.length) throw new GuestFacingError('No branch is open for bookings right now.');
    const today = list.map((b) => b.today).sort()[0]!;          // the earliest, should branches sit in different time zones
    if (i.departure <= i.arrival) throw new GuestFacingError('The departure date must be after the arrival date.');
    if (i.arrival < today) throw new GuestFacingError(`That date has passed. Today is ${today}.`);
    if (i.arrival > addDays(today, 365)) throw new GuestFacingError('We take bookings up to a year ahead.');
    const nights = nightsOf(i.arrival, i.departure, 60).length;
    if (nights > 30) throw new GuestFacingError('For stays longer than 30 nights, please ask for a call back: the team will quote a long-stay price.');
    const out = [];
    for (const b of list) {
      // this branch has already moved past the date: a time zone ahead, or its night audit closed before midnight
      if (i.arrival < b.today || i.arrival < b.businessDate) { out.push({ branch: short(b), nights, rooms: [], closed: 'Bookings for that date have closed at this branch. Offer a call back.' }); continue; }
      const publicIds = new Set((await this.tdb.tx((trx) => this.publicPlans(trx, b.id))).map((x) => x.id));
      const q = await this.rates.quote(b.id, reach.approverId, { arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, extraBeds: 0, channel: 'DIRECT', residency: i.foreignGuest ? 'NON_RESIDENT' : 'RESIDENT', discountPct: 0, nightDiscounts: [], includeUnavailable: false } as never) as { options: Array<Record<string, any>> };
      const seen = new Set<string>(); const rooms = [];
      for (const o of q.options) {
        if (!o.bookable || !publicIds.has(o.plan.id) || seen.has(o.roomType.id)) continue;
        seen.add(o.roomType.id);
        const seasons = [...new Set((o.nights as Array<{ source: string }>).filter((n) => n.source?.startsWith('SEASON:')).map((n) => n.source.slice(7)))];
        rooms.push({ roomType: o.roomType.name as string, meals: MEAL[o.plan.mealPlan as string] ?? null, fewLeft: (o.roomsLeft as number) <= 2,
          perNight: (o.nights as Array<{ date: string; total: string }>).map((n) => ({ date: n.date, price: `${b.currency} ${Number(n.total).toLocaleString('en-US')}` })),
          totalBeforeTax: `${b.currency} ${Number(o.totalExTax.amount).toLocaleString('en-US')}`, tax: `${b.currency} ${Number(o.taxTotal.amount).toLocaleString('en-US')}`, total: `${b.currency} ${Number(o.totalIncTax.amount).toLocaleString('en-US')}`,
          deposit: Number(o.depositDue.amount) > 0 ? `${b.currency} ${Number(o.depositDue.amount).toLocaleString('en-US')}` : null, season: seasons.length ? seasons.join(', ') : null });
      }
      out.push({ branch: short(b), nights, rooms });
    }
    return { arrival: i.arrival, departure: i.departure, adults: i.adults, children: i.children, branches: out, note: 'Prices are for the whole stay. Tax is shown separately. The price is confirmed when the booking is made.' };
  }

  async faq(reach: Reach, i: { question: string; branch?: string | null }) {
    const b = i.branch ? await this.branch(reach, i.branch) : null;
    const q = words(i.question);
    const rows = await this.tdb.tx((trx) => {
      let x = trx.selectFrom('faq_entry').select(['property_id', 'question_en', 'answer_en', 'tags', 'sort_order']).where('active', '=', true);
      x = b ? x.where((eb) => eb.or([eb('property_id', 'is', null), eb('property_id', '=', b.id)])) : x.where((eb) => eb.or([eb('property_id', 'is', null), eb('property_id', 'in', reach.propertyIds)]));
      return x.orderBy('sort_order').execute();
    });
    const scored = rows.map((r) => {
      const qw = new Set(words(`${r.question_en} ${r.tags.join(' ')}`)); const aw = new Set(words(r.answer_en));
      const score = q.reduce((s, w) => s + (qw.has(w) ? 3 : 0) + (aw.has(w) ? 1 : 0) + ([...qw].some((x) => x.length > 3 && (x.startsWith(w) || w.startsWith(x))) ? 1 : 0), 0) + (b && r.property_id === b.id ? 0.5 : 0);
      return { r, score };
    }).filter((x) => x.score >= 2).sort((a, c) => c.score - a.score).slice(0, 3);
    return { answers: scored.map((x) => ({ question: x.r.question_en, answer: x.r.answer_en })), found: scored.length > 0 };
  }

  /** A guest asks to be called back. The number they say wins; otherwise the number they are calling from, when the platform shows it.
   *  The same phone at the same branch within 15 minutes is the same request. */
  async callback(reach: Reach, call: CallInfo, i: { branch?: string | null; name: string; phone?: string | null; topic: string; preferredTime?: string | null; arrival?: string | null; departure?: string | null; guests?: number | null; language?: 'en' | 'ur' | 'ar' | null }) {
    const b = await this.branch(reach, i.branch);
    const given = i.phone?.trim() ? normalisePhone(i.phone) : null;
    if (i.phone?.trim() && !given) throw new GuestFacingError('That number does not look right. Please give a phone number with the area or country code, for example 0300 1234567.');
    const phone = given ?? call.callerNumber;
    if (!phone) throw new GuestFacingError('The number you are calling from is not shown. Please tell me a phone number to call you back on.');
    const source = given ? 'GIVEN' as const : 'CALLER_ID' as const;
    if (i.arrival && i.departure && i.departure <= i.arrival) throw new GuestFacingError('The departure date must be after the arrival date.');
    return this.tdb.tx(async (trx) => {
      const recent = await trx.selectFrom('callback_request').select(['id']).where('property_id', '=', b.id).where('phone', '=', phone).where('status', '=', 'NEW').where('created_at', '>', sql<Date>`now() - interval '15 minutes'`).executeTakeFirst();
      if (recent) return { reference: recent.id.slice(0, 8).toUpperCase(), branch: short(b), duplicate: true, phoneEnding: phone.slice(-4), phoneSource: source };
      const lastHour = await trx.selectFrom('callback_request').select(sql<number>`count(*)::int`.as('n')).where('connection_id', '=', reach.connectionId).where('created_at', '>', sql<Date>`now() - interval '1 hour'`).executeTakeFirstOrThrow();
      if (lastHour.n >= 30) throw new GuestFacingError('We could not take the request right now. Please call the branch directly.');
      const row = await trx.insertInto('callback_request').values({ tenant_id: currentTenant().tenantId, property_id: b.id, connection_id: reach.connectionId, name: clean(i.name, 120), phone, phone_source: source, topic: clean(i.topic, 500),
        preferred_time: i.preferredTime ? clean(i.preferredTime, 120) : null, arrival: i.arrival ?? null, departure: i.departure ?? null, guests: i.guests ?? null, language: i.language ?? null }).returning(['id']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'callback.request', resourceType: 'callback_request', resourceId: row.id, propertyId: b.id, after: { connectionId: reach.connectionId } });
      await this.outbox.publish(trx, { aggregateType: 'callback_request', aggregateId: row.id, eventType: 'CallbackRequested', propertyId: b.id, payload: { callbackId: row.id } });
      return { reference: row.id.slice(0, 8).toUpperCase(), branch: short(b), duplicate: false, phoneEnding: phone.slice(-4), phoneSource: source };
    });
  }
}

/** "Sunset BnB Creek" → "Creek": how a guest names a branch. */
function short(b: Branch) { const parts = b.name.split(/\s+/); return parts.length > 1 ? parts[parts.length - 1]! : b.name; }
/** Text from a phone call: one line, no control characters, capped. */
function clean(s: string, max: number) { return s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max); }
/** 0300-1234567, +92 300 1234567, 0092... → digits with an optional leading +; null when it cannot be a phone number. */
export function normalisePhone(s: string): string | null {
  let x = s.replace(/[\s().-]/g, '');
  if (x.startsWith('00')) x = `+${x.slice(2)}`;
  return /^\+?[0-9]{7,15}$/.test(x) ? x : null;
}
