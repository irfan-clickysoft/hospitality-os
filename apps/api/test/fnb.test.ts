import { randomUUID } from 'node:crypto';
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
const key = () => ({ 'idempotency-key': `na-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'fnb'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `NA${++n}`, name: `Audit ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@fnb.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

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


const F = (w: W, tail: string) => u(w, `fnb/${tail}`);
async function inHouse(w: W) {
  at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
  const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, b, '101');
  const stay = (await ok(call('GET', F(w, 'in-house'), O))).items.find((x: any) => x.room === '101');
  return { b, stay };
}
const item = (w: W, o: Record<string, unknown> = {}) => ok(call('POST', F(w, 'menu'), O, { category: 'Mains', name: `Dish ${++n}`, price: '800', ...o }), 201);
const bal = async (w: W, b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio.balance.amount as string;

describe('kitchen and room service', () => {
  it('a menu per property: items have a price and an Urdu name, can be switched off, and are unique; only managers of the kitchen change it', async () => {
    const w = await sunset(); const cook = await staff(w, 'kitchen_cook'); const chef = await staff(w, 'head_chef');
    const karahi = await item(w, { name: 'Chicken karahi', nameUr: 'چکن کڑاہی', price: '1800' });
    expect(karahi).toMatchObject({ price: { amount: '1800.00' }, nameUr: 'چکن کڑاہی', active: true });
    await code(call('POST', F(w, 'menu'), cook.h, { category: 'Mains', name: 'Sneaky', price: '1' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', F(w, 'menu'), chef.h, { category: 'Mains', name: 'chicken KARAHI', price: '1' }), 409, 'DUPLICATE');
    const tea = await item(w, { category: 'Drinks', name: 'Doodh patti', price: '150' });
    await code(call('PATCH', F(w, `menu/${tea.id}`), cook.h, { price: '1', version: tea.version }), 403, 'PERMISSION_DENIED');
    await code(call('PATCH', F(w, `menu/${tea.id}`), cook.h, { active: false, version: tea.version }), 403, 'PERMISSION_DENIED');
    expect(await ok(call('PATCH', F(w, `menu/${tea.id}`), chef.h, { price: '180', version: tea.version }))).toMatchObject({ price: { amount: '180.00' }, version: tea.version + 1 });
    await code(call('PATCH', F(w, `menu/${tea.id}`), chef.h, { price: '1', version: tea.version }), 412, 'VERSION_CONFLICT');
    await ok(call('PATCH', F(w, `menu/${tea.id}`), chef.h, { active: false, version: tea.version + 1 }));
    expect((await ok(call('GET', F(w, 'menu'), cook.h))).items.map((x: any) => x.name)).toEqual(['Chicken karahi']);
    expect((await ok(call('GET', F(w, 'menu?all=true'), chef.h))).items).toHaveLength(2);
  });

  it('an order for a guest in the house goes through the kitchen; the bill is charged item by item when it is delivered (not before), once', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w);
    const karahi = await item(w, { name: 'Karahi', price: '1800' }); const naan = await item(w, { category: 'Bread', name: 'Naan', price: '60' }); const free = await item(w, { category: 'Bread', name: 'Complimentary dates', price: '0' });
    const chef = await staff(w, 'kitchen_cook'); const waiter = await staff(w, 'kitchen_support');
    const order = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, note: 'No chillies', lines: [{ menuItemId: karahi.id, quantity: 1 }, { menuItemId: naan.id, quantity: 4, note: 'hot' }, { menuItemId: free.id, quantity: 1 }] }), 201);
    expect(order).toMatchObject({ status: 'NEW', room: '101', total: { amount: '2040.00' }, number: expect.stringMatching(/-FB00001$/) });
    expect(order.lines.map((l: any) => [l.name, l.quantity, l.total.amount])).toEqual(expect.arrayContaining([['Karahi', 1, '1800.00'], ['Naan', 4, '240.00']]));
    expect(await bal(w, b)).toBe('0.00');                                                              // nothing is charged yet
    // changing the menu afterwards does not change an order already taken
    const k0 = await ok(call('GET', F(w, 'menu?all=true'), O)); const kv = k0.items.find((x: any) => x.name === 'Karahi');
    await ok(call('PATCH', F(w, `menu/${kv.id}`), O, { price: '2500', version: kv.version }));
    expect((await ok(call('GET', F(w, 'orders'), chef.h))).items[0].total.amount).toBe('2040.00');
    await code(call('POST', F(w, `orders/${order.id}/deliver`), waiter.h, {}), 409, 'NOT_READY');          // the kitchen has not finished
    await code(call('POST', F(w, `orders/${order.id}/prepare`), waiter.h, {}), 403, 'PERMISSION_DENIED');
    expect(await ok(call('POST', F(w, `orders/${order.id}/prepare`), chef.h, {}))).toMatchObject({ status: 'PREPARING' });
    await code(call('POST', F(w, `orders/${order.id}/prepare`), chef.h, {}), 409, 'WRONG_STATE');
    expect(await ok(call('POST', F(w, `orders/${order.id}/ready`), chef.h, {}))).toMatchObject({ status: 'READY' });
    const done = await ok(call('POST', F(w, `orders/${order.id}/deliver`), waiter.h, {}));
    expect(done).toMatchObject({ status: 'DELIVERED', businessDate: '2026-11-05' }); expect(done.lines.filter((l: any) => l.posted)).toHaveLength(2);   // the free item has nothing to post
    expect(await bal(w, b)).toBe('2040.00');
    const f = await ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
    const fnb = f.postings.filter((p: any) => p.txnCode === 'FNB');
    expect(fnb.map((p: any) => p.amount.amount).sort()).toEqual(['1800.00', '240.00']); expect(fnb[0].description).toContain('-FB00001 ·');
    await code(call('POST', F(w, `orders/${order.id}/deliver`), waiter.h, {}), 409, 'WRONG_STATE');          // never charged twice
    await code(call('POST', F(w, `orders/${order.id}/cancel`), O, { reason: 'Guest changed mind' }), 409, 'ALREADY_DELIVERED');
    expect(await bal(w, b)).toBe('2040.00');
    expect((await ok(call('GET', F(w, 'orders'), chef.h))).items).toHaveLength(0);                           // the open queue is empty
    expect((await ok(call('GET', F(w, 'orders?status=DELIVERED'), chef.h))).items).toHaveLength(1);
    expect((await ok(call('GET', F(w, `reservations/${b.id}/orders`), O))).items).toHaveLength(1);
    expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
  });

  it('only guests in the house can order; unavailable items are refused; a cancelled order is never charged; a manager can deliver straight from the kitchen queue; a closed bill refuses delivery', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w);
    const dish = await item(w, { price: '500' }); const gone = await item(w, { price: '100' });
    await ok(call('PATCH', F(w, `menu/${gone.id}`), O, { active: false, version: gone.version }));
    const arriving = await book(w, { arrival: '2026-11-06', departure: '2026-11-07' });
    const arrivingLine = (await ok(call('GET', u(w, `reservations/${arriving.id}`), O))).lines[0].id;
    await code(call('POST', F(w, 'orders'), O, { reservationRoomId: arrivingLine, lines: [{ menuItemId: dish.id }] }), 422, 'NOT_IN_HOUSE');
    await code(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: gone.id }] }), 422, 'MENU_ITEM_UNAVAILABLE');
    await code(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: '11111111-1111-4111-8111-111111111111' }] }), 422, 'MENU_ITEM_INVALID');
    await code(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [] }), 400, 'VALIDATION_FAILED');
    const o1 = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id, quantity: 2 }] }), 201);
    await code(call('POST', F(w, `orders/${o1.id}/cancel`), O, { reason: 'x' }), 400, 'VALIDATION_FAILED');
    expect(await ok(call('POST', F(w, `orders/${o1.id}/cancel`), O, { reason: 'Guest not in the room' }))).toMatchObject({ status: 'CANCELLED', cancelReason: 'Guest not in the room' });
    await code(call('POST', F(w, `orders/${o1.id}/ready`), O, {}), 409, 'WRONG_STATE'); expect(await bal(w, b)).toBe('0.00');
    const o2 = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 201);
    expect(await ok(call('POST', F(w, `orders/${o2.id}/deliver`), O, {}))).toMatchObject({ status: 'DELIVERED' });          // the owner (fnb.manage) may deliver from NEW
    expect(await bal(w, b)).toBe('500.00');
    // a closed bill refuses new orders
    const o3 = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 201);
    await adminDb.updateTable('folio').set({ status: 'CLOSED' }).where('reservation_id', '=', b.id).execute();
    await code(call('POST', F(w, `orders/${o3.id}/deliver`), O, {}), 409, 'FOLIO_NOT_OPEN');
    await code(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 409, 'FOLIO_NOT_OPEN');
    const clerk = await staff(w, 'cashier');
    await code(call('GET', F(w, 'orders'), clerk.h), 403, 'PERMISSION_DENIED');
  });

  it('something that is not on the menu: the head chef names and prices it in an order; the desk, a helper and a half-filled line cannot', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w); const naan = await item(w, { category: 'Bread', name: 'Naan', price: '60' });
    const chef = await staff(w, 'head_chef'); const helper = await staff(w, 'kitchen_support'); const desk = await staff(w, 'front_desk_agent');
    const lines = [{ menuItemId: naan.id, quantity: 2 }, { name: 'Khichdi for a sick child', price: '350', quantity: 1, note: 'very soft' }];
    for (const h of [helper.h, desk.h]) await code(call('POST', F(w, 'orders'), h, { reservationRoomId: stay.reservationRoomId, lines }), 403, 'PERMISSION_DENIED');
    for (const bad of [{ name: 'No price' }, { price: '100' }, { menuItemId: naan.id, name: 'Both', price: '100' }, { name: 'Below zero', price: '-5' }]) expect((await call('POST', F(w, 'orders'), chef.h, { reservationRoomId: stay.reservationRoomId, lines: [bad] })).statusCode, JSON.stringify(bad)).toBe(400);
    const o = await ok(call('POST', F(w, 'orders'), chef.h, { reservationRoomId: stay.reservationRoomId, lines }), 201);
    expect(o).toMatchObject({ status: 'NEW', total: { amount: '470.00' } });
    expect(o.lines.find((l: any) => !l.menuItemId)).toMatchObject({ name: 'Khichdi for a sick child', quantity: 1, total: { amount: '350.00' }, note: 'very soft' });
    // it goes the same way as any order: accepted, ready, delivered, and only then on the bill
    for (const step of ['prepare', 'ready', 'deliver']) { expect(await bal(w, b)).toBe('0.00'); await ok(call('POST', F(w, `orders/${o.id}/${step}`), chef.h, {})); }
    expect(await bal(w, b)).toBe('470.00');
    // an order of only that also works
    await ok(call('POST', F(w, 'orders'), chef.h, { reservationRoomId: stay.reservationRoomId, lines: [lines[1]] }), 201);
  });

  it('the head chef adds a charge for something already given: on the bill at once, as food, with a number of its own; not for a guest who is not here, a closed bill, or a price of nothing', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w);
    const chef = await staff(w, 'head_chef'); const helper = await staff(w, 'kitchen_support'); const desk = await staff(w, 'front_desk_agent');
    const charge = (x: any, h: Record<string, string>, body: unknown, key = randomUUID()) => call('POST', F(x, 'charges'), { ...h, 'idempotency-key': key }, body);
    const body = { reservationRoomId: stay.reservationRoomId, name: 'Extra plate of fruit', price: '450.50', quantity: 2 };
    for (const h of [helper.h, desk.h]) await code(call('POST', F(w, 'charges'), h, body), 403, 'PERMISSION_DENIED');
    expect((await charge(w, chef.h, { ...body, price: '0' })).statusCode).toBe(400);
    await code(call('POST', F(w, 'charges'), chef.h, body), 400, 'IDEMPOTENCY_KEY_REQUIRED');
    const key = randomUUID(); const o = await ok(charge(w, chef.h, body, key), 201);
    // pressed again after a lost answer: the same charge comes back, and the guest is not billed twice; the same key for something else is refused
    expect((await ok(charge(w, chef.h, body, key))).id).toBe(o.id); await code(charge(w, chef.h, { ...body, quantity: 3 }, key), 422, 'IDEMPOTENCY_KEY_REUSED');
    expect(o).toMatchObject({ status: 'DELIVERED', room: '101', total: { amount: '901.00' }, businessDate: '2026-11-05', number: expect.stringMatching(/-FB00001$/) });
    expect(o.lines).toEqual([expect.objectContaining({ menuItemId: null, name: 'Extra plate of fruit', quantity: 2, posted: true })]);
    expect(await bal(w, b)).toBe('901.00');
    const bill = await folioOf(w, b); const posted = bill.postings.filter((x: any) => x.txnCode === 'FNB');
    expect(posted).toHaveLength(1); expect(posted[0]).toMatchObject({ amount: { amount: '901.00' }, description: expect.stringContaining('Extra plate of fruit') });
    // paid digitally, it is taxed at the digital rate like other food
    await ok(charge(w, chef.h, { ...body, name: 'Ice bucket', price: '100', quantity: 1, payDigitally: true }), 201);
    expect((await folioOf(w, b)).postings.filter((x: any) => x.txnCode === 'FNB_DIGITAL')).toHaveLength(1);
    // it is on the list of all orders, not in what is still to do, and cannot be cancelled from the kitchen
    expect((await ok(call('GET', F(w, 'orders'), chef.h))).items).toHaveLength(0);
    expect((await ok(call('GET', F(w, 'orders?status=ALL'), chef.h))).items).toHaveLength(2);
    await code(call('POST', F(w, `orders/${o.id}/cancel`), chef.h, { reason: 'wrong room' }), 409, 'ALREADY_DELIVERED');
    // a room of another branch, and a guest who has left
    const other = await sunset(); const chef2 = await staff(other, 'head_chef');
    await code(charge(other, chef2.h, body), 422, 'NOT_IN_HOUSE');
    await code(charge(w, chef2.h, body), 403, 'PERMISSION_DENIED');
    at('2026-11-07', '10:00'); await setBd(w, '2026-11-07'); await checkOut(w, b); await code(charge(w, chef.h, body), 422, 'NOT_IN_HOUSE');
    expect((await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', o.id).execute()).map((x) => x.action)).toContain('fnb.charge');
  });

  describe('what a cook sells that is not on the menu waits for the head chef or a manager', () => {
    const khichdi = { name: 'Khichdi for a sick child', price: '350', quantity: 1 }; const fruit = { name: 'Extra plate of fruit', price: '450', quantity: 2 };
    const bell = async (w: W, h: Record<string, string>, kind = 'FOOD_TO_APPROVE') => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((x: any) => x.kind === kind);
    const act = (w: W, id: string, step: string, h: Record<string, string>, body: unknown = {}) => call('POST', F(w, `orders/${id}/${step}`), h, body);
    async function kitchen() {
      const w = await sunset(); const { b, stay } = await inHouse(w); const room = { reservationRoomId: stay.reservationRoomId as string };
      const [cook, chef, manager, helper, desk] = [await staff(w, 'kitchen_cook'), await staff(w, 'head_chef'), await staff(w, 'general_manager'), await staff(w, 'kitchen_support'), await staff(w, 'front_desk_agent')];
      return { w, b, room, cook, chef, manager, helper, desk, order: (h: Record<string, string>, lines: unknown[]) => ok(call('POST', F(w, 'orders'), h, { ...room, lines }), 201),
        charge: (h: Record<string, string>, k = randomUUID()) => call('POST', F(w, 'charges'), { ...h, 'idempotency-key': k }, { ...room, ...fruit }) };
    }

    it('an order: nobody cooks, hands over or bills it before it is approved, and only they can approve it; then it goes the usual way', async () => {
      const { w, b, cook, chef, manager, helper, desk, order } = await kitchen(); const naan = await item(w, { category: 'Bread', name: 'Naan', price: '60' });
      expect((await order(cook.h, [{ menuItemId: naan.id }]))).toMatchObject({ status: 'NEW', approval: null });                       // from the menu: as before
      const o = await order(cook.h, [{ menuItemId: naan.id, quantity: 2 }, khichdi]);
      expect(o).toMatchObject({ status: 'TO_APPROVE', alreadyGiven: false, approval: { state: 'WAITING', decidedBy: null }, total: { amount: '470.00' } }); expect(o.approval.askedBy).toBeTruthy();
      for (const h of [cook.h, chef.h, manager.h]) for (const step of ['prepare', 'ready', 'deliver']) await code(act(w, o.id, step, h), 409, 'FOOD_NOT_APPROVED');
      for (const h of [cook.h, helper.h, desk.h]) { await code(act(w, o.id, 'approve', h), 403, 'PERMISSION_DENIED'); await code(act(w, o.id, 'refuse', h, { reason: 'too dear' }), 403, 'PERMISSION_DENIED'); }
      // the people who can decide are told, with what it is and what it costs; the cook is not, and the kitchen is not asked to accept it yet
      for (const h of [chef.h, manager.h]) expect(await bell(w, h)).toEqual([expect.objectContaining({ id: `FOOD_TO_APPROVE:${o.id}`, level: 'ACTION', roomNumber: '101', title: '1 × Khichdi for a sick child', amount: { amount: '470.00', currency: 'PKR' } })]);
      for (const h of [cook.h, helper.h, desk.h]) expect(await bell(w, h)).toEqual([]);
      expect((await bell(w, cook.h, 'ROOM_SERVICE_ORDER')).map((x: any) => x.id)).not.toContain(`ROOM_SERVICE_ORDER:${o.id}`);
      expect((await ok(call('GET', F(w, 'orders'), cook.h))).items.map((x: any) => x.status).sort()).toEqual(['NEW', 'TO_APPROVE']);
      const yes = await ok(act(w, o.id, 'approve', manager.h)); expect(yes).toMatchObject({ status: 'NEW', approval: { state: 'APPROVED' } }); expect(yes.approval.decidedBy).toBeTruthy(); expect(await bell(w, chef.h)).toEqual([]);
      await code(act(w, o.id, 'approve', chef.h), 409, 'ALREADY_DECIDED'); await code(act(w, o.id, 'refuse', chef.h, { reason: 'changed my mind' }), 409, 'ALREADY_DECIDED');
      for (const step of ['prepare', 'ready', 'deliver']) { expect(await bal(w, b)).toBe('0.00'); await ok(act(w, o.id, step, cook.h)); }
      expect(await bal(w, b)).toBe('470.00');
      expect((await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', o.id).execute()).map((x) => x.action)).toEqual(expect.arrayContaining(['fnb.order_create', 'fnb.order_approve']));
      // the head chef and the managers set the prices anyway: theirs do not wait
      for (const h of [chef.h, manager.h]) expect(await order(h, [khichdi])).toMatchObject({ status: 'NEW', approval: null });
    });

    it('a charge: on the bill when it is approved, on that day, once; pressed twice it is still one request', async () => {
      const { w, b, cook, chef, charge } = await kitchen(); const k = randomUUID();
      const o = await ok(charge(cook.h, k), 201); expect(o).toMatchObject({ status: 'TO_APPROVE', alreadyGiven: true, businessDate: null, total: { amount: '900.00' }, lines: [expect.objectContaining({ posted: false })] });
      expect((await ok(charge(cook.h, k))).id).toBe(o.id); expect(await bell(w, chef.h)).toHaveLength(1); expect(await bal(w, b)).toBe('0.00');
      await setBd(w, '2026-11-06');
      const done = await Promise.all([act(w, o.id, 'approve', chef.h), act(w, o.id, 'approve', chef.h)]); expect(done.map((x) => x.statusCode).sort()).toEqual([200, 409]);
      expect((await ok(call('GET', F(w, 'orders?status=DELIVERED'), cook.h))).items).toEqual([expect.objectContaining({ id: o.id, businessDate: '2026-11-06', approval: expect.objectContaining({ state: 'APPROVED' }) })]);
      const posted = (await folioOf(w, b)).postings.filter((x: any) => x.txnCode === 'FNB'); expect(posted).toHaveLength(1); expect(posted[0]).toMatchObject({ amount: { amount: '900.00' }, businessDate: '2026-11-06' });
    });

    it('refused: never on the bill, the cook sees who said no and why, and a dish that was counted down can be sold again; the cook may also take it back', async () => {
      const { w, b, cook, chef, manager, order, charge } = await kitchen(); const cake = await item(w, { category: 'Sweets', name: 'Cake', price: '300' });
      const left = async () => (await adminDb.selectFrom('menu_item').select('limited_quantity').where('id', '=', cake.id).executeTakeFirstOrThrow()).limited_quantity;
      await adminDb.updateTable('menu_item').set({ availability: 'LIMITED', limited_quantity: 5 } as never).where('id', '=', cake.id).execute();
      const o = await order(cook.h, [{ menuItemId: cake.id, quantity: 2 }, khichdi]); expect(await left()).toBe(3);
      expect((await act(w, o.id, 'refuse', manager.h)).statusCode).toBe(400);                                                         // a reason is needed
      expect(await ok(act(w, o.id, 'refuse', manager.h, { reason: 'Charge 250 for it' }))).toMatchObject({ status: 'CANCELLED', cancelReason: 'Charge 250 for it', approval: { state: 'REFUSED' } }); expect(await left()).toBe(5);
      const q = await ok(call('GET', F(w, 'orders'), cook.h)); expect(q.items).toEqual([]); expect(q.refused).toEqual([expect.objectContaining({ id: o.id, cancelReason: 'Charge 250 for it' })]); expect(q.refused[0].approval.decidedBy).toBeTruthy();
      testClock.set(Date.now()); await adminDb.updateTable('fnb_order').set({ approval_at: new Date(Date.now() - 61 * 60_000) } as never).where('id', '=', o.id).execute(); expect((await ok(call('GET', F(w, 'orders'), cook.h))).refused).toEqual([]);
      for (const step of ['prepare', 'deliver']) await code(act(w, o.id, step, chef.h), 409, 'WRONG_STATE');
      const c = await ok(charge(cook.h), 201); expect(await ok(act(w, c.id, 'cancel', cook.h, { reason: 'wrong room' }))).toMatchObject({ status: 'CANCELLED', approval: { state: 'WITHDRAWN' } }); await code(act(w, c.id, 'approve', chef.h), 409, 'ALREADY_DECIDED');
      expect(await bal(w, b)).toBe('0.00');
    });

    it('the guest cannot be checked out while it waits: afterwards the bill is closed and nobody could add it', async () => {
      const { w, b, cook, chef, charge } = await kitchen(); at('2026-11-07', '10:00'); await setBd(w, '2026-11-07');
      const o = await ok(charge(cook.h), 201); const preview = async () => (await ok(call('GET', u(w, `reservations/${b.id}/rooms/${b.line}/check-out-preview`), O))).foodToApprove;
      expect(await preview()).toEqual([{ id: o.id, number: o.number, room: '101', what: '2 × Extra plate of fruit', total: { amount: '900.00', currency: 'PKR' } }]);
      const refused = await code(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }), 409, 'FOOD_TO_APPROVE'); expect(refused.message ?? refused.detail ?? '').toContain('Extra plate of fruit');
      await ok(act(w, o.id, 'approve', chef.h)); expect(await preview()).toEqual([]); await checkOut(w, b);
      expect((await folioOf(w, b)).postings.filter((x: any) => x.txnCode === 'FNB')).toHaveLength(1);
    });

    it('a cook of one branch gets nothing approved by the head chef of another', async () => {
      const { w, cook, charge } = await kitchen(); const o = await ok(charge(cook.h), 201); const other = await sunset(); const stranger = await staff(other, 'head_chef');
      await code(act(w, o.id, 'approve', stranger.h), 403, 'PERMISSION_DENIED'); expect((await call('POST', F(other, `orders/${o.id}/approve`), stranger.h, {})).statusCode).toBe(404); expect(await bell(other, stranger.h)).toEqual([]);
    });
  });

  describe('a guest leaves while the kitchen still has orders nobody marked as handed over', () => {
    const act = (w: W, id: string, step: string, h: Record<string, string>, body: unknown = {}) => call('POST', F(w, `orders/${id}/${step}`), h, body);
    const waiting = async (w: W, b: { id: string; line: string }, h: Record<string, string>) => (await ok(call('GET', u(w, `reservations/${b.id}/rooms/${b.line}/check-out-preview`), h))).foodOpen;
    const out = (w: W, b: { id: string; line: string }, h: Record<string, string>, body: unknown = {}) => call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), h, body);
    const last = async (w: W) => { at('2026-11-07', '10:00'); await setBd(w, '2026-11-07'); };

    it('a guest who paid for the room cannot leave until the front desk has said for each order whether they had it: on the bill, or cancelled', async () => {
      const w = await sunset(); const { b, stay } = await inHouse(w); const desk = await staff(w, 'front_desk_agent'); const cook = await staff(w, 'kitchen_cook');
      const karahi = await item(w, { name: 'Karahi', price: '1800' }); const naan = await item(w, { category: 'Bread', name: 'Naan', price: '60' });
      await adminDb.updateTable('menu_item').set({ availability: 'LIMITED', limited_quantity: 10 }).where('id', '=', naan.id).execute();
      const order = (id: string, quantity: number) => ok(call('POST', F(w, 'orders'), desk.h, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: id, quantity }] }), 201);
      const ready = await order(karahi.id, 1); await ok(act(w, ready.id, 'prepare', cook.h)); await ok(act(w, ready.id, 'ready', cook.h));
      const cooking = await order(karahi.id, 2); await ok(act(w, cooking.id, 'prepare', cook.h)); const never = await order(naan.id, 4);
      await last(w); await ok(call('POST', u(w, 'cashier/sessions'), O, { openingFloat: '0' }), 201);
      await ok(call('POST', u(w, `reservations/${b.id}/payments`), O, { method: 'CASH', amount: (await folioOf(w, b)).projection.balanceLeavingToday.amount }, key()), 201);
      expect(await waiting(w, b, desk.h)).toEqual([
        { id: ready.id, number: ready.number, room: '101', what: '1 × Karahi', total: { amount: '1800.00', currency: 'PKR' }, status: 'READY' },
        { id: cooking.id, number: cooking.number, room: '101', what: '2 × Karahi', total: { amount: '3600.00', currency: 'PKR' }, status: 'PREPARING' },
        { id: never.id, number: never.number, room: '101', what: '4 × Naan', total: { amount: '240.00', currency: 'PKR' }, status: 'NEW' }]);
      const refused = await code(out(w, b, desk.h), 409, 'FOOD_OPEN'); expect(refused.message ?? refused.detail ?? '').toContain('1 × Karahi (1800.00)'); expect(refused.food).toHaveLength(3);
      await code(out(w, b, OM, { balanceReason: 'the owner says so' }), 409, 'FOOD_OPEN');                                               // nor with something still owed: it would not be in what is owed
      // the guest had it, whether or not the kitchen ever marked it ready: on the bill once, by the person at the desk
      expect(await ok(act(w, ready.id, 'at-check-out', desk.h, { had: true }))).toMatchObject({ status: 'DELIVERED', businessDate: '2026-11-07' });
      await ok(act(w, cooking.id, 'at-check-out', desk.h, { had: true })); await code(act(w, cooking.id, 'at-check-out', desk.h, { had: true }), 409, 'ALREADY_DELIVERED'); await code(act(w, cooking.id, 'at-check-out', desk.h, { had: false, reason: 'pressed the wrong one' }), 409, 'ALREADY_DELIVERED');
      expect((await folioOf(w, b)).postings.filter((x: any) => x.txnCode === 'FNB').map((x: any) => x.amount.amount).sort()).toEqual(['1800.00', '3600.00']);
      expect((await adminDb.selectFrom('fnb_order').select('delivered_by').where('id', '=', cooking.id).executeTakeFirstOrThrow()).delivered_by).toBe(desk.id);
      // it never came: cancelled with the reason, nothing charged, and what was counted down can be sold again
      expect((await act(w, never.id, 'at-check-out', desk.h, { had: false })).statusCode).toBe(400);
      expect(await ok(act(w, never.id, 'at-check-out', desk.h, { had: false, reason: 'the guest left before it was made' }))).toMatchObject({ status: 'CANCELLED', cancelReason: 'the guest left before it was made' });
      expect((await adminDb.selectFrom('menu_item').select('limited_quantity').where('id', '=', naan.id).executeTakeFirstOrThrow()).limited_quantity).toBe(10);
      expect(await waiting(w, b, desk.h)).toEqual([]); await code(out(w, b, desk.h), 409, 'BALANCE_DUE');                             // now the food is owed like everything else
      await ok(call('POST', u(w, `reservations/${b.id}/payments`), O, { method: 'CASH', amount: '5400' }, key()), 201); await ok(out(w, b, desk.h));
      expect((await folioOf(w, b)).folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } }); expect((await ok(call('GET', F(w, 'orders'), cook.h))).items).toEqual([]);
      expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
    });

    it('an order placed in the same moment as the check-out either stops it or is refused: it never ends up on nobody’s bill', async () => {
      const w = await sunset(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05'); const dish = await item(w, { price: '500' }); const leavers: Array<{ id: string; line: string }> = [];
      for (const no of ['101', '102', '103']) { const b = await book(w); await checkIn(w, b, no); leavers.push(b); } await last(w);
      const order = (b: { line: string }) => call('POST', F(w, 'orders'), O, { reservationRoomId: b.line, lines: [{ menuItemId: dish.id }] });
      for (const b of leavers.slice(0, 2)) {
        const [o, c] = await Promise.all([order(b), out(w, b, OM, { balanceReason: 'test: settled elsewhere' })]);
        expect([[201, 409, 'FOOD_OPEN'], [422, 200, undefined]]).toContainEqual([o.statusCode, c.statusCode, c.json().code]);
      }
      // the check-out has begun and is not finished when the order comes in: the order waits for it, and is then refused
      const b = leavers[2]!; let asked!: ReturnType<typeof order>;
      await adminDb.transaction().execute(async (trx) => {
        await trx.selectFrom('reservation').select('id').where('id', '=', b.id).forUpdate().execute(); await trx.updateTable('reservation_room').set({ status: 'CHECKED_OUT' }).where('id', '=', b.line).execute();
        asked = order(b); void asked.then(() => undefined); await new Promise((r) => setTimeout(r, 400));
      });
      await code(asked, 422, 'NOT_IN_HOUSE');
    });

    it('only whoever checks guests out at this branch answers, and never for food that still waits for approval', async () => {
      const w = await sunset(); const { stay } = await inHouse(w); const dish = await item(w); const desk = await staff(w, 'front_desk_agent'); const cook = await staff(w, 'kitchen_cook'); const helper = await staff(w, 'kitchen_support');
      const o = await ok(call('POST', F(w, 'orders'), desk.h, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 201);
      const other = await sunset(); const stranger = await staff(other, 'front_desk_agent');
      for (const h of [cook.h, helper.h, stranger.h]) await code(act(w, o.id, 'at-check-out', h, { had: true }), 403, 'PERMISSION_DENIED');
      expect((await act(other, o.id, 'at-check-out', stranger.h, { had: true })).statusCode).toBe(404);
      await code(act(w, o.id, 'deliver', desk.h), 409, 'NOT_READY');                                                                    // away from the check-out it is still the kitchen that says it is ready
      const asked = await ok(call('POST', F(w, 'orders'), cook.h, { reservationRoomId: stay.reservationRoomId, lines: [{ name: 'Khichdi', price: '350', quantity: 1 }] }), 201);
      await code(act(w, asked.id, 'at-check-out', desk.h, { had: true }), 409, 'FOOD_NOT_APPROVED');
    });

    it('one room of a booking leaves: only its own orders are asked about, the others when their room goes', async () => {
      const w = await sunset(); at('2026-11-05', '10:00'); await setBd(w, '2026-11-05'); const dish = await item(w, { price: '500' });
      const q = (await ok(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' }))).options[0].quoteToken; const g = await ok(call('POST', '/v1/guests', O, { fullName: 'Party Guest', phone: '03001234567', nationality: 'PK' }), 201);
      const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q }, { quoteToken: q }] }, key()), 201); const [one, two] = r.lines.map((l: any) => ({ id: r.id as string, line: l.id as string }));
      await checkIn(w, one, '101'); await checkIn(w, two, '102');
      const o = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: two.line, lines: [{ menuItemId: dish.id }] }), 201); await last(w);
      expect(await waiting(w, one, O)).toEqual([]); await ok(out(w, one, O)); expect(await waiting(w, two, O)).toEqual([expect.objectContaining({ id: o.id, room: '102' })]);
      await code(out(w, two, OM, { balanceReason: 'test: settled elsewhere' }), 409, 'FOOD_OPEN'); await ok(act(w, o.id, 'at-check-out', O, { had: true })); await ok(out(w, two, OM, { balanceReason: 'test: settled elsewhere' }));
      expect((await folioOf(w, one)).postings.filter((x: any) => x.txnCode === 'FNB')).toHaveLength(1);
    });
  });

  it('an order goes to the new room when the guest changes room, by a move or an extension, and the kitchen sees which room it was ordered for; what was delivered stays where it was', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w); const dish = await item(w); const cook = await staff(w, 'kitchen_cook');
    const order = () => ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 201); const act = (id: string, step: string) => ok(call('POST', F(w, `orders/${id}/${step}`), O, {}));
    const eaten = await order(); for (const s of ['prepare', 'ready', 'deliver']) await act(eaten.id, s);
    const cooking = await order(); await act(cooking.id, 'prepare'); const asked = await ok(call('POST', F(w, 'orders'), cook.h, { reservationRoomId: stay.reservationRoomId, lines: [{ name: 'Khichdi', price: '350', quantity: 1 }] }), 201);
    const clean = () => adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('property_id', '=', w.pid).execute(); const move = async (room: string) => { await clean(); await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/move`), O, { roomId: w.room[room], reason: 'The AC does not work' })); };
    const rooms = async () => new Map<string, unknown>((await ok(call('GET', F(w, 'orders?status=ALL'), cook.h))).items.map((x: any) => [x.id, [x.room, x.movedFrom]]));
    await move('103'); let now = await rooms(); expect(now.get(eaten.id)).toEqual(['101', null]); for (const o of [cooking, asked]) expect(now.get(o.id)).toEqual(['103', '101']);
    const fresh = await order(); await clean(); await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/extend`), O, { departure: '2026-11-08', roomId: w.room['104'] })); now = await rooms();
    expect(now.get(cooking.id)).toEqual(['104', '101']); expect(now.get(fresh.id)).toEqual(['104', '103']);
    await move('101'); now = await rooms(); expect(now.get(cooking.id)).toEqual(['101', null]); expect(now.get(fresh.id)).toEqual(['101', '103']);     // back where it was ordered for: the ticket is right again
    expect((await ok(call('GET', u(w, 'inbox'), O))).items.find((x: any) => x.kind === 'FOOD_TO_APPROVE')).toMatchObject({ roomNumber: '101' });
  });

  it('a check-in is not undone while the kitchen still cooks for the room', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w); const dish = await item(w);
    const o = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: dish.id }] }), 201);
    const undo = () => call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/undo-check-in`), O, { reason: 'the wrong booking' });
    expect((await code(undo(), 409, 'FOOD_ON_THE_WAY')).food).toEqual([expect.objectContaining({ id: o.id })]);
    await ok(call('POST', F(w, `orders/${o.id}/cancel`), O, { reason: 'the wrong booking' })); await ok(undo()); expect((await ok(call('GET', F(w, 'orders'), O))).items).toEqual([]);
  });

  it('a cook has the kitchen’s work and nothing else: no repairs list, contractors, reports, bookings, bills or guests; they can still say that something is broken', async () => {
    const w = await sunset(); const { b } = await inHouse(w); await item(w, { name: 'Daal', price: '500' });
    for (const role of ['kitchen_cook', 'head_chef']) {
      const c = await staff(w, role);
      for (const tail of ['work-orders', 'work-orders/summary?by=vendor', 'maintenance-bills', 'maintenance-schedules', 'reservations', `reservations/${b.id}/folio`, 'today', 'cashier/shifts/current', 'companies']) expect([403, 404], `${role} ${tail}`).toContain((await call('GET', u(w, tail), c.h)).statusCode);
      expect((await call('GET', '/v1/maintenance/vendors', c.h)).statusCode).toBe(403);
      expect((await ok(call('GET', u(w, 'insights'), c.h))).items).toEqual([]);
      await ok(call('POST', u(w, 'work-orders'), c.h, { title: 'The freezer is not cooling', category: 'APPLIANCE', priority: 1, area: 'Kitchen' }), 201);
      for (const tail of ['orders', 'orders?status=ALL', 'in-house', 'menu?all=true']) await ok(call('GET', F(w, tail), c.h));
      for (const tail of ['outlets', 'recipes', 'stock-items', 'inbox']) await ok(call('GET', u(w, tail), c.h));
    }
  });

  it('the bell of the kitchen counts every order still to accept, also those the desk took; the desk hears only of the guests’ own', async () => {
    const w = await sunset(); const { stay } = await inHouse(w); const daal = await item(w, { name: 'Daal', price: '500' });
    const chef = await staff(w, 'kitchen_cook'); const desk = await staff(w, 'front_desk_agent');
    const o = await ok(call('POST', F(w, 'orders'), desk.h, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: daal.id }] }), 201);
    const bell = async (h: Record<string, string>) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((x: any) => x.kind === 'ROOM_SERVICE_ORDER');
    expect(await bell(chef.h)).toEqual([expect.objectContaining({ title: o.number, roomNumber: '101' })]); expect(await bell(desk.h)).toEqual([]);
    await ok(call('POST', F(w, `orders/${o.id}/prepare`), chef.h, {})); expect(await bell(chef.h)).toEqual([]);
  });
});
