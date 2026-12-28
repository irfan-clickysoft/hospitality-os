import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { arrivalDay, auditLate, openFrom } from '../src/folio/leaving-date.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Guests who arrive while last night's audit has not been run yet: they are booked and charged from today, never from the night that is over.
const TZ = 'Asia/Karachi';
const ms = (date: string, time: string) => zonedToUtcMs(date, time, TZ);

describe('the day a guest arrives on', () => {
  const day = (businessDate: string, date: string, time: string) => arrivalDay({ businessDate, timezone: TZ, now: ms(date, time) });
  it('is the business date, and today from 6 AM while the night audit is late', () => {
    expect(day('2026-11-07', '2026-11-07', '15:00')).toBe('2026-11-07');
    expect(day('2026-11-07', '2026-11-08', '01:00')).toBe('2026-11-07');            // still the night of the 7th
    expect(day('2026-11-07', '2026-11-08', '05:59')).toBe('2026-11-07');
    expect(day('2026-11-07', '2026-11-08', '06:00')).toBe('2026-11-08');
    expect(day('2026-11-07', '2026-11-08', '23:30')).toBe('2026-11-08');
    expect(day('2026-11-08', '2026-11-08', '10:00')).toBe('2026-11-08');            // the audit has been run
    expect(day('2026-11-08', '2026-11-07', '22:00')).toBe('2026-11-08');            // a day closed early
    expect(day('2026-11-05', '2026-11-08', '10:00')).toBe('2026-11-08');            // three audits missed
    expect(day('2026-11-05', '2026-11-08', '02:00')).toBe('2026-11-07');            // and the guest comes at 2 AM
  });
  it('a branch far behind the calendar is not worked day by day: its own date counts', () => {
    expect(day('2026-11-01', '2026-11-08', '10:00')).toBe('2026-11-08');
    expect(day('2026-10-31', '2026-11-08', '10:00')).toBe('2026-10-31');
    expect(auditLate({ businessDate: '2026-10-31', timezone: TZ, now: ms('2026-11-08', '10:00') })).toBe(false);
    expect(auditLate({ businessDate: '2026-11-07', timezone: TZ, now: ms('2026-11-08', '01:00') })).toBe(true);
  });
  it('changes over at 6 AM by the hotel’s clock, also on the days the clocks go forward or back (D-97)', () => {
    const NY = 'America/New_York';
    const ny = (businessDate: string, date: string, time: string) => arrivalDay({ businessDate, timezone: NY, now: zonedToUtcMs(date, time, NY) });
    expect(ny('2026-03-07', '2026-03-08', '05:59')).toBe('2026-03-07');            // the clocks went forward at 2 AM
    expect(ny('2026-03-07', '2026-03-08', '06:00')).toBe('2026-03-08');
    expect(ny('2026-10-31', '2026-11-01', '05:30')).toBe('2026-10-31');            // the clocks went back at 2 AM
    expect(ny('2026-10-31', '2026-11-01', '06:00')).toBe('2026-11-01');
    expect(ny('2026-07-01', '2026-07-02', '05:59')).toBe('2026-07-01'); expect(ny('2026-07-01', '2026-07-02', '06:00')).toBe('2026-07-02');
  });
  it('what can still change of a stay starts on the open date, or on the arrival when that is later', () => {
    expect(openFrom('2026-11-07', { arrival: '2026-11-05' })).toBe('2026-11-07');
    expect(openFrom('2026-11-07', { arrival: '2026-11-08' })).toBe('2026-11-08');
  });
});

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `la-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(ms(date, time));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'laterun'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

/** A branch open on the 7th with four rooms at 12,000 a night (and two better ones), and its people. */
async function branch() {
  at('2026-11-07', '12:00');
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `LR${++n}`, name: `Late run ${n}` })).json().id as string;
  const type = async (c: string, name: string, from: number, to: number) => {
    const id = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: c, name, maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
    await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: id, from, to }); return id;
  };
  const rt = await type('STD', 'Standard', 101, 104), dlx = await type('DLX', 'Deluxe', 201, 202);
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: dlx, amount: '20000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@laterun.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return as(T.tenantId, id); };
  const b = { pid, rt, dlx, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk: await person('front_desk_agent') };
  await setBd(b, '2026-11-07');
  return b;
}
const RULE = { tiers: [{ upToHours: 6, percent: 50 }] };
type B = { pid: string; rt: string; dlx: string; room: Record<string, string>; desk: Record<string, string> };
const u = (b: B, tail: string) => `/v1/properties/${b.pid}/${tail}`;
const setBd = (b: { pid: string }, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', b.pid).execute();
type G = { id: string; line: string };
const who = (name = 'Morning Guest') => [{ fullName: name, isPrimary: true, idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }];
/** A booking made some days before. */
async function booking(b: B, arrival: string, departure: string): Promise<G> {
  const q = (await call('POST', u(b, 'quotes'), O, { arrival, departure, adults: 2, roomTypeId: b.rt })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Morning ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  return { id: r.id, line: r.lines[0].id };
}
const checkIn = (b: B, g: G, room = '101', body: Record<string, unknown> = {}) => call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-in`), b.desk, { roomId: b.room[room], occupants: who(), ...body });
const walkIn = (b: B, body: Record<string, unknown> = {}) => call('POST', u(b, 'front-desk/walk-ins'), b.desk, { guest: { fullName: `Walker ${++n}`, phone: `0301${String(7000000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: b.rt, nights: 1, adults: 1, occupants: who(), ...body }, key());
const checkOut = (b: B, g: G, body: Record<string, unknown> = {}) => call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk, body);
const act = (b: B, g: G, what: string, body: Record<string, unknown>, h = b.desk) => call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/${what}`), h, body);
const pay = (b: B, g: G, amount: string) => ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk, { method: 'CARD_SLIP', amount, reference: `RRN${++n}${Date.now()}`, approvalCode: 'AB12' }, key()), 201);
const folio = (b: B, g: G) => ok(call('GET', u(b, `reservations/${g.id}/folio`), O));
const nightsOn = async (b: B, g: G) => (await folio(b, g)).postings.filter((p: any) => p.txnCode === 'ROOM' && !p.reversed).map((p: any) => [p.description, p.businessDate]);
const audit = (b: B, body: Record<string, unknown> = {}) => ok(call('POST', u(b, 'night-audit/runs'), O, body));
const line = (g: G) => adminDb.selectFrom('reservation_room').select(['status', 'arrival', 'departure', 'checked_in_business_date', 'checked_out_business_date']).where('id', '=', g.line).executeTakeFirstOrThrow();
const today = (b: B) => ok(call('GET', u(b, 'today'), b.desk));
const report = (b: B, d: string) => ok(call('GET', u(b, `night-audit/reports/${d}`), O));

describe('a booking for today, before last night’s audit is run', () => {
  it('is checked in from today and pays its own nights only; both days then close with the right figures', async () => {
    const b = await branch(); const stays = await booking(b, '2026-11-07', '2026-11-09'); await ok(checkIn(b, stays, '102')); const g = await booking(b, '2026-11-08', '2026-11-10');
    at('2026-11-08', '10:00');
    expect((await ok(checkIn(b, g))).checkIn).toMatchObject({ earlyCheckIn: true, lateArrival: false });
    expect(await line(g)).toMatchObject({ status: 'CHECKED_IN', arrival: '2026-11-08', checked_in_business_date: '2026-11-08' });
    at('2026-11-08', '13:00'); await audit(b);                                                                 // the audit of the 7th, at 1 PM
    expect(await nightsOn(b, g)).toEqual([]);                                                                  // last night is not this guest's
    expect(await nightsOn(b, stays)).toEqual([['Room 2026-11-07', '2026-11-07']]);
    const first = await report(b, '2026-11-07'); expect(first.occupancy).toMatchObject({ roomsSold: 1 }); expect(first.movement).toMatchObject({ arrivals: 1, inHouse: 1 });
    at('2026-11-09', '01:00'); await audit(b);
    expect(await nightsOn(b, g)).toEqual([['Room 2026-11-08', '2026-11-08']]);
    const second = await report(b, '2026-11-08'); expect(second.occupancy).toMatchObject({ roomsSold: 2 }); expect(second.movement).toMatchObject({ arrivals: 1, inHouse: 2 });
  });

  it('is still refused at 3 AM, when the guest would take the night that is ending, and for a later day', async () => {
    const b = await branch(); const g = await booking(b, '2026-11-08', '2026-11-10'), later = await booking(b, '2026-11-09', '2026-11-10');
    at('2026-11-08', '03:00'); await code(checkIn(b, g), 422, 'TOO_EARLY');
    at('2026-11-08', '10:00'); await code(checkIn(b, later), 422, 'TOO_EARLY'); await ok(checkIn(b, g));
  });

  it('works after several missed audits, and a guest a day late is still checked in on their own booking', async () => {
    const b = await branch(); const a = await booking(b, '2026-11-10', '2026-11-12'), late = await booking(b, '2026-11-09', '2026-11-12'), over = await booking(b, '2026-11-08', '2026-11-10');
    at('2026-11-10', '11:00');
    await ok(checkIn(b, a, '101')); expect((await line(a)).checked_in_business_date).toBe('2026-11-10');
    // a stay that starts on a day still open is dated that day, as it is one audit late: that day's audit charges its night, so it is not a late arrival
    expect((await ok(checkIn(b, late, '102'))).checkIn).toMatchObject({ lateArrival: false }); expect((await line(late)).checked_in_business_date).toBe('2026-11-09');
    await ok(checkIn(b, over, '103')); expect((await line(over)).checked_in_business_date).toBe('2026-11-08');
    await audit(b); await audit(b); await audit(b);                                                     // the 7th, 8th and 9th
    expect(String((await adminDb.selectFrom('property').select('business_date').where('id', '=', b.pid).executeTakeFirstOrThrow()).business_date).slice(0, 10)).toBe('2026-11-10');
    expect(await nightsOn(b, late)).toEqual([['Room 2026-11-09', '2026-11-09']]);
    expect(await nightsOn(b, over)).toEqual([['Room 2026-11-08', '2026-11-08'], ['Room 2026-11-09', '2026-11-09']]);
    await code(act(b, late, 'undo-check-in', { reason: 'Wrong booking' }), 422, 'TOO_LATE');
  });

  it('a guest booked for last night who comes in the morning is on their booking as before', async () => {
    const b = await branch(); const g = await booking(b, '2026-11-07', '2026-11-09'); at('2026-11-08', '09:00');
    await ok(checkIn(b, g)); expect(await line(g)).toMatchObject({ checked_in_business_date: '2026-11-07' });
    await audit(b); expect(await nightsOn(b, g)).toEqual([['Room 2026-11-07', '2026-11-07']]);
  });

  it('pays the early arrival fee of that morning; a guest booked for yesterday who comes after midnight is late, not early', async () => {
    const b = await branch(); const v = (await ok(call('GET', `/v1/properties/${b.pid}`, O))).version;
    await ok(call('PATCH', `/v1/properties/${b.pid}`, O, { version: v, timingFeeRule: { early: [{ upToMinutes: 1440, percent: 50 }], late: [] } }));
    const g = await booking(b, '2026-11-08', '2026-11-10'), y = await booking(b, '2026-11-07', '2026-11-09');
    const fee = (x: G) => ok(call('GET', u(b, `reservations/${x.id}/rooms/${x.line}/timing-fee?kind=EARLY_CHECKIN`), b.desk));
    at('2026-11-08', '01:00'); expect(await fee(y)).toMatchObject({ applies: false }); await ok(checkIn(b, y, '102'));
    at('2026-11-08', '10:00'); expect(await fee(g)).toMatchObject({ applies: true, suggested: { amount: '6000.00' } });
  });
});

describe('a walk-in, before last night’s audit is run', () => {
  it('is booked from today, takes today’s room, and does not hold up tonight’s audit', async () => {
    const b = await branch(); at('2026-11-08', '10:00');
    const r = await ok(walkIn(b), 201); const g = { id: r.id, line: r.lines[0].id };
    expect(r.lines[0]).toMatchObject({ arrival: '2026-11-08', departure: '2026-11-09', status: 'CHECKED_IN' });
    const sold = await adminDb.selectFrom('inventory_day').select(['business_date', 'reserved']).where('property_id', '=', b.pid).where('room_type_id', '=', b.rt).where('business_date', 'in', ['2026-11-07', '2026-11-08']).orderBy('business_date').execute();
    expect(sold.map((x) => x.reserved)).toEqual([0, 1]);
    at('2026-11-08', '13:00'); await audit(b);
    at('2026-11-09', '01:00');
    expect(await ok(call('GET', u(b, 'night-audit/status'), O))).toMatchObject({ canStart: true, needsOverride: [] });       // nobody is overdue, so no reason is asked
    await audit(b);
    expect(await nightsOn(b, g)).toEqual([['Room 2026-11-08', '2026-11-08']]);
  });

  it('may be entered as having come in last night; no other day is taken', async () => {
    const b = await branch(); at('2026-11-08', '08:00');
    const r = await ok(walkIn(b, { arrival: '2026-11-07', nights: 2 }), 201);
    expect(r.lines[0]).toMatchObject({ arrival: '2026-11-07', departure: '2026-11-09' }); expect((await line({ id: r.id, line: r.lines[0].id })).checked_in_business_date).toBe('2026-11-07');
    await code(walkIn(b, { arrival: '2026-11-06' }), 422, 'WALK_IN_DATE'); await code(walkIn(b, { arrival: '2026-11-09' }), 422, 'WALK_IN_DATE');
    await setBd(b, '2026-11-08'); await code(walkIn(b, { arrival: '2026-11-07' }), 422, 'WALK_IN_DATE');           // that day has been closed since
    at('2026-11-08', '08:00'); await ok(walkIn(b, { arrival: '2026-11-08' }), 201);
  });

  it('a guest entered as having come in last night pays for that night when they leave, whatever the hour of the entry', async () => {
    const b = await branch(); at('2026-11-08', '08:00');
    const r = await ok(walkIn(b, { arrival: '2026-11-07', nights: 3 }), 201); const g = { id: r.id, line: r.lines[0].id };
    at('2026-11-08', '13:00'); await audit(b); at('2026-11-09', '09:00');                                       // the audit of the 8th is late as well
    expect((await folio(b, g)).projection.rooms[0]).toMatchObject({ leavesOn: '2026-11-09', leaveChoices: [{ date: '2026-11-09', nights: 2 }, { date: '2026-11-08', nights: 1 }] });
    // the same for a booking made at the desk that morning, from last night
    at('2026-11-09', '09:10'); const made = await booking(b, '2026-11-08', '2026-11-11'); await ok(checkIn(b, made, '103'));
    at('2026-11-10', '09:00'); await setBd(b, '2026-11-09'); expect((await folio(b, made)).projection.rooms[0]).toMatchObject({ leavesOn: '2026-11-10' });
  });

  it('a price agreed for today is good, one agreed for last night is not', async () => {
    const b = await branch(); at('2026-11-08', '10:00');
    const quote = async (arrival: string, departure: string) => (await call('POST', u(b, 'quotes'), O, { arrival, departure, adults: 1, roomTypeId: b.rt, channel: 'WALKIN', discountPct: 10 })).json().options[0].quoteToken as string;
    const reason = { code: 'NEGOTIATED', note: 'Agreed at the desk' };
    await code(walkIn(b, { quoteToken: await quote('2026-11-07', '2026-11-08'), discountReason: reason }), 422, 'QUOTE_MISMATCH');
    const r = await ok(walkIn(b, { quoteToken: await quote('2026-11-08', '2026-11-09'), discountReason: reason }), 201);
    expect(r.lines[0].totalExTax?.amount ?? r.lines[0].total?.amount).toBe('10800.00');
  });
});

describe('what the desk does next with a guest who came in that morning', () => {
  const inHouse = async (b: B, departure = '2026-11-10', room = '101') => { const g = await booking(b, '2026-11-08', departure); at('2026-11-08', '10:00'); await ok(checkIn(b, g, room)); return g; };

  it('the check-in can be undone, before and after the audit', async () => {
    const b = await branch(); const g = await inHouse(b);
    await ok(act(b, g, 'undo-check-in', { reason: 'Wrong booking' })); expect(await line(g)).toMatchObject({ status: 'CONFIRMED', checked_in_business_date: null });
    await ok(checkIn(b, g)); at('2026-11-08', '13:00'); await audit(b); expect((await line(g)).status).toBe('CHECKED_IN');   // not a no-show
    await ok(act(b, g, 'undo-check-in', { reason: 'Wrong booking' }));
    await ok(checkIn(b, g)); at('2026-11-09', '01:00'); await audit(b); await code(act(b, g, 'undo-check-in', { reason: 'Wrong booking' }), 422, 'TOO_LATE');
  });

  it('leaving the same afternoon is a short stay of today, and one night at most', async () => {
    const b = await branch(); const v = (await ok(call('GET', `/v1/properties/${b.pid}`, O))).version;
    await ok(call('PATCH', `/v1/properties/${b.pid}`, O, { version: v, shortStayRule: RULE }));
    const g = await inHouse(b); at('2026-11-08', '14:00');
    expect(await ok(call('GET', u(b, `reservations/${g.id}/rooms/${g.line}/check-out-preview`), b.desk))).toMatchObject({ eligible: true, hoursStayed: 4, night: { amount: '12000.00' } });
    await pay(b, g, '6000');
    const out = await ok(checkOut(b, g, { reason: 'Plans changed' }));
    expect(out.checkOut).toMatchObject({ leftOn: '2026-11-08', shortStay: { mode: 'RULE', percent: 50 }, folio: { closed: true } });
    expect(await line(g)).toMatchObject({ departure: '2026-11-09', checked_out_business_date: '2026-11-08' });
    expect((await today(b)).departures.map((x: any) => x.lineId)).toContain(g.line);
    await audit(b); expect((await report(b, '2026-11-07')).occupancy).toMatchObject({ roomsSold: 0 });
  });

  it('moves to another room, of another type too, and extends, with every date the right way round', async () => {
    const b = await branch(); const g = await inHouse(b);
    await ok(act(b, g, 'move', { roomId: b.room['102'], reason: 'Too noisy' }));
    await ok(act(b, g, 'move', { roomId: b.room['201'], reason: 'Fault in the room', changeRoomType: true }, OM));
    await ok(act(b, g, 'move', { roomId: b.room['103'], reason: 'Fault repaired', changeRoomType: true }, OM));
    const other = await booking(b, '2026-11-10', '2026-11-11'); await ok(call('PUT', u(b, `reservations/${other.id}/rooms/${other.line}/assignment`), O, { roomId: b.room['103'] }));
    const pv = await ok(call('GET', u(b, `reservations/${g.id}/rooms/${g.line}/extend-preview?departure=2026-11-11`), b.desk));
    expect(pv.room).toMatchObject({ free: false }); expect(pv.room.others.map((x: any) => x.number)).toContain('104');
    await ok(act(b, g, 'extend', { departure: '2026-11-11', roomId: b.room['104'] }, OM));
    const spans = await adminDb.selectFrom('room_assignment as a').innerJoin('room as r', 'r.id', 'a.room_id').select(['r.number', 'a.status', 'a.stay_range']).where('a.assignment_ref', '=', g.line).orderBy('a.created_at').execute();
    expect(spans.at(-1)).toMatchObject({ number: '104', status: 'IN_HOUSE', stay_range: '[2026-11-08,2026-11-11)' });
    const stock = await adminDb.selectFrom('inventory_day').select(['room_type_id', 'business_date', 'reserved']).where('property_id', '=', b.pid).where('business_date', 'in', ['2026-11-07', '2026-11-08', '2026-11-09', '2026-11-10']).orderBy('business_date').execute();
    expect(stock.filter((x) => x.room_type_id === b.rt).map((x) => x.reserved)).toEqual([0, 1, 1, 2]); expect(stock.filter((x) => x.room_type_id === b.dlx).map((x) => x.reserved)).toEqual([0, 0, 0, 0]);
    at('2026-11-08', '13:00'); await audit(b); expect(await nightsOn(b, g)).toEqual([]);
  });

  it('leaving the next morning, with that audit late as well, pays the one night slept', async () => {
    const b = await branch(); const g = await inHouse(b, '2026-11-09'); at('2026-11-09', '09:00');
    expect((await folio(b, g)).projection.rooms[0]).toMatchObject({ leavesOn: '2026-11-09', leaveChoices: [{ date: '2026-11-09', nights: 1 }] });
    await pay(b, g, '12000'); expect((await ok(checkOut(b, g))).checkOut).toMatchObject({ earlyDeparture: false, leftOn: '2026-11-09', folio: { closed: true } });
  });

  it('a group guest goes on to their own booking on the last group morning, although that audit is late', async () => {
    const b = await branch(); const grp = await ok(call('POST', u(b, 'groups'), O, { name: 'Morning wedding', contactName: 'Host', cutoffDate: '2026-11-07', blocks: [{ roomTypeId: b.rt, arrival: '2026-11-07', departure: '2026-11-08', rooms: 1 }] }), 201);
    const q = (await ok(call('POST', u(b, 'quotes'), O, { arrival: '2026-11-07', departure: '2026-11-08', adults: 2, roomTypeId: b.rt, groupId: grp.id }))).options[0].quoteToken;
    const who1 = await ok(call('POST', '/v1/guests', O, { fullName: `Group ${++n}`, phone: `0302${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const r = await ok(call('POST', u(b, `groups/${grp.id}/reservations`), O, { guestId: who1.id, source: 'PHONE', lines: [{ quoteToken: q }] }, key()), 201); const g = { id: r.id, line: r.lines[0].id };
    await ok(checkIn(b, g)); const own = (await ok(act(b, g, 'stay-on', { departure: '2026-11-10' }, O), 201)).reservation;
    at('2026-11-08', '03:00'); await code(act(b, g, 'changeover', {}), 422, 'CHANGEOVER_TOO_EARLY');
    at('2026-11-08', '10:00'); await pay(b, g, (await folio(b, g)).projection.balanceLeavingToday.amount);
    const moved = await ok(act(b, g, 'changeover', {}));
    expect(moved.groupBooking.lines[0]).toMatchObject({ status: 'CHECKED_OUT', departure: '2026-11-08' }); const next = { id: own.id as string, line: own.lines[0].id as string };
    expect(await line(next)).toMatchObject({ status: 'CHECKED_IN', arrival: '2026-11-08', checked_in_business_date: '2026-11-08' });
    at('2026-11-08', '13:00'); await audit(b); expect(await nightsOn(b, next)).toEqual([]); at('2026-11-09', '01:00'); await audit(b); expect(await nightsOn(b, next)).toEqual([['Room 2026-11-08', '2026-11-08']]);
  });

  it('the day before can still be reopened when the only arrivals came before the late audit', async () => {
    const b = await branch(); const g = await inHouse(b); at('2026-11-08', '13:00'); await audit(b);
    expect((await ok(call('GET', u(b, 'night-audit/reopen'), O))).blockers).toEqual([]);
    const next = await booking(b, '2026-11-08', '2026-11-09'); at('2026-11-08', '15:00'); await ok(checkIn(b, next, '102'));
    expect((await ok(call('GET', u(b, 'night-audit/reopen'), O))).blockers).toEqual([{ kind: 'CHECK_INS', count: 1 }]); expect((await line(g)).status).toBe('CHECKED_IN');
  });
});

describe('the lists of the day while the audit is late', () => {
  it('Today, the room board and the booking lists show the guests of today with those of the open date', async () => {
    const b = await branch(); const y = await booking(b, '2026-11-07', '2026-11-09'), leaves = await booking(b, '2026-11-07', '2026-11-08'), g = await booking(b, '2026-11-08', '2026-11-10'), tomorrow = await booking(b, '2026-11-09', '2026-11-10');
    await ok(checkIn(b, leaves, '102')); await ok(call('PUT', u(b, `reservations/${g.id}/rooms/${g.line}/assignment`), O, { roomId: b.room['102'] }));
    const lines = (xs: Array<{ lineId: string }>) => xs.map((x) => x.lineId).sort();
    at('2026-11-08', '02:00'); let t = await today(b); expect(t).toMatchObject({ businessDate: '2026-11-07', arrivalDate: '2026-11-07' }); expect(lines(t.arrivals)).toEqual([y.line, leaves.line].sort()); expect(t.departures).toEqual([]);
    at('2026-11-08', '10:00'); t = await today(b);
    expect(t).toMatchObject({ businessDate: '2026-11-07', arrivalDate: '2026-11-08', summary: { arrivalsPending: 2, arrivalsDone: 1, departuresPending: 1 } });
    expect(lines(t.arrivals)).toEqual([y.line, leaves.line, g.line].sort()); expect(lines(t.departures)).toEqual([leaves.line]); expect(lines(t.arrivals)).not.toContain(tomorrow.line);
    const rack = await ok(call('GET', u(b, 'rack?days=1'), b.desk)); const room = rack.rooms.find((x: any) => x.number === '102');
    expect(rack).toMatchObject({ arrivalDate: '2026-11-08', days: ['2026-11-07'], summary: { arrivals: { pending: 2, checkedIn: 1 }, departures: { pending: 1 } } });
    expect(room).toMatchObject({ occupancy: 'OCCUPIED', arrivingToday: true, dueOutToday: true }); expect(room.stays).toHaveLength(1);
    const list = async (view: string) => (await ok(call('GET', u(b, `reservations?view=${view}`), b.desk))).items.map((x: any) => x.lineId).sort();
    expect(await list('arrivals')).toEqual([y.line, leaves.line, g.line].sort()); expect(await list('departures')).toEqual([leaves.line]);
    // the room the guest leaves is wanted today: its cleaning comes first
    await pay(b, leaves, '12000'); await ok(checkOut(b, leaves));
    expect(await adminDb.selectFrom('housekeeping_task').select('priority').where('room_id', '=', b.room['102']!).where('task_type', '=', 'CHECKOUT_CLEAN').executeTakeFirstOrThrow()).toMatchObject({ priority: 2 });
  });
});

const stock = (b: B) => adminDb.selectFrom('inventory_day').select(['business_date', 'reserved']).where('property_id', '=', b.pid).where('room_type_id', '=', b.rt)
  .where('business_date', 'in', ['2026-11-07', '2026-11-08']).orderBy('business_date').execute().then((xs) => xs.map((x) => [String(x.business_date).slice(0, 10), x.reserved]));
const settle = async (b: B, g: G) => { const due = (await folio(b, g)).projection.balanceLeavingToday.amount; if (Number(due) > 0) await pay(b, g, due); };

describe('guests who leave in the morning, before last night’s audit is run', () => {
  it('keep last night sold: a walk-in set to last night is not put in a room someone slept in, nor sold more rooms than there are', async () => {
    const b = await branch(); const gs: G[] = [];
    for (const k of ['101', '102', '103']) { const g = await booking(b, '2026-11-07', '2026-11-08'); at('2026-11-07', '15:00'); await ok(checkIn(b, g, k)); gs.push(g); }
    at('2026-11-08', '07:00'); for (const g of gs) { await settle(b, g); await ok(checkOut(b, g)); }
    expect(await stock(b)).toEqual([['2026-11-07', 3], ['2026-11-08', 0]]);                           // the night they slept stays sold
    for (const k of ['101', '102', '103']) await ok(call('PUT', u(b, `housekeeping/rooms/${b.room[k]}/status`), O, { status: 'CLEAN' }));
    at('2026-11-08', '08:00');
    await code(walkIn(b, { arrival: '2026-11-07', nights: 1, roomId: b.room['101'] }), 409, 'ROOM_SLEPT_IN');
    const w = await ok(walkIn(b, { arrival: '2026-11-07', nights: 1 }), 201);
    expect(w.checkIn.room.number).toBe('104');                                                         // the one room nobody slept in
    await code(walkIn(b, { arrival: '2026-11-07', nights: 1 }), 409, 'NO_ROOM_READY');                // and the night is sold out
    expect((await ok(walkIn(b), 201)).checkIn.room.number).not.toBe('104');                            // tonight the rooms are free again
    at('2026-11-08', '13:00'); await audit(b);                                                          // the stock check finds nothing wrong
    expect((await report(b, '2026-11-07')).occupancy.roomsSold).toBe(4);
  });

  it('a guest who leaves the same evening, before the night is over, gives it back: the room is sold again that night', async () => {
    const b = await branch(); const g = await booking(b, '2026-11-07', '2026-11-08');
    at('2026-11-07', '14:00'); await ok(checkIn(b, g, '101'));
    at('2026-11-07', '18:00'); await settle(b, g); await ok(checkOut(b, g, { reason: 'Needed the room for a few hours' }));
    expect(await stock(b)).toEqual([['2026-11-07', 0], ['2026-11-08', 0]]);
    expect(await adminDb.selectFrom('reservation_room').select(['kept_from', 'kept_to']).where('id', '=', g.line).executeTakeFirstOrThrow()).toEqual({ kept_from: null, kept_to: null });
    await ok(call('PUT', u(b, `housekeeping/rooms/${b.room['101']}/status`), O, { status: 'CLEAN' }));
    at('2026-11-07', '21:00');
    expect((await ok(walkIn(b, { roomId: b.room['101'] }), 201)).checkIn.room.number).toBe('101');
    at('2026-11-07', '23:30'); await audit(b);
  });

  it('an early departure keeps only the night slept; undoing a check-out takes the stay back once', async () => {
    const b = await branch(); const early = await booking(b, '2026-11-07', '2026-11-09'), g = await booking(b, '2026-11-07', '2026-11-08');
    at('2026-11-07', '15:00'); await ok(checkIn(b, early, '101')); await ok(checkIn(b, g, '102'));
    at('2026-11-08', '07:00'); await settle(b, early); await ok(checkOut(b, early, { reason: 'Plans changed' }));
    expect(await stock(b)).toEqual([['2026-11-07', 2], ['2026-11-08', 0]]);                           // the 8th, not slept, is back on sale
    await settle(b, g); await ok(checkOut(b, g));
    expect(await stock(b)).toEqual([['2026-11-07', 2], ['2026-11-08', 0]]);
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/undo-check-out`), OM, { reason: 'Checked out the wrong room' }));
    expect(await stock(b)).toEqual([['2026-11-07', 2], ['2026-11-08', 0]]);                           // not counted twice
    expect((await adminDb.selectFrom('reservation_room').select('kept_from').where('id', '=', g.line).executeTakeFirstOrThrow()).kept_from).toBeNull();
    await ok(checkOut(b, g));
    expect(await stock(b)).toEqual([['2026-11-07', 2], ['2026-11-08', 0]]);
    at('2026-11-08', '13:00'); await audit(b);                                                          // the stock check finds nothing wrong
  });
});

describe('the short-stay rule while the audit is late', () => {
  it('a guest entered in the morning as come last night pays the night; one who came at 3 AM and left at 7 is a short stay', async () => {
    const rule = async (b: B) => { const v = (await ok(call('GET', `/v1/properties/${b.pid}`, O))).version; await ok(call('PATCH', `/v1/properties/${b.pid}`, O, { version: v, shortStayRule: RULE })); };
    const b = await branch(); await rule(b);
    at('2026-11-08', '08:00');
    const r = await ok(walkIn(b, { arrival: '2026-11-07' }), 201); const g = { id: r.id, line: r.lines[0].id };
    at('2026-11-08', '11:00');
    expect((await ok(call('GET', u(b, `reservations/${g.id}/rooms/${g.line}/check-out-preview`), b.desk))).eligible).toBe(false);
    const b2 = await branch(); await rule(b2);
    at('2026-11-08', '03:00');
    const r2 = await ok(walkIn(b2), 201); const g2 = { id: r2.id, line: r2.lines[0].id };
    at('2026-11-08', '07:00');
    expect((await ok(call('GET', u(b2, `reservations/${g2.id}/rooms/${g2.line}/check-out-preview`), b2.desk))).eligible).toBe(true);
  });
});

describe('booking-ahead limits while the audit is late', () => {
  it('count from today: a same-day rate is sold for today, a book-a-day-ahead rate is not', async () => {
    const b = await branch();
    const plan = async (c: string, extra: object, amount: string, sortOrder: number) => {
      const id = (await ok(call('POST', `/v1/properties/${b.pid}/rate-plans`, O, { code: c, name: c, residency: 'RESIDENT', sortOrder, cancellationRule: { freeUntilHoursBefore: 0, feeType: 'NIGHTS', feeValue: 0 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, ...extra }), 201)).id as string;
      await ok(call('PUT', `/v1/properties/${b.pid}/rate-plans/${id}/base-rates`, O, { items: [{ roomTypeId: b.rt, amount, extraAdult: '0', extraChild: '0' }] })); return id;
    };
    const sameDay = await plan('SAMEDAY', { maxAdvanceDays: 0, channels: ['WALKIN'] }, '9000', -2);
    const ahead = await plan('ADV1', { minAdvanceDays: 1, channels: ['WALKIN'] }, '8000', -3);
    at('2026-11-08', '10:00');
    const q = await ok(call('POST', u(b, 'quotes'), O, { arrival: '2026-11-08', departure: '2026-11-09', adults: 1, roomTypeId: b.rt, channel: 'WALKIN' }));
    expect(q.options.map((o: any) => o.plan.code)).toEqual(expect.arrayContaining(['SAMEDAY']));
    expect(q.options.map((o: any) => o.plan.code)).not.toContain('ADV1');
    await ok(walkIn(b, { ratePlanId: sameDay }), 201);
    const r = await code(walkIn(b, { ratePlanId: ahead }), 409, 'NOT_SELLABLE');
    expect(r.reasons.map((x: any) => x.code)).toContain('BOOK_TOO_LATE');
  });
});

describe('two audits late', () => {
  it('a stay from last night is dated last night, one night or two; once that night is closed its check-in stays', async () => {
    const b = await branch(); await setBd(b, '2026-11-06');
    const one = await booking(b, '2026-11-07', '2026-11-08'), two = await booking(b, '2026-11-07', '2026-11-09');
    at('2026-11-08', '08:00');
    await ok(checkIn(b, one, '101')); await ok(checkIn(b, two, '102'));
    expect(await line(one)).toMatchObject({ status: 'CHECKED_IN', checked_in_business_date: '2026-11-07' });
    expect(await line(two)).toMatchObject({ status: 'CHECKED_IN', checked_in_business_date: '2026-11-07' });
    await audit(b); await audit(b);                                                                     // the 6th, then the 7th
    await code(act(b, two, 'undo-check-in', { reason: 'Wrong booking' }), 422, 'TOO_LATE');
    expect(await nightsOn(b, two)).toHaveLength(1);
  });
});

describe('the dates of the day while the audit is late (D-94 to D-96)', () => {
  it('a morning check-out is that morning’s departure, before the audit and after it; the audit’s report lists in house only who was (D-94, D-95)', async () => {
    const b = await branch(); const g = await booking(b, '2026-11-07', '2026-11-08'), stays = await booking(b, '2026-11-07', '2026-11-09'), c = await booking(b, '2026-11-08', '2026-11-09');
    at('2026-11-07', '15:00'); await ok(checkIn(b, g, '101')); await ok(checkIn(b, stays, '103'));
    at('2026-11-08', '09:00'); await settle(b, g); await ok(checkOut(b, g));
    expect(await line(g)).toMatchObject({ status: 'CHECKED_OUT', checked_out_business_date: '2026-11-08' });
    at('2026-11-08', '10:00'); await ok(checkIn(b, c, '102'));
    expect((await line(c)).checked_in_business_date).toBe('2026-11-08');
    at('2026-11-08', '13:00'); await audit(b);
    const t = await today(b);
    expect(t.departures.map((x: any) => x.lineId)).toContain(g.line); expect(t.arrivals.map((x: any) => x.lineId)).toContain(c.line);
    const review = await ok(call('GET', u(b, 'day-review?date=2026-11-08'), O));
    expect(review.counts).toMatchObject({ arrived: 1, left: 1 });
    // the report of the 7th: the guest who left on the 8th slept there on the 7th; the guest who came on the 8th was not in house
    const rep = await report(b, '2026-11-07');
    expect(rep.movement).toMatchObject({ departures: 0, inHouse: 1 }); expect(rep.occupancy.roomsSold).toBe(2);
    expect(rep.lists.inHouse.map((x: any) => x.room)).toEqual(['103']);
    // the check-out can be undone today, as the check-in of the guest who came this morning can
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/undo-check-out`), OM, { reason: 'Checked out the wrong room' }));
    expect((await line(g)).status).toBe('CHECKED_IN');
  });

  it('a walk-in can have come last night at the earliest, however many audits are late; a stay entered after the fact is marked so (D-96)', async () => {
    const b = await branch(); await setBd(b, '2026-11-05'); at('2026-11-08', '10:00');
    await code(walkIn(b, { arrival: '2026-11-05', nights: 4 }), 422, 'WALK_IN_DATE');
    await code(walkIn(b, { arrival: '2026-11-06', nights: 3 }), 422, 'WALK_IN_DATE');
    const r = await ok(walkIn(b, { arrival: '2026-11-07', nights: 2 }), 201);
    expect((await line({ id: r.id, line: r.lines[0].id })).checked_in_business_date).toBe('2026-11-07');
    // one audit late, the stay is dated on the open date itself: still a guest entered the morning after
    const c = await branch(); at('2026-11-08', '08:00');
    const w = await ok(walkIn(c, { arrival: '2026-11-07', nights: 2 }), 201);
    const h = await adminDb.selectFrom('reservation_history').select('details').where('reservation_id', '=', w.id).where('action', '=', 'CHECK_IN_DETAILS').executeTakeFirstOrThrow();
    expect(h.details).toMatchObject({ arrivedOn: '2026-11-07', businessDate: '2026-11-07', today: '2026-11-08' });
  });
});
