import 'reflect-metadata';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import { basename, join } from 'node:path';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { DESK_DISCOUNT_PCT } from '@hos/auth';
import { createDb } from '@hos/db';
import { addDays, civilDateIn, zonedToUtcMs } from '@hos/domain-types';
import { AppModule } from '../app.module.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { PasswordService } from '../identity/password.service.js';
import { ProvisioningService } from '../provisioning/provisioning.service.js';
import { PRINCIPAL_RESOLVER, type PrincipalResolver } from '../tenancy/principal.js';
import { COMPANIES, FIRST, HOTELS, LAST, MENU, OWNER, STAFF, type DemoHotel } from './demo-hotel-data.js';

/**
 * Loads the demonstration business (demo-hotel-data.ts): a fictional US hotel company with two hotels, its staff, and three weeks of activity up to today. It is its own business (tenant):
 * its people see only it, and nobody of another business sees it. For local development and hosted TEST copies only, never beside real guest data.
 *
 * Everything goes through the API's own routes, in this process, as the demo person whose job it is, with the clock set to the day being played. So the same rules apply as on screen, and the
 * bills, taxes, night audits and reports agree with each other. The server never listens while this runs, so the stand-in sign-in below cannot be reached from outside.
 *
 *   DEMO_HOTEL_PASSWORD   the password of every demo person (12+ characters). Not set: DEMO_PASSWORD
 *   DEMO_HOTEL_SLUG       the company code to sign in with (default: larkmont). Another code loads a second, fresh copy
 *   DEMO_HOTEL_DAYS       how many days of history to play (default: 21; the test plays fewer)
 */
const hosted = process.env.NODE_ENV === 'production';
const PASSWORD = process.env.DEMO_HOTEL_PASSWORD || process.env.DEMO_PASSWORD || (hosted ? '' : 'larkmont-demo-passphrase');
if (hosted && process.env.HOS_TEST_COPY !== '1') throw new Error('seed-demo-hotel is for local development and hosted test copies only');
if (PASSWORD.length < 12) throw new Error('set DEMO_HOTEL_PASSWORD (at least 12 characters, chosen by you)');
const SLUG = process.env.DEMO_HOTEL_SLUG || 'larkmont';
const DAYS = Number(process.env.DEMO_HOTEL_DAYS || 21), AHEAD = 28;
process.env.ROLE = 'api';                     // no background jobs in this process
process.env.MAIL_FROM = '';                   // and no email from it

const admin = createDb(process.env.DATABASE_URL_ADMIN!, 2);
if (await admin.selectFrom('tenant').select('id').where('slug', '=', SLUG).executeTakeFirst()) {
  console.log(`[hos] demo hotel: "${SLUG}" already exists, leaving it alone`); await admin.destroy(); process.exit(0);
}

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter(), { logger: ['error'] });
const clock = app.get<ClockLike>(CLOCK, { strict: false }); let fixed: number | null = null;
clock.now = () => fixed ?? Date.now();
let tenantId = '';
app.get<PrincipalResolver>(PRINCIPAL_RESOLVER, { strict: false }).resolve = async (req: IncomingMessage) =>
  ({ tenantId, userId: String(req.headers['x-demo-user']), sessionState: 'ACTIVE' as const, mfaVerifiedAt: new Date(clock.now()) });
await app.init(); await app.getHttpAdapter().getInstance().ready();

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH';
let keys = 0, warnings = 0; const who: Record<string, string> = {};
async function call(user: string, method: Method, url: string, body?: unknown): Promise<any> {
  const id = who[user]; if (!id) throw new Error(`no demo person ${user}`);
  const r = await app.inject({ method, url: `/v1/${url}`, headers: { 'x-demo-user': id, 'idempotency-key': `demo-${tenantId}-${++keys}` }, payload: body as object | undefined });
  if (r.statusCode >= 300) throw new Error(`${method} ${url} as ${user}: ${r.statusCode} ${r.body.slice(0, 400)}`);
  return r.body ? r.json() : null;
}
/** Something that makes the demo richer but that nothing else depends on: a refusal is reported, and the demo goes on without it. */
async function extra<T>(what: string, f: () => Promise<T>): Promise<T | null> { try { return await f(); } catch (e) { warnings++; console.warn(`[hos] demo hotel: left out ${what}: ${(e as Error).message}`); return null; } }

let seed = 20261228;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };           // the same demo every time
const pick = <T>(a: readonly T[]): T => a[Math.floor(rnd() * a.length)]!;
const chance = (p: number) => rnd() < p;
const weekday = (d: string) => new Date(`${d}T00:00:00Z`).getUTCDay();

interface Stay { room: string; type: string; arrival: string; departure: string; booked: string; source: string; company?: number; fate: 'STAY' | 'CANCEL' | 'NOSHOW'; adults: number; name: string; country: string; guestId?: string; id?: string; line?: string; state: 'NEW' | 'BOOKED' | 'IN' | 'GONE' }
interface Hotel extends DemoHotel { id: string; rt: Record<string, string>; roomId: Record<string, string>; stays: Stay[]; dishes: string[]; till?: string; card: string; desk: string; gm: string; hk: string; maid: string[]; chef: string }
const hotels: Hotel[] = []; let companyIds: string[] = []; let failed: unknown = null;
const e = (local: string) => `${local}@larkmont.example.com`;
const O = OWNER.email, FIN = e('finance'), SALES = e('sales');

try {
  // ───────────── the company and its people ─────────────
  const start = Date.now();
  const t = await app.get(ProvisioningService).createTenant({ name: 'Larkmont Hotels & Resorts (demo)', slug: `${SLUG.slice(0, 20)}-loading-${Date.now().toString(36)}`, ownerEmail: OWNER.email, ownerName: OWNER.name, legalEntityName: 'Larkmont Hotels & Resorts, Inc.' });
  tenantId = t.tenantId; who[O] = t.ownerUserId;
  const hash = await app.get(PasswordService).hash(PASSWORD);
  await admin.updateTable('staff_user').set({ password_hash: hash, status: 'ACTIVE' } as never).where('id', '=', t.ownerUserId).execute();
  // the invitation is not used: nobody may take the owner's place with it
  await admin.updateTable('user_token').set({ used_at: new Date() } as never).where('tenant_id', '=', tenantId).execute();

  const today = civilDateIn(HOTELS[0]!.tz, Date.now()), first = addDays(today, -DAYS);
  const at = (d: string, time: string) => { fixed = Math.min(zonedToUtcMs(d, time, HOTELS[0]!.tz), Date.now()); };
  at(first, '08:00');

  for (const h of HOTELS) {
    const p = await call(O, 'POST', 'properties', { legalEntityId: t.legalEntityId, code: h.code, name: h.name, timezone: h.tz, currency: 'USD', openingBusinessDate: first });
    const x: Hotel = { ...h, id: p.id, rt: {}, roomId: {}, stays: [], dishes: [], card: '', gm: e(h.code === 'CHI' ? 'gm.chicago' : 'gm.miami'), desk: e(h.code === 'CHI' ? 'frontdesk' : 'frontdesk.miami'), hk: e(h.code === 'CHI' ? 'housekeeping' : 'housekeeping.miami'), maid: h.code === 'CHI' ? [e('attendant'), e('attendant2')] : [e('attendant.miami')], chef: e(h.code === 'CHI' ? 'chef' : 'chef.miami') };
    hotels.push(x);
    for (const [i, ty] of h.types.entries()) {
      x.rt[ty.code] = (await call(O, 'POST', `properties/${x.id}/room-types`, { code: ty.code, name: ty.name, description: ty.description, bedConfig: ty.bed, sizeSqm: ty.sqm, maxAdults: ty.maxAdults, maxChildren: 2, maxOccupancy: ty.maxOccupancy, baseOccupancy: 2, sortOrder: i })).id;
      for (const [floor, from, to] of ty.rooms) {
        const f = await call(O, 'POST', `properties/${x.id}/floors`, { name: `Floor ${floor}`, sortOrder: floor });
        await call(O, 'POST', `properties/${x.id}/rooms/bulk`, { roomTypeId: x.rt[ty.code], floorId: f.id, from, to });
      }
    }
    for (const r of (await call(O, 'GET', `properties/${x.id}/rooms`)).items) x.roomId[r.number] = r.id;
    await call(O, 'PATCH', `properties/${x.id}`, { version: p.version, city: h.city, address: h.address, phone: h.phone, brandColor: h.color, checkInTime: '15:00', checkOutTime: '11:00', weekendDays: [5, 6],
      receiptFooter: 'Thank you for staying with Larkmont. Demonstration data only.' });
    await call(O, 'POST', `properties/${x.id}/go-live`, { openingBusinessDate: first });
  }

  const roleId = new Map((await admin.selectFrom('role').select(['id', 'key']).where('tenant_id', '=', tenantId).execute()).map((r) => [r.key, r.id]));
  for (const s of STAFF) {
    const u = await admin.insertInto('staff_user').values({ tenant_id: tenantId, email: s.email, full_name: s.name, password_hash: hash, status: 'ACTIVE', preferred_locale: 'en' } as never).returning('id').executeTakeFirstOrThrow();
    who[s.email] = u.id;
    const place = s.scope === 'ALL' ? { scope_type: 'TENANT', scope_id: null } : { scope_type: 'PROPERTY', scope_id: hotels.find((x) => x.code === s.scope)!.id };
    for (const k of s.roles) await admin.insertInto('role_assignment').values({ tenant_id: tenantId, user_id: u.id, role_id: roleId.get(k)!, ...place, limits: JSON.stringify(k === 'front_desk_agent' ? { maxDiscountPct: DESK_DISCOUNT_PCT } : {}) } as never).execute();
  }

  // ───────────── money: tax, accounts, companies, books ─────────────
  for (const h of hotels) {
    for (const [kind, name, rateBp, appliesTo] of [
      ['ROOM', 'Hotel occupancy tax', h.roomTax, ['ROOM', 'ROOM_EXTRAS', 'CANCEL_FEE', 'NOSHOW_FEE']], ['FOOD', 'Restaurant sales tax', h.foodTax, ['FNB', 'FNB_DIGITAL']], ['SALES', 'Sales tax', h.otherTax, ['HALL', 'LAUNDRY', 'MINIBAR', 'MISC']]] as const) {
      const c = await call(FIN, 'POST', 'tax/codes', { code: `${h.code}-${kind}`, name: `${h.city} ${name.toLowerCase()} (demo rate)`, jurisdiction: h.jurisdiction, version: { rateBp, appliesTo, effectiveFrom: addDays(first, -30) } });
      const v = await admin.selectFrom('tax_code_version').select('id').where('tenant_id', '=', tenantId).where('tax_code_id', '=', c.id).executeTakeFirstOrThrow();
      await call(O, 'POST', `tax/versions/${v.id}/approve`, { advisorRef: 'Demonstration only', legalBasis: 'Illustrative rate for the demonstration, not tax advice' });
    }
    await call(FIN, 'PUT', `properties/${h.id}/tax-jurisdiction`, { jurisdiction: h.jurisdiction });
    h.card = (await call(O, 'POST', 'payment-accounts', { kind: 'CARD_CLEARING', name: `${h.city} card terminal`, propertyId: h.id, bankName: 'Demo Merchant Services' })).id;
    await call(O, 'POST', 'payment-accounts', { kind: 'BANK', name: `${h.city} operating account`, propertyId: h.id, bankName: 'First Demonstration Bank', accountTitle: 'Larkmont Hotels & Resorts, Inc.', last4: h.code === 'CHI' ? '4417' : '8820' });
  }
  await extra('the ledger', async () => { await call(O, 'POST', 'finance/accounts/starter'); await call(O, 'POST', 'finance/pms/enable', { from: first }); });
  for (const c of COMPANIES) companyIds.push((await call(FIN, 'POST', 'companies', { ...c, contactPhone: '+1 312 555 0142', contactEmail: `travel@${c.name.split(' ')[0]!.toLowerCase()}.example.com`, address: 'Demonstration address, USA' })).id);

  // ───────────── selling: rates, packages, menus, pictures, meeting rooms ─────────────
  for (const h of hotels) {
    const items = (f: number) => h.types.map((ty) => ({ roomTypeId: h.rt[ty.code], amount: String(Math.round(ty.price * f)), weekendAmount: String(Math.round(ty.weekend * f)), extraAdult: '50', extraChild: '0' }));
    const base = { extraBed: '60', cancellationRule: { freeUntilHoursBefore: 48, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 } };
    const plan = (b: object) => call(O, 'POST', `properties/${h.id}/rate-plans`, { ...base, ...b }) as Promise<{ id: string }>;
    const flex = await plan({ code: 'FLEX', name: 'Best Flexible Rate', description: 'Free cancellation until 48 hours before arrival.', sortOrder: 0 });
    await call(O, 'PUT', `properties/${h.id}/rate-plans/${flex.id}/base-rates`, { items: items(1) });
    await plan({ code: 'ADV14', name: 'Advance Purchase, save 15%', description: 'Book 14 days ahead. Non-refundable.', minAdvanceDays: 14, sortOrder: 2, cancellationRule: { freeUntilHoursBefore: 1440, feeType: 'PERCENT', feeValue: 100 }, derive: { parentPlanId: flex.id, type: 'PERCENT', value: -1500 } });
    await plan({ code: 'CORP', name: 'Corporate negotiated rate', audience: 'CORPORATE', channels: ['CORPORATE'], companyIds, sortOrder: 3, derive: { parentPlanId: flex.id, type: 'PERCENT', value: -1200 } });
    const bb = await plan({ code: 'BB', name: 'Bed and Breakfast', mealPlan: 'BREAKFAST', description: 'Full American breakfast for two each morning.', sortOrder: 1, derive: { parentPlanId: flex.id, type: 'FIXED', value: '58' } });
    await extra('the breakfast package', async () => {
      const k = await call(O, 'POST', `properties/${h.id}/packages`, { code: 'BKFST', name: 'Breakfast for two', description: 'Buffet breakfast in the restaurant.', exclusions: ['Alcohol', 'Room service delivery'], parts: [{ name: 'Breakfast buffet', txnCode: 'FNB', price: '29', basis: 'PER_ADULT' }] });
      await call(O, 'PUT', `properties/${h.id}/rate-plans/${bb.id}/packages`, { packageIds: [k.id] });
    });
    await extra('the promotion code', () => call(O, 'POST', `properties/${h.id}/promo-codes`, { code: 'WINTER10', name: 'Winter getaway, 10% off', discountPct: 10, planIds: [flex.id], stayFrom: today, stayTo: addDays(today, 90) }));
    const features: Array<{ id: string } | null> = []; const dishes: Record<string, string> = {};
    for (const f of h.features) features.push(await extra(`the ${f.name}`, () => call(O, 'POST', `properties/${h.id}/features`, f)));
    for (const s of h.spaces) await call(O, 'POST', `properties/${h.id}/spaces`, s);
    await call(O, 'PUT', `properties/${h.id}/housekeeping/settings`, { requireInspection: h.code === 'CHI' });
    for (const [source, pct] of [['OTA_BOOKING_COM', 17], ['OTA_OTHER', 18], ['TRAVEL_AGENT', 10]] as const) await extra(`${source} commission`, () => call(O, 'PUT', `properties/${h.id}/commission/rates/${source}`, { pct, settlement: 'WE_PAY', effectiveFrom: first }));
    // budgets for the months the demo touches
    for (const month of new Set([first, today, addDays(today, 31)].map((d) => d.slice(0, 7)))) await extra('a budget', () => call(O, 'PUT', `properties/${h.id}/budgets/${month}`, { roomRevenue: h.code === 'CHI' ? '520000' : '330000', fnbRevenue: '45000', occupancyPct: 76 }));

    const outlet = await call(h.chef, 'POST', `properties/${h.id}/outlets`, { name: 'In-Room Dining', kind: 'ROOM_SERVICE', description: `From the kitchen of ${h.features[0]!.name}.`, openingNote: '24 hours', guestOrders: true });
    const menu = await call(h.chef, 'POST', `properties/${h.id}/outlets/${outlet.id}/menus`, { name: 'All-day menu' });
    for (const [i, c] of MENU.entries()) {
      const cat = await call(h.chef, 'POST', `properties/${h.id}/menus/${menu.id}/categories`, { name: c.category, sortOrder: i });
      for (const [j, d] of c.dishes.entries()) h.dishes.push(dishes[d.name.toLowerCase().replace(/[^a-z]+/g, '-')] = (await call(h.chef, 'POST', `properties/${h.id}/menu-items`, { categoryId: cat.id, name: d.name, price: d.price, shortDescription: d.text, allergensContain: d.allergens ?? [], dietary: d.dietary ?? [], calories: d.calories, prepMinMinutes: 15, prepMaxMinutes: 35, cuisine: 'American', sortOrder: j })).id);
    }
    await media(h, features, dishes);
    await extra('the public booking page', async () => { const p = await call(O, 'GET', `properties/${h.id}/booking-page`); await call(O, 'PUT', `properties/${h.id}/booking-page`, { state: 'ON', version: p.version ?? p.settings?.version, welcome: 'Welcome to Larkmont. This is a demonstration page: no real room is booked and no money is taken.', directBenefit: 'Our best rate, always' }); });
  }

  // ───────────── three weeks of guests ─────────────
  for (const h of hotels) h.stays = plan(h, first, today);
  for (let d = first; d <= today; d = addDays(d, 1)) {
    const live = d === today;
    at(d, '09:00');
    for (const h of hotels) h.till = (await call(h.desk, 'POST', `properties/${h.id}/cashier/sessions`, { openingFloat: '300' })).id;
    await Promise.all(hotels.map((h) => book(h, d)));
    at(d, '10:30'); await Promise.all(hotels.map((h) => leave(h, d, live)));
    at(d, '12:30'); await Promise.all(hotels.map((h) => clean(h, live)));
    at(d, '15:30'); await Promise.all(hotels.map((h) => arrive(h, d, live)));
    at(d, '19:30'); await Promise.all(hotels.map((h) => evening(h, d, live)));
    if (d === addDays(today, -6)) { for (const h of hotels) await stories(h, d); }
    if (live) { await present(d); break; }
    at(d, '23:45');
    for (const h of hotels) { await closeTill(h); await call(h.gm, 'POST', `properties/${h.id}/night-audit/runs`, {}); }
  }
  // only a finished demo gets the company code: one that failed, or that a restart cut short, never stands in the way of the next run
  await admin.updateTable('tenant').set({ slug: SLUG } as never).where('id', '=', tenantId).execute();
  const counted = await admin.selectFrom('reservation').select(({ fn }) => fn.countAll<string>().as('n')).where('tenant_id', '=', tenantId).executeTakeFirstOrThrow();
  console.log(`[hos] demo hotel ready: company code "${SLUG}", ${hotels.length} hotels, ${counted.n} bookings, business date ${today}, ${warnings} left out, ${Math.round((Date.now() - start) / 1000)} s. Who to sign in as: docs/demo/us-hotel-demo.md`);
} catch (err) {
  failed = err; console.error('[hos] demo hotel: failed', err);
} finally { await app.close(); await admin.destroy(); }
process.exit(failed ? 1 : 0);

// ─────────────────────────────────────────── what happens ───────────────────────────────────────────

/** Fills each room's calendar with stays and gaps, so a room is never sold twice; each stay is then booked on its own day, some days before it starts. */
function plan(h: Hotel, first: string, today: string): Stay[] {
  const out: Stay[] = []; const end = addDays(today, AHEAD);
  for (const ty of h.types) for (const [, from, to] of ty.rooms) for (let n = from; n <= to; n++) {
    for (let d = first; d < end;) {
      const ahead = d > today ? (Date.parse(d) - Date.parse(today)) / 86_400_000 / AHEAD : 0;            // the further ahead, the emptier
      const busy = h.fill * (ty.code === 'PRES' ? 0.45 : 1) * (weekday(d) === 0 ? 0.8 : 1) * (1 - 0.7 * ahead);
      if (!chance(busy * 0.62)) { d = addDays(d, 1); continue; }
      const nights = pick([1, 1, 2, 2, 2, 3, 3, 4, 5]); const lead = Math.floor(rnd() * rnd() * 24);
      const source = pick(['WEBSITE', 'WEBSITE', 'WEBSITE', 'PHONE', 'OTA_BOOKING_COM', 'OTA_BOOKING_COM', 'OTA_OTHER', 'CORPORATE', 'CORPORATE', 'TRAVEL_AGENT', 'WALK_IN']);
      const booked = source === 'WALK_IN' || d <= first ? d : [addDays(d, -lead), first].sort().pop()!;
      const roll = rnd(); const fate = booked < d && roll < 0.06 ? 'CANCEL' : booked < d && roll < 0.08 ? 'NOSHOW' : 'STAY';
      if (booked <= today && !(source === 'WALK_IN' && d > today)) out.push({ room: String(n), type: ty.code, arrival: d, departure: addDays(d, nights), booked, source, fate, adults: chance(0.55) ? 2 : 1, name: `${pick(FIRST)} ${pick(LAST)}`, country: chance(0.9) ? 'US' : pick(['CA', 'GB', 'DE', 'MX']), state: 'NEW', ...(source === 'CORPORATE' ? { company: Math.floor(rnd() * COMPANIES.length) } : {}) });
      d = addDays(d, nights);
    }
  }
  return out;
}

async function book(h: Hotel, d: string) {
  for (const s of h.stays.filter((x) => x.booked === d && x.state === 'NEW')) {
    const by = s.source === 'CORPORATE' || s.source === 'TRAVEL_AGENT' ? SALES : h.desk;
    const channel = ({ WEBSITE: 'DIRECT', PHONE: 'PHONE', WALK_IN: 'WALKIN', CORPORATE: 'CORPORATE', TRAVEL_AGENT: 'AGENT' } as Record<string, string>)[s.source] ?? 'OTA';
    const q = await call(by, 'POST', `properties/${h.id}/quotes`, { arrival: s.arrival, departure: s.departure, adults: s.adults, channel, residency: 'NON_RESIDENT', roomTypeId: h.rt[s.type], ...(s.company !== undefined ? { companyId: companyIds[s.company] } : {}) });
    const o = q.options.find((x: any) => x.ratePlan?.code === (s.company !== undefined ? 'CORP' : chance(0.25) ? 'BB' : 'FLEX')) ?? q.options[0];
    if (!o) { s.state = 'GONE'; continue; }
    const n = ++keys, back = s.source !== 'WALK_IN' && chance(0.12) ? h.stays.find((x) => x.state === 'GONE' && x.guestId) : undefined;       // some guests come back
    if (back) { s.guestId = back.guestId; s.name = back.name; s.country = back.country; }
    else s.guestId = (await call(by, 'POST', 'guests', { fullName: s.name, phone: `+1 ${pick(['212', '312', '305', '415', '617', '202'])} 555 01${String(n % 100).padStart(2, '0')}`, email: `${s.name.toLowerCase().replace(/ /g, '.')}.${n}@example.com`, nationality: s.country, allowDuplicate: true })).id;
    const r = await call(by, 'POST', `properties/${h.id}/reservations`, { guestId: s.guestId, source: s.source, lines: [{ quoteToken: o.quoteToken }], ...(s.company !== undefined ? { companyId: companyIds[s.company] } : {}),
      ...(s.source.startsWith('OTA') ? { externalRef: `${s.source === 'OTA_OTHER' ? 'EXP' : 'BDC'}-${4_100_000 + n}` } : {}), ...(chance(0.2) ? { specialRequests: pick(['High floor, away from the elevator', 'Late arrival, after 10 PM', 'Feather-free bedding', 'Celebrating an anniversary', 'Crib in the room']) } : {}), expectedArrival: pick(['15:00', '16:30', '18:00', '20:30']) });
    s.id = r.id; s.line = r.lines[0].id; s.state = 'BOOKED';
  }
  for (const s of h.stays.filter((x) => x.state === 'BOOKED' && x.fate === 'CANCEL' && addDays(x.arrival, -1) <= d && x.arrival > d)) {
    await extra('a cancellation', () => call(h.desk, 'POST', `properties/${h.id}/reservations/${s.id}/cancel`, { reason: pick(['Meeting was moved', 'Change of travel plans', 'Flight cancelled']) })); s.state = 'GONE';
  }
}

async function pay(h: Hotel, s: Stay) {
  const f = await call(h.desk, 'GET', `properties/${h.id}/reservations/${s.id}/folio`); const due = Number(f.folio?.balance.amount ?? 0);
  if (due <= 0) return;
  if (s.company !== undefined && due < 15_000 && chance(0.8)) { await call(h.desk, 'POST', `properties/${h.id}/reservations/${s.id}/bill-to-company`, { companyId: companyIds[s.company] }); return; }
  const cash = chance(0.08);
  await call(h.desk, 'POST', `properties/${h.id}/reservations/${s.id}/payments`, { method: cash ? 'CASH' : 'CARD_SLIP', amount: due.toFixed(2), ...(cash ? {} : { cardLast4: String(1000 + Math.floor(rnd() * 8999)), approvalCode: String(100000 + ++keys), reference: `SLIP-${keys}`, paymentAccountId: h.card }) });
}

async function leave(h: Hotel, d: string, live: boolean) {
  const going = h.stays.filter((x) => x.state === 'IN' && x.departure <= d);
  for (const [i, s] of going.entries()) {
    if (live && i % 3 === 2) continue;                                       // today a third are still packing
    await pay(h, s); await call(h.desk, 'POST', `properties/${h.id}/reservations/${s.id}/rooms/${s.line}/check-out`, {}); s.state = 'GONE';
    if (chance(0.4)) await extra('an invoice', () => call(h.desk, 'POST', `properties/${h.id}/reservations/${s.id}/invoices`, {}));
  }
}

async function clean(h: Hotel, live: boolean) {
  await call(h.hk, 'POST', `properties/${h.id}/housekeeping/generate`, {});
  const b = await call(h.hk, 'GET', `properties/${h.id}/housekeeping/board`);
  const open = b.rooms.flatMap((r: any) => r.tasks.map((x: any) => ({ ...x, room: r }))).filter((x: any) => x.status === 'PENDING').sort((a: any, z: any) => Number(z.room.arrivingToday) - Number(a.room.arrivingToday));
  for (const [i, maid] of h.maid.entries()) {
    const ids = open.filter((_: unknown, n: number) => n % h.maid.length === i).map((x: any) => x.id);
    if (ids.length) await call(h.hk, 'POST', `properties/${h.id}/housekeeping/tasks/assign`, { taskIds: ids, assigneeId: who[maid] });
  }
  const start = fixed;
  for (const [n, x] of open.entries()) {
    if (live && n > open.length * 0.6 && !x.room.arrivingToday) continue;      // today's work is under way
    const maid = h.maid[n % h.maid.length]!; const began = start! - (open.length - n) * 60_000;
    await call(maid, 'POST', `properties/${h.id}/housekeeping/tasks/${x.id}/start`, { at: new Date(began).toISOString() });
    if (live && n === Math.floor(open.length * 0.6)) continue;
    const done = await call(maid, 'POST', `properties/${h.id}/housekeeping/tasks/${x.id}/finish`, { at: new Date(Math.min(began + (18 + Math.floor(rnd() * 20)) * 60_000, start!)).toISOString() });
    if (h.code === 'CHI' && !(live && n % 4 === 3) && done?.inspection === 'PENDING') await call(h.hk, 'POST', `properties/${h.id}/housekeeping/tasks/${x.id}/inspect`, { pass: true });
  }
}

async function arrive(h: Hotel, d: string, live: boolean) {
  const due = h.stays.filter((x) => x.state === 'BOOKED' && x.arrival === d && x.fate !== 'NOSHOW');
  for (const [i, s] of due.entries()) {
    if (h.stays.some((x) => x.state === 'IN' && x.room === s.room)) continue;       // today: the guest before them has not left yet
    if (live && i % 2 === 1) { await extra('a room given ahead', () => call(h.desk, 'PUT', `properties/${h.id}/reservations/${s.id}/rooms/${s.line}/assignment`, { roomId: h.roomId[s.room] })); continue; }   // today half are still on their way
    // the system asks every guest who is not Pakistani for a passport, Americans in America included: noted for the reviewer in docs/demo/us-hotel-demo.md
    const people = [{ fullName: s.name, isPrimary: true, idType: 'PASSPORT', idNumber: `P${7_000_000 + ++keys}`, nationality: s.country }, ...(s.adults > 1 ? [{ fullName: `${pick(FIRST)} ${s.name.split(' ').pop()}`, nationality: s.country, relationship: 'Spouse' }] : [])];
    const done = await extra(`the check-in to ${h.code} ${s.room} on ${d}`, () => call(h.gm, 'POST', `properties/${h.id}/reservations/${s.id}/rooms/${s.line}/check-in`, { roomId: h.roomId[s.room], occupants: people, purposeOfVisit: s.company !== undefined ? 'Business' : 'Leisure', allowNotReady: true }));
    if (done) s.state = 'IN';
  }
  for (const s of h.stays) if (s.state === 'BOOKED' && s.arrival === d && s.fate === 'NOSHOW') s.state = 'GONE';      // the night audit finds they never came
}

async function evening(h: Hotel, d: string, live: boolean) {
  const inside = h.stays.filter((x) => x.state === 'IN');
  for (let i = 0; i < Math.min(4, inside.length); i++) {
    const s = pick(inside);
    const o = await call(h.chef, 'POST', `properties/${h.id}/fnb/orders`, { reservationRoomId: s.line, payDigitally: true, lines: [{ menuItemId: pick(h.dishes), quantity: s.adults }, { menuItemId: pick(h.dishes), quantity: 1, ...(chance(0.3) ? { note: 'Dressing on the side' } : {}) }] });
    if (live && i === 0) continue;                                            // one just came in, one is being cooked
    await call(h.chef, 'POST', `properties/${h.id}/fnb/orders/${o.id}/prepare`); if (live && i === 1) continue;
    await call(h.chef, 'POST', `properties/${h.id}/fnb/orders/${o.id}/ready`); await call(h.chef, 'POST', `properties/${h.id}/fnb/orders/${o.id}/deliver`);
  }
  for (let i = 0; i < 2 && inside.length; i++) {
    const s = pick(inside); const [txnCode, description, amount] = pick([['MINIBAR', 'Minibar', '24'], ['LAUNDRY', 'Laundry and pressing', '46'], ['MISC', 'Spa treatment, 60 minutes', '195'], ['MISC', 'Valet parking, overnight', '68'], ['TRANSPORT_OWNED', 'Airport car', '110']] as const);
    const f = await call(h.desk, 'GET', `properties/${h.id}/reservations/${s.id}/folio`);
    if (f.folio) await call(h.desk, 'POST', `properties/${h.id}/folios/${f.folio.id}/charges`, { txnCode, amount, description });
  }
  if (weekday(d) === 2 || weekday(d) === 4) await extra('a meeting', async () => {
    const [ps] = [(await call(SALES, 'GET', `properties/${h.id}/spaces`)).items]; const s = ps[ps.length - 1];
    await call(SALES, 'POST', `properties/${h.id}/spaces/bookings`, { spaceId: s.id, eventName: pick(['Quarterly board meeting', 'Leadership offsite', 'Product launch briefing']), hostName: pick(COMPANIES).contactName, hostPhone: '+1 312 555 0133', attendees: 14, date: addDays(d, 9), startTime: '09:00', endTime: '13:00', pricing: 'HALF_DAY', billTo: 'SEPARATE', companyId: pick(companyIds) });
  });
}

async function closeTill(h: Hotel) {
  const s = await call(h.desk, 'GET', `properties/${h.id}/cashier/sessions?status=OPEN`); const mine = s.items.find((x: any) => x.id === h.till);
  // the drawer is counted without being told what should be in it; here the count is worked out from the payments
  const cash = await admin.selectFrom('payment').select('amount_minor').where('tenant_id', '=', tenantId).where('property_id', '=', h.id).where('cashier_session_id', '=', h.till!).where('method', '=', 'CASH').execute();
  const total = 30_000n + cash.reduce((a, c) => a + BigInt(c.amount_minor), 0n);
  if (mine) await call(h.desk, 'POST', `properties/${h.id}/cashier/sessions/${h.till}/close`, { counted: `${total / 100n}.${String(total % 100n).padStart(2, '0')}` });
}

/** Things that went wrong and were put right, a week before today. */
async function stories(h: Hotel, d: string) {
  const inside = h.stays.filter((x) => x.state === 'IN'); const s = inside[0], room = h.roomId[inside[1]?.room ?? Object.keys(h.roomId)[0]!]!;
  await extra('a complaint', async () => {
    const c = await call(h.gm, 'POST', `properties/${h.id}/cases`, { type: 'GUEST_COMPLAINT', category: 'Noise', severity: 'MEDIUM', reservationId: s?.id, channel: 'IN_PERSON', description: 'Guest reported noise from the corridor after midnight.', immediateAction: 'Security spoke to the neighbouring room; breakfast offered.' });
    await call(h.gm, 'POST', `properties/${h.id}/cases/${c.id}/resolve`, { note: 'Guest accepted the apology and a complimentary breakfast.' });
  });
  await extra('a damage report', () => call(h.hk, 'POST', `properties/${h.id}/damage`, { roomId: room, area: 'Bathroom', category: 'FIXTURE', severity: 'MINOR', description: 'Chipped marble at the vanity edge.', estimatedCost: '240' }));
  await extra('lost property', () => call(h.hk, 'POST', `properties/${h.id}/lost-found`, { item: 'Silver wristwatch, leather strap', category: 'JEWELLERY', roomId: room, storageLocation: 'Security safe, shelf 2', highValue: true }));
  await extra('lost property', () => call(h.hk, 'POST', `properties/${h.id}/lost-found`, { item: 'Phone charger, white', category: 'ELECTRONICS', location: 'Lobby lounge', storageLocation: 'Housekeeping office' }));
  await extra('maintenance', async () => {
    const v = await call(O, 'POST', 'maintenance/vendors', { name: `${h.city} Climate Services (demo)`, trade: 'AC', contactName: 'Greg Lawson', phone: '+1 312 555 0177', slaResponseHours: 4, slaFixHours: 24 });
    await call(h.gm, 'POST', `properties/${h.id}/work-orders`, { title: 'Quarterly chiller inspection', category: 'AC', kind: 'PREVENTIVE', area: 'Plant room', priority: 3, vendorId: v.id, dueDate: addDays(d, 14), estimatedCost: '1800' });
    const w = await call(h.gm, 'POST', `properties/${h.id}/work-orders`, { title: 'Shower pressure low', category: 'PLUMBING', roomId: room, priority: 2, dueDate: addDays(d, 1), ...(h.code === 'CHI' ? { assignedTo: who[e('engineering')] } : { vendorId: v.id }) });
    if (h.code === 'CHI') { await call(e('engineering'), 'POST', `properties/${h.id}/work-orders/${w.id}/start`); await call(e('engineering'), 'POST', `properties/${h.id}/work-orders/${w.id}/done`, { note: 'Replaced the shower cartridge and tested.', cost: '85' }); }
    await call(h.gm, 'POST', `properties/${h.id}/work-orders`, { title: 'Elevator 2 door sensor intermittent', category: 'ELECTRICAL', area: 'Guest elevators', priority: 1, vendorId: v.id });
  });
}

/** What is waiting for the visitor today: groups, a quotation, the waiting list, VIPs, the desk's messages, shifts. */
async function present(d: string) {
  const levels: any[] = (await extra('VIP levels', () => call(O, 'GET', 'guest-lists')))?.vipLevels ?? [];
  for (const h of hotels) {
    // most of the bookings to come already have their room, so the calendar is full of stays and a few are left for the visitor to give out
    for (const [i, s] of h.stays.filter((x) => x.state === 'BOOKED' && x.arrival > d).entries()) if (i % 7 !== 0) await extra('a room given ahead', () => call(h.desk, 'PUT', `properties/${h.id}/reservations/${s.id}/rooms/${s.line}/assignment`, { roomId: h.roomId[s.room] }));
    const big = h.types[0]!; const go = addDays(d, 35);
    await extra('a group', () => call(SALES, 'POST', `properties/${h.id}/groups`, { name: h.code === 'CHI' ? 'Northwind Analytics annual kickoff' : 'Harper and Reynolds wedding', contactName: h.code === 'CHI' ? 'Laura Chen' : 'Harper Reynolds', contactPhone: '+1 312 555 0119', contactEmail: 'events@example.com', ...(h.code === 'CHI' ? { companyId: companyIds[0] } : {}), cutoffDate: addDays(d, 21), notes: 'Welcome reception on the first evening.', blocks: [{ roomTypeId: h.rt[big.code], arrival: go, departure: addDays(go, 3), rooms: h.code === 'CHI' ? 10 : 6 }] }));
    await extra('the event', async () => { const s = (await call(SALES, 'GET', `properties/${h.id}/spaces`)).items[0]; await call(SALES, 'POST', `properties/${h.id}/spaces/bookings`, { spaceId: s.id, eventName: h.code === 'CHI' ? 'Northwind kickoff dinner' : 'Wedding reception', hostName: h.code === 'CHI' ? 'Laura Chen' : 'Harper Reynolds', attendees: 140, date: go, startTime: '17:00', endTime: '23:00', pricing: 'FULL_DAY', billTo: 'SEPARATE' }); });
    await extra('a quotation', () => call(SALES, 'POST', `properties/${h.id}/quotations`, { customerName: 'Bluefield Medical Group', companyId: companyIds[1], contactName: 'Dr. Samuel Ortiz', phone: '+1 617 555 0155', email: 'travel@bluefield.example.com', residency: 'NON_RESIDENT', title: 'Regional physicians’ meeting', validUntil: addDays(d, 14), discount: { kind: 'PCT', value: '8' }, discountReason: 'Volume of rooms', deposit: { kind: 'PCT', value: '25' }, lines: [{ roomTypeId: h.rt[big.code], rooms: 5, arrival: addDays(d, 42), departure: addDays(d, 44), adults: 1 }] }));
    await extra('the waiting list', () => call(h.desk, 'POST', `properties/${h.id}/waitlist`, { guestName: 'Theodore Banks', phone: '+1 415 555 0161', roomTypeId: h.rt[h.types[h.types.length - 1]!.code], arrival: addDays(d, 4), departure: addDays(d, 6), adults: 2 }));
    const coming = h.stays.filter((x) => x.state === 'BOOKED' && x.arrival >= d && x.guestId).slice(0, 3), inside = h.stays.filter((x) => x.state === 'IN');
    for (const [i, s] of coming.entries()) if (levels[i]) await extra('a VIP', () => call(h.gm, 'PUT', `guests/${s.guestId}/vip-level`, { levelId: levels[i].id }));
    if (inside[0]) {
      await extra('a message', () => call(h.desk, 'POST', `properties/${h.id}/reservations/${inside[0]!.id}/messages`, { fromName: 'Concierge desk', message: 'Theatre tickets are at the front desk for collection.' }));
      await extra('a wake-up call', () => call(h.desk, 'POST', `properties/${h.id}/reservations/${inside[0]!.id}/rooms/${inside[0]!.line}/wake-up-calls`, { date: addDays(d, 1), time: '06:30' }));
      await extra('a reminder', () => call(h.gm, 'POST', `properties/${h.id}/traces`, { department: 'HOUSEKEEPING', dueDate: d, message: 'Extra pillows and a crib before 4 PM', reservationId: inside[0]!.id }));
    }
    await extra('the handover', () => call(h.desk, 'POST', `properties/${h.id}/handovers`, { shift: 'MORNING', notes: 'Busy check-in expected after 3 PM. Two VIP arrivals, suites inspected.', items: ['Confirm airport car for the 6 PM arrival', 'Call engineering about elevator 2'] }));
    for (const s of STAFF.filter((x) => x.scope === h.code && x.dept)) for (let i = 0; i < 7; i++) {
      const day = addDays(d, i); if ((i + s.email.length) % 7 >= 5) continue;
      const night = s.roles.includes('night_auditor'); await extra('a shift', () => call(h.gm, 'POST', `properties/${h.id}/roster/shifts`, { userId: who[s.email], date: day, department: s.dept, start: night ? '23:00' : '07:00', end: night ? '07:00' : '15:00' }));
    }
  }
}

/**
 * Pictures and videos (demo-media/, where README.txt says where they come from), by file name: chi/hotel-1.jpg is the hotel itself, chi/dlxk-1.jpg a room type, chi/feature1-1.jpg the first facility
 * in demo-hotel-data.ts, menu/classic-caesar.jpg a dish.
 */
async function media(h: Hotel, features: Array<{ id: string } | null>, dishes: Record<string, string>) {
  const root = fileURLToPath(new URL('../../demo-media', import.meta.url));
  const files = (dir: string) => (existsSync(join(root, dir)) ? readdirSync(join(root, dir)).sort() : []);
  const P = `properties/${h.id}`;
  for (const f of files(h.code.toLowerCase())) {
    const what = f.split('-')[0]!, rt = h.rt[what.toUpperCase()], feature = features[Number(/^feature(\d+)$/.exec(what)?.[1] ?? 0) - 1];
    const to = rt ? `${P}/room-types/${rt}/media` : what === 'hotel' ? `${P}/media/branch/${h.id}` : feature ? `${P}/media/feature/${feature.id}` : null;
    if (to) await extra(`the picture ${f}`, () => upload(to, join(root, h.code.toLowerCase(), f)));
  }
  for (const f of files('menu')) { const id = dishes[f.replace(/\.\w+$/, '')]; if (id) await extra(`the picture ${f}`, () => upload(`${P}/menu-items/${id}/media`, join(root, 'menu', f))); }
}
async function upload(url: string, file: string) {
  const b = '----demo-media'; const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${basename(file)}"\r\nContent-Type: application/octet-stream\r\n\r\n`), readFileSync(file), Buffer.from(`\r\n--${b}--\r\n`)]);
  const r = await app.inject({ method: 'POST', url: `/v1/${url}`, headers: { 'x-demo-user': who[O]!, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
  if (r.statusCode >= 300) throw new Error(`${r.statusCode} ${r.body.slice(0, 200)}`);
}
