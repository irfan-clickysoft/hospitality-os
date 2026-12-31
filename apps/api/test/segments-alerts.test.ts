import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { codeFrom, defaultSegment } from '../src/reservations/segments.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Phase 1, work package A1: market segments on every booking, and alerts that pop up at check-in and check-out.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `sa-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'seg'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `SG${++n}`, name: `Segments ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 106 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT' })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@seg.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return as(T.tenantId, id); };
const quote = async (w: W, o: { arrival?: string; departure?: string; channel?: string } = {}) =>
  (await ok(call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: o.channel ?? 'PHONE' }))).options[0].quoteToken as string;
const guest = async () => (await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(5100000 + n).slice(-7)}`, nationality: 'PK' }), 201)).id as string;
async function book(w: W, o: { source?: string; segment?: string | null; channel?: string; arrival?: string; departure?: string; h?: Record<string, string> } = {}, status = 201) {
  const body: Record<string, unknown> = { guestId: await guest(), source: o.source ?? 'PHONE', lines: [{ quoteToken: await quote(w, o) }] };
  if (o.segment !== undefined) body.marketSegment = o.segment;
  return call('POST', u(w, 'reservations'), o.h ?? O, body, key()).then((r) => { expect(r.statusCode, r.body).toBe(status); return r.json(); });
}
const detail = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}`), O));
const segOf = async (id: string) => (await adminDb.selectFrom('reservation').select('market_segment').where('id', '=', id).executeTakeFirstOrThrow()).market_segment;

describe('market segments', () => {
  it('fills a booking\'s segment from its source, company or group', () => {
    expect(defaultSegment({ source: 'PHONE' })).toBe('LEISURE');
    expect(defaultSegment({ source: 'WALK_IN' })).toBe('LEISURE');
    expect(defaultSegment({ source: 'OTA_AGODA' })).toBe('OTA');
    expect(defaultSegment({ source: 'OTA_BOOKING_COM' })).toBe('OTA');
    expect(defaultSegment({ source: 'TRAVEL_AGENT' })).toBe('TRAVEL_AGENT');
    expect(defaultSegment({ source: 'CORPORATE' })).toBe('CORPORATE');
    expect(defaultSegment({ source: 'PHONE', companyId: 'c' })).toBe('CORPORATE');
    expect(defaultSegment({ source: 'OTA_AGODA', group: true, companyId: 'c' })).toBe('GROUP');
    expect(codeFrom('Conference delegates')).toBe('CONFERENCE_DELEGATES');
    expect(codeFrom('  Crew & airline ')).toBe('CREW_AIRLINE');
    expect(codeFrom('2024 promo')).toBe('S_2024_PROMO');
    expect(codeFrom('سرکاری')).toBe('SEGMENT');
  });

  it('starts every business with the standard list, in order, in English and Urdu', async () => {
    const list = (await ok(call('GET', '/v1/market-segments', O))).items as any[];
    expect(list.map((s) => s.code)).toEqual(['LEISURE', 'CORPORATE', 'GOVERNMENT', 'GROUP', 'OTA', 'TRAVEL_AGENT', 'LONG_STAY', 'COMPLIMENTARY']);
    expect(list[0]).toEqual({ code: 'LEISURE', name: 'Individual / leisure', nameUr: 'انفرادی / سیاحت', active: true, sortOrder: 10 });
    // a front-desk agent at one branch can read it (to choose at booking)
    const w = await hotel(); const desk = await staff(w, 'front_desk_agent');
    expect((await ok(call('GET', '/v1/market-segments', desk))).items).toHaveLength(8);
  });

  it('gives every new booking a segment: the one chosen, or one filled in', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await setBd(w, '2026-11-02');
    const phone = await book(w);
    expect(phone.marketSegment).toBe('LEISURE');
    expect(phone.segment).toEqual({ code: 'LEISURE', name: 'Individual / leisure', nameUr: 'انفرادی / سیاحت' });
    expect((await book(w, { source: 'OTA_AGODA', channel: 'OTA' })).marketSegment).toBe('OTA');
    expect((await book(w, { segment: 'GOVERNMENT' })).marketSegment).toBe('GOVERNMENT');
    expect((await book(w, { segment: '' })).marketSegment).toBe('LEISURE');           // empty means "fill it in"
    expect((await book(w, { segment: null })).marketSegment).toBe('LEISURE');
    await code(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', marketSegment: 'NOPE', lines: [{ quoteToken: await quote(w) }] }, key()), 422, 'SEGMENT_UNKNOWN');
    // a group's bookings are group bookings, whatever their source
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Khan wedding', contactName: 'Ali Khan', cutoffDate: '2026-11-04', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-20', departure: '2026-11-22', rooms: 2 }] }), 201);
    const gq = () => quote(w, { arrival: '2026-11-20', departure: '2026-11-22' });
    const member = await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await gq() }] }, key()), 201);
    expect(await segOf(member.id)).toBe('GROUP');
    const chosen = await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O, { guestId: await guest(), source: 'PHONE', marketSegment: 'CORPORATE', lines: [{ quoteToken: await gq() }] }, key()), 201);
    expect(await segOf(chosen.id)).toBe('CORPORATE');
    // a walk-in made at the desk gets one too
    const walk = await ok(call('POST', '/v1/guests', O, { fullName: `Walk ${++n}`, phone: `0300${String(5200000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const wi = await ok(call('POST', u(w, 'front-desk/walk-ins'), O, { guestId: walk.id, roomTypeId: w.rt, nights: 1, adults: 1, roomId: w.room['106'], occupants: [{ fullName: 'Walk', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }, key()), 201);
    expect(wi.segment).toMatchObject({ code: 'LEISURE' });
  });

  it('lets the desk change a booking\'s segment, only to one on the list, and records it', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await setBd(w, '2026-11-02');
    const b = await book(w);
    const changed = await ok(call('PATCH', u(w, `reservations/${b.id}`), O, { marketSegment: 'CORPORATE', version: b.version }));
    expect(changed.segment).toMatchObject({ code: 'CORPORATE', name: 'Corporate' });
    await code(call('PATCH', u(w, `reservations/${b.id}`), O, { marketSegment: 'NOPE', version: changed.version }), 422, 'SEGMENT_UNKNOWN');
    await code(call('PATCH', u(w, `reservations/${b.id}`), O, { marketSegment: null, version: changed.version }), 400, 'VALIDATION_FAILED');
    const log = await adminDb.selectFrom('audit_log').select(['before', 'after']).where('resource_id', '=', b.id).where('action', '=', 'reservation.update').execute();
    expect(log.some((l: any) => l.before.marketSegment === 'LEISURE' && l.after.marketSegment === 'CORPORATE')).toBe(true);
  });

  it('lets an owner add, rename and switch off segments, never delete them; a branch manager cannot change the list', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await setBd(w, '2026-11-02');
    const gm = await staff(w, 'general_manager');
    await code(call('POST', '/v1/market-segments', gm, { name: 'Crew' }), 403, 'PERMISSION_DENIED');
    const crew = await ok(call('POST', '/v1/market-segments', O, { name: 'Airline crew', nameUr: 'ایئر لائن عملہ' }), 201);
    expect(crew).toEqual({ code: 'AIRLINE_CREW', name: 'Airline crew', nameUr: 'ایئر لائن عملہ', active: true, sortOrder: 100 });
    await code(call('POST', '/v1/market-segments', O, { name: 'airline CREW ' }), 409, 'SEGMENT_EXISTS');
    const second = await ok(call('POST', '/v1/market-segments', O, { name: 'Airline-crew' }), 201);      // same code from a different name: numbered
    expect(second.code).toBe('AIRLINE_CREW_2');
    await code(call('POST', '/v1/market-segments', O, { name: 'Crew', code: 'bad code' }), 400, 'VALIDATION_FAILED');
    expect((await book(w, { segment: 'AIRLINE_CREW' })).marketSegment).toBe('AIRLINE_CREW');
    await ok(call('PATCH', '/v1/market-segments/AIRLINE_CREW', O, { name: 'Airline and crew', sortOrder: 85 }));
    // switched off: no longer offered or accepted, still named on the bookings that have it
    const kept = await book(w, { segment: 'AIRLINE_CREW' });
    await ok(call('PATCH', '/v1/market-segments/AIRLINE_CREW', O, { active: false }));
    expect((await ok(call('GET', '/v1/market-segments', O))).items.map((s: any) => s.code)).not.toContain('AIRLINE_CREW');
    expect((await ok(call('GET', '/v1/market-segments?all=true', O))).items.find((s: any) => s.code === 'AIRLINE_CREW')).toMatchObject({ active: false, name: 'Airline and crew' });
    await code(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', marketSegment: 'AIRLINE_CREW', lines: [{ quoteToken: await quote(w) }] }, key()), 422, 'SEGMENT_UNKNOWN');
    expect((await detail(w, kept.id)).segment).toMatchObject({ code: 'AIRLINE_CREW', name: 'Airline and crew' });
    // a booking keeps a switched-off segment when something else on it changes
    expect((await ok(call('PATCH', u(w, `reservations/${kept.id}`), O, { marketSegment: 'AIRLINE_CREW', notesInternal: 'late', version: (await detail(w, kept.id)).version }))).marketSegment).toBe('AIRLINE_CREW');
    await code(call('DELETE', '/v1/market-segments/AIRLINE_CREW', O), 404, 'NOT_FOUND');
    // if the business switches off the segment a booking would be given, the booking has none until someone chooses
    await ok(call('PATCH', '/v1/market-segments/LEISURE', O, { active: false }));
    try { expect((await book(w)).marketSegment).toBeNull(); } finally { await ok(call('PATCH', '/v1/market-segments/LEISURE', O, { active: true })); }
    await code(call('PATCH', '/v1/market-segments/NOPE', O, { active: false }), 404, 'NOT_FOUND');
    await code(call('PATCH', '/v1/market-segments/LEISURE', O, {}), 400, 'VALIDATION_FAILED');
    const log = await adminDb.selectFrom('audit_log').select('action').where('resource_type', '=', 'market_segment').where('resource_id', '=', 'AIRLINE_CREW').execute();
    expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['segment.create', 'segment.update']));
  });

  it('names segments in the segment report', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await setBd(w, '2026-11-02');
    await book(w); await book(w, { segment: 'GOVERNMENT' }); await book(w, { segment: 'GOVERNMENT' });
    const rep = await ok(call('GET', u(w, 'insights/segment-performance?from=2026-11-01&to=2026-11-30'), O));
    const what = Object.fromEntries((rep.rows as any[]).map((r) => [r.what, r.lines]));
    expect(what).toMatchObject({ Government: 2, 'Individual / leisure': 1 });
  });
});

describe('booking alerts', () => {
  it('marking an alert done is for whoever may do that step or change the booking, not for logins that can only look', async () => {
    const w = await hotel(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const add = async (moment: string, message: string) => (await ok(call('POST', u(w, `reservations/${b.id}/alerts`), O, { moment, message }), 201)).items.at(-1).id as string;
    const inA = await add('CHECK_IN', 'Collect the company letter'); const outA = await add('CHECK_OUT', 'Take back the parking pass');
    for (const role of ['read_only', 'night_auditor', 'accountant']) {
      const who = await staff(w, role);
      expect((await ok(call('GET', u(w, `reservations/${b.id}/alerts`), who))).items).toHaveLength(2);           // they can still see them
      for (const id of [inA, outA]) await code(call('POST', u(w, `reservations/${b.id}/alerts/${id}/done`), who), 403, 'PERMISSION_DENIED');
    }
    expect((await ok(call('GET', u(w, `reservations/${b.id}/alerts`), O))).items.map((a: any) => a.state)).toEqual(['OPEN', 'OPEN']);
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${inA}/done`), await staff(w, 'front_desk_agent')));    // the desk, at check-in
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${outA}/done`), await staff(w, 'reservation_agent')));  // someone who may change the booking
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', b.id).where('action', '=', 'reservation.alert.done').execute();
    expect(audit).toHaveLength(2);
  });

  it('check-in and check-out wait for the open alerts of that moment, also when called straight, not through the screens; one taken off holds nothing', async () => {
    const w = await hotel(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const add = async (moment: string, message: string) => (await ok(call('POST', u(w, `reservations/${b.id}/alerts`), O, { moment, message }), 201)).items.at(-1).id as string;
    const letter = await add('CHECK_IN', 'Collect the company letter before giving the key'); const typo = await add('CHECK_IN', 'Added to the wrong booking');
    const pass = await add('CHECK_OUT', 'Take back the parking pass');
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${typo}/remove`), O, { reason: 'wrong booking' }));
    const desk = await staff(w, 'front_desk_agent');
    const checkIn = () => call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/check-in`), desk, { roomId: w.room['101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] });
    const refused = await code(checkIn(), 409, 'ALERTS_OPEN');
    expect(refused.alerts).toEqual([{ id: letter, message: 'Collect the company letter before giving the key' }]); expect(refused.detail).toContain('Collect the company letter');
    expect((await detail(w, b.id)).lines[0].status).toBe('CONFIRMED');                                // nothing happened
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${letter}/done`), desk));
    await ok(checkIn());
    at('2026-11-06', '11:00'); await setBd(w, '2026-11-06');
    const checkOut = () => call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/check-out`), OM, { balanceReason: 'test: settled elsewhere' });
    expect((await code(checkOut(), 409, 'ALERTS_OPEN')).alerts.map((a: any) => a.id)).toEqual([pass]);
    expect((await detail(w, b.id)).lines[0].status).toBe('CHECKED_IN');
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${pass}/done`), desk));
    await ok(checkOut());
  });

  it('pops up at check-in or check-out until someone marks it done, keeping who added and who did it', async () => {
    const w = await hotel(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const add = (moment: string, message: string, h = O) => call('POST', u(w, `reservations/${b.id}/alerts`), h, { moment, message });
    await ok(add('CHECK_IN', 'Collect the company letter before giving the key'), 201);
    const after = await ok(add('CHECK_OUT', 'Birthday: give the cake voucher'), 201);
    expect(after.items.map((a: any) => [a.moment, a.state])).toEqual([['CHECK_IN', 'OPEN'], ['CHECK_OUT', 'OPEN']]);
    expect(after.items[0].createdBy).toBeTruthy();
    let d = await detail(w, b.id); expect(d.alerts.map((a: any) => a.message)).toEqual(['Collect the company letter before giving the key', 'Birthday: give the cake voucher']);
    // the agent at check-in marks it done
    const desk = await staff(w, 'front_desk_agent');
    const inAlert = d.alerts[0].id as string;
    const done = await ok(call('POST', u(w, `reservations/${b.id}/alerts/${inAlert}/done`), desk));
    expect(done.items[0]).toMatchObject({ state: 'DONE', doneBy: expect.any(String) });
    await code(call('POST', u(w, `reservations/${b.id}/alerts/${inAlert}/done`), desk), 409, 'ALERT_CLOSED');
    d = await detail(w, b.id); expect(d.alerts.map((a: any) => a.moment)).toEqual(['CHECK_OUT']);
    // checked in: a check-in alert would never pop up
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/check-in`), O, { roomId: w.room['101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    await code(add('CHECK_IN', 'Too late'), 409, 'ALERT_AFTER_CHECK_IN');
    // taken off: kept in the list, with the reason in the audit trail
    const extra = (await ok(add('CHECK_OUT', 'Added by mistake'), 201)).items.at(-1).id as string;
    const removed = await ok(call('POST', u(w, `reservations/${b.id}/alerts/${extra}/remove`), O, { reason: 'wrong booking' }));
    expect(removed.items.find((a: any) => a.id === extra).state).toBe('REMOVED');
    await code(call('POST', u(w, `reservations/${b.id}/alerts/${extra}/done`), O), 409, 'ALERT_CLOSED');
    const all = await ok(call('GET', u(w, `reservations/${b.id}/alerts`), O));
    expect(all.items.map((a: any) => a.state)).toEqual(['DONE', 'OPEN', 'REMOVED']);
    const log = await adminDb.selectFrom('audit_log').select(['action', 'after']).where('resource_id', '=', b.id).where('action', 'like', 'reservation.alert.%').orderBy('occurred_at').execute();
    expect(log.map((l) => l.action)).toEqual(['reservation.alert.add', 'reservation.alert.add', 'reservation.alert.done', 'reservation.alert.add', 'reservation.alert.remove']);
    // checked out (on the departure day), once the check-out alert is done: closed for new alerts
    at('2026-11-06', '11:00'); await setBd(w, '2026-11-06');
    const out = all.items.find((a: any) => a.state === 'OPEN').id as string;
    expect((await code(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }), 409, 'ALERTS_OPEN')).alerts.map((a: any) => a.id)).toEqual([out]);
    await ok(call('POST', u(w, `reservations/${b.id}/alerts/${out}/done`), desk));
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
    await code(add('CHECK_OUT', 'After the stay'), 409, 'ALERT_BOOKING_CLOSED');
  });

  it('keeps alerts to people with rights at the booking\'s branch, and to a readable number', async () => {
    const w = await hotel(), other = await hotel(); at('2026-11-02', '10:00'); await setBd(w, '2026-11-02');
    const b = await book(w);
    const hk = await staff(w, 'housekeeping_supervisor');
    await code(call('GET', u(w, `reservations/${b.id}/alerts`), hk), 403, 'PERMISSION_DENIED');
    await code(call('POST', u(w, `reservations/${b.id}/alerts`), hk, { moment: 'CHECK_IN', message: 'Hello' }), 403, 'PERMISSION_DENIED');
    const elsewhere = await staff(other, 'front_desk_agent');
    await code(call('POST', u(w, `reservations/${b.id}/alerts`), elsewhere, { moment: 'CHECK_IN', message: 'Hello' }), 403, 'PERMISSION_DENIED');
    await code(call('GET', `/v1/properties/${other.pid}/reservations/${b.id}/alerts`, O), 404, 'NOT_FOUND');
    await code(call('POST', u(w, `reservations/${b.id}/alerts`), O, { moment: 'AT_LUNCH', message: 'Hello' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', u(w, `reservations/${b.id}/alerts`), O, { moment: 'CHECK_IN', message: ' ' }), 400, 'VALIDATION_FAILED');
    const agent = await staff(w, 'reservation_agent');
    for (let k = 0; k < 10; k++) await ok(call('POST', u(w, `reservations/${b.id}/alerts`), agent, { moment: 'CHECK_IN', message: `Note ${k}` }), 201);
    await code(call('POST', u(w, `reservations/${b.id}/alerts`), agent, { moment: 'CHECK_IN', message: 'One too many' }), 409, 'TOO_MANY_ALERTS');
  });
});
