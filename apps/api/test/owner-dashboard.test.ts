import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `od-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'odash'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `OD${++n}`, name: `Dash ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT' })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const staff = async (w: W, role: string, scope: 'TENANT' | 'PROPERTY' = 'PROPERTY') => {
  const id = await addUser(T.tenantId, `${role}${++n}@odash.test`); await assignRole(T.tenantId, id, role, scope, scope === 'TENANT' ? null : w.pid); return { id, h: as(T.tenantId, id) };
};
async function book(w: W, arrival: string, departure: string, h = O, name = `Guest ${++n}`) {
  const q = (await call('POST', u(w, 'quotes'), h, { arrival, departure, adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', h, { fullName: name, phone: `0300${String(6100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), h, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string, h = O) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), h, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const dash = (q: string, h = O) => call('GET', `/v1/management/dashboard${q}`, h);
/** Bookings and the audit trail are stamped by the database clock, not the test clock: a period that runs to the real today in Karachi covers them. */
const REAL_TODAY = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Karachi' });

describe('the owner’s dashboard', () => {
  it('shows what was booked in the period, what is on the books for tomorrow and the coming weeks and months, and tomorrow’s arrivals by name', async () => {
    const w = await hotel();
    at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');                                   // a Thursday
    const inHouse = await book(w, '2026-11-05', '2026-11-08');                                   // 3 nights from today
    await book(w, '2026-11-06', '2026-11-07', O, 'Tomorrow Arrival');                             // tomorrow, 1 night
    await book(w, '2026-11-10', '2026-11-12');                                                    // next week, 2 nights
    await book(w, '2026-12-02', '2026-12-03');                                                    // next month
    await checkIn(w, inHouse, '101');

    const d = await ok(dash(`?propertyId=${w.pid}&from=2026-11-05&to=${REAL_TODAY}`));
    expect(d.businessDate).toBe('2026-11-05');
    expect(d.done).toMatchObject({ bookingsMade: 4, roomsBooked: 4, roomNightsBooked: 7, bookedValue: { amount: '70000.00' }, walkIns: 0, closedDays: 0 });
    const c = Object.fromEntries(d.coming.map((x: any) => [x.key, x]));
    expect(c.tomorrow).toMatchObject({ from: '2026-11-06', to: '2026-11-07', arrivals: 1, roomNights: 2, roomNightsAvailable: 4, occupancyPct: 50, revenue: { amount: '20000.00' }, adr: { amount: '10000.00' } });
    expect(c.thisWeek).toMatchObject({ from: '2026-11-05', to: '2026-11-09', arrivals: 2, roomNights: 4 });   // today to Sunday: the in-house guest's 3 nights and tomorrow's 1
    expect(c.nextWeek).toMatchObject({ from: '2026-11-09', to: '2026-11-16', arrivals: 1, roomNights: 2 });
    expect(c.thisMonth).toMatchObject({ from: '2026-11-05', to: '2026-12-01', roomNights: 6 });
    expect(c.nextMonth).toMatchObject({ from: '2026-12-01', to: '2027-01-01', arrivals: 1, roomNights: 1 });
    expect(d.tomorrow).toHaveLength(1);
    expect(d.tomorrow[0]).toMatchObject({ guest: 'Tomorrow Arrival', roomType: 'Standard', nights: 1, tentative: false, source: 'PHONE' });
  });

  it('lists each person with what they did in the period and what they have left open', async () => {
    const w = await hotel();
    at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const desk = await staff(w, 'front_desk_agent');
    const idle = await staff(w, 'housekeeper');
    const b = await book(w, '2026-11-05', '2026-11-07', desk.h);
    await checkIn(w, b, '102', desk.h);
    await ok(call('POST', u(w, 'cashier/sessions'), desk.h, { openingFloat: '1000' }), 201);
    await setBd(w, '2026-11-06');                                                                 // the drawer is now from an earlier day and was never closed

    const d = await ok(dash(`?propertyId=${w.pid}&from=2026-11-05&to=${REAL_TODAY}`));
    const me = d.team.find((x: any) => x.id === desk.id); const other = d.team.find((x: any) => x.id === idle.id);
    expect(me.roles).toEqual(['Front Desk Agent']);
    expect(me.done).toMatchObject({ bookings: 1, checkIns: 1 });
    expect(me.open).toMatchObject({ drawersLeftOpen: 1, hotelEyePending: 1 });
    expect(me.drawerOpenSince).toBe('2026-11-05');
    expect(other).toMatchObject({ activity: 0, openItems: 0, roles: ['Housekeeper'] });
    expect(d.team.indexOf(me)).toBeLessThan(d.team.indexOf(other));                              // open items first
  });

  it('shows each person only the properties they manage, and the team only to those who may see the audit trail or manage staff', async () => {
    const a = await hotel(); const b = await hotel();
    const admin = await staff(a, 'property_admin');
    const acct = await staff(a, 'accountant');
    const desk = await staff(a, 'front_desk_agent');
    const mine = await ok(dash('', admin.h));
    expect(mine.properties.map((p: any) => p.id)).toEqual([a.pid]);
    expect(mine.team).not.toBeNull();                                                             // a property admin manages the property's staff
    expect((await dash(`?propertyId=${b.pid}`, admin.h)).statusCode).toBe(403);
    const books = await ok(dash('', acct.h));
    expect(books.team).toBeNull();                                                                // management view, but neither the audit trail nor staff
    expect((await dash('', desk.h)).statusCode).toBe(403);
    expect((await dash('?from=2026-11-05&to=2026-11-01')).statusCode).toBe(400);
  });
});
