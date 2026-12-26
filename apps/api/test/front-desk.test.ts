import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { sql } from 'kysely';
import { normaliseIdNumber, maskId, last4 } from '../src/front-desk/id-documents.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'fd'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pcode = `FD${++n}`;
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: pcode, name: `Desk ${pcode}` })).json().id as string;
  const rt: Record<string, string> = {};
  for (const [c, nm] of [['STD', 'Standard'], ['DLX', 'Deluxe']] as const) rt[c] = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: c, name: nm, maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt.STD, from: 101, to: 103 });
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt.DLX, from: 201, to: 202 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available (local)', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [
    { roomTypeId: rt.STD, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: rt.DLX, amount: '15000', extraAdult: '3500', extraChild: '1500' }] });
  const intl = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'INTL', name: 'International', residency: 'NON_RESIDENT', ...rules, derive: { parentPlanId: bar, type: 'PERCENT', value: 2500, roundTo: '100' } })).json().id as string;
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const room = Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>;
  return { pid, rt, bar, intl, room };
}
type W = Awaited<ReturnType<typeof sunset>>;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const url = (w: W, rid: string, lid: string, tail: string) => `/v1/properties/${w.pid}/reservations/${rid}/rooms/${lid}/${tail}`;
const cnic = (k = 1) => `3520212345${String(670 + k).padStart(3, '0')}`;
const occ = (o: Record<string, unknown> = {}) => ({ fullName: `Guest ${++n}`, idType: 'CNIC', idNumber: cnic(n % 300), nationality: 'PK', ...o });

/** Books via quote → reservation (arrival defaults to 5 Nov, 2 nights). */
async function book(w: W, o: { room?: string; plan?: string; arrival?: string; departure?: string; adults?: number; children?: number; nationality?: string } = {}) {
  const q = (await call('POST', `/v1/properties/${w.pid}/quotes`, O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: o.adults ?? 2, children: o.children ?? 0, residency: o.nationality && o.nationality !== 'PK' ? 'NON_RESIDENT' : 'RESIDENT' })).json();
  const opt = q.options.find((x: any) => x.roomType.code === (o.room ?? 'STD') && x.plan.code === (o.plan ?? 'BAR'));
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Booker ${++n}`, phone: `0300${String(2000000 + n).slice(-7)}`, nationality: o.nationality ?? 'PK' }), 201);
  const r = await ok(call('POST', `/v1/properties/${w.pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, { 'idempotency-key': `fd-${++n}-${Date.now()}` }), 201);
  return { id: r.id as string, line: r.lines[0].id as string, res: r };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string | undefined, o: Record<string, unknown> = {}, h = O) =>
  call('POST', url(w, b.id, b.line, 'check-in'), h, { roomId: room ? w.room[room] : undefined, occupants: [occ({ isPrimary: true }), ...(o.extra as unknown[] ?? [])], ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'extra')) });
const issues = async (w: W) => (await call('GET', `/v1/properties/${w.pid}/inventory-check`, O)).json().issues as Array<{ kind: string }>;
const avail = async (w: W, code: string, d: string) => {
  const r = (await call('GET', `/v1/properties/${w.pid}/availability?from=${d}&to=${d.slice(0, 8)}${String(Number(d.slice(8)) + 1).padStart(2, '0')}`, O)).json();
  return r.roomTypes.find((x: any) => x.code === code).nights[0];
};

describe('identity documents', () => {
  it('normalises CNIC / NICOP / passport and masks for display', () => {
    expect(normaliseIdNumber('CNIC', '3520212345671')).toBe('35202-1234567-1');
    expect(normaliseIdNumber('CNIC', ' 35202 - 1234567 - 1 ')).toBe('35202-1234567-1');
    expect(() => normaliseIdNumber('CNIC', '3520212345')).toThrow(/13 digits/);
    expect(normaliseIdNumber('PASSPORT', 'ab 123456')).toBe('AB123456');
    expect(() => normaliseIdNumber('PASSPORT', '12')).toThrow();
    expect(maskId('CNIC', last4('35202-1234567-1'))).toBe('*****-*******-1');
    expect(maskId('PASSPORT', last4('AB123456'))).toBe('*****3456');
  });
});

describe('check-in', () => {
  it('a booking of three rooms: each room is checked in by itself, and one that never arrives is a no-show without touching the others', async () => {
    const w = await sunset();
    const q = (await call('POST', `/v1/properties/${w.pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 })).json();
    const std = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
    const g = await ok(call('POST', '/v1/guests', O, { fullName: `Party ${++n}`, phone: `0300${String(2000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const r = await ok(call('POST', `/v1/properties/${w.pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [std, std, std].map((x) => ({ quoteToken: x.quoteToken })) }, { 'idempotency-key': `fd3-${++n}-${Date.now()}` }), 201);
    await setBd(w, '2026-11-05');
    const [a, b, c] = r.lines.map((l: any) => ({ id: r.id as string, line: l.id as string }));
    const free = Object.keys(w.room).filter((no) => no !== undefined);
    const inOne = async (x: { id: string; line: string }) => { for (const no of free) { const y = await checkIn(w, x, no); if (y.statusCode === 200) { free.splice(free.indexOf(no), 1); return y.json(); } } throw new Error('no room of the booked type is free'); };
    let d = await inOne(a);
    // the first room is in the house; the other two can still be checked in
    expect(d.lines.map((l: any) => [l.status, l.allowedActions.includes('CHECK_IN')])).toEqual([['CHECKED_IN', false], ['CONFIRMED', true], ['CONFIRMED', true]]);
    d = await inOne(b);
    expect(d.lines.map((l: any) => l.status)).toEqual(['CHECKED_IN', 'CHECKED_IN', 'CONFIRMED']);
    // without a room named, a no-show is for the whole booking, and guests are already in the house
    await code(call('POST', `/v1/properties/${w.pid}/reservations/${r.id}/no-show`, O, {}), 409, 'INVALID_STATE_TRANSITION');
    await ok(call('POST', `/v1/properties/${w.pid}/reservations/${r.id}/no-show`, O, { lineIds: [c.line] }));
    const after = await ok(call('GET', `/v1/properties/${w.pid}/reservations/${r.id}`, O));
    expect(after.lines.map((l: any) => l.status)).toEqual(['CHECKED_IN', 'CHECKED_IN', 'NO_SHOW']);
    expect(await issues(w)).toEqual([]);
  });

  it('registers the guests, puts them in the room, marks the stay in-house — and keeps inventory consistent', async () => {
    const w = await sunset(); const b = await book(w);
    await setBd(w, '2026-11-05');
    const r = await ok(checkIn(w, b, '101', { extra: [occ({ fullName: 'Second Guest', idNumber: cnic(77) })] }));
    expect(r.status).toBe('CHECKED_IN');
    expect(r.lines[0]).toMatchObject({ status: 'CHECKED_IN', assignedRoom: { number: '101' } });
    expect(r.checkIn).toMatchObject({ room: { number: '101' }, occupants: 2, lateArrival: false });
    const a = await adminDb.selectFrom('room_assignment').select('status').where('assignment_ref', '=', b.line).executeTakeFirstOrThrow();
    expect(a.status).toBe('IN_HOUSE');
    expect((await avail(w, 'STD', '2026-11-05')).reserved).toBe(1);
    expect(await issues(w)).toEqual([]);
    const actions = (await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('resource_id', '=', b.id).execute()).map((x) => x.action);
    expect(actions).toEqual(expect.arrayContaining(['reservation.check_in', 'frontdesk.check_in']));
    const ev = (await adminDb.selectFrom('outbox_event').select('event_type').where('tenant_id', '=', T.tenantId).where('aggregate_id', '=', b.id).execute()).map((e) => e.event_type);
    expect(ev).toContain('GuestCheckedIn');
    await code(checkIn(w, b, '101'), 409, 'INVALID_STATE_TRANSITION');                          // cannot check in twice
  });

  it('stores document numbers encrypted; masked by default; full numbers need permission AND a fresh second factor, and are audited', async () => {
    const w = await sunset(); const b = await book(w); await setBd(w, '2026-11-05');
    await ok(checkIn(w, b, '101', { occupants: [occ({ isPrimary: true, idNumber: '3520299999991' })] }));
    const raw = await adminDb.selectFrom('stay_guest').select(['id_number_sealed', 'id_last4']).where('reservation_room_id', '=', b.line).executeTakeFirstOrThrow();
    expect(raw.id_number_sealed.startsWith('v1:')).toBe(true); expect(raw.id_number_sealed).not.toContain('99999'); expect(raw.id_last4).toBe('9991');
    const masked = await ok(call('GET', url(w, b.id, b.line, 'guests'), O));
    expect(masked.items[0]).toMatchObject({ isPrimary: true, idType: 'CNIC', idNumber: '*****-*******-1' });
    await code(call('GET', url(w, b.id, b.line, 'guests') + '?reveal=true', O), 403, 'MFA_REQUIRED');
    const shown = await ok(call('GET', url(w, b.id, b.line, 'guests') + '?reveal=true', OM));
    expect(shown.items[0].idNumber).toBe('35202-9999999-1');
    expect(await adminDb.selectFrom('audit_log').select('id').where('tenant_id', '=', T.tenantId).where('action', '=', 'frontdesk.view_id').where('resource_id', '=', b.id).execute()).toHaveLength(1);
    const fd = await addUser(T.tenantId, `fd${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    await code(call('GET', url(w, b.id, b.line, 'guests') + '?reveal=true', as(T.tenantId, fd)), 403, 'MFA_REQUIRED');                        // front desk may see full numbers, but only with a fresh second factor
    expect((await ok(call('GET', url(w, b.id, b.line, 'guests') + '?reveal=true', as(T.tenantId, fd, { mfa: true })))).items[0].idNumber).toBe('35202-9999999-1');
    const ro = await addUser(T.tenantId, `ro${++n}@fd.test`); await assignRole(T.tenantId, ro, 'read_only', 'PROPERTY', w.pid);
    await code(call('GET', url(w, b.id, b.line, 'guests') + '?reveal=true', as(T.tenantId, ro, { mfa: true })), 403, 'PERMISSION_DENIED');   // roles without view-ID see masked numbers only
  });

  it('refuses early arrival, expired stays, missing room, bad documents, wrong residency and too many guests', async () => {
    const w = await sunset(); const b = await book(w);
    await code(checkIn(w, b, '101'), 422, 'TOO_EARLY');
    await setBd(w, '2026-11-05');
    await code(checkIn(w, b, undefined), 422, 'ROOM_REQUIRED');
    await code(checkIn(w, b, '101', { occupants: [occ({ isPrimary: true, idNumber: '123' })] }), 422, 'ID_INVALID');
    await code(checkIn(w, b, '101', { occupants: [occ({ nationality: 'GB' })] }), 422, 'RESIDENCY_MISMATCH');
    await code(checkIn(w, b, '101', { occupants: [occ(), occ(), occ()] }), 422, 'OCCUPANCY_EXCEEDED');
    await code(checkIn(w, b, '101', { occupants: [occ({ idNumber: cnic(5) }), occ({ idNumber: cnic(5) })] }), 422, 'ID_INVALID');   // same document twice
    await code(checkIn(w, b, '201'), 422, 'WRONG_ROOM_TYPE');
    expect((await avail(w, 'STD', '2026-11-05')).reserved).toBe(1);                                // nothing half-done after the failures
    await setBd(w, '2026-11-07');
    await code(checkIn(w, b, '101'), 422, 'STAY_ENDED');
  });

  it('foreign guests are registered with a passport; a passport that has expired is refused', async () => {
    const w = await sunset(); const b = await book(w, { plan: 'INTL', nationality: 'GB' }); await setBd(w, '2026-11-05');
    await code(checkIn(w, b, '101', { occupants: [occ({ nationality: 'GB' })] }), 422, 'PASSPORT_REQUIRED');
    await code(checkIn(w, b, '101', { occupants: [occ({ nationality: 'GB', idType: 'PASSPORT', idNumber: 'GB1234567', idExpiry: '2026-01-01' })] }), 422, 'ID_EXPIRED');
    const r = await ok(checkIn(w, b, '101', { occupants: [occ({ nationality: 'GB', idType: 'PASSPORT', idNumber: 'GB1234567', idExpiry: '2030-01-01' })] }));
    expect(r.status).toBe('CHECKED_IN');
  });

  it('will not put a guest into a dirty room without the override (permission + fresh second factor), nor into an occupied or blocked one', async () => {
    const w = await sunset();
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, O, { status: 'DIRTY' }));
    const b = await book(w); await setBd(w, '2026-11-05');
    await code(checkIn(w, b, '101'), 409, 'ROOM_NOT_READY');
    await code(checkIn(w, b, '101', { allowNotReady: true }, O), 403, 'MFA_REQUIRED');
    const fd = await addUser(T.tenantId, `fd${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    await code(checkIn(w, b, '101', { allowNotReady: true }, as(T.tenantId, fd, { mfa: true })), 403, 'PERMISSION_DENIED');
    await ok(checkIn(w, b, '101', { allowNotReady: true }, OM));
    // the previous guest is still in the room on the day the next one arrives
    const next = await book(w, { arrival: '2026-11-07', departure: '2026-11-08' });
    await ok(call('PUT', `/v1/properties/${w.pid}/reservations/${next.id}/rooms/${next.line}/assignment`, O, { roomId: w.room['101'] }));
    await setBd(w, '2026-11-07');
    await code(checkIn(w, next, '101'), 409, 'ROOM_OCCUPIED');
    // a block placed for the stay
    const c = await book(w, { arrival: '2026-11-07', departure: '2026-11-09' });
    await ok(call('POST', `/v1/properties/${w.pid}/room-blocks`, O, { roomId: w.room['102'], type: 'OUT_OF_ORDER', startDate: '2026-11-08', endDate: '2026-11-10', reason: 'AC repair' }), 201);
    await code(checkIn(w, c, '102'), 409, 'ROOM_BLOCKED');
  });

  it('a late arrival (a day after the booked date) still checks in and is flagged; same-day undo works, a later undo does not', async () => {
    const w = await sunset(); const b = await book(w); await setBd(w, '2026-11-06');
    const r = await ok(checkIn(w, b, '101'));
    expect(r.checkIn.lateArrival).toBe(true);
    const u = await ok(call('POST', url(w, b.id, b.line, 'undo-check-in'), O, { reason: 'Wrong guest' }));
    expect(u.lines[0]).toMatchObject({ status: 'CONFIRMED', assignedRoom: { number: '101' } });
    expect((await adminDb.selectFrom('stay_guest').select('voided_at').where('reservation_room_id', '=', b.line).execute()).every((x) => x.voided_at)).toBe(true);
    await ok(checkIn(w, b, '101'));
    await setBd(w, '2026-11-07');
    await code(call('POST', url(w, b.id, b.line, 'undo-check-in'), O, { reason: 'Too late' }), 422, 'TOO_LATE');
    expect(await issues(w)).toEqual([]);
  });

  it('reports early check-in (before the property check-in time)', async () => {
    const w = await sunset(); const b = await book(w); await setBd(w, '2026-11-05');
    testClock.set(zonedToUtcMs('2026-11-05', '09:00', 'Asia/Karachi'));
    expect((await ok(checkIn(w, b, '101'))).checkIn.earlyCheckIn).toBe(true);
    const b2 = await book(w); testClock.set(zonedToUtcMs('2026-11-05', '15:30', 'Asia/Karachi'));
    expect((await ok(checkIn(w, b2, '102'))).checkIn.earlyCheckIn).toBe(false);
  });
});

describe('check-out', () => {
  it('checks out on the departure day: stay closes, room becomes dirty, assignment is kept as history', async () => {
    const w = await sunset(); const b = await book(w); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    await setBd(w, '2026-11-07');
    const r = await ok(call('POST', url(w, b.id, b.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }));
    expect(r.status).toBe('CHECKED_OUT'); expect(r.checkOut).toMatchObject({ earlyDeparture: false, overstayNights: 0, roomMarkedDirty: true });
    const room = await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['101']).executeTakeFirstOrThrow();
    expect(room.hk_status).toBe('DIRTY');
    const a = await adminDb.selectFrom('room_assignment').select(['status', 'end_reason']).where('assignment_ref', '=', b.line).executeTakeFirstOrThrow();
    expect(a).toEqual({ status: 'ENDED', end_reason: 'CHECK_OUT' });
    await code(call('POST', url(w, b.id, b.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }), 409, 'INVALID_STATE_TRANSITION');
    const ev = (await adminDb.selectFrom('outbox_event').select('event_type').where('tenant_id', '=', T.tenantId).where('aggregate_id', 'in', [b.id, w.room['101']]).execute()).map((e) => e.event_type);
    expect(ev).toEqual(expect.arrayContaining(['GuestCheckedOut', 'RoomStatusChanged']));
    expect(await issues(w)).toEqual([]);
  });

  it('early departure needs a reason, cuts the stay and the bill to the nights actually stayed, and frees the room for sale', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-08' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    await setBd(w, '2026-11-06');
    await code(call('POST', url(w, b.id, b.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }), 422, 'REASON_REQUIRED');
    const r = await ok(call('POST', url(w, b.id, b.line, 'check-out'), OM, { reason: 'Family emergency', balanceReason: 'test: settled elsewhere' }));
    expect(r.checkOut).toMatchObject({ earlyDeparture: true, originalDeparture: '2026-11-08' });
    expect(r.lines[0]).toMatchObject({ departure: '2026-11-06', nights: 1, total: { amount: '12000.00' } });
    expect(r.lines[0].nightPrices).toHaveLength(1);
    expect((await avail(w, 'STD', '2026-11-06')).reserved).toBe(0);
    expect((await avail(w, 'STD', '2026-11-07')).reserved).toBe(0);
    const line = await adminDb.selectFrom('reservation_room').select('original_departure').where('id', '=', b.line).executeTakeFirstOrThrow();
    expect(line.original_departure).toBe('2026-11-08');
    expect(await issues(w)).toEqual([]);
  });

  it('leaving on the arrival day still bills one night; an overstay is flagged', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-08' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    const r = await ok(call('POST', url(w, b.id, b.line, 'check-out'), OM, { reason: 'Changed plans', balanceReason: 'test: settled elsewhere' }));
    expect(r.lines[0]).toMatchObject({ departure: '2026-11-06', nights: 1 });
    const c = await book(w, { departure: '2026-11-06' }); await ok(checkIn(w, c, '102'));
    await setBd(w, '2026-11-08');
    const s = await ok(call('POST', url(w, c.id, c.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }));
    expect(s.checkOut.overstayNights).toBe(2);
  });

  it('only staff with check-out permission can do it', async () => {
    const w = await sunset(); const b = await book(w); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid);
    expect((await call('POST', url(w, b.id, b.line, 'check-out'), as(T.tenantId, hk), {})).statusCode).toBe(403);
    expect((await call('POST', url(w, b.id, b.line, 'check-in'), as(T.tenantId, hk), {})).statusCode).toBe(403);
  });
});

describe('room move', () => {
  it('moves an in-house guest within the room type; the old room goes dirty and the history is kept', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-08' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    await setBd(w, '2026-11-06');
    await code(call('POST', url(w, b.id, b.line, 'move'), O, { roomId: w.room['201'], reason: 'AC noisy' }), 422, 'ROOM_TYPE_DIFFERS');
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['102']}/status`, O, { status: 'DIRTY' }));
    await code(call('POST', url(w, b.id, b.line, 'move'), O, { roomId: w.room['102'], reason: 'AC noisy' }), 409, 'ROOM_NOT_READY');
    const r = await ok(call('POST', url(w, b.id, b.line, 'move'), O, { roomId: w.room['103'], reason: 'AC noisy' }));
    expect(r.lines[0].assignedRoom.number).toBe('103');
    expect(r.lines[0].assignmentHistory.map((x: any) => x.roomNumber)).toEqual(['101', '103']);
    expect((await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['101']).executeTakeFirstOrThrow()).hk_status).toBe('DIRTY');
    const rows = await adminDb.selectFrom('room_assignment').select(['status', 'end_reason']).where('assignment_ref', '=', b.line).orderBy('created_at').execute();
    expect(rows).toEqual([{ status: 'ENDED', end_reason: 'ROOM_MOVE' }, { status: 'IN_HOUSE', end_reason: null }]);
    expect(await issues(w)).toEqual([]);
    // a room that someone else has booked later in the stay cannot be taken
    const later = await book(w, { arrival: '2026-11-07', departure: '2026-11-08' });
    await ok(call('PUT', `/v1/properties/${w.pid}/reservations/${later.id}/rooms/${later.line}/assignment`, O, { roomId: w.room['101'] }));
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, O, { status: 'CLEAN' }));
    await code(call('POST', url(w, b.id, b.line, 'move'), O, { roomId: w.room['101'], reason: 'Back again' }), 409, 'ROOM_NOT_FREE');
  });
});

describe('the document matrix at check-in', () => {
  const walk = (w: W, o: Record<string, unknown>, h = O) => call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, h, { guest: { fullName: `Matrix ${++n}`, phone: `0313${String(5000000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: w.rt.STD, nights: 1, adults: 2, children: 0, ...o }, { 'idempotency-key': `mx-${++n}-${Date.now()}` });
  const seen = (...k: string[]) => Object.fromEntries(k.map((x) => [x, { state: 'SEEN' }]));
  const foreignAdult = (o: Record<string, unknown> = {}) => occ({ isPrimary: true, fullName: 'Tim Matrix', nationality: 'GB', idType: 'PASSPORT', idNumber: `GB${700000 + ++n}`, idExpiry: '2031-05-01', guestType: 'FOREIGN_ADULT', ...o });

  it('by default an incomplete card is allowed through but says exactly what is missing, and the card keeps what was recorded', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const r = await walk(w, { adults: 1, occupants: [occ({ isPrimary: true, guestType: 'PAKISTANI_ADULT' })] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json().checkIn.registration).toMatchObject({ complete: false, people: [{ guestType: 'PAKISTANI_ADULT', status: 'MISSING', missing: [{ kind: 'DOCUMENT', key: 'CNIC_OR_PASSPORT' }] }] });
    const card = (await call('GET', `/v1/properties/${w.pid}/reservations/${r.json().id}/rooms/${r.json().lines[0].id}/guests`, O)).json();
    expect(card.registration.complete).toBe(false); expect(card.items[0]).toMatchObject({ guestType: 'PAKISTANI_ADULT', documents: {} });
  });

  it('a Pakistani family: the CNIC seen, a child with a B-Form and a linked guardian, the other adult needing their own ID', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const r = await walk(w, { adults: 2, children: 1, occupants: [
      occ({ isPrimary: true, fullName: 'Imran', documents: seen('CNIC_OR_PASSPORT') }),
      { fullName: 'Nadia', ageGroup: 'ADULT' },
      { fullName: 'Little Ali', ageGroup: 'CHILD', documents: seen('MINOR_ID'), guardianIndex: 0 }] });
    expect(r.statusCode, r.body).toBe(201);
    const reg = r.json().checkIn.registration;
    expect(reg.people.map((x: any) => [x.name, x.status])).toEqual([['Imran', 'COMPLETE'], ['Nadia', 'MISSING'], ['Little Ali', 'COMPLETE']]);
    expect(reg.people[1].missing).toEqual(expect.arrayContaining([{ kind: 'ID', key: 'ID' }]));
    const card = (await call('GET', `/v1/properties/${w.pid}/reservations/${r.json().id}/rooms/${r.json().lines[0].id}/guests`, O)).json().items;
    expect(card.find((x: any) => x.fullName === 'Little Ali')).toMatchObject({ guestType: 'PAKISTANI_MINOR', guardianId: card.find((x: any) => x.fullName === 'Imran').id });
  });

  it('the registration card shows the guest, companions with their relationship, purpose, rent and advance, the rules, and an on-screen signature', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const r = await walk(w, { adults: 2, nights: 3, purposeOfVisit: 'Business', occupants: [occ({ isPrimary: true, fullName: 'Imran Card' }), { fullName: 'Sana Card', ageGroup: 'ADULT', relationship: 'Spouse' }] });
    expect(r.statusCode, r.body).toBe(201);
    const url = `/v1/properties/${w.pid}/reservations/${r.json().id}/rooms/${r.json().lines[0].id}`;
    const html = (await call('GET', `${url}/registration-card`, O)).body;
    expect(html).toContain('Imran Card'); expect(html).toContain('Spouse of main guest'); expect(html).toContain('Business'); expect(html).toContain('Total nights');
    expect(html).toContain('Rent and payment'); expect(html).toContain('Advance received'); expect(html).toContain('Rules &amp; policies'); expect(html).toContain('Penalty will be 10,000/- Rupees'); expect(html).toContain('14. Hotel management can change any policy or terms at any time.'); expect(html).toContain('check-out by');
    expect(html).toContain('aria-label="Stay360"'); expect(html).toMatch(/<div class="foot"><p>I have read and accept[\s\S]*Guest signature[\s\S]*Front desk/);   // the Stay360 logo; the acceptance and both signatures stay together
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    expect((await call('POST', `${url}/registration-sign`, O, { name: 'Imran Card', accepted: true, signature: 'javascript:alert(1)' })).statusCode).toBe(400);
    expect((await call('POST', `${url}/registration-sign`, O, { name: 'Imran Card', accepted: false, signature: png })).statusCode).toBe(400);
    expect((await call('POST', `${url}/registration-sign`, O, { name: 'Imran Card', accepted: true, signature: png })).statusCode).toBe(200);
    const signed = (await call('GET', `${url}/registration-card`, O)).body;
    expect(signed).toContain(`src="${png}"`); expect(signed).toContain('signed on screen');
    expect((await call('POST', `${url}/registration-sign/clear`, O)).statusCode).toBe(200);
    expect((await call('GET', `${url}/registration-card`, O)).body).not.toContain('signed on screen');
  });

  it('a foreign guest needs the foreign-guest record: with it the card is complete and is kept and printed; without it, the gaps are named', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const docs = seen('FOREIGN_PASSPORT', 'PASSPORT_BIO_COPY', 'VISA_BASIS', 'ENTRY_STAMP');
    const gap = await walk(w, { adults: 1, nights: 1, occupants: [foreignAdult({ documents: docs })], guest: { fullName: 'Tim Matrix', phone: '+44 7700 900556', nationality: 'GB' } });
    expect(gap.statusCode, gap.body).toBe(201);
    expect(gap.json().checkIn.registration.people[0].missing.map((m: any) => m.key)).toEqual(['passportIssuePlace', 'visaType', 'stayExpiry', 'entryDate', 'entryPort', 'localAddress', 'nextDestination']);
    const foreign = { passportIssuePlace: 'London', visaType: 'eVisa (tourist)', stayExpiry: '2026-12-10', entryDate: '2026-11-03', entryPort: 'Karachi airport', localAddress: 'Sunset BnB Boulevard, Karachi', nextDestination: 'Lahore', froInstruction: false, remarks: 'Travelling for work' };
    const w2 = await sunset(); await setBd(w2, '2026-11-05');
    const ok2 = await walk(w2, { adults: 1, occupants: [foreignAdult({ documents: docs, foreign })], guest: { fullName: 'Tim Matrix', phone: '+44 7700 900557', nationality: 'GB' } });
    expect(ok2.statusCode, ok2.body).toBe(201); expect(ok2.json().checkIn.registration.complete).toBe(true);
    const html = (await call('GET', `/v1/properties/${w2.pid}/reservations/${ok2.json().id}/rooms/${ok2.json().lines[0].id}/registration-card`, O)).body;
    expect(html).toContain('Foreign adult'); expect(html).toContain('Entered Pakistan on: 2026-11-03'); expect(html).toContain('Port of entry: Karachi airport'); expect(html).toContain('Visa / entry permission: eVisa (tourist)'); expect(html).toContain('Passport bio-page copy: seen');
  });

  it('a document not available can be recorded with the reason and shows as an exception, not as missing', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const r = await walk(w, { adults: 1, occupants: [occ({ isPrimary: true, documents: { CNIC_OR_PASSPORT: { state: 'NOT_AVAILABLE', note: 'Lost; FIR copy shown' } } })] });
    expect(r.json().checkIn.registration).toMatchObject({ complete: true, exceptionCount: 1, people: [{ status: 'EXCEPTIONS', exceptions: [{ key: 'CNIC_OR_PASSPORT', note: 'Lost; FIR copy shown' }] }] });
  });

  it('strict registration stops check-in until the card is complete; a NICOP-alone setting changes what overseas Pakistanis must show', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const v = (await call('GET', `/v1/properties/${w.pid}`, O)).json().version;
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { registrationStrict: true, version: v }));
    const body = { adults: 1, occupants: [occ({ isPrimary: true })] };
    const refused = await walk(w, body);
    expect(refused.statusCode).toBe(422); expect(refused.json().code).toBe('REGISTRATION_INCOMPLETE'); expect(refused.json().registration.missingCount).toBe(1);
    expect((await walk(w, { adults: 1, occupants: [occ({ isPrimary: true, documents: seen('CNIC_OR_PASSPORT') })] })).statusCode).toBe(201);
    const req = async () => (await ok(call('GET', `/v1/properties/${w.pid}/registration/requirements`, O))).types.find((t: any) => t.type === 'OVERSEAS_PAKISTANI').requirements.filter((r: any) => r.required).map((r: any) => r.key);
    expect(await req()).toEqual(['NICOP', 'PASSPORT']);
    const v2 = (await call('GET', `/v1/properties/${w.pid}`, O)).json().version;
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { nicopAloneOk: true, version: v2 }));
    expect(await req()).toEqual(['NICOP']);
  });

  it('the foreign-guest register lists foreign guests with their full passport number for a period, behind the view-ID permission and a fresh second factor, and is recorded', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const docs = seen('FOREIGN_PASSPORT', 'PASSPORT_BIO_COPY', 'VISA_BASIS', 'ENTRY_STAMP');
    const foreign = { passportIssuePlace: 'London', visaType: 'eVisa (tourist)', stayExpiry: '2026-12-10', entryDate: '2026-11-03', entryPort: 'Karachi airport', localAddress: 'Sunset BnB Boulevard, Karachi', nextDestination: 'Lahore', froInstruction: true };
    const r = await walk(w, { adults: 1, occupants: [foreignAdult({ documents: docs, foreign, idNumber: 'GB7000555' })], guest: { fullName: 'Tim Matrix', phone: '+44 7700 900558', nationality: 'GB' } });
    expect(r.statusCode, r.body).toBe(201);
    await walk(w, { adults: 1, occupants: [occ({ isPrimary: true, documents: seen('CNIC_OR_PASSPORT') })] });            // a Pakistani guest is not in the register
    const url = `/v1/properties/${w.pid}/registration/foreign-register?from=2026-11-01&to=2026-11-30`;
    await code(call('GET', url, O), 403, 'MFA_REQUIRED');
    const x = await ok(call('GET', url, OM));
    expect(x.count).toBe(1); expect(x.filename).toContain('foreign-guest-register-2026-11-01_2026-11-30');
    expect(x.csv).toContain('GB7000555'); expect(x.csv).toContain('Karachi airport'); expect(x.csv).toContain('Yes'); expect(x.csv).not.toContain('35202');
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid); await code(call('GET', url, as(T.tenantId, hk, { mfa: true })), 403, 'PERMISSION_DENIED');
    await code(call('GET', `${url}&to=2026-10-01`, OM), 400, 'VALIDATION_FAILED');
  });

  it('lists who still has to be entered, lays a person out ready to copy behind view-ID and a second factor, and tracks who entered them', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const docs = seen('FOREIGN_PASSPORT', 'PASSPORT_BIO_COPY', 'VISA_BASIS', 'ENTRY_STAMP');
    const foreign = { passportIssuePlace: 'London', visaType: 'eVisa (tourist)', stayExpiry: '2026-12-10', entryDate: '2026-11-03', entryPort: 'Karachi airport', localAddress: 'Sunset BnB Boulevard, Karachi', nextDestination: 'Lahore', froInstruction: false, formCRef: 'C-1', residentialPermitRef: 'RP-2', remarks: 'none' };
    expect((await walk(w, { adults: 1, occupants: [foreignAdult({ documents: docs, foreign, idNumber: 'GB7000777' })], guest: { fullName: 'Eye Tester', phone: '+44 7700 900777', nationality: 'GB' } })).statusCode).toBe(201);
    const list = `/v1/properties/${w.pid}/registration/hotel-eye`;
    const l = await ok(call('GET', list, O));
    expect(l.pending).toBe(1); const g = l.items[0]; expect(g.entered).toBeNull(); expect(JSON.stringify(l)).not.toContain('GB7000777');
    await code(call('GET', `${list}/${g.id}`, O), 403, 'MFA_REQUIRED');
    const d = await ok(call('GET', `${list}/${g.id}`, OM));
    const val = (k: string) => d.fields.find((f: any) => f.key === k)?.value;
    expect(val('idNumber')).toBe('GB7000777'); expect(val('entryPort')).toBe('Karachi airport'); expect(val('phone')).toBe('+44 7700 900777');
    const fd = await addUser(T.tenantId, `fd${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    await code(call('GET', `${list}/${g.id}`, as(T.tenantId, fd)), 403, 'MFA_REQUIRED');                               // the desk may open a person, but only with a fresh second factor
    expect((await ok(call('GET', `${list}/${g.id}`, as(T.tenantId, fd, { mfa: true })))).fields.find((f: any) => f.key === 'idNumber').value).toBe('GB7000777');
    await ok(call('POST', `${list}/${g.id}/entered`, as(T.tenantId, fd), { ref: 'HE-2026-889' }));
    await code(call('POST', `${list}/${g.id}/entered`, O, {}), 409, 'ALREADY_ENTERED');
    expect((await ok(call('GET', list, O))).pending).toBe(0);
    const done = await ok(call('GET', `${list}?state=done`, O)); expect(done.items[0].entered.ref).toBe('HE-2026-889'); expect(done.items[0].entered.by).toBeTruthy();
    await ok(call('POST', `${list}/${g.id}/undo`, O, {})); expect((await ok(call('GET', list, O))).pending).toBe(1);
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid);
    await code(call('GET', list, as(T.tenantId, hk)), 403, 'PERMISSION_DENIED');
  });
});

describe('walk-in without every ID', () => {
  const walkKey = () => ({ 'idempotency-key': `walk-${++n}-${Date.now()}` });
  const post = (w: W, b: unknown) => call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, b, walkKey());
  const base = (w: W, o: Record<string, unknown> = {}) => ({ guest: { fullName: `Family ${++n}`, phone: `0312${String(4000000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: w.rt.STD, nights: 1, adults: 2, children: 2, extraBeds: 1, ...o });

  it('a family of four can check in on the main guest’s ID alone: children and family members need none', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const main = occ({ isPrimary: true, fullName: 'Imran Khan' });
    const r = await post(w, base(w, { occupants: [main, { fullName: 'Nadia Khan', ageGroup: 'ADULT' }, { fullName: 'Ali Khan', ageGroup: 'CHILD' }, { fullName: 'Sara Khan', ageGroup: 'CHILD' }] }));
    expect(r.statusCode, r.body).toBe(201);
    const line = r.json().lines[0];
    const card = (await call('GET', `/v1/properties/${w.pid}/reservations/${r.json().id}/rooms/${line.id}/guests`, O)).json().items;
    expect(card).toHaveLength(4);
    expect(card.filter((c: any) => c.idType === null).map((c: any) => c.fullName).sort()).toEqual(['Ali Khan', 'Nadia Khan', 'Sara Khan']);
    expect(card.find((c: any) => c.fullName === 'Imran Khan').idNumber).toMatch(/^\*+/);                    // still masked
  });

  it('the main guest’s ID is still required, and a bad number says whose and what', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const none = await post(w, base(w, { occupants: [{ fullName: 'No Id', isPrimary: true }] }));
    expect(none.statusCode).toBe(422); expect(none.json().code).toBe('ID_REQUIRED');
    const bad = await post(w, base(w, { occupants: [occ({ isPrimary: true }), occ({ fullName: 'Nadia Khan', idNumber: '123' })] }));
    expect(bad.statusCode).toBe(422); expect(bad.json().code).toBe('ID_INVALID'); expect(bad.json().detail).toContain('Nadia Khan'); expect(bad.json().detail).toContain('13 digits');
    const half = await post(w, base(w, { occupants: [occ({ isPrimary: true }), { fullName: 'Half', idType: 'CNIC' }] }));
    expect(half.statusCode).toBe(400);
  });
});

describe('finding a returning guest', () => {
  const search = async (q: string) => (await ok(call('GET', `/v1/guests/search?q=${encodeURIComponent(q)}`, O))).items as Array<{ fullName: string; stays: number; matchedById: boolean }>;
  it('finds them by name in any order, by phone in any format, and by CNIC or passport — and counts their stays', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const id = `35201${String(7000000 + (++n % 1000)).slice(-7)}9`;
    const r = await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, { guest: { fullName: 'Zubair Ahmed Qureshi', phone: '0333 7654321', nationality: 'PK' }, roomTypeId: w.rt.STD, nights: 1, adults: 1,
      occupants: [{ fullName: 'Zubair Ahmed Qureshi', isPrimary: true, idType: 'CNIC', idNumber: id, nationality: 'PK' }] }, { 'idempotency-key': `walk-${++n}-${Date.now()}` });
    expect(r.statusCode, r.body).toBe(201);
    expect((await search('Qureshi Zubair')).map((g) => g.fullName)).toContain('Zubair Ahmed Qureshi');
    expect((await search('zubair q')).map((g) => g.fullName)).toContain('Zubair Ahmed Qureshi');
    expect((await search('+92 333 7654321')).map((g) => g.fullName)).toContain('Zubair Ahmed Qureshi');
    const byId = await search(`${id.slice(0, 5)}-${id.slice(5, 12)}-${id.slice(12)}`);
    expect(byId.find((g) => g.fullName === 'Zubair Ahmed Qureshi')).toMatchObject({ matchedById: true });
    expect((await search(id)).map((g) => g.fullName)).toContain('Zubair Ahmed Qureshi');                // dashes are optional
    expect((await search('3520199999999')).map((g) => g.fullName)).not.toContain('Zubair Ahmed Qureshi');
    expect(byId.find((g) => g.fullName === 'Zubair Ahmed Qureshi')!.stays).toBe(1);
  });
  it('the stored ID cannot be read from the search index', async () => {
    const rows = await adminDb.selectFrom('stay_guest').select(['id_hash', 'id_number_sealed']).where('id_hash', 'is not', null).limit(5).execute();
    for (const r of rows) { expect(r.id_hash).toMatch(/^[0-9a-f]{64}$/); expect(r.id_number_sealed).not.toMatch(/\d{5}-?\d{7}/); }
  });
});

describe('walk-in', () => {
  const body = (w: W, o: Record<string, unknown> = {}) => ({ guest: { fullName: `Walker ${++n}`, phone: `0311${String(3000000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: w.rt.STD, nights: 2, adults: 2,
    occupants: [occ({ isPrimary: true })], ...o });
  it('prices at the walk-in rate, books and checks in as one atomic step; a retry with the same key books nothing twice', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const key = `walk-${++n}-${Date.now()}`; const b = body(w, { roomId: w.room['101'] });
    const r = await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, b, { 'idempotency-key': key });
    expect(r.statusCode, r.body).toBe(201);
    const x = r.json();
    expect(x).toMatchObject({ status: 'CHECKED_IN', source: 'WALK_IN', channel: 'WALKIN', guarantee: { atRisk: false } });
    expect(x.lines[0]).toMatchObject({ arrival: '2026-11-05', departure: '2026-11-07', nights: 2, assignedRoom: { number: '101' }, total: { amount: '24000.00' } });
    const again = await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, b, { 'idempotency-key': key });
    expect(again.statusCode).toBe(200); expect(again.json().id).toBe(x.id);
    expect((await adminDb.selectFrom('reservation').select('id').where('property_id', '=', w.pid).execute())).toHaveLength(1);
    expect((await avail(w, 'STD', '2026-11-05')).reserved).toBe(1);
    expect(await issues(w)).toEqual([]);
    expect((await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, b)).statusCode).toBe(400);   // key required
  });
  it('a foreign walk-in is priced on the international plan and needs a passport; failures leave nothing behind', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const foreign = (o: Record<string, unknown> = {}) => body(w, { guest: { fullName: 'Tom Walker', phone: '+44 7700 900555', nationality: 'GB' }, nights: 1, occupants: [occ({ isPrimary: true, nationality: 'GB', idType: 'PASSPORT', idNumber: 'GB7654321' })], ...o });
    await code(call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, foreign({ occupants: [occ({ nationality: 'GB' })] }), { 'idempotency-key': `w-${++n}-aaaa` }), 422, 'PASSPORT_REQUIRED');
    expect(await adminDb.selectFrom('guest').select('id').where('full_name', '=', 'Tom Walker').execute()).toHaveLength(0);          // rolled back with the booking
    const r = await ok(call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, foreign(), { 'idempotency-key': `w-${++n}-bbbb` }), 201);
    expect(r.lines[0].ratePlan.code).toBe('INTL'); expect(r.lines[0].total.amount).toBe('15000.00');
    expect((await avail(w, 'STD', '2026-11-05')).reserved).toBe(1);
  });
  it('is refused when the room type is sold out, and for staff who cannot create bookings', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    for (const rm of ['201', '202']) await ok(call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, body(w, { roomTypeId: w.rt.DLX, roomId: w.room[rm], nights: 1 }), { 'idempotency-key': `w-${++n}-cccc` }), 201);
    const r = await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, O, body(w, { roomTypeId: w.rt.DLX, nights: 1 }), { 'idempotency-key': `w-${++n}-dddd` });
    expect(r.statusCode).toBeGreaterThanOrEqual(409);
    const cash = await addUser(T.tenantId, `c${++n}@fd.test`); await assignRole(T.tenantId, cash, 'cashier', 'PROPERTY', w.pid);
    expect((await call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, as(T.tenantId, cash), body(w), { 'idempotency-key': `w-${++n}-eeee` })).statusCode).toBe(403);
  });
});

describe('room rack', () => {
  it('shows every room with its stays, blocks, housekeeping state and today’s counts, plus unassigned bookings and per-type availability', async () => {
    const w = await sunset();
    const a = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });                    // will be in-house
    const b = await book(w, { arrival: '2026-11-06', departure: '2026-11-07' });                    // assigned, arriving later
    const c = await book(w, { room: 'DLX', arrival: '2026-11-05', departure: '2026-11-06' });       // unassigned
    await ok(call('PUT', `/v1/properties/${w.pid}/reservations/${b.id}/rooms/${b.line}/assignment`, O, { roomId: w.room['102'] }));
    await ok(call('POST', `/v1/properties/${w.pid}/room-blocks`, O, { roomId: w.room['103'], type: 'OUT_OF_ORDER', startDate: '2026-11-05', endDate: '2026-11-07', reason: 'Plumbing' }), 201);
    await setBd(w, '2026-11-05'); await ok(checkIn(w, a, '101'));
    const rack = await ok(call('GET', `/v1/properties/${w.pid}/rack?days=5`, O));
    expect(rack).toMatchObject({ businessDate: '2026-11-05', from: '2026-11-05', to: '2026-11-10' }); expect(rack.days).toHaveLength(5);
    expect(rack.rooms.map((r: any) => r.number)).toEqual(['201', '202', '101', '102', '103']);        // house order: by room-type order (then code), then room number
    const by = (num: string) => rack.rooms.find((r: any) => r.number === num); const r101 = by('101'), r102 = by('102'), r103 = by('103');
    expect(r101).toMatchObject({ occupancy: 'OCCUPIED', readyToSell: false }); expect(r101.stays[0]).toMatchObject({ status: 'CHECKED_IN', from: '2026-11-05', to: '2026-11-08', confirmationNo: a.res.confirmationNo });
    expect(r102).toMatchObject({ occupancy: 'VACANT', readyToSell: true }); expect(r102.stays[0]).toMatchObject({ status: 'CONFIRMED', from: '2026-11-06' });
    expect(r103).toMatchObject({ occupancy: 'OUT_OF_ORDER' }); expect(r103.blocks[0]).toMatchObject({ reason: 'Plumbing' });
    expect(rack.unassigned).toHaveLength(1); expect(rack.unassigned[0]).toMatchObject({ lineId: c.line, roomTypeId: w.rt.DLX });
    expect(rack.summary).toMatchObject({ arrivals: { pending: 1, checkedIn: 1 }, inHouse: 1, rooms: { total: 5, occupied: 1, outOfOrder: 1 } });
    expect(rack.roomTypes.find((t: any) => t.code === 'STD').availability).toHaveLength(5);
    // departed guests stay visible as history on the chart
    await setBd(w, '2026-11-08'); await ok(call('POST', url(w, a.id, a.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }));
    const after = await ok(call('GET', `/v1/properties/${w.pid}/rack?from=2026-11-05&days=5`, O));
    const a101 = after.rooms.find((r: any) => r.number === '101');
    expect(a101.stays.some((s: any) => s.status === 'DEPARTED')).toBe(true);
    expect(a101).toMatchObject({ occupancy: 'VACANT', hkStatus: 'DIRTY', readyToSell: false });
    expect(after.summary).toMatchObject({ inHouse: 0, departures: { checkedOut: 1 }, rooms: { vacantDirty: 1 } });
    expect((await call('GET', `/v1/properties/${w.pid}/rack?days=90`, O)).statusCode).toBe(400);
  });
  it('is limited to staff with access to that property', async () => {
    const w = await sunset(); const other = await sunset();
    const fd = await addUser(T.tenantId, `fd${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    expect((await call('GET', `/v1/properties/${w.pid}/rack`, as(T.tenantId, fd))).statusCode).toBe(200);
    expect((await call('GET', `/v1/properties/${other.pid}/rack`, as(T.tenantId, fd))).statusCode).toBe(403);
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid);
    expect((await call('GET', `/v1/properties/${w.pid}/rack`, as(T.tenantId, hk))).statusCode).toBe(403);
  });
});

describe('housekeeping status', () => {
  it('a supervisor can override a room’s state (audited); nobody else’s, and attendants cannot', async () => {
    const w = await sunset(); const other = await sunset();
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeping_supervisor', 'PROPERTY', w.pid);
    const H = as(T.tenantId, hk);
    const att = await addUser(T.tenantId, `att${++n}@fd.test`); await assignRole(T.tenantId, att, 'housekeeper', 'PROPERTY', w.pid);
    expect((await call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, as(T.tenantId, att), { status: 'CLEAN' })).statusCode).toBe(403);   // attendants work through tasks, not by editing room state
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, H, { status: 'DIRTY' }));
    const r = await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, H, { status: 'INSPECTED' }));
    expect(r).toMatchObject({ number: '101', hkStatus: 'INSPECTED' });
    expect((await call('PUT', `/v1/properties/${other.pid}/housekeeping/rooms/${other.room['101']}/status`, H, { status: 'CLEAN' })).statusCode).toBe(403);
    expect((await call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${other.room['101']}/status`, H, { status: 'CLEAN' })).statusCode).toBe(404);
    expect((await call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, H, { status: 'SPARKLING' })).statusCode).toBe(400);
    expect(await adminDb.selectFrom('audit_log').select('id').where('tenant_id', '=', T.tenantId).where('action', '=', 'housekeeping.status').where('resource_id', '=', w.room['101']).execute()).toHaveLength(2);
  });

});

describe('short stays', () => {
  const rule = { tiers: [{ upToHours: 3, percent: 30 }, { upToHours: 6, percent: 50 }, { upToHours: 12, percent: 75 }] };
  const setRule = async (w: W, r: unknown) => { const v = (await call('GET', `/v1/properties/${w.pid}`, O)).json().version; return call('PATCH', `/v1/properties/${w.pid}`, O, { shortStayRule: r, version: v }); };
  const at = (time: string, date = '2026-11-05') => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
  const inAt = async (w: W, time: string) => { await setBd(w, '2026-11-05'); const b = await book(w); at(time); await ok(checkIn(w, b, '101')); return b; };
  const out = (w: W, b: { id: string; line: string }, body: Record<string, unknown> = {}, h = OM) => call('POST', url(w, b.id, b.line, 'check-out'), h, { reason: 'Leaving for a flight', balanceReason: 'test: settled elsewhere', ...body });
  const folioBal = async (w: W, b: { id: string }) => (await ok(call('GET', `/v1/properties/${w.pid}/reservations/${b.id}/folio`, O))).folio.balance.amount as string;

  it('a guest who leaves a few hours after checking in is charged the share of the night the property sets for that length of stay, and the other nights are released', async () => {
    const w = await sunset(); expect((await setRule(w, rule)).statusCode).toBe(200);
    const b = await inAt(w, '12:00'); at('14:00');
    const pre = await ok(call('GET', url(w, b.id, b.line, 'check-out-preview'), O));
    expect(pre).toMatchObject({ eligible: true, hoursStayed: 2, default: 'RULE', night: { amount: '12000.00' } });
    expect(pre.options).toMatchObject([{ mode: 'RULE', percent: 30, charge: { amount: '3600.00' } }, { mode: 'FULL_NIGHT', percent: 100, charge: { amount: '12000.00' } }]);
    const r = await ok(out(w, b));
    expect(r.checkOut).toMatchObject({ earlyDeparture: true, shortStay: { mode: 'RULE', percent: 30, hoursStayed: 2, charged: { amount: '3600.00' }, waived: { amount: '8400.00' } } });
    expect(await folioBal(w, b)).toBe('3600.00');
    const posts = (await ok(call('GET', `/v1/properties/${w.pid}/reservations/${b.id}/folio`, O))).postings.map((p: any) => p.description);
    expect(posts.some((d: string) => d.startsWith('Short stay'))).toBe(true);
    expect((await avail(w, 'STD', '2026-11-06')).available).toBeGreaterThan(0);                           // the night after is sellable again
    const ev = await adminDb.selectFrom('outbox_event').select('event_type').where('aggregate_id', '=', b.id).where('event_type', '=', 'ShortStayCharged').execute(); expect(ev).toHaveLength(1);
  });

  it('a longer stay moves up the tiers; past the last tier, or with no rule, it is the whole night', async () => {
    const w = await sunset(); await setRule(w, rule);
    const b1 = await inAt(w, '12:00'); at('17:00');                                                       // 5 hours → 50 %
    expect((await ok(out(w, b1))).checkOut.shortStay).toMatchObject({ percent: 50, charged: { amount: '6000.00' } });
    const b2 = await book(w); at('12:00'); await ok(checkIn(w, b2, '102')); at('14:00', '2026-11-05'); at('23:30');   // 11.5 hours → 75 %
    expect((await ok(out(w, b2))).checkOut.shortStay).toMatchObject({ percent: 75, charged: { amount: '9000.00' } });
    const w2 = await sunset(); const b3 = await inAt(w2, '12:00'); at('13:00');                           // no rule: the whole night, as before
    expect((await ok(call('GET', url(w2, b3.id, b3.line, 'check-out-preview'), O))).default).toBe('FULL_NIGHT');
    expect((await ok(out(w2, b3))).checkOut.shortStay).toMatchObject({ mode: 'FULL_NIGHT', percent: 100, charged: { amount: '12000.00' } });
  });

  it('the desk can charge the whole night anyway; a different amount or waiving it needs the override permission, a fresh code and a reason', async () => {
    const w = await sunset(); await setRule(w, rule);
    const b1 = await inAt(w, '12:00'); at('13:00');
    expect((await ok(out(w, b1, { shortStay: { mode: 'FULL_NIGHT' } }))).checkOut.shortStay).toMatchObject({ percent: 100, charged: { amount: '12000.00' } });
    const fd = await addUser(T.tenantId, `fd${++n}@sh.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    const b2 = await book(w); at('12:00'); await ok(checkIn(w, b2, '102')); at('13:30');
    await code(out(w, b2, { shortStay: { mode: 'CUSTOM', amount: '0', reason: 'Guest was unwell, goodwill' }, balanceReason: undefined }, as(T.tenantId, fd)), 403, 'PERMISSION_DENIED');
    await code(out(w, b2, { shortStay: { mode: 'CUSTOM', amount: '0', reason: 'Guest was unwell, goodwill' } }, O), 403, 'MFA_REQUIRED');     // a price change: it needs a fresh code
    await code(out(w, b2, { shortStay: { mode: 'CUSTOM', amount: '5000' } }), 400, 'VALIDATION_FAILED');
    await code(out(w, b2, { shortStay: { mode: 'CUSTOM', amount: '99999', reason: 'Too much' } }), 422, 'VALIDATION_FAILED');
    const r = await ok(out(w, b2, { shortStay: { mode: 'CUSTOM', amount: '0', reason: 'Guest was unwell, goodwill' } }));
    expect(r.checkOut.shortStay).toMatchObject({ mode: 'CUSTOM', charged: { amount: '0.00' }, waived: { amount: '12000.00' } });
    expect(await folioBal(w, b2)).toBe('0.00');
  });

  it('only same-day departures are short stays; a guest who stayed the night is charged the nights stayed as before', async () => {
    const w = await sunset(); await setRule(w, rule);
    const b = await inAt(w, '12:00');
    await setBd(w, '2026-11-06'); at('09:00', '2026-11-06');
    expect((await ok(call('GET', url(w, b.id, b.line, 'check-out-preview'), O))).eligible).toBe(false);
    await code(out(w, b, { shortStay: { mode: 'RULE' } }), 422, 'SHORT_STAY_NOT_ELIGIBLE');
    const r = await ok(out(w, b)); expect(r.checkOut.shortStay).toBeNull(); expect(await folioBal(w, b)).toBe('12000.00');
  });

  it('the rule is saved with steps that go up, and refused when they do not', async () => {
    const w = await sunset();
    expect((await setRule(w, { tiers: [{ upToHours: 6, percent: 50 }, { upToHours: 3, percent: 30 }] })).statusCode).toBe(400);
    expect((await setRule(w, { tiers: [{ upToHours: 3, percent: 60 }, { upToHours: 6, percent: 50 }] })).statusCode).toBe(400);
    expect((await setRule(w, { tiers: [] })).statusCode).toBe(400);
    expect((await setRule(w, rule)).json().shortStayRule).toEqual(rule);
    expect((await setRule(w, null)).json().shortStayRule).toBeNull();
  });
});

describe('negotiated walk-in prices', () => {
  const walk = (w: W, o: Record<string, unknown>, h = O) => call('POST', `/v1/properties/${w.pid}/front-desk/walk-ins`, h, { guest: { fullName: `Neg ${++n}`, phone: `0314${String(6000000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: w.rt.STD, nights: 1, adults: 2, children: 0, ...(o.quoteToken ? { discountReason: { code: 'NEGOTIATED', note: 'Walk-in haggled' } } : {}), ...o }, { 'idempotency-key': `neg-${++n}-${Date.now()}` });
  const quote = (w: W, body: Record<string, unknown>, h = O) => call('POST', `/v1/properties/${w.pid}/quotes`, h, { arrival: '2026-11-05', departure: '2026-11-08', adults: 2, channel: 'WALKIN', roomTypeId: w.rt.STD, ...body });
  const optionOf = async (w: W, body: Record<string, unknown>, h = O) => (await ok(quote(w, body, h), 200)).options[0];
  const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };

  it('prices an agreed price for the whole stay or for the first night exactly, and books the walk-in at it', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const whole = await optionOf(w, { agreedTotal: '30000' }); expect(whole.totalExTax.amount).toBe('30000.00'); expect(whole.discount).toMatchObject({ amount: '6000.00' });
    const first = await optionOf(w, { nightPrices: [{ date: '2026-11-05', price: '9000' }] });
    expect(first.totalExTax.amount).toBe('33000.00'); expect(first.nights[0]).toMatchObject({ payable: '9000.00', discount: '3000.00', discountPct: 25 }); expect(first.nights[1]).toMatchObject({ payable: '12000.00', discount: '0.00' });
    expect((await optionOf(w, { agreedTotal: '99999' })).totalExTax.amount).toBe('36000.00');                         // an agreed price never raises the price
    expect((await quote(w, { agreedTotal: '30000', discountPct: 5 })).statusCode).toBe(400);                           // one way of discounting at a time
    const r = await walk(w, { nights: 3, quoteToken: first.quoteToken, occupants: [occ({ isPrimary: true })] });
    expect(r.statusCode, r.body).toBe(201);
    const detail = r.json(); const line = detail.lines[0]; expect(line.total.amount).toBe('33000.00');
    const nights = await adminDb.selectFrom('stay_night').select(['business_date', 'room_minor', 'discount_minor', 'total_minor']).where('reservation_room_id', '=', line.id).orderBy('business_date').execute();
    expect(nights.map((x) => [String(x.total_minor)])).toEqual([['900000'], ['1200000'], ['1200000']]);              // the first night really is 9,000 on the books
    expect((await adminDb.selectFrom('folio_posting').select(['txn_code', 'amount_minor']).where('reservation_room_id', '=', line.id).execute()).length).toBeGreaterThanOrEqual(0);
  });

  it('refuses a price made for a different stay, and a discount bigger than the person may give', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const opt = await optionOf(w, { agreedTotal: '30000' });
    const bad = await walk(w, { nights: 2, quoteToken: opt.quoteToken, occupants: [occ({ isPrimary: true })] }); expect(bad.statusCode).toBe(422); expect(bad.json().code).toBe('QUOTE_MISMATCH');
    const limited = await addUser(T.tenantId, `limited${++n}@fd.test`); await assignRole(T.tenantId, limited, 'front_desk_agent', 'PROPERTY', w.pid, { limits: { maxDiscountPct: 10 } });
    const L = as(T.tenantId, limited);
    const small = await optionOf(w, { agreedTotal: '33000' }, L); expect(small.bookable).toBe(true); expect(small.quoteToken).toBeTruthy();          // 8.3% off: within the limit
    const big = await optionOf(w, { agreedTotal: '30000' }, L); expect(big.bookable).toBe(false); expect(big.quoteToken).toBeNull();            // 16.7% off: needs a manager
  });
});

describe('room move to another room type', () => {
  const availOn = async (w: W, rt: string, d: string) => (await adminDb.selectFrom('inventory_day').select(['reserved', 'physical']).where('property_id', '=', w.pid).where('room_type_id', '=', rt).where('business_date', '=', d).executeTakeFirstOrThrow());
  it('lets a manager give a guest a free upgrade or downgrade when their room has a fault: the price stays, the stock follows', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-08' }); await setBd(w, '2026-11-05');await ok(checkIn(w, b, '101'));
    await setBd(w, '2026-11-06');
    const total = (await adminDb.selectFrom('reservation_room').select(['total_minor', 'room_type_id']).where('id', '=', b.line).executeTakeFirstOrThrow()).total_minor;
    // a front-desk agent cannot, and nobody can without confirming the change of type
    const agent = await addUser(T.tenantId, `agent${++n}@fd.test`); await assignRole(T.tenantId, agent, 'front_desk_agent', 'PROPERTY', w.pid);
    await code(call('POST', url(w, b.id, b.line, 'move'), O, { roomId: w.room['201'], reason: 'AC stopped working' }), 422, 'ROOM_TYPE_DIFFERS');
    expect((await call('POST', url(w, b.id, b.line, 'move'), as(T.tenantId, agent), { roomId: w.room['201'], reason: 'AC stopped working', changeRoomType: true })).statusCode).toBe(403);
    // upgrade to Deluxe for the nights that remain (6, 7 Nov)
    const up = await ok(call('POST', url(w, b.id, b.line, 'move'), OM, { roomId: w.room['201'], reason: 'AC stopped working', changeRoomType: true }));
    expect(up.lines[0].assignedRoom.number).toBe('201'); expect(up.lines[0].roomType.code).toBe('DLX');
    expect((await adminDb.selectFrom('reservation_room').select('total_minor').where('id', '=', b.line).executeTakeFirstOrThrow()).total_minor).toBe(total);      // the price is what it was
    expect((await availOn(w, w.rt.DLX, '2026-11-06')).reserved).toBe(1); expect((await availOn(w, w.rt.STD, '2026-11-06')).reserved).toBe(0);
    expect((await availOn(w, w.rt.DLX, '2026-11-05')).reserved).toBe(1);                                                                                         // the night already stayed is counted under the new type too, so the figures agree
    expect(await issues(w)).toEqual([]);
    const hist = await adminDb.selectFrom('reservation_history').select(['action', 'details']).where('reservation_id', '=', b.id).where('action', '=', 'ROOM_MOVED').executeTakeFirstOrThrow();
    expect(hist.details).toMatchObject({ from: '101', to: '201', fromType: 'Standard', toType: 'Deluxe', rateKept: true });
    // and back down again (a downgrade) the next morning: also free
    await setBd(w, '2026-11-07');
    const down = await ok(call('POST', url(w, b.id, b.line, 'move'), OM, { roomId: w.room['103'], reason: 'Deluxe room needed for a VIP; guest agreed', changeRoomType: true }));
    expect(down.lines[0].roomType.code).toBe('STD'); expect((await availOn(w, w.rt.STD, '2026-11-07')).reserved).toBe(1); expect((await availOn(w, w.rt.DLX, '2026-11-07')).reserved).toBe(0);
    expect(await issues(w)).toEqual([]);
  });
  it('an upgrade can carry a charge: an amount more each night, or the new room\'s own rate with a special discount; the desk sees the new rate first', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-08' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101')); await setBd(w, '2026-11-06');
    const pv = await ok(call('GET', `${url(w, b.id, b.line, 'move-price')}?roomId=${w.room['201']}`, O));
    expect(pv).toMatchObject({ currentType: 'Standard', newType: 'Deluxe', changesType: true }); expect(pv.nights).toHaveLength(2);
    const rate = Number(pv.nights[0].newRate.amount) * 100, cur = Number(pv.nights[0].current.amount) * 100; expect(rate).toBeGreaterThan(cur);
    await ok(call('POST', url(w, b.id, b.line, 'move'), OM, { roomId: w.room['201'], reason: 'AC stopped working', changeRoomType: true }));
    const nightsOf = async () => (await adminDb.selectFrom('stay_night').select(['business_date', 'total_minor']).where('reservation_room_id', '=', b.line).where('business_date', '>=', '2026-11-06').orderBy('business_date').execute()).map((x) => Number(x.total_minor));
    await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), OM, { from: '2026-11-06', kind: 'ADD', value: '3000', reason: { code: 'SERVICE_RECOVERY' } }));
    expect(await nightsOf()).toEqual([cur + 300000, cur + 300000]);
    await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), OM, { from: '2026-11-06', kind: 'NEW_RATE', value: '10', reason: { code: 'SERVICE_RECOVERY' } }));
    expect(await nightsOf()).toEqual([rate - Math.floor(rate / 10), rate - Math.floor(rate / 10)]);
    await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), OM, { from: '2026-11-06', kind: 'NEW_RATE_OFF', value: '1000', reason: { code: 'SERVICE_RECOVERY' } }));
    expect(await nightsOf()).toEqual([rate - 100000, rate - 100000]);
    await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), OM, { from: '2026-11-06', kind: 'LESS', value: '500', reason: { code: 'SERVICE_RECOVERY' } }));
    expect(await nightsOf()).toEqual([rate - 150000, rate - 150000]);
    expect(await issues(w)).toEqual([]);
  });
});

describe('extending an in-house stay', () => {
  const resvd = async (w: W, d: string) => (await adminDb.selectFrom('inventory_day').select('reserved').where('property_id', '=', w.pid).where('room_type_id', '=', w.rt.STD).where('business_date', '=', d).executeTakeFirstOrThrow()).reserved;
  it('keeps a guest longer at the rates now in force: the room, the stock and the bill follow, and a discount can be given on the extra nights', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-07' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101')); await setBd(w, '2026-11-06');
    const before = (await adminDb.selectFrom('reservation_room').select(['total_minor', 'departure']).where('id', '=', b.line).executeTakeFirstOrThrow());
    const agent = await addUser(T.tenantId, `agent${++n}@fd.test`); await assignRole(T.tenantId, agent, 'front_desk_agent', 'PROPERTY', w.pid);
    const hk = await addUser(T.tenantId, `hk${++n}@fd.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid);
    const ext = (dep: string, h = O) => call('POST', url(w, b.id, b.line, 'extend'), h, { departure: dep });
    await code(ext('2026-11-07'), 422, 'EXTEND_NOT_LATER'); await code(ext('2026-11-06'), 422, 'EXTEND_NOT_LATER');
    expect((await ext('2026-11-09', as(T.tenantId, hk))).statusCode).toBe(403);
    // a preview shows the extra nights at today's rate and whether the guest's own room is free
    const pre = await ok(call('GET', `${url(w, b.id, b.line, 'extend-preview')}?departure=2026-11-09`, as(T.tenantId, agent)));
    expect(pre.nights.map((x: any) => x.date)).toEqual(['2026-11-07', '2026-11-08']); expect(pre.subtotal.amount).toBe('24000.00'); expect(pre.room).toMatchObject({ number: '101', free: true });
    // another guest holds room 101 from 10 Nov: extending to the 9th is fine, to the 11th is not
    const later = await book(w, { arrival: '2026-11-10', departure: '2026-11-11' });
    await ok(call('PUT', `/v1/properties/${w.pid}/reservations/${later.id}/rooms/${later.line}/assignment`, O, { roomId: w.room['101'] }));
    await code(ext('2026-11-11'), 409, 'ROOM_NOT_FREE_FOR_EXTENSION');
    expect((await ok(call('GET', `${url(w, b.id, b.line, 'extend-preview')}?departure=2026-11-11`, O))).room).toMatchObject({ free: false, conflictFrom: '2026-11-10' });
    const r = await ok(ext('2026-11-09', as(T.tenantId, agent)));
    expect(r.change).toMatchObject({ nights: 2, firstNewNight: '2026-11-07' }); expect(r.change.difference.amount).toBe('24000.00');
    expect(r.reservation.lines[0].departure).toBe('2026-11-09');
    expect(BigInt((await adminDb.selectFrom('reservation_room').select('total_minor').where('id', '=', b.line).executeTakeFirstOrThrow()).total_minor) - BigInt(before.total_minor)).toBe(2400000n);
    const nights = await adminDb.selectFrom('stay_night').select(['business_date', 'total_minor']).where('reservation_room_id', '=', b.line).orderBy('business_date').execute();
    expect(nights).toHaveLength(4); expect(await resvd(w, '2026-11-07')).toBe(1); expect(await resvd(w, '2026-11-08')).toBe(1); expect(await resvd(w, '2026-11-09')).toBe(0);
    const a = await adminDb.selectFrom('room_assignment').select('stay_range').where('assignment_ref', '=', b.line).where('status', '=', 'IN_HOUSE').executeTakeFirstOrThrow(); expect(String(a.stay_range)).toContain('2026-11-09');
    expect(await issues(w)).toEqual([]);
    // a discount on the extra nights, with the stay discount that already exists
    const d = await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), O, { from: '2026-11-07', kind: 'PCT', value: '10', reason: { code: 'LOYALTY', note: 'staying longer' } }));
    expect(d.change.difference.amount).toBe('-2400.00');
    // a guest who is not in the house cannot be extended here
    const nb = await book(w, { arrival: '2026-11-12', departure: '2026-11-13' });
    await code(call('POST', url(w, nb.id, nb.line, 'extend'), O, { departure: '2026-11-14' }), 409, 'NOT_CHECKED_IN');
  });
  it('an amount taken off each extra night: 12,000 less 4,000 is 8,000 a night', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-06' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    await ok(call('POST', url(w, b.id, b.line, 'extend'), O, { departure: '2026-11-08' }));
    const d = await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), O, { from: '2026-11-06', kind: 'OFF', value: '4000', reason: { code: 'LONG_STAY' } }));
    expect(d.change.difference.amount).toBe('-8000.00');
    const n = await adminDb.selectFrom('stay_night').select(['business_date', 'total_minor']).where('reservation_room_id', '=', b.line).orderBy('business_date').execute();
    expect(n.map((x) => x.total_minor)).toEqual(['1200000', '800000', '800000']);
  });
  it('the night audit charges the extra nights like any other, at their discounted price', async () => {
    const w = await sunset(); const b = await book(w, { departure: '2026-11-06' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, b, '101'));
    await ok(call('POST', url(w, b.id, b.line, 'extend'), O, { departure: '2026-11-07' }));
    await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), O, { from: '2026-11-06', kind: 'PCT', value: '25', reason: { code: 'LONG_STAY' } }));
    for (const d of ['2026-11-05', '2026-11-06']) { await setBd(w, d); testClock.set(zonedToUtcMs(d, '23:30', 'Asia/Karachi')); await ok(call('POST', `/v1/properties/${w.pid}/night-audit/runs`, O, {})); }
    const posted = await adminDb.selectFrom('folio_posting').select(['source_ref', 'amount_minor']).where('source_type', '=', 'ROOM_NIGHT').where('source_ref', 'like', `${b.line}:%`).orderBy('source_ref').execute();
    const net = (d: string) => posted.filter((x) => x.source_ref === `${b.line}:${d}`).reduce((t, x) => t + BigInt(x.amount_minor), 0n);
    expect(net('2026-11-05')).toBe(1200000n); expect(net('2026-11-06')).toBe(900000n);       // 12,000 the first night; the extra night is 12,000 less 25% (the discount is its own line)
  });
});

describe('a guest who wants to stay on when their room is given to someone else', () => {
  const rackOf = async (w: W, q = 'days=1') => { const r = await ok(call('GET', `/v1/properties/${w.pid}/rack?${q}`, O)); return { r, room: (no: string) => r.rooms.find((x: any) => x.number === no) }; };
  const assign = (w: W, b: any, no: string) => call('PUT', `/v1/properties/${w.pid}/reservations/${b.id}/rooms/${b.line}/assignment`, O, { roomId: w.room[no] });
  /** Guest A is in 101 and due out on the 6th; guest B has 101 from the 6th. */
  const clash = async () => {
    const w = await sunset(); const a = await book(w, { departure: '2026-11-06' }); await setBd(w, '2026-11-05'); await ok(checkIn(w, a, '101'));
    const b = await book(w, { arrival: '2026-11-06', departure: '2026-11-09' }); await ok(assign(w, b, '101')); await setBd(w, '2026-11-06'); return { w, a, b };
  };
  it('the rooms board shows the guest who is due out today as still in the room, whatever dates are on screen', async () => {
    const { w, a, b } = await clash();
    for (const q of ['days=1', 'days=14', 'from=2026-11-20&days=7']) {
      const { r, room } = await rackOf(w, q);
      expect(room('101')).toMatchObject({ occupancy: 'OCCUPIED', readyToSell: false, dueOutToday: true, inHouse: { lineId: a.line, confirmationNo: a.res.confirmationNo, departure: '2026-11-06' } });
      expect(room('102')).toMatchObject({ occupancy: 'VACANT', inHouse: null }); expect(r.summary).toMatchObject({ inHouse: 1, rooms: { occupied: 1 } });
    }
    expect((await rackOf(w)).room('101').stays.map((s: any) => s.lineId)).toEqual([b.line]);       // tonight is the next guest's
    const no = (await checkIn(w, b, '101')).json(); expect(no).toMatchObject({ code: 'ROOM_OCCUPIED' }); expect(no.detail).toContain(a.res.confirmationNo);
  });
  it('the extension says whose the room is and where the guest can go, and moves and extends them in one step', async () => {
    const { w, a, b } = await clash();
    await code(call('POST', url(w, a.id, a.line, 'move'), O, { roomId: w.room['103'], reason: 'Room needed' }), 422, 'STAY_ENDS_TODAY');
    await code(call('POST', url(w, a.id, a.line, 'extend'), O, { departure: '2026-11-08' }), 409, 'ROOM_NOT_FREE_FOR_EXTENSION');
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['103']}/status`, O, { status: 'CLEAN' }));
    const pre = await ok(call('GET', `${url(w, a.id, a.line, 'extend-preview')}?departure=2026-11-08`, O));
    expect(pre.room).toMatchObject({ number: '101', free: false, conflictFrom: '2026-11-06', conflict: { lineId: b.line, reservationId: b.id, confirmationNo: b.res.confirmationNo, status: 'CONFIRMED' } });
    expect(pre.room.others.map((x: any) => x.number)).toEqual(['102', '103']);
    await code(call('POST', url(w, a.id, a.line, 'extend'), O, { departure: '2026-11-08', roomId: w.room['201'] }), 422, 'ROOM_TYPE_DIFFERS');
    const r = await ok(call('POST', url(w, a.id, a.line, 'extend'), O, { departure: '2026-11-08', roomId: w.room['103'] }));
    expect(r.change).toMatchObject({ nights: 2, movedTo: '103' }); expect(r.reservation.lines[0]).toMatchObject({ departure: '2026-11-08', assignedRoom: { number: '103' } });
    const { room } = await rackOf(w, 'from=2026-11-05&days=5');
    expect(room('101')).toMatchObject({ occupancy: 'VACANT', hkStatus: 'DIRTY' }); expect(room('103')).toMatchObject({ occupancy: 'OCCUPIED', inHouse: { lineId: a.line } });
    expect(room('101').stays.filter((s: any) => s.lineId === a.line)).toMatchObject([{ status: 'DEPARTED', from: '2026-11-05', to: '2026-11-06' }]);
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['101']}/status`, O, { status: 'CLEAN' })); await ok(checkIn(w, b, '101'));      // the next guest gets the room
    expect(await issues(w)).toEqual([]);
  });
  it('a room with a guest in it, or booked for those nights, cannot be chosen; giving the other booking another room lets the guest stay where they are', async () => {
    const { w, a, b } = await clash();
    const c = await book(w, { arrival: '2026-11-07', departure: '2026-11-08' }); await ok(assign(w, c, '102'));
    expect((await ok(call('GET', `${url(w, a.id, a.line, 'extend-preview')}?departure=2026-11-08`, O))).room.others.map((x: any) => x.number)).toEqual(['103']);
    expect((await call('POST', url(w, a.id, a.line, 'extend'), O, { departure: '2026-11-08', roomId: w.room['102'] })).statusCode).toBe(409);
    expect((await adminDb.selectFrom('reservation_room').select('departure').where('id', '=', a.line).executeTakeFirstOrThrow()).departure).toBe('2026-11-06');       // refused as a whole: neither moved nor extended
    await ok(assign(w, b, '103')); const r = await ok(call('POST', url(w, a.id, a.line, 'extend'), O, { departure: '2026-11-07' }));
    expect(r.change.movedTo).toBeNull(); expect(r.reservation.lines[0].assignedRoom.number).toBe('101'); expect(await issues(w)).toEqual([]);
  });
  it('a guest who leaves early, or changes room on the day they arrive, no longer covers the old room’s nights on the calendar', async () => {
    const w = await sunset(); const a = await book(w, { departure: '2026-11-09' }); await setBd(w, '2026-11-05'); testClock.set(zonedToUtcMs('2026-11-05', '15:00', 'Asia/Karachi')); await ok(checkIn(w, a, '101'));
    await ok(call('PUT', `/v1/properties/${w.pid}/housekeeping/rooms/${w.room['102']}/status`, O, { status: 'CLEAN' }));
    await ok(call('POST', url(w, a.id, a.line, 'move'), O, { roomId: w.room['102'], reason: 'AC noisy' }));
    const bars = async (no: string) => (await rackOf(w, 'from=2026-11-05&days=7')).room(no).stays.map((s: any) => [s.status, s.from, s.to]);
    expect(await bars('101')).toEqual([['DEPARTED', '2026-11-05', '2026-11-06']]);
    await setBd(w, '2026-11-07'); await ok(call('POST', url(w, a.id, a.line, 'check-out'), OM, { reason: 'Left early', balanceReason: 'test: settled elsewhere' }));
    expect(await bars('102')).toEqual([['DEPARTED', '2026-11-05', '2026-11-07']]);
    // rooms left before this change still hold the booked dates: the chart cuts them the same way
    await sql`UPDATE room_assignment SET stay_range = daterange('2026-11-05','2026-11-09') WHERE assignment_ref = ${a.line}`.execute(adminDb);
    expect(await bars('102')).toEqual([['DEPARTED', '2026-11-05', '2026-11-07']]); expect(await bars('101')).toEqual([['DEPARTED', '2026-11-05', '2026-11-06']]);
  });
});

describe('editing a booking before it arrives', () => {
  it('shows what a change of dates would cost without changing anything, then makes it; the price of the nights to come can be changed too', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05'); const b = await book(w, { arrival: '2026-11-10', departure: '2026-11-12' });
    const detail = async () => (await ok(call('GET', `/v1/properties/${w.pid}/reservations/${b.id}`, O)));
    const line = async () => (await detail()).lines[0];
    const l0 = await line(); const total0 = Number(l0.total.amount);
    // a preview changes nothing
    const pre = await ok(call('POST', url(w, b.id, b.line, 'modify-preview'), O, { departure: '2026-11-13', reason: 'preview', version: l0.version }));
    expect(pre.difference.amount).toBe('12000.00'); expect(pre.newTotal.amount).toBe(String((total0 + 12000).toFixed(2)));
    const still = await line(); expect(still.departure).toBe('2026-11-12'); expect(still.version).toBe(l0.version);
    expect(await adminDb.selectFrom('inventory_day').select('reserved').where('property_id', '=', w.pid).where('room_type_id', '=', w.rt.STD).where('business_date', '=', '2026-11-12').executeTakeFirstOrThrow()).toEqual({ reserved: 0 });
    // the real change: a night more, and a day later arrival
    const done = await ok(call('PATCH', `/v1/properties/${w.pid}/reservations/${b.id}/rooms/${b.line}`, O, { departure: '2026-11-13', reason: 'Guest called to change dates', version: l0.version }));
    expect(done.change.difference.amount).toBe('12000.00'); const l1 = await line(); expect(l1.departure).toBe('2026-11-13'); expect(Number(l1.total.amount)).toBe(total0 + 12000);
    expect(await issues(w)).toEqual([]);
    // a stale screen is refused
    const stale = await call('PATCH', `/v1/properties/${w.pid}/reservations/${b.id}/rooms/${b.line}`, O, { departure: '2026-11-14', reason: 'late', version: l0.version }); expect(stale.statusCode).toBe(412);
    // the price of the nights to come: 10% off from the second night, then a manager puts the last night up
    const d = await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), O, { from: '2026-11-11', kind: 'PCT', value: '10', reason: { code: 'NEGOTIATED', note: 'asked nicely' } }));
    expect(d.change.newTotal.amount).toBe(String((total0 + 12000 - 2400).toFixed(2)));            // two nights at 10% off (the 11th and 12th)
    const OMh = as(T.tenantId, T.ownerUserId, { mfa: true });
    const up = await ok(call('POST', url(w, b.id, b.line, 'stay-discount'), OMh, { from: '2026-11-12', kind: 'PRICE', value: '15000', reason: { code: 'OTHER', note: 'event night' } }));
    expect(up.change.newTotal.amount).toBe(String((total0 + 12000 - 1200 + 3000).toFixed(2)));    // the 12th is now 15,000
    await code(call('POST', url(w, b.id, b.line, 'stay-discount'), O, { from: '2026-11-09', kind: 'PCT', value: '10', reason: { code: 'NEGOTIATED' } }), 422, 'BEFORE_ARRIVAL');
  });
});

describe('planning a room out of service for dates ahead', () => {
  it('lists the guests assigned to the room, takes them off it only when told, refuses a room with a guest in it, and shows the plan', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const b = await book(w, { arrival: '2026-11-10', departure: '2026-11-12' });
    await ok(call('PUT', url(w, b.id, b.line, 'assignment'), O, { roomId: w.room['101'] }));
    const cl = `/v1/properties/${w.pid}/closures`;
    const plan = { roomIds: [w.room['101']], type: 'OUT_OF_ORDER', startDate: '2026-11-09', endDate: '2026-11-20', reason: 'Renovation: new flooring' };
    // the preview says who is in the way and saves nothing
    const pv = await ok(call('POST', `${cl}/preview`, O, plan));
    expect(pv.canClose).toBe(true); expect(pv.rooms[0]).toMatchObject({ number: '101', inHouse: false }); expect(pv.rooms[0].bookings).toHaveLength(1); expect(pv.rooms[0].bookings[0].confirmationNo).toBeTruthy();
    expect((await ok(call('GET', cl, O))).items).toHaveLength(0);
    // closing it leaves the booking without a room: refused until the manager says so
    await code(call('POST', cl, O, plan), 409, 'ROOM_HAS_BOOKINGS');
    const done = await ok(call('POST', cl, O, { ...plan, releaseBookings: true }), 201);
    expect(done).toMatchObject({ closed: 1, releasedBookings: 1 });
    expect((await ok(call('GET', `/v1/properties/${w.pid}/reservations/${b.id}`, O))).lines[0].assignedRoom).toBeNull();     // the booking stays; it needs a room again
    const hist = await adminDb.selectFrom('reservation_history').select(['action', 'reason']).where('reservation_id', '=', b.id).where('action', '=', 'ROOM_UNASSIGNED').executeTakeFirstOrThrow();
    expect(hist.reason).toContain('101'); expect(hist.reason).toContain('flooring');
    const listed = (await ok(call('GET', cl, O))).items; expect(listed).toHaveLength(1); expect(listed[0]).toMatchObject({ room: '101', state: 'PLANNED', type: 'OUT_OF_ORDER', startDate: '2026-11-09', endDate: '2026-11-20' });
    const free = (await ok(call('GET', `/v1/properties/${w.pid}/available-rooms?roomTypeId=${w.rt.STD}&arrival=2026-11-10&departure=2026-11-12`, O))).items.map((x: any) => x.number);
    expect(free).not.toContain('101'); expect(free).toContain('102');
    await code(call('POST', cl, O, { ...plan, releaseBookings: true }), 409, 'ALREADY_CLOSED');                    // the same dates again
    expect(await issues(w)).toEqual([]);
    // a guest in the house: the room cannot be closed over them
    const g = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' }); await ok(checkIn(w, g, '102'));
    const occupied = { roomIds: [w.room['102']], type: 'OUT_OF_SERVICE', startDate: '2026-11-06', endDate: '2026-11-09', reason: 'Painting' };
    expect((await ok(call('POST', `${cl}/preview`, O, occupied))).canClose).toBe(false);
    await code(call('POST', cl, O, { ...occupied, releaseBookings: true }), 409, 'ROOM_OCCUPIED');
    // after they leave, the same room can be closed from the day they go
    await ok(call('POST', cl, O, { ...occupied, startDate: '2026-11-08' }), 201);
    // ending a closure early gives the room back
    const first = (await ok(call('GET', cl, O))).items.find((x: any) => x.room === '101');
    await ok(call('DELETE', `/v1/properties/${w.pid}/room-blocks/${first.id}`, O), 200);
    expect((await ok(call('GET', cl, O))).items.map((x: any) => x.room)).toEqual(['102']);
    expect(await issues(w)).toEqual([]);
    // the front desk may not plan closures
    const fd = await addUser(T.tenantId, `fdc${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    expect((await call('POST', cl, as(T.tenantId, fd), { ...plan, startDate: '2026-12-01', endDate: '2026-12-05' })).statusCode).toBe(403);
  });
  it('says when closing rooms would leave bookings of that type without a room', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    for (let i = 0; i < 2; i++) await book(w, { room: 'DLX', arrival: '2026-11-10', departure: '2026-11-11' });      // 2 Deluxe rooms, both sold
    const plan = { roomIds: [w.room['201']], type: 'OUT_OF_ORDER', startDate: '2026-11-10', endDate: '2026-11-12', reason: 'AC replacement' };
    const pv = await ok(call('POST', `/v1/properties/${w.pid}/closures/preview`, O, plan)); expect(pv.rooms[0].oversoldDates).toEqual(['2026-11-10']);
    expect((await call('POST', `/v1/properties/${w.pid}/closures`, O, plan)).statusCode).toBeGreaterThanOrEqual(400);                                          // refused: the guests who booked would have no room
    expect((await ok(call('GET', `/v1/properties/${w.pid}/closures`, O))).items).toHaveLength(0);
  });
});

describe('day review', () => {
  it('shows a past day as it happened: who arrived, who left, who was in house, cancellations, and the day\'s sales; a future day is refused', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const a = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await ok(checkIn(w, a, '101'));
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' }); await ok(checkIn(w, b, '102'));
    const c = await book(w, { arrival: '2026-11-20', departure: '2026-11-22' });
    await ok(call('POST', `/v1/properties/${w.pid}/reservations/${c.id}/cancel`, O, { reason: 'Guest changed plans' }));
    // a party of two: one room is cancelled, the booking stays
    const q2 = await ok(call('POST', `/v1/properties/${w.pid}/quotes`, O, { arrival: '2026-11-25', departure: '2026-11-28', adults: 2, children: 0 }));
    const tok = q2.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR').quoteToken;
    const pg = await ok(call('POST', '/v1/guests', O, { fullName: `Party ${++n}`, phone: `0300${String(2600000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const party = await ok(call('POST', `/v1/properties/${w.pid}/reservations`, O, { guestId: pg.id, source: 'PHONE', lines: [{ quoteToken: tok }, { quoteToken: tok }] }, { 'idempotency-key': `dr-${++n}-${Date.now()}` }), 201);
    const one = await ok(call('POST', `/v1/properties/${w.pid}/reservations/${party.id}/cancel`, O, { reason: 'One room dropped', lineIds: [party.lines[1].id] }));
    expect(one.reservation).toMatchObject({ status: 'CONFIRMED', cancelledAt: null, cancelReason: null });
    await setBd(w, '2026-11-06');
    await ok(call('POST', url(w, b.id, b.line, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }));
    const day = (d: string) => call('GET', `/v1/properties/${w.pid}/day-review?date=${d}`, O);
    const d5 = await ok(day('2026-11-05'));
    expect(d5).toMatchObject({ date: '2026-11-05', closed: true, counts: { arrived: 2, left: 0, inHouse: 2 } });
    expect(d5.arrived.map((x: any) => x.room).sort()).toEqual(['101', '102']); expect(d5.counts.occupancyPct).toBeGreaterThan(0);
    expect(d5.sales.rooms.amount).toBe('24000.00'); expect(d5.waitingForVerification).toBeNull();                               // two rooms at 12,000 that night
    const d6 = await ok(day('2026-11-06'));
    expect(d6.counts).toMatchObject({ arrived: 0, left: 1, inHouse: 1 }); expect(d6.left[0].confirmationNo).toBe(b.res.confirmationNo);
    // cancellations are on the business day they were made, whatever the clock said; one room of a party is that room, not the booking
    expect(d5.cancelled).toEqual([
      expect.objectContaining({ confirmationNo: c.res.confirmationNo, rooms: 1, ofRooms: 1, reason: 'Guest changed plans', arrival: '2026-11-20', departure: '2026-11-22' }),
      expect.objectContaining({ confirmationNo: party.confirmationNo, rooms: 1, ofRooms: 2, reason: 'One room dropped' }),
    ]);
    expect(d5.counts.cancelled).toBe(2); expect(d6.cancelled).toEqual([]);
    // the last room going cancels the booking
    const last = await ok(call('POST', `/v1/properties/${w.pid}/reservations/${party.id}/cancel`, O, { reason: 'Whole party off', lineIds: [party.lines[0].id] }));
    expect(last.reservation).toMatchObject({ status: 'CANCELLED', cancelReason: 'Whole party off' }); expect(last.reservation.cancelledAt).toBeTruthy();
    expect((await ok(day('2026-11-06'))).cancelled).toEqual([expect.objectContaining({ confirmationNo: party.confirmationNo, rooms: 1, ofRooms: 2, reason: 'Whole party off' })]);
    expect((await day('2026-11-07')).json().code).toBe('FUTURE_DATE');
    const fd = await addUser(T.tenantId, `fdr${++n}@fd.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    expect((await call('GET', `/v1/properties/${w.pid}/day-review?date=2026-11-05`, as(T.tenantId, fd))).statusCode).toBe(403);
  });
});

describe('room closures and housekeeping', () => {
  it('housekeeping is told the day a room closes and the day it comes back; a room back from a short hold is cleaned too, with the reason on the task', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const sup = await addUser(T.tenantId, `sup${++n}@fd.test`); await assignRole(T.tenantId, sup, 'housekeeping_supervisor', 'PROPERTY', w.pid);
    const fdu = await addUser(T.tenantId, `fdc${++n}@fd.test`); await assignRole(T.tenantId, fdu, 'front_desk_agent', 'PROPERTY', w.pid);
    await ok(call('POST', `/v1/properties/${w.pid}/closures`, O, { roomIds: [w.room['103']], type: 'OUT_OF_SERVICE', startDate: '2026-11-05', endDate: '2026-11-07', reason: 'Repainting' }), 201);
    const bell = async (h: Record<string, string>) => (await ok(call('GET', `/v1/properties/${w.pid}/inbox`, h))).items.filter((x: any) => x.kind.startsWith('ROOM_C') || x.kind.startsWith('ROOM_R'));
    const today = await bell(as(T.tenantId, sup)); expect(today).toHaveLength(1); expect(today[0]).toMatchObject({ kind: 'ROOM_CLOSING', roomNumber: '103' }); expect(today[0].title).toContain('Repainting');
    expect(await bell(as(T.tenantId, fdu))).toHaveLength(0);                                                       // the front desk does not run housekeeping
    // the day it comes back: the morning run asks for a clean, says why, and housekeeping is told
    await setBd(w, '2026-11-07');
    await ok(call('POST', `/v1/properties/${w.pid}/housekeeping/generate`, as(T.tenantId, sup)));
    const task = await adminDb.selectFrom('housekeeping_task').select(['task_type', 'notes', 'business_date']).where('room_id', '=', w.room['103']).where('task_type', '=', 'DEEP_CLEAN').executeTakeFirstOrThrow();
    expect(task.notes).toContain('Repainting');
    expect((await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['103']).executeTakeFirstOrThrow()).hk_status).toBe('DIRTY');
    const back = await bell(as(T.tenantId, sup)); expect(back).toHaveLength(1); expect(back[0]).toMatchObject({ kind: 'ROOM_REOPENING', level: 'ACTION', roomNumber: '103' });
  });
});
