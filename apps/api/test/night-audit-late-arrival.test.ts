import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';

// A guaranteed guest who said they will come after the night audit: the audit keeps the room and charges the night on the night itself, instead of a no-show.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `la-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
const iso = (date: string, time: string) => new Date(zonedToUtcMs(date, time, 'Asia/Karachi')).toISOString();

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'late'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `LA${++n}`, name: `Late ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof sunset>>;
type B = { id: string; line: string };
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;

/** A booking for the night of 5 November (one night unless said otherwise), guaranteed by a deposit unless `guaranteed` is false. */
async function book(w: W, o: { departure?: string; guaranteed?: boolean } = {}): Promise<B> {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: o.departure ?? '2026-11-06', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  if (o.guaranteed !== false) await adminDb.updateTable('reservation').set({ guarantee_type: 'DEPOSIT' } as never).where('id', '=', r.id).execute();
  return { id: r.id as string, line: r.lines[0].id as string };
}
/** The guest called: they will arrive by this time. */
const late = (w: W, b: B, date: string, time: string) => ok(call('POST', u(w, `revenue-protect/bookings/${b.id}/contacts`), O, { how: 'PHONE', outcome: 'LATE_ARRIVAL', arrivalAt: iso(date, time) }), 201);
const checkIn = (w: W, b: B, room: string) => call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] });
const checkOut = (w: W, b: B) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W) => call('POST', u(w, 'night-audit/runs'), O, {});
const status = (w: W) => ok(call('GET', u(w, 'night-audit/status'), O));
const report = (w: W, d: string) => ok(call('GET', u(w, `night-audit/reports/${d}`), O));
const folio = (w: W, b: B) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
const lineStatus = async (b: B) => (await adminDb.selectFrom('reservation_room').select('status').where('id', '=', b.line).executeTakeFirstOrThrow()).status;
const holds = (b: B) => adminDb.selectFrom('late_arrival_hold').select(['business_date', 'outcome']).where('reservation_room_id', '=', b.line).orderBy('business_date').execute();
/** The bill, as [business date, code, amount], leaving out payments. */
const entries = async (w: W, b: B) => ((await folio(w, b)).postings as any[]).filter((p) => !p.paymentId).map((p) => [p.businessDate, p.txnCode, p.amount.amount]);
const clean = async (w: W) => {
  expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
  expect((await ok(call('GET', u(w, 'inventory-check'), O))).issues).toEqual([]);
};

/** Booked for the 5th, the guest says they will be here at 6 in the morning; the audit runs at 3. */
async function heldOvernight(o: { departure?: string } = {}) {
  const w = await sunset();
  at('2026-11-05', '10:00');
  const b = await book(w, o); await setBd(w, '2026-11-05');
  await late(w, b, '2026-11-06', '06:00');
  at('2026-11-06', '03:00');
  const st = await status(w);
  const run = await ok(audit(w));
  return { w, b, st, run };
}

describe('a guaranteed guest arriving after the night audit', () => {
  it('is held, not a no-show: the room is kept and the night charged on the night it belongs to', async () => {
    const { w, b, st, run } = await heldOvernight();
    expect(st.exceptions.map((e: any) => e.kind)).toEqual(['LATE_ARRIVAL_HELD']);
    expect(st.exceptions[0].items).toEqual([expect.objectContaining({ reservationId: b.id, arrival: '2026-11-05', promisedUntil: iso('2026-11-06', '06:00') })]);

    expect(run.status).toBe('COMPLETED');
    expect(run.steps[0].result).toMatchObject({ lines: 0, lateArrivalsHeld: 1 });
    expect(await bdOf(w)).toBe('2026-11-06');
    expect(await lineStatus(b)).toBe('CONFIRMED');
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00']]);                      // the night, on the 5th; no no-show fee
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'HELD' }]);

    const r = await report(w, '2026-11-05');
    expect(r.occupancy.roomsSold).toBe(1);
    expect(r.revenue.room.amount).toBe('12000.00');
    expect(r.revenue.adr.amount).toBe('12000.00');
    expect(r.revenue.fees.amount).toBe('0.00');
    expect(r.movement).toMatchObject({ noShows: 0, arrivals: 0, inHouse: 0 });
    expect(r.lists.lateArrivalsHeld).toEqual([expect.objectContaining({ confirmationNo: expect.any(String) })]);
    await clean(w);
  });

  it('checks in the next morning, even on the departure date, and is not charged the night again', async () => {
    const { w, b } = await heldOvernight();
    const today = await ok(call('GET', u(w, 'today'), O));                                           // the desk sees them among today's arrivals, not as a no-show
    expect(today.arrivals.find((a: any) => a.lineId === b.line)?.blockers.map((x: any) => x.code)).toContain('LATE_ARRIVAL_HELD');
    expect(today.summary.noShowCandidates).toBe(0);
    at('2026-11-06', '06:10');
    const ci = await ok(checkIn(w, b, '101'));
    expect(ci.checkIn.lateArrival).toBe(true);
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'ARRIVED' }]);

    at('2026-11-06', '11:00');
    await checkOut(w, b);
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00']]);                      // still one night, on the 5th
    const r = await report(w, '2026-11-05');
    expect(r.occupancy.roomsSold).toBe(1);
    await clean(w);
  });

  it('a later check-in that is undone the same day keeps the held night', async () => {
    const { w, b } = await heldOvernight({ departure: '2026-11-08' });
    at('2026-11-06', '06:10');
    await ok(checkIn(w, b, '101'));
    await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/undo-check-in`), O, { reason: 'Wrong guest' }));
    expect(await lineStatus(b)).toBe('CONFIRMED');
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'HELD' }]);
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00']]);
    await ok(checkIn(w, b, '101'));
    await clean(w);
  });

  it('who never comes: the next audit marks a no-show, takes the night off and charges the fee instead', async () => {
    const { w, b } = await heldOvernight();
    at('2026-11-06', '23:00');
    const st = await status(w);
    const pending = st.exceptions.find((e: any) => e.kind === 'ARRIVAL_PENDING');
    expect(pending.items).toEqual([expect.objectContaining({ reservationId: b.id, heldNight: true })]);
    const run = await ok(audit(w));
    expect(run.steps[0].result).toMatchObject({ lines: 1 });
    expect(await lineStatus(b)).toBe('NO_SHOW');
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'NO_SHOW' }]);
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00'], ['2026-11-06', 'ROOM', '-12000.00'], ['2026-11-06', 'NOSHOW_FEE', '12000.00']]);
    const r = await report(w, '2026-11-06');
    expect(r.revenue.room.amount).toBe('-12000.00');
    expect(r.revenue.fees.amount).toBe('12000.00');
    expect(r.movement.noShows).toBe(1);
    expect((await report(w, '2026-11-05')).revenue.room.amount).toBe('12000.00');                 // a closed day never changes
    await clean(w);
  });

  it('who cancels before arriving: the held night comes off as well', async () => {
    const { w, b } = await heldOvernight({ departure: '2026-11-08' });
    at('2026-11-06', '05:00');
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O, { reason: 'Not coming after all' }));
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'RELEASED' }]);
    const xs = await entries(w, b);
    expect(xs.filter((x) => x[1] === 'ROOM')).toEqual([['2026-11-05', 'ROOM', '12000.00'], ['2026-11-06', 'ROOM', '-12000.00']]);
    await clean(w);
  });
});

describe('late arrivals the audit does not hold', () => {
  it('a booking with no guarantee is still a no-show, and the screen says why', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const b = await book(w, { guaranteed: false }); await setBd(w, '2026-11-05');
    await late(w, b, '2026-11-06', '06:00');
    at('2026-11-06', '03:00');
    const st = await status(w);
    expect(st.exceptions.map((e: any) => e.kind)).toEqual(['ARRIVAL_PENDING']);
    expect(st.exceptions[0].items).toEqual([expect.objectContaining({ reservationId: b.id, lateUntil: iso('2026-11-06', '06:00') })]);
    await ok(audit(w));
    expect(await lineStatus(b)).toBe('NO_SHOW');
    expect(await holds(b)).toEqual([]);
    await clean(w);
  });

  it('a guaranteed booking whose arrival time has already passed is a no-show', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const b = await book(w); await setBd(w, '2026-11-05');
    await late(w, b, '2026-11-05', '23:00');
    at('2026-11-06', '03:00');
    await ok(audit(w));
    expect(await lineStatus(b)).toBe('NO_SHOW');
    expect(await holds(b)).toEqual([]);
    await clean(w);
  });

  it('a one-night booking that was not held still cannot check in on its departure date', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const b = await book(w); await setBd(w, '2026-11-05');
    at('2026-11-06', '03:00');
    await ok(audit(w));
    await ok(call('POST', u(w, `reservations/${b.id}/reinstate`), O, { reason: 'Guest arrived late' }));
    await code(checkIn(w, b, '101'), 422, 'STAY_ENDED');
  });
});

describe('reopening a day with a held late arrival', () => {
  it('decides again when the day is closed again: still held while the time is to come, a no-show once it has passed', async () => {
    const { w, b } = await heldOvernight();
    const reo = await ok(call('GET', u(w, 'night-audit/reopen'), O));
    expect(reo.canReopen).toBe(true);
    at('2026-11-06', '04:00');
    await ok(call('POST', u(w, 'night-audit/reopen'), OM, { runId: reo.run.id, reason: 'Re-checking the day' }));
    expect(await bdOf(w)).toBe('2026-11-05');
    expect(await holds(b)).toEqual([]);
    await ok(audit(w));                                                                                // the guest said 6:00: held again, the night not charged twice
    expect(await holds(b)).toEqual([{ business_date: '2026-11-05', outcome: 'HELD' }]);
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00']]);
    expect((await report(w, '2026-11-05')).occupancy.roomsSold).toBe(1);

    const again = await ok(call('GET', u(w, 'night-audit/reopen'), O));
    at('2026-11-06', '07:00');
    await ok(call('POST', u(w, 'night-audit/reopen'), OM, { runId: again.run.id, reason: 'Guest did not come' }));
    await ok(audit(w));                                                                                // 6:00 has passed: a no-show on the 5th, the night taken off the same day
    expect(await lineStatus(b)).toBe('NO_SHOW');
    expect(await entries(w, b)).toEqual([['2026-11-05', 'ROOM', '12000.00'], ['2026-11-05', 'ROOM', '-12000.00'], ['2026-11-05', 'NOSHOW_FEE', '12000.00']]);
    const r = await report(w, '2026-11-05');
    expect(r.occupancy.roomsSold).toBe(0);
    expect(r.revenue.room.amount).toBe('0.00');
    await clean(w);
  });
});
