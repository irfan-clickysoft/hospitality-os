import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D1, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): extras booked with the stay (09.16), an airport transfer with its
// pick-up details (09.05) and a package added to one booking on top of its rate (04.26). They reach the bill on their date through fixed charges.
const K = p1Kit('xtra');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const postings = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/folio`), O()))).postings as Array<{ type: string; txnCode: string; description: string; amount: { amount: string } }>;
const charges = async (w: W, id: string) => (await postings(w, id)).filter((p) => p.type === 'CHARGE').map((p) => [p.txnCode, p.amount.amount, p.description]);
const addon = (w: W, b: Record<string, unknown>) => ok(call('POST', u(w, 'addons'), O(), b), 201);
const PICKUP = { code: 'APT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'TRANSPORT_THIRDPARTY', price: '3000' };
const CAKE = { code: 'CAKE', name: 'Birthday cake', txnCode: 'FNB', price: '2000' };
const LATE = { code: 'LATE', name: 'Late check-out', txnCode: 'MISC', price: '1500', description: 'Keep the room until 4 pm' };

let taxed = 0;
/** Room tax of 16% and food tax of 5% for the hotel, approved by a second person as in real life. */
async function taxes(w: W) {
  const jur = `XT${++taxed}`;
  await adminDb.updateTable('property').set({ tax_jurisdiction: jur }).where('id', '=', w.pid).execute();
  const acc = await addUser(K.k.T.tenantId, `acc${taxed}@xtra.test`); await assignRole(K.k.T.tenantId, acc, 'accountant', 'TENANT', null);
  const A = as(K.k.T.tenantId, acc, { mfa: true });
  for (const [c, bp, on] of [[`XR${taxed}`, 1600, ['ROOM', 'ROOM_EXTRAS']], [`XF${taxed}`, 500, ['FNB']]] as const) {
    const made = await ok(call('POST', '/v1/tax/codes', A, { code: c, name: c, jurisdiction: jur, version: { rateBp: bp, appliesTo: on, effectiveFrom: '2026-01-01' } }), 201);
    await ok(call('POST', `/v1/tax/versions/${made.version.id}/approve`, K.k.OM, { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' }));
  }
}

describe('the list of extras', () => {
  it('keeps extras with a price and a charge code; only those who manage rates change it', async () => {
    const w = await hotel();
    const made = await addon(w, PICKUP);
    expect(made).toMatchObject({ code: 'APT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'TRANSPORT_THIRDPARTY', price: '3000.00', status: 'ACTIVE', version: 1 });
    await code(call('POST', u(w, 'addons'), O(), PICKUP), 409, 'DUPLICATE');
    await code(call('POST', u(w, 'addons'), O(), { ...CAKE, price: '0' }), 422, 'VALIDATION_FAILED');
    await code(call('POST', u(w, 'addons'), O(), { ...CAKE, txnCode: 'ROOM' }), 400, 'VALIDATION_FAILED');      // never the room itself
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('POST', u(w, 'addons'), desk, CAKE)).statusCode).toBe(403);
    const list = await ok(call('GET', u(w, 'addons'), desk));
    expect(list.items.map((a: any) => a.code)).toEqual(['APT']);
    expect(list.chargeCodes.map((c: any) => c.code)).toContain('TRANSPORT_THIRDPARTY');
    const v2 = await ok(call('PATCH', u(w, `addons/${made.id}`), O(), { price: '3500', version: 1 }));
    expect(v2).toMatchObject({ price: '3500.00', version: 2 });
    await code(call('PATCH', u(w, `addons/${made.id}`), O(), { name: 'Again', version: 1 }), 409, 'STALE');
  });
});

describe('extras booked with the stay', () => {
  it('books a pick-up with its flight, a cake and late check-out; the guest sees them in the total and each reaches the bill on its day', async () => {
    const w = await hotel(); await taxes(w); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const [pickup, cake, late] = [await addon(w, PICKUP), await addon(w, CAKE), await addon(w, LATE)];
    const off = await addon(w, { code: 'SPA', name: 'Spa visit', txnCode: 'MISC', price: '5000' });
    await ok(call('PATCH', u(w, `addons/${off.id}`), O(), { status: 'INACTIVE', version: 1 }));
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const lineId = r.lines[0].id;
    const desk = await staff(w, 'front_desk_agent');
    const x = (b: Record<string, unknown>, h = desk) => call('POST', u(w, `reservations/${r.id}/extras`), h, { lineId, ...b });

    const p = await ok(x({ addonId: pickup.id, serviceDate: '2026-11-05', serviceTime: '14:30', transfer: { flight: 'PK-301', place: 'Arrivals hall, gate 2', passengers: 2 } }), 201);
    expect(p).toMatchObject({ kind: 'TRANSFER', name: 'Airport pick-up', serviceDate: '2026-11-05', serviceTime: '14:30', quantity: 1, amount: { amount: '3000.00' }, onBill: { amount: '0.00' },
      transfer: { direction: 'ARRIVAL', flight: 'PK-301', place: 'Arrivals hall, gate 2', passengers: 2 }, cancelled: null });
    const c = await ok(x({ addonId: cake.id, serviceDate: '2026-11-06', note: 'Happy birthday Ayesha' }), 201);
    expect(c).toMatchObject({ kind: 'ITEM', note: 'Happy birthday Ayesha', transfer: null });
    await ok(x({ addonId: late.id, serviceDate: '2026-11-07' }), 201);                                                    // the day they leave: charged with the last night

    await code(x({ addonId: cake.id, serviceDate: '2026-11-08' }), 422, 'DATE_OUTSIDE_STAY');
    await code(x({ addonId: cake.id, serviceDate: '2026-11-04' }), 422, 'DATE_OUTSIDE_STAY');
    await code(x({ addonId: cake.id, serviceDate: '2026-11-06', transfer: { flight: 'X' } }), 422, 'VALIDATION_FAILED');
    await code(x({ addonId: off.id, serviceDate: '2026-11-06' }), 422, 'EXTRA_OFF');
    expect((await x({ addonId: cake.id, serviceDate: '2026-11-06' }, await staff(w, 'housekeeper'))).statusCode).toBe(403);

    // the desk's list of what to arrange: today and tomorrow unless asked otherwise, earliest first
    const day = await ok(call('GET', u(w, 'extras'), desk));
    expect(day).toMatchObject({ from: '2026-11-05', to: '2026-11-06' });
    expect(day.items.map((i: any) => [i.serviceDate, i.serviceTime, i.name, i.confirmationNo])).toEqual([['2026-11-05', '14:30', 'Airport pick-up', r.confirmationNo], ['2026-11-06', null, 'Birthday cake', r.confirmationNo]]);
    expect(day.items[0].transfer.flight).toBe('PK-301');
    expect((await ok(call('GET', `${u(w, 'extras')}?from=2026-11-05&to=2026-11-07`, desk))).items).toHaveLength(3);

    // the guest's page counts them: 24,000 of rooms and 6,500 of extras, with 16% on the rooms and 5% on the cake
    const token = (await ok(call('GET', u(w, `reservations/${r.id}/guest-link`), O()))).token;
    const price = (await call('GET', `/v1/guest/booking/${token}`)).json().pricing;
    expect(price.extras.map((e: any) => [e.name, e.on, e.amount.amount])).toEqual([['Airport pick-up', '2026-11-05', '3000.00'], ['Birthday cake', '2026-11-06', '2000.00'], ['Late check-out', '2026-11-07', '1500.00']]);
    expect(price.extras[0].transfer).toEqual({ direction: 'ARRIVAL', flight: 'PK-301', place: 'Arrivals hall, gate 2' });
    expect(price).toMatchObject({ roomTotal: { amount: '24000.00' }, extrasTotal: { amount: '6500.00' }, taxTotal: { amount: '3940.00' }, total: { amount: '34440.00' }, balance: { amount: '34440.00' }, other: null });

    // each posts once, on its night; a drop-off or late check-out on the day they leave goes with the last night
    await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w);
    expect(await charges(w, r.id)).toEqual([['ROOM', '12000.00', 'Room 2026-11-05'], ['TRANSPORT_THIRDPARTY', '3000.00', 'Airport pick-up (2026-11-05)']]);
    at('2026-11-07', '01:00'); await audit(w);
    expect((await charges(w, r.id)).slice(2).sort()).toEqual([['FNB', '2000.00', 'Birthday cake (2026-11-06)'], ['MISC', '1500.00', 'Late check-out (2026-11-07)'], ['ROOM', '12000.00', 'Room 2026-11-06']]);
    const listed = (await ok(call('GET', u(w, `reservations/${r.id}/extras`), desk))).items;
    expect(listed.map((e: any) => e.onBill.amount)).toEqual(['3000.00', '2000.00', '1500.00']);
    expect((await call('GET', `/v1/guest/booking/${token}`)).json().pricing).toMatchObject({ total: { amount: '34440.00' }, balance: { amount: '34440.00' }, other: null });

    // an extra's charge is cancelled with the extra, not on its own; what it put on the bill stays there
    const win = await ok(call('GET', u(w, `reservations/${r.id}/windows`), O()));
    const fc = win.fixedCharges.find((f: any) => f.extraId === c.id);
    await code(call('POST', u(w, `reservations/${r.id}/fixed-charges/${fc.id}/stop`), O(), {}), 409, 'EXTRA_CHARGE');
    const gone = await ok(call('POST', u(w, `reservations/${r.id}/extras/${c.id}/cancel`), desk, {}));
    expect(gone).toMatchObject({ onBill: { amount: '2000.00' }, amount: { amount: '2000.00' } });
    expect(gone.cancelled.at).toBeTruthy();
    expect((await ok(call('POST', u(w, `reservations/${r.id}/extras/${c.id}/cancel`), desk, {}))).cancelled.at).toBe(gone.cancelled.at);
    expect((await ok(call('GET', `${u(w, 'extras')}?from=2026-11-05&to=2026-11-07`, desk))).items.map((i: any) => i.name)).toEqual(['Airport pick-up', 'Late check-out']);
  });

  it('cancelling before the day takes it off the bill to come and the guest\'s total; a day already gone is refused', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const cake = await addon(w, CAKE);
    const r = await book(w, { arrival: '2026-11-06', departure: '2026-11-08' });
    const made = await ok(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, addonId: cake.id, quantity: 2, serviceDate: '2026-11-07' }), 201);
    expect(made.amount.amount).toBe('4000.00');
    const token = (await ok(call('GET', u(w, `reservations/${r.id}/guest-link`), O()))).token;
    expect((await call('GET', `/v1/guest/booking/${token}`)).json().pricing.total.amount).toBe('28000.00');
    await ok(call('POST', u(w, `reservations/${r.id}/extras/${made.id}/cancel`), O(), {}));
    const after = (await call('GET', `/v1/guest/booking/${token}`)).json().pricing;
    expect(after.total.amount).toBe('24000.00'); expect(after.extras).toBeUndefined();
    await setBd(w, '2026-11-07');
    await code(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, addonId: cake.id, serviceDate: '2026-11-06' }), 422, 'DATE_PAST');
  });
});

describe('a package added to one booking', () => {
  const BB = { code: 'BB', name: 'Bed and breakfast', parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT' },
    { name: 'Airport transfer', txnCode: 'TRANSPORT_OWNED', price: '2500', rhythm: 'ARRIVAL_NIGHT' }, { name: 'Wi-Fi', txnCode: 'MISC', price: '0' }] };
  it('charges its parts on top of the rate each night, once each, and stops when cancelled', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    const add = (b: Record<string, unknown> = {}) => call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, packageId: pk.id, ...b });
    const x = await ok(add(), 201);
    // breakfast for two adults on three nights, and the transfer once
    expect(x).toMatchObject({ kind: 'PACKAGE', name: 'Bed and breakfast', serviceDate: '2026-11-05', nights: 3, amount: { amount: '11500.00' } });
    await code(add(), 409, 'DUPLICATE');
    await code(add({ serviceDate: '2026-11-06' }), 422, 'VALIDATION_FAILED');
    await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w);
    expect(await charges(w, r.id)).toEqual([['ROOM', '12000.00', 'Room 2026-11-05'], ['TRANSPORT_OWNED', '2500.00', 'Airport transfer (Bed and breakfast) (2026-11-05)'], ['FNB', '3000.00', 'Breakfast (Bed and breakfast) (2026-11-05)']]);
    await ok(call('POST', u(w, `reservations/${r.id}/extras/${x.id}/cancel`), O(), {}));
    at('2026-11-07', '01:00'); await audit(w);
    expect((await charges(w, r.id)).slice(3)).toEqual([['ROOM', '12000.00', 'Room 2026-11-06']]);
    const listed = (await ok(call('GET', u(w, `reservations/${r.id}/extras`), O()))).items[0];
    expect(listed).toMatchObject({ amount: { amount: '5500.00' }, onBill: { amount: '5500.00' }, nights: 1 });
    // added again mid-stay, it starts tonight
    const again = await ok(add(), 201);
    expect(again).toMatchObject({ serviceDate: '2026-11-07', nights: 1, amount: { amount: '5500.00' } });
  });

  it('is refused when switched off, or when the rate already includes it', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await code(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, packageId: pk.id }), 409, 'ALREADY_INCLUDED');
    const other = await ok(call('POST', u(w, 'packages'), O(), { ...BB, code: 'HB', name: 'Half board' }), 201);
    await ok(call('PATCH', u(w, `packages/${other.id}`), O(), { status: 'INACTIVE', version: 1 }));
    await code(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, packageId: other.id }), 422, 'PACKAGE_OFF');
  });
});
