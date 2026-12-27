import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D1 (docs/opera-gap-analysis/03-phase-2-plan.md): packages (09.01–09.03, 09.09, 09.10), package rates (08.10),
// the night audit posting each part to its own code (18.08) and the revenue split that follows (09.14).
const K = p1Kit('pkg');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const BB = { code: 'BB', name: 'Bed and breakfast', exclusions: ['Lunch and dinner'],
  parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT' }, { name: 'Welcome drink', txnCode: 'MISC', price: '0', rhythm: 'ARRIVAL_NIGHT' }] };
const postings = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/folio`), O()))).postings as Array<{ id: string; type: string; txnCode: string; description: string; amount: { amount: string } }>;
const charges = async (w: W, id: string) => (await postings(w, id)).filter((p) => p.type === 'CHARGE').map((p) => [p.txnCode, p.amount.amount, p.description]);

let taxed = 0;
/** Room tax of 16% and food tax of 5% for the hotel, approved by a second person as in real life, so the split shows in the tax. */
async function taxes(w: W) {
  const jur = `PK${++taxed}`;
  await adminDb.updateTable('property').set({ tax_jurisdiction: jur }).where('id', '=', w.pid).execute();
  const acc = await addUser(K.k.T.tenantId, `acc${taxed}@pkg.test`); await assignRole(K.k.T.tenantId, acc, 'accountant', 'TENANT', null);
  const A = as(K.k.T.tenantId, acc, { mfa: true });
  for (const [c, bp, on] of [[`RT${taxed}`, 1600, ['ROOM', 'ROOM_EXTRAS']], [`FT${taxed}`, 500, ['FNB']]] as const) {
    const made = await ok(call('POST', '/v1/tax/codes', A, { code: c, name: c, jurisdiction: jur, version: { rateBp: bp, appliesTo: on, effectiveFrom: '2026-01-01' } }), 201);
    await ok(call('POST', `/v1/tax/versions/${made.version.id}/approve`, K.k.OM, { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' }));
  }
}

describe('package catalogue', () => {
  it('keeps packages with their parts and exclusions; only those who manage rates change them', async () => {
    const w = await hotel();
    const made = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    expect(made).toMatchObject({ code: 'BB', status: 'ACTIVE', exclusions: ['Lunch and dinner'], version: 1, plans: [],
      parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500.00', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' }, { name: 'Welcome drink', txnCode: 'MISC', price: '0.00', basis: 'PER_ROOM', rhythm: 'ARRIVAL_NIGHT' }] });
    await code(call('POST', u(w, 'packages'), O(), BB), 409, 'DUPLICATE');
    await code(call('POST', u(w, 'packages'), O(), { ...BB, code: 'RO', parts: [{ name: 'Room', txnCode: 'ROOM', price: '100' }] }), 400, 'VALIDATION_FAILED');   // a part is never the room itself
    await code(call('POST', u(w, 'packages'), O(), { ...BB, code: 'NONE', parts: [] }), 400, 'VALIDATION_FAILED');
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('POST', u(w, 'packages'), desk, { ...BB, code: 'DESK' })).statusCode).toBe(403);
    const list = await ok(call('GET', u(w, 'packages'), desk));
    expect(list.items.map((p: any) => p.code)).toEqual(['BB']);
    expect(list.chargeCodes.map((c: any) => c.code)).toContain('FNB');
    // changed with the version it was read at; a stale one is refused
    const v2 = await ok(call('PATCH', u(w, `packages/${made.id}`), O(), { name: 'Room and breakfast', version: 1 }));
    expect(v2).toMatchObject({ name: 'Room and breakfast', version: 2 });
    await code(call('PATCH', u(w, `packages/${made.id}`), O(), { name: 'Again', version: 1 }), 409, 'STALE');
    await code(call('PATCH', u(w, `packages/${made.id}`), O(), { sellFrom: '2026-12-10', sellTo: '2026-12-01', version: 2 }), 422, 'VALIDATION_FAILED');
  });
});

describe('a rate that includes a package', () => {
  it('quotes the same price with the tax of each part, keeps the parts on the booking, and the audit posts breakfast as food', async () => {
    const w = await hotel(); await taxes(w); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const before = (await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' }))).options[0];
    expect(before.plan.includes).toBeUndefined();
    expect(before).toMatchObject({ totalExTax: { amount: '24000.00' }, taxTotal: { amount: '3840.00' } });                 // 16% on two nights of 12,000
    const old = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });                                          // booked before the plan had breakfast
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('PUT', u(w, `rate-plans/${w.bar}/packages`), desk, { packageIds: [pk.id] })).statusCode).toBe(403);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    expect(await ok(call('GET', u(w, `rate-plans/${w.bar}/packages`), O()))).toEqual({ planId: w.bar, packageIds: [pk.id] });
    // the price is the plan's; breakfast for two (3,000 a night) is taxed as food: 9,000 at 16% and 3,000 at 5%
    const q = (await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' }))).options[0];
    expect(q.plan).toMatchObject({ includes: ['Breakfast', 'Welcome drink'], excludes: ['Lunch and dinner'] });
    expect(q).toMatchObject({ totalExTax: { amount: '24000.00' }, taxTotal: { amount: '3180.00' }, totalIncTax: { amount: '27180.00' } });
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const line = (await K.detail(w, r.id)).lines[0];
    expect(line.packages).toEqual([{ name: 'Bed and breakfast', exclusions: ['Lunch and dinner'], parts: [
      { name: 'Breakfast', price: '1500.00', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' }, { name: 'Welcome drink', price: '0.00', basis: 'PER_ROOM', rhythm: 'ARRIVAL_NIGHT' }] }]);
    expect((await K.detail(w, old.id)).lines[0].packages).toBeUndefined();
    await checkIn(w, r, w.room['101']!); await checkIn(w, old, w.room['102']!);
    at('2026-11-06', '01:00'); await audit(w);
    expect(await charges(w, r.id)).toEqual([['ROOM', '9000.00', 'Room 2026-11-05'], ['FNB', '3000.00', 'Breakfast 2026-11-05']]);
    expect(await charges(w, old.id)).toEqual([['ROOM', '12000.00', 'Room 2026-11-05']]);                                       // a booking keeps what it was booked with
    const tax = (await postings(w, r.id)).filter((p) => p.type === 'TAX').map((p) => p.amount.amount).sort();
    expect(tax).toEqual(['1440.00', '150.00']);
    // a later change to the package does not reach a booking already made; a new booking gets it
    await ok(call('PATCH', u(w, `packages/${pk.id}`), O(), { parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '2000', basis: 'PER_ADULT' }], version: 1 }));
    const later = await book(w, { arrival: '2026-11-06', departure: '2026-11-07' });
    expect((await K.detail(w, later.id)).lines[0].packages[0].parts).toEqual([{ name: 'Breakfast', price: '2000.00', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' }]);
    await setBd(w, '2026-11-06'); at('2026-11-06', '15:00'); await checkIn(w, later, w.room['103']!);
    at('2026-11-07', '01:00'); await audit(w);
    expect((await charges(w, r.id)).slice(2)).toEqual([['ROOM', '9000.00', 'Room 2026-11-06'], ['FNB', '3000.00', 'Breakfast 2026-11-06']]);
    expect(await charges(w, later.id)).toEqual([['ROOM', '8000.00', 'Room 2026-11-06'], ['FNB', '4000.00', 'Breakfast 2026-11-06']]);
  });

  it('sends the breakfast where the room goes when the room is billed to a company', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    const co = await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Packages Co', creditLimit: '500000' }), 201);
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    await checkIn(w, r, w.room['101']!);
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { label: 'Company', payer: { kind: 'COMPANY', companyId: co.id } }), 201);
    await ok(call('PUT', u(w, `reservations/${r.id}/routes`), O(), { routes: [{ key: 'ROOM', folioId: w2.id }] }));
    at('2026-11-06', '01:00'); await audit(w);
    const v = await ok(call('GET', u(w, `reservations/${r.id}/windows`), O()));
    expect(v.windows[0].charges).toEqual([]);
    expect(v.windows[1].charges.map((c: any) => c.txnCode).sort()).toEqual(['FNB', 'ROOM']);
  });

  it('keeps a package out of new bookings outside its sale dates, and when switched off', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), { ...BB, code: 'XMAS', sellFrom: '2026-12-01', sellTo: '2026-12-31' }), 201);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    expect((await K.detail(w, r.id)).lines[0].packages).toBeUndefined();
    await ok(call('PATCH', u(w, `packages/${pk.id}`), O(), { sellFrom: null, sellTo: null, version: 1 }));
    expect((await K.detail(w, (await book(w, { arrival: '2026-11-05', departure: '2026-11-06' })).id)).lines[0].packages).toHaveLength(1);
    await ok(call('PATCH', u(w, `packages/${pk.id}`), O(), { status: 'INACTIVE', version: 2 }));
    expect((await K.detail(w, (await book(w, { arrival: '2026-11-05', departure: '2026-11-06' })).id)).lines[0].packages).toBeUndefined();
  });
});

describe('the parts a rate includes are counted and charged once', () => {
  it('counts breakfast once in the day\'s sales: in the room nights at their booked price, not again as food, even when moved to another bill', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    const main = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio;
    await ok(call('POST', u(w, `folios/${main.id}/charges`), O(), { txnCode: 'FNB', amount: '500', description: 'Tea' }), 201);
    const sales = async (d: string) => (await ok(call('GET', u(w, `sales-summary?date=${d}`), O()))).sales;
    const flash = async () => { const f = await ok(call('GET', u(w, 'insights/flash'), O())); return (m: string) => f.rows.find((x: any) => x.metric === m)?.today; };
    const day1 = { rooms: { amount: '12000.00' }, other: { amount: '500.00' }, total: { amount: '12500.00' } };
    expect(await sales('2026-11-05')).toMatchObject(day1);                                   // before the audit: breakfast is in the room's price
    at('2026-11-06', '01:00'); await audit(w);
    expect(await charges(w, r.id)).toContainEqual(['FNB', '3000.00', 'Breakfast 2026-11-05']);
    expect(await sales('2026-11-05')).toMatchObject(day1);                                   // after it: the 3,000 posted as food is not counted a second time
    // the next day the night's breakfast is moved to a second bill: neither its reversal nor its new line is food sold that day
    const w2 = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Ali Raza (brother)' } }), 201);
    const bf = (await postings(w, r.id)).find((p) => p.type === 'CHARGE' && p.txnCode === 'FNB' && p.description.startsWith('Breakfast'))!;
    await ok(call('POST', u(w, `reservations/${r.id}/postings/${bf.id}/move`), K.k.OM, { toFolioId: w2.id, reason: 'His brother pays for breakfast' }));
    expect(await sales('2026-11-06')).toMatchObject({ rooms: { amount: '12000.00' }, other: { amount: '0.00' }, total: { amount: '12000.00' } });
    let row = await flash();
    expect([row('Total sales so far today'), row('of which rooms'), row('of which food and other')]).toEqual(['12000.00', '12000.00', '0.00']);
    // a charge that is not part of the room still counts as food
    await ok(call('POST', u(w, `folios/${main.id}/charges`), O(), { txnCode: 'FNB', amount: '700', description: 'Dinner' }), 201);
    expect(await sales('2026-11-06')).toMatchObject({ other: { amount: '700.00' }, total: { amount: '12700.00' } });
    row = await flash();
    expect([row('Total sales so far today'), row('of which food and other')]).toEqual(['12700.00', '700.00']);
  });

  it('gives a guest who stays on after their group no second arrival-night part', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), { code: 'BBT', name: 'Breakfast and pick-up', parts: [
      { name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT' }, { name: 'Airport pick-up', txnCode: 'TRANSPORT_OWNED', price: '3000', rhythm: 'ARRIVAL_NIGHT' }] }), 201);
    const pick = await ok(call('POST', u(w, 'packages'), O(), { code: 'PICK', name: 'Pick-up only', parts: [{ name: 'Airport pick-up', txnCode: 'TRANSPORT_OWNED', price: '3000', rhythm: 'ARRIVAL_NIGHT' }] }), 201);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id, pick.id] }));
    const grp = await ok(call('POST', u(w, 'groups'), O(), { name: 'Malik party', contactName: 'Asad Malik', cutoffDate: '2026-11-05', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-05', departure: '2026-11-06', rooms: 1 }] }), 201);
    const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }));
    const b = await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O(), { guestId: await K.guest(), source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, K.key()), 201);
    expect((await K.detail(w, b.id)).lines[0].packages.map((p: any) => p.name)).toEqual(['Breakfast and pick-up', 'Pick-up only']);
    await checkIn(w, b, w.room['101']!);
    const own = (await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/stay-on`), O(), { departure: '2026-11-08' }), 201)).reservation;
    // the stay-on keeps breakfast; the pick-up was on the group booking's arrival night, and a package that was only the pick-up is not listed at all
    expect((await K.detail(w, own.id)).lines[0].packages).toEqual([{ name: 'Breakfast and pick-up', exclusions: [], parts: [{ name: 'Breakfast', price: '1500.00', basis: 'PER_ADULT', rhythm: 'EACH_NIGHT' }] }]);
    const kept = await adminDb.selectFrom('reservation_room').select('package_parts').where('id', '=', own.lines[0].id).executeTakeFirstOrThrow();
    expect((kept.package_parts as any).parts.map((x: any) => x.name)).toEqual(['Breakfast']);
  });

  it('refuses a part priced above what the ledger can hold, in words', async () => {
    const w = await hotel();
    const big = { ...BB, code: 'BIG', parts: [{ name: 'Private jet', txnCode: 'TRANSPORT_THIRDPARTY', price: '2000000', rhythm: 'ARRIVAL_NIGHT' }] };
    const no = await code(call('POST', u(w, 'packages'), O(), big), 422, 'VALIDATION_FAILED');
    expect(no.detail).toContain('Private jet');
    const made = await ok(call('POST', u(w, 'packages'), O(), { ...big, parts: [{ ...big.parts[0], price: '1000000' }] }), 201);   // the most a part can cost
    await code(call('PATCH', u(w, `packages/${made.id}`), O(), { parts: big.parts, version: 1 }), 422, 'VALIDATION_FAILED');
  });
});
