import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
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
const key = () => ({ 'idempotency-key': `rs-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'roomsvc'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RS${++n}`, name: `Room service ${n}` })).json().id as string;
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
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@roomsvc.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W, body: Record<string, unknown> = {}, h = O) => call('POST', u(w, 'night-audit/runs'), h, body);
const folioOf = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
const R = (w: W, tail: string) => u(w, tail);
const tokenOf = async (w: W, b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token as string;
const page = async (t: string) => ok(call('GET', `/v1/guest/booking/${t}`, {}));
const G = (t: string, tail: string) => `/v1/guest/booking/${t}/room-service/${tail}`;
const place = (t: string, body: unknown) => call('POST', G(t, 'orders'), {}, body);
async function outletWith(w: W, name: string, o: { guestOrders?: boolean; menu?: Record<string, unknown> } = {}) {
  const outlet = (await ok(call('POST', R(w, 'outlets'), O, { name, kind: 'RESTAURANT', ...(o.guestOrders ? { guestOrders: true } : {}) }), 201)).id as string;
  const menu = (await ok(call('POST', R(w, `outlets/${outlet}/menus`), O, { name: `${name} menu`, ...(o.menu ?? {}) }), 201)).id as string;
  const cat = (await ok(call('POST', R(w, `menus/${menu}/categories`), O, { name: 'Mains' }), 201)).id as string;
  return { outlet, menu, cat };
}
const dish = async (w: W, cat: string, o: Record<string, unknown> = {}) => (await ok(call('POST', R(w, 'menu-items'), O, { categoryId: cat, name: `Dish ${++n}`, price: '500', ...o }), 201)).id as string;
/** A guest checked in to room 101 on 5 November at 13:00, with the booking link. */
async function guestIn(w: W) {
  at('2026-11-05', '13:00'); await setBd(w, '2026-11-05');
  const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); const t = await tokenOf(w, b);
  return { b, t, checkIn: () => checkIn(w, b, '101') };
}

describe('room service from the guest’s booking link', () => {
  it('the hotel opens an outlet to guests; a checked-in guest orders with a size and extras; the kitchen gets it, the desk is told, and it goes on the bill when delivered', async () => {
    const w = await sunset();
    const s = await outletWith(w, 'Terrace');
    const karahi = await dish(w, s.cat, { name: 'Chicken Karahi', price: '1800', ingredients: ['chicken', 'ginger'], removableIngredients: ['ginger'] });
    const half = (await ok(call('POST', R(w, `menu-items/${karahi}/variants`), O, { name: 'Half', price: '950' }), 201)).id as string;
    const full = (await ok(call('POST', R(w, `menu-items/${karahi}/variants`), O, { name: 'Full', price: '1700' }), 201)).id as string;
    const extras = (await ok(call('POST', R(w, 'modifier-groups'), O, { name: 'Extras', minSelect: 0, maxSelect: 2 }), 201)).id as string;
    const raita = (await ok(call('POST', R(w, `modifier-groups/${extras}/options`), O, { name: 'Raita', priceDelta: '150' }), 201)).id as string;
    await ok(call('PUT', R(w, `menu-items/${karahi}/modifier-groups`), O, { groupIds: [extras] }));
    const naan = await dish(w, s.cat, { name: 'Naan', price: '100' });
    const gone = await dish(w, s.cat, { name: 'Prawns', price: '3000', availability: 'SOLD_OUT' });
    const g = await guestIn(w);

    expect((await page(g.t)).roomService).toBeNull();                                         // no outlet takes orders from guests yet
    await ok(call('PATCH', R(w, `outlets/${s.outlet}`), O, { guestOrders: true }));
    const outlets = (await ok(call('GET', R(w, 'outlets'), O))).items;
    expect(outlets.find((o: any) => o.id === s.outlet)).toMatchObject({ guestOrders: true, kind: 'RESTAURANT' });
    expect((await page(g.t)).roomService).toEqual({ offered: true, canOrder: false, orders: [] });   // not checked in yet
    await code(call('GET', G(g.t, 'menu'), {}), 409, 'NOT_IN_HOUSE');
    await code(place(g.t, { lines: [{ menuItemId: naan }] }), 409, 'NOT_IN_HOUSE');

    await g.checkIn();
    expect((await page(g.t)).roomService).toMatchObject({ offered: true, canOrder: true });
    const menu = await ok(call('GET', G(g.t, 'menu'), {}));
    expect(menu.rooms).toEqual([{ id: g.b.line, roomNumber: '101' }]);
    expect(menu.outlets).toHaveLength(1);
    const items = menu.outlets[0].menus[0].categories[0].items;
    expect(items.map((i: any) => i.name).sort()).toEqual(['Chicken Karahi', 'Naan', 'Prawns']);
    expect(items.find((i: any) => i.id === gone)).toMatchObject({ orderable: false, unavailableReason: 'SOLD_OUT' });
    expect(items.find((i: any) => i.id === karahi)).toMatchObject({ orderable: true, variants: 2, hasModifiers: true });
    expect(JSON.stringify(menu)).not.toMatch(/limitedQuantity|"version"|sortOrder/);
    const one = await ok(call('GET', G(g.t, `items/${karahi}`), {}));
    expect(one.variantList.map((v: any) => v.name)).toEqual(['Full', 'Half']);
    expect(one.modifierGroups).toEqual([{ id: extras, name: 'Extras', minSelect: 0, maxSelect: 2, options: [{ id: raita, name: 'Raita', priceDelta: expect.objectContaining({ amount: '150.00' }) }] }]);
    expect(one.removableIngredients).toEqual(['ginger']);

    await code(place(g.t, { lines: [{ menuItemId: karahi }] }), 422, 'VARIANT_REQUIRED');
    await code(place(g.t, { lines: [{ menuItemId: gone }] }), 422, 'ITEM_NOT_ORDERABLE');
    const o = await ok(place(g.t, { note: 'No onions please', lines: [{ menuItemId: karahi, variantId: full, modifierOptionIds: [raita], removed: ['ginger'], quantity: 2 }, { menuItemId: naan, quantity: 3 }] }), 201);
    expect(o).toMatchObject({ status: 'NEW', room: '101', total: expect.objectContaining({ amount: '4000.00' }), placedByYou: true, canCancel: true, note: 'No onions please' });   // (1700 + 150) × 2 + 100 × 3
    expect(o.lines.find((l: any) => l.name === 'Chicken Karahi')).toMatchObject({ variant: 'Full', modifiers: ['Raita'], removed: ['ginger'], quantity: 2 });
    expect(half).toBeTruthy();

    const queue = (await ok(call('GET', R(w, 'fnb/orders'), O))).items;
    expect(queue.find((x: any) => x.id === o.id)).toMatchObject({ source: 'GUEST', status: 'NEW', room: '101' });
    const inbox = (await ok(call('GET', R(w, 'inbox'), O))).items;
    expect(inbox.find((x: any) => x.kind === 'ROOM_SERVICE_ORDER')).toMatchObject({ id: `ROOM_SERVICE_ORDER:${o.id}`, roomNumber: '101', title: o.number, level: 'ACTION' });
    const hk = await staff(w, 'housekeeper');                                                    // not for someone who cannot take orders
    expect((await ok(call('GET', R(w, 'inbox'), hk.h))).items.some((x: any) => x.kind === 'ROOM_SERVICE_ORDER')).toBe(false);

    await ok(call('POST', R(w, `fnb/orders/${o.id}/prepare`), O));
    expect((await ok(call('GET', R(w, 'inbox'), O))).items.some((x: any) => x.kind === 'ROOM_SERVICE_ORDER')).toBe(false);   // the kitchen has it
    await code(call('POST', G(g.t, `orders/${o.id}/cancel`), {}), 409, 'ALREADY_STARTED');
    await ok(call('POST', R(w, `fnb/orders/${o.id}/ready`), O));
    await ok(call('POST', R(w, `fnb/orders/${o.id}/deliver`), O));
    const folio = await folioOf(w, g.b);
    expect(JSON.stringify(folio)).toContain(`${o.number} · Chicken Karahi`);
    const after = (await page(g.t)).roomService;
    expect(after.orders).toHaveLength(1);
    expect(after.orders[0]).toMatchObject({ id: o.id, status: 'DELIVERED', canCancel: false });
    expect(JSON.stringify(await page(g.t))).not.toMatch(/phone/i);
    expect((await ok(call('GET', G(g.t, 'orders'), {}))).items[0].status).toBe('DELIVERED');
  });

  it('guests order only from outlets opened to them, one outlet at a time, within the limits, and can take back an order the kitchen has not started', async () => {
    const w = await sunset();
    const a = await outletWith(w, 'Room service', { guestOrders: true }); const bar = await outletWith(w, 'Bar'); const cafe = await outletWith(w, 'Cafe', { guestOrders: true });
    const tea = await dish(w, a.cat, { name: 'Tea', price: '200', availability: 'LIMITED', limitedQuantity: 5 });
    const beer = await dish(w, bar.cat, { name: 'Mocktail', price: '700' });
    const cake = await dish(w, cafe.cat, { name: 'Cake', price: '400' });
    const g = await guestIn(w); await g.checkIn();
    const other = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, other, '102'); const ot = await tokenOf(w, other);

    const menu = await ok(call('GET', G(g.t, 'menu'), {}));
    expect(menu.outlets.map((o: any) => o.name).sort()).toEqual(['Cafe', 'Room service']);
    await code(call('GET', G(g.t, `items/${beer}`), {}), 404, 'NOT_FOUND');
    await code(place(g.t, { lines: [{ menuItemId: beer }] }), 422, 'NOT_FOR_GUESTS');
    await code(place(g.t, { lines: [{ menuItemId: tea }, { menuItemId: cake }] }), 422, 'ONE_OUTLET');
    await code(place(g.t, { reservationRoomId: other.line, lines: [{ menuItemId: tea }] }), 422, 'NOT_IN_HOUSE');   // another booking's room

    const o1 = await ok(place(g.t, { lines: [{ menuItemId: tea, quantity: 2 }] }), 201);
    await ok(place(g.t, { lines: [{ menuItemId: cake }] }), 201);
    await ok(place(g.t, { lines: [{ menuItemId: cake }] }), 201);
    await code(place(g.t, { lines: [{ menuItemId: cake }] }), 409, 'TOO_MANY_OPEN');

    await code(call('POST', G(ot, `orders/${o1.id}/cancel`), {}), 404, 'NOT_FOUND');                       // not from another booking's link
    const left = async () => (await adminDb.selectFrom('menu_item').select('limited_quantity').where('id', '=', tea).executeTakeFirstOrThrow()).limited_quantity;
    expect(await left()).toBe(3);
    const c = await ok(call('POST', G(g.t, `orders/${o1.id}/cancel`), {}));
    expect(c).toMatchObject({ status: 'CANCELLED', canCancel: false });
    expect(await left()).toBe(5);                                                              // the tea goes back
    expect((await ok(call('POST', G(g.t, `orders/${o1.id}/cancel`), {}))).status).toBe('CANCELLED');   // asking twice is harmless
    expect((await ok(call('GET', R(w, 'fnb/orders?status=CANCELLED'), O))).items.find((x: any) => x.id === o1.id).cancelReason).toBe('Cancelled by the guest');

    // a staff order shows on the guest's page, but only the desk can change it
    const st = await ok(call('POST', R(w, 'fnb/orders'), O, { reservationRoomId: g.b.line, lines: [{ menuItemId: beer }] }), 201);
    const shown = (await page(g.t)).roomService.orders.find((x: any) => x.id === st.id);
    expect(shown).toMatchObject({ placedByYou: false, canCancel: false });
    await code(call('POST', G(g.t, `orders/${st.id}/cancel`), {}), 409, 'CALL_THE_DESK');

    // no more than six orders an hour, even when they are taken back
    for (const x of (await ok(call('GET', G(g.t, 'orders'), {}))).items.filter((x: any) => x.canCancel)) await ok(call('POST', G(g.t, `orders/${x.id}/cancel`), {}));
    for (let k = 0; k < 3; k++) await ok(place(g.t, { lines: [{ menuItemId: cake }] }), 201);
    const mine = (await ok(call('GET', G(g.t, 'orders'), {}))).items.filter((x: any) => x.canCancel);
    await ok(call('POST', G(g.t, `orders/${mine[0].id}/cancel`), {}));
    await code(place(g.t, { lines: [{ menuItemId: cake }] }), 409, 'TOO_MANY_ORDERS');

    // the guest does not leave with orders still open: the desk says what became of each. Then the orders stay on the page, but no more can be placed
    const leave = () => call('POST', u(w, `reservations/${g.b.id}/rooms/${g.b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere', reason: 'Plans changed' });
    const open = (await code(leave(), 409, 'FOOD_OPEN')).food as Array<{ id: string }>; expect(open.map((x) => x.id).sort()).toEqual([st.id, ...mine.slice(1).map((x: any) => x.id)].sort());
    for (const x of open) await ok(call('POST', R(w, `fnb/orders/${x.id}/at-check-out`), O, x.id === st.id ? { had: true } : { had: false, reason: 'the guest left first' }));
    await ok(leave());
    const p = (await page(g.t)).roomService;
    expect(p.canOrder).toBe(false); expect(p.orders.length).toBeGreaterThan(0);
    await code(call('GET', G(g.t, 'menu'), {}), 409, 'NOT_IN_HOUSE');
  });

  it('a menu served only at some hours cannot be ordered outside them, and a paused outlet takes no orders', async () => {
    const w = await sunset();
    const s = await outletWith(w, 'Dinner', { guestOrders: true, menu: { availableFrom: '18:00', availableTo: '23:00' } });
    const bbq = await dish(w, s.cat, { name: 'Seekh kebab', price: '900' });
    const g = await guestIn(w); await g.checkIn();
    const m = await ok(call('GET', G(g.t, 'menu'), {}));
    expect(m.outlets[0].menus[0]).toMatchObject({ availableFrom: '18:00', availableTo: '23:00' });
    expect(m.outlets[0].menus[0].categories[0].items[0]).toMatchObject({ orderable: false, unavailableReason: 'NOT_NOW' });
    await code(place(g.t, { lines: [{ menuItemId: bbq }] }), 422, 'ITEM_NOT_ORDERABLE');
    at('2026-11-05', '19:30');
    await ok(place(g.t, { lines: [{ menuItemId: bbq }] }), 201);

    await ok(call('PATCH', R(w, `outlets/${s.outlet}`), O, { status: 'INACTIVE' }));
    expect((await ok(call('GET', R(w, 'outlets'), O))).items.find((o: any) => o.id === s.outlet)).toMatchObject({ guestOrders: true, kind: 'RESTAURANT', status: 'INACTIVE' });   // pausing changes nothing else
    expect((await page(g.t)).roomService).toMatchObject({ offered: false, canOrder: false });
    await code(call('GET', G(g.t, 'menu'), {}), 404, 'NO_ROOM_SERVICE');
  });

  it('changing one thing on a menu record leaves the rest as it was', async () => {
    const w = await sunset();
    const s = await outletWith(w, 'Lounge');
    await ok(call('PATCH', R(w, `outlets/${s.outlet}`), O, { kind: 'ROOM_SERVICE', sortOrder: 4 }));
    await ok(call('PATCH', R(w, `outlets/${s.outlet}`), O, { guestOrders: true }));
    expect((await ok(call('GET', R(w, 'outlets'), O))).items.find((o: any) => o.id === s.outlet)).toMatchObject({ kind: 'ROOM_SERVICE', sortOrder: 4, guestOrders: true });
    const grp = (await ok(call('POST', R(w, 'modifier-groups'), O, { name: 'Sauces', minSelect: 0, maxSelect: 1 }), 201)).id as string;
    const opt = (await ok(call('POST', R(w, `modifier-groups/${grp}/options`), O, { name: 'Garlic mayo', priceDelta: '80', sortOrder: 3 }), 201)).id as string;
    await ok(call('PATCH', R(w, `modifier-groups/${grp}/options/${opt}`), O, { active: false }));
    await ok(call('PATCH', R(w, `modifier-groups/${grp}/options/${opt}`), O, { active: true }));
    const o = (await ok(call('GET', R(w, 'modifier-groups'), O))).items.find((x: any) => x.id === grp).options[0];
    expect(o).toMatchObject({ priceDelta: expect.objectContaining({ amount: '80.00' }), sortOrder: 3, active: true });
    const d = await dish(w, s.cat, { name: 'Fries', price: '300', availability: 'SOLD_OUT', dietary: ['VEGETARIAN'], maxQuantity: 5 });
    const v = (await ok(call('GET', R(w, `menu-items/${d}`), O))).version;
    await ok(call('PATCH', R(w, `menu-items/${d}`), O, { name: 'Masala fries', version: v }));
    expect(await ok(call('GET', R(w, `menu-items/${d}`), O))).toMatchObject({ name: 'Masala fries', availability: 'SOLD_OUT', dietary: ['VEGETARIAN'], maxQuantity: 5 });
  });

  it('what waits for the head chef, or was refused, stays between the staff; the guest sees it once it is approved', async () => {
    const w = await sunset(); const g = await guestIn(w); await g.checkIn(); const cook = await staff(w, 'kitchen_cook'); const stay = (await ok(call('GET', R(w, 'fnb/in-house'), O))).items[0].reservationRoomId as string;
    const ask = (name: string) => ok(call('POST', R(w, 'fnb/orders'), cook.h, { reservationRoomId: stay, lines: [{ name, price: '350' }] }), 201);
    const seen = async () => (await ok(call('GET', G(g.t, 'orders'), {}))).items.map((x: any) => `${x.lines[0].name} ${x.status}`);
    const yes = await ask('Khichdi'); const no = await ask('Lobster'); expect(await seen()).toEqual([]);
    await ok(call('POST', R(w, `fnb/orders/${yes.id}/approve`), O)); await ok(call('POST', R(w, `fnb/orders/${no.id}/refuse`), O, { reason: 'We have none' })); expect(await seen()).toEqual(['Khichdi NEW']);
  });
});
