import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const invalid = async (r: Promise<any>) => { const x = await r; expect(x.statusCode, x.body).toBe(422); };
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `dc-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'dcg'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

/** A branch like Ramna: a Deluxe room at 14,000 a night. */
async function ramna() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RM${++n}`, name: `Ramna ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'DLX', name: 'Deluxe Room', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', channels: ['DIRECT', 'PHONE', 'WALKIN'] })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '14000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute();
  at('2026-11-05', '10:00');
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof ramna>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const staff = async (w: W, role: string, limits?: object) => { const id = await addUser(T.tenantId, `${role}${++n}@dcg.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', id).execute(); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid, limits ? { limits } : {}); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
const STAY = { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' };
const guest = () => ({ fullName: `Seerat ${++n}`, phone: `0300${String(7100000 + n).slice(-7)}`, nationality: 'PK' });
const option = async (w: W, body: Record<string, unknown>, h = O) => (await ok(call('POST', u(w, 'quotes'), h, { ...STAY, ...body }))).options[0];
const reserve = async (w: W, token: string, h = O) => { const r = await ok(call('POST', u(w, 'reservations'), h, { guest: guest(), source: 'PHONE', lines: [{ quoteToken: token }], discountReason: { code: 'MANAGER_DISCRETION' } }, key()), 201); return { id: r.id as string, line: r.lines[0].id as string }; };
const line = (w: W, b: { id: string; line: string }, tail: string) => u(w, `reservations/${b.id}/rooms/${b.line}/${tail}`);
const checkIn = (w: W, b: { id: string; line: string }, room = '101') => ok(call('POST', line(w, b, 'check-in'), O, { roomId: w.room[room], occupants: [{ fullName: 'Seerat Mustafa', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const audit = async (w: W, date: string) => { at(date, '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {})); };
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', line(w, b, 'check-out'), OM, { balanceReason: 'test: settled elsewhere' }));
/** What the bill charges for the room: the room charge, less the room discount and any discount on the bill. */
const roomCharged = async (b: { id: string }) => Number((await sql<{ s: string }>`SELECT coalesce(sum(p.amount_minor),0)::text AS s FROM folio_posting p JOIN folio f ON f.id = p.folio_id
  WHERE f.reservation_id = ${b.id} AND p.txn_code IN ('ROOM','ROOM_EXTRAS','ROOM_DISCOUNT','DISCOUNT')`.execute(adminDb)).rows[0]!.s) / 100;
/** In the house one night, audited, checked out. */
const stay = async (w: W, b: { id: string; line: string }) => { await checkIn(w, b); await audit(w, '2026-11-05'); at('2026-11-06', '10:00'); await checkOut(w, b); return roomCharged(b); };

describe('a 7,000 discount on a 14,000 room is what the bill charges', () => {
  it('amount off at booking', async () => { const w = await ramna(); const o = await option(w, { discountAmount: '7000' }); expect(o.totalExTax.amount).toBe('7000.00'); expect(await stay(w, await reserve(w, o.quoteToken))).toBe(7000); });
  it('agreed price at booking', async () => { const w = await ramna(); const o = await option(w, { agreedTotal: '7000' }); expect(await stay(w, await reserve(w, o.quoteToken))).toBe(7000); });
  it('agreed price for the first night', async () => { const w = await ramna(); const o = await option(w, { nightPrices: [{ date: '2026-11-05', price: '7000' }] }); expect(await stay(w, await reserve(w, o.quoteToken))).toBe(7000); });
  it('50% at booking', async () => { const w = await ramna(); const o = await option(w, { discountPct: 50 }); expect(await stay(w, await reserve(w, o.quoteToken))).toBe(7000); });
  it('desk asks, manager approves, desk books', async () => {
    const w = await ramna(); const desk = await staff(w, 'front_desk_agent', { maxDiscountPct: 10 }); const mgr = await staff(w, 'general_manager');
    const o = await option(w, { discountAmount: '7000' }, desk.h); expect(o.bookable).toBe(false);
    const req = await ok(call('POST', u(w, 'discount-approvals'), desk.h, { quote: { ...STAY, roomTypeId: o.roomType.id, discountAmount: '7000' }, roomTypeId: o.roomType.id, planId: o.plan.id, rooms: 1, reason: { code: 'LOYALTY' } }), 201);
    await ok(call('POST', u(w, `discount-approvals/${req.id}/approve`), mgr.hm, {}));
    const o2 = await option(w, { discountAmount: '7000', approvalId: req.id }, desk.h); expect(o2.bookable).toBe(true);
    expect(await stay(w, await reserve(w, o2.quoteToken, desk.h))).toBe(7000);
  });
  it('walk-in with a negotiated price', async () => {
    const w = await ramna(); const o = await option(w, { channel: 'WALKIN', discountAmount: '7000' });
    const r = await ok(call('POST', u(w, 'front-desk/walk-ins'), O, { guest: guest(), roomTypeId: w.rt, nights: 1, adults: 2, roomId: w.room['102'], allowNotReady: true, quoteToken: o.quoteToken, discountReason: { code: 'MANAGER_DISCRETION' },
      occupants: [{ fullName: 'Seerat Mustafa', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }, key()), 201);
    const b = { id: r.id as string, line: r.lines[0].id as string };
    await audit(w, '2026-11-05'); at('2026-11-06', '10:00'); await checkOut(w, b); expect(await roomCharged(b)).toBe(7000);
  });
  it('stay discount on a booking to come', async () => {
    const w = await ramna(); const o = await option(w, {}); const b = await reserve(w, o.quoteToken);
    await ok(call('POST', line(w, b, 'stay-discount'), OM, { from: '2026-11-05', kind: 'PRICE', value: '7000', reason: { code: 'MANAGER_DISCRETION' } }));
    expect(await stay(w, b)).toBe(7000);
  });
  it('stay discount once in the house', async () => {
    const w = await ramna(); const o = await option(w, {}); const b = await reserve(w, o.quoteToken); await checkIn(w, b);
    await ok(call('POST', line(w, b, 'stay-discount'), OM, { from: '2026-11-05', kind: 'OFF', value: '7000', reason: { code: 'MANAGER_DISCRETION' } }));
    await audit(w, '2026-11-05'); at('2026-11-06', '10:00'); await checkOut(w, b); expect(await roomCharged(b)).toBe(7000);
  });
  it('booking with a discount, dates changed', async () => {
    const w = await ramna(); const o = await option(w, { arrival: '2026-11-06', departure: '2026-11-07', discountAmount: '7000' }); const b = await reserve(w, o.quoteToken);
    const v = (await ok(call('GET', u(w, `reservations/${b.id}`), O))).lines[0].version;
    await ok(call('PATCH', u(w, `reservations/${b.id}/rooms/${b.line}`), O, { version: v, arrival: '2026-11-05', departure: '2026-11-06', reason: 'came a day early' }));
    expect(await stay(w, b)).toBe(7000);
  });
});

describe('extending a guest who has a discount (the extra nights keep their price)', () => {
  const inHouse = async (w: W) => { const o = await option(w, { discountAmount: '7000' }); const b = await reserve(w, o.quoteToken); await checkIn(w, b); return b; };
  const nights = async (b: { line: string }) => (await adminDb.selectFrom('stay_night').select(['business_date', 'room_minor', 'discount_minor', 'total_minor']).where('reservation_room_id', '=', b.line).orderBy('business_date').execute()).map((x) => [x.business_date, Number(x.total_minor) / 100]);
  const twoNights = async (w: W, b: { id: string; line: string }) => { await audit(w, '2026-11-05'); await audit(w, '2026-11-06'); at('2026-11-07', '10:00'); await checkOut(w, b); return roomCharged(b); };

  it('a guest given 7,000 off a 14,000 room pays 7,000 for the extra night too, and the preview says so', async () => {
    const w = await ramna(); const b = await inHouse(w);
    const pre = await ok(call('GET', `${line(w, b, 'extend-preview')}?departure=2026-11-07`, O));
    expect(pre.nights).toEqual([{ date: '2026-11-06', price: { amount: '14000.00', currency: 'PKR' }, guestPrice: { amount: '7000.00', currency: 'PKR' } }]);
    expect(pre.guest).toMatchObject({ discountPct: 50, rate: { amount: '14000.00' }, discount: { amount: '7000.00' }, price: { amount: '7000.00' }, subtotal: { amount: '7000.00' }, newTotal: { amount: '14000.00' } });
    const r = await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07' }));
    expect(r.change).toMatchObject({ nights: 1, price: 'GUEST', difference: { amount: '7000.00' }, newTotal: { amount: '14000.00' } });
    expect(await nights(b)).toEqual([['2026-11-05', 7000], ['2026-11-06', 7000]]);
    const h = await adminDb.selectFrom('reservation_history').select('reason').where('reservation_id', '=', b.id).where('action', '=', 'STAY_EXTENDED').executeTakeFirstOrThrow();
    expect(h.reason).toContain("at the guest's price (50% off, as before)");
    expect(await twoNights(w, b)).toBe(14000);
  });
  it("today's rate when the desk chooses it", async () => {
    const w = await ramna(); const b = await inHouse(w);
    expect((await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07', keepPrice: false }))).change.price).toBe('RATE');
    expect(await twoNights(w, b)).toBe(21000);
  });
  it('a guest with no discount is extended at the rate, as before', async () => {
    const w = await ramna(); const o = await option(w, {}); const b = await reserve(w, o.quoteToken); await checkIn(w, b);
    expect((await ok(call('GET', `${line(w, b, 'extend-preview')}?departure=2026-11-07`, O))).guest).toBeNull();
    expect((await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07' }))).change.price).toBe('RATE');
    expect(await twoNights(w, b)).toBe(28000);
  });
  it('keeping a discount above the person’s limit is refused, and nothing changes; a manager can do it', async () => {
    const w = await ramna(); const b = await inHouse(w); const desk = await staff(w, 'front_desk_agent', { maxDiscountPct: 10 });
    const no = await call('POST', line(w, b, 'extend'), desk.h, { departure: '2026-11-07' });
    expect(no.statusCode, no.body).toBe(403); expect(no.json()).toMatchObject({ code: 'APPROVAL_REQUIRED' }); expect(no.json().detail).toContain('50% less than the rate');
    expect((await adminDb.selectFrom('reservation_room').select('departure').where('id', '=', b.line).executeTakeFirstOrThrow()).departure).toBe('2026-11-06');
    expect(await nights(b)).toHaveLength(1);
    await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07' }));
    expect(await twoNights(w, b)).toBe(14000);
  });
  it('a discount given on the extend screen is part of the extension: both happen, or neither', async () => {
    const w = await ramna(); const o = await option(w, {}); const b = await reserve(w, o.quoteToken); await checkIn(w, b); const desk = await staff(w, 'front_desk_agent', { maxDiscountPct: 10 });
    const no = await call('POST', line(w, b, 'extend'), desk.h, { departure: '2026-11-07', discount: { kind: 'OFF', value: '7000', reason: { code: 'NEGOTIATED' } } });
    expect(no.statusCode, no.body).toBe(403); expect(no.json().code).toBe('APPROVAL_REQUIRED');
    expect(await nights(b)).toHaveLength(1);              // not extended at the full rate either
    const r = await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07', discount: { kind: 'OFF', value: '7000', reason: { code: 'NEGOTIATED', note: 'Aqeeb agreed' } } }));
    expect(r.change).toMatchObject({ price: 'DISCOUNT', difference: { amount: '7000.00' } });
    const l = await adminDb.selectFrom('reservation_room').select(['discount_code', 'discount_note', 'discount_minor']).where('id', '=', b.line).executeTakeFirstOrThrow();
    expect(l).toMatchObject({ discount_code: 'NEGOTIATED', discount_note: 'Aqeeb agreed', discount_minor: '700000' });
    expect(await twoNights(w, b)).toBe(21000);           // 14,000 the first night, 7,000 the extra one
  });
  it('a percentage given on the extend screen replaces the guest’s own discount for the extra nights', async () => {
    const w = await ramna(); const b = await inHouse(w);
    await ok(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-07', discount: { kind: 'PCT', value: '25', reason: { code: 'LONG_STAY' } } }));
    expect(await nights(b)).toEqual([['2026-11-05', 7000], ['2026-11-06', 10500]]);
    await invalid(call('POST', line(w, b, 'extend'), O, { departure: '2026-11-08', discount: { kind: 'PCT', value: '120', reason: { code: 'LONG_STAY' } } }));
  });
});

describe('changing a booking before arrival keeps the price of each night', () => {
  const lineOf = async (w: W, b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}`), O))).lines[0];
  const change = async (w: W, b: { id: string; line: string }, body: object, h = O) => { const l = await lineOf(w, b); return call('PATCH', u(w, `reservations/${b.id}/rooms/${b.line}`), h, { ...body, reason: 'The guest asked', version: l.version }); };
  const nights = async (b: { line: string }) => (await adminDb.selectFrom('stay_night').select(['business_date', 'total_minor']).where('reservation_room_id', '=', b.line).orderBy('business_date').execute()).map((x) => Number(x.total_minor) / 100);
  const book = async (w: W, body: Record<string, unknown>) => reserve(w, (await option(w, { arrival: '2026-11-10', ...body })).quoteToken);

  it('three nights agreed at 30,000 stay 30,000 when a fourth is added at the same price', async () => {
    const w = await ramna(); const b = await book(w, { departure: '2026-11-13', agreedTotal: '30000' });
    const r = await ok(change(w, b, { departure: '2026-11-14' }));
    expect(r.change.newTotal.amount).toBe('40000.00'); expect(await nights(b)).toEqual([10000, 10000, 10000, 10000]); expect((await lineOf(w, b)).total.amount).toBe('40000.00');
  });
  it('a first night at 7,000 and a second at the rate: dropping the second leaves 7,000, dropping the first leaves the rate', async () => {
    const w = await ramna(); const two = { departure: '2026-11-12', nightPrices: [{ date: '2026-11-10', price: '7000' }] };
    const a = await book(w, two), b = await book(w, two);
    const x = await ok(change(w, a, { departure: '2026-11-11' })); expect(x.change.newTotal.amount).toBe('7000.00'); expect((await lineOf(w, a)).discount).toMatchObject({ pct: 50, amount: { amount: '7000.00' } });
    const y = await ok(change(w, b, { arrival: '2026-11-11' })); expect(y.change.newTotal.amount).toBe('14000.00'); expect((await lineOf(w, b)).discount).toMatchObject({ pct: 0, amount: { amount: '0.00' } });
  });
  it('a new night gets what the night next to it has off; a night given free is not carried on to others', async () => {
    const w = await ramna(); const a = await book(w, { departure: '2026-11-12', nightDiscounts: [{ date: '2026-11-10', pct: 50 }, { date: '2026-11-11', pct: 10 }] });
    await ok(change(w, a, { departure: '2026-11-13' })); expect(await nights(a)).toEqual([7000, 12600, 12600]);
    const b = await book(w, { departure: '2026-11-13', nightDiscounts: [{ date: '2026-11-12', pct: 100 }] });
    await ok(change(w, b, { departure: '2026-11-14' })); expect(await nights(b)).toEqual([14000, 14000, 0, 14000]);
  });
  it('the whole stay moved to other dates keeps its prices night by night', async () => {
    const w = await ramna(); const b = await book(w, { departure: '2026-11-12', nightPrices: [{ date: '2026-11-10', price: '7000' }] });
    await ok(change(w, b, { arrival: '2026-11-20', departure: '2026-11-22' })); expect(await nights(b)).toEqual([7000, 14000]);
  });
  it('a third guest is charged for, less the same share', async () => {
    const w = await ramna(); const b = await book(w, { departure: '2026-11-12', discountPct: 50 });
    const r = await ok(change(w, b, { adults: 3 })); expect(r.change.newTotal.amount).toBe('17000.00'); expect((await lineOf(w, b)).discount.pct).toBe(50);
  });
});
