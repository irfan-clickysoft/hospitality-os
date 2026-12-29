import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A4: the guest profile — spend history (07.10), preferences (07.11, 14.09) used for room choice (07.12),
// VIP levels with an amenity and an arrival alert (07.13, 14.11), duplicates (07.18), merging with a second person's check (07.19) and consent (07.20).
const K = p1Kit('gpf');
const { call, ok, code, at, hotel, u, setBd, book, staff, guest, checkIn, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const lists = async () => ok(call('GET', '/v1/guest-lists', K.k.O));
const opt = async (c: string) => (await lists()).preferences.find((p: any) => p.code === c);
const level = async (c: string) => (await lists()).vipLevels.find((l: any) => l.code === c);
const profile = (id: string) => ok(call('GET', `/v1/guests/${id}/profile`, K.k.O));

describe('preferences and room choice', () => {
  it('keeps a guest\'s preferences from the business\'s list and puts the rooms that meet them first', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05');
    const g = { id: await guest() };
    const l = await lists();
    expect(l.preferences.length).toBeGreaterThan(10); expect(l.vipLevels.map((x: any) => x.code)).toEqual(['REGULAR', 'VIP', 'VVIP']);
    await code(call('PUT', `/v1/guests/${g.id}/preferences`, K.k.O, { items: [{ optionId: '00000000-0000-4000-8000-000000000000' }] }), 422, 'PREFERENCE_UNKNOWN');
    const p = await ok(call('PUT', `/v1/guests/${g.id}/preferences`, K.k.O, { items: [{ optionId: (await opt('ACCESSIBLE')).id }, { optionId: (await opt('FIRM_PILLOW')).id, note: 'Two of them' }] }));
    expect(p.preferences.map((x: any) => x.code).sort()).toEqual(['ACCESSIBLE', 'FIRM_PILLOW']);
    expect(p.preferences.find((x: any) => x.code === 'FIRM_PILLOW').note).toBe('Two of them');
    await adminDb.updateTable('room').set({ accessible: true }).where('id', '=', w.room['105']!).execute();
    const free = await ok(call('GET', u(w, `available-rooms?roomTypeId=${w.rt}&arrival=2026-11-05&departure=2026-11-07&guestId=${g.id}`), K.k.O));
    expect(free.wants.map((x: any) => x.match)).toEqual(['ACCESSIBLE']);
    expect(free.items[0].number).toBe('105'); expect(free.items[0].fits).toEqual(['ACCESSIBLE']); expect(free.items[1].fits).toEqual([]);
    const plain = await ok(call('GET', u(w, `available-rooms?roomTypeId=${w.rt}&arrival=2026-11-05&departure=2026-11-07`), K.k.O));
    expect(plain.items[0].number).toBe('101');
    // only those who may change guest profiles can set them; the business's list is for managers
    const hk = await staff(w, 'housekeeper');
    expect((await call('PUT', `/v1/guests/${g.id}/preferences`, hk, { items: [] })).statusCode).toBe(403);
    const added = await ok(call('POST', '/v1/guest-lists/preferences', K.k.O, { category: 'OTHER', name: 'Prayer mat', nameUr: 'جائے نماز' }), 201);
    expect(added.code).toBe('PRAYER_MAT');
    await code(call('POST', '/v1/guest-lists/preferences', K.k.O, { category: 'OTHER', name: 'prayer mat' }), 409, 'PREFERENCE_EXISTS');
  });
});

describe('VIP levels', () => {
  it('gives housekeeping the amenity and the desk an alert when a VIP books', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const g = { id: await guest() };
    const vvip = await level('VVIP');
    const p = await ok(call('PUT', `/v1/guests/${g.id}/vip-level`, K.k.O, { levelId: vvip.id }));
    expect(p.vipLevel.code).toBe('VVIP');
    expect((await ok(call('GET', `/v1/guests/${g.id}`, K.k.O))).vip).toBe(true);
    const r = await book(w, { guestId: g.id, arrival: '2026-11-05', departure: '2026-11-07' });
    const traces = (await ok(call('GET', u(w, `reservations/${r.id}/traces`), K.k.O))).items;
    expect(traces).toHaveLength(1); expect(traces[0].department).toBe('HOUSEKEEPING'); expect(traces[0].dueDate).toBe('2026-11-05');
    expect(traces[0].message).toContain('Flowers');
    const alerts = (await ok(call('GET', u(w, `reservations/${r.id}/alerts`), K.k.O))).items;
    expect(alerts.map((a: any) => [a.moment, a.message])).toEqual([['CHECK_IN', 'VVIP arriving: the general manager greets the guest']]);
    // taking the level off: the next booking has neither
    await ok(call('PUT', `/v1/guests/${g.id}/vip-level`, K.k.O, { levelId: null }));
    const r2 = await book(w, { guestId: g.id, arrival: '2026-11-08', departure: '2026-11-09' });
    expect((await ok(call('GET', u(w, `reservations/${r2.id}/traces`), K.k.O))).items).toEqual([]);
  });
});

describe('VIP preparations follow the guest and the booking', () => {
  const open = async (w: any, id: string) => ({
    traces: (await ok(call('GET', u(w, `reservations/${id}/traces`), K.k.O))).items.filter((x: any) => !x.done).map((x: any) => [x.dueDate, x.message]),
    alerts: (await ok(call('GET', u(w, `reservations/${id}/alerts`), K.k.O))).items.filter((x: any) => x.state === 'OPEN').map((x: any) => x.message),
  });
  it('a level given after booking prepares that booking, a change of level replaces it, and staff\'s own notes stay', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04'); const g = await guest();
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' });
    expect(await open(w, r.id)).toEqual({ traces: [], alerts: [] });
    await ok(call('POST', u(w, `reservations/${r.id}/alerts`), K.k.O, { moment: 'CHECK_IN', message: 'Collect the letter' }), 201);
    const set = async (c: string | null) => ok(call('PUT', `/v1/guests/${g}/vip-level`, K.k.O, { levelId: c ? (await level(c)).id : null }));
    await set('VIP');
    expect(await open(w, r.id)).toEqual({ traces: [['2026-11-05', 'VIP: Fruit basket and welcome note']], alerts: ['Collect the letter', 'VIP arriving: tell the duty manager'] });
    await set('VIP');                                                          // the same level again: nothing is made twice
    expect((await open(w, r.id)).traces).toHaveLength(1);
    await set('VVIP');
    expect(await open(w, r.id)).toEqual({ traces: [['2026-11-05', 'VVIP: Flowers, fruit basket and welcome card']], alerts: ['Collect the letter', 'VVIP arriving: the general manager greets the guest'] });
    // the basket is already in the room: another level does not ask for a second one
    const tr = (await ok(call('GET', u(w, `reservations/${r.id}/traces`), K.k.O))).items[0];
    await adminDb.updateTable('trace').set({ done_at: new Date(), done_by: tr.id }).where('id', '=', tr.id).execute();
    await set('VIP'); expect(await open(w, r.id)).toEqual({ traces: [], alerts: ['Collect the letter', 'VIP arriving: tell the duty manager'] });
    await set(null); expect(await open(w, r.id)).toEqual({ traces: [], alerts: ['Collect the letter'] });
  });
  it('the amenity moves with the arrival date, and staff\'s own traces do not', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04'); const g = await guest();
    await ok(call('PUT', `/v1/guests/${g}/vip-level`, K.k.O, { levelId: (await level('VIP')).id }));
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' });
    await ok(call('POST', u(w, 'traces'), K.k.O, { department: 'KITCHEN', dueDate: '2026-11-05', message: 'Cake at 8', reservationId: r.id }), 201);
    const line = (await K.detail(w, r.id)).lines[0];
    await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${line.id}`), K.k.O, { arrival: '2026-11-08', departure: '2026-11-10', reason: 'Guest called', version: line.version }));
    expect((await open(w, r.id)).traces.sort()).toEqual([['2026-11-05', 'Cake at 8'], ['2026-11-08', 'VIP: Fruit basket and welcome note']]);
  });
});

describe('the guest\'s company, drink, parking and food', () => {
  it('keeps the company and designation, and refuses a company that is not there', async () => {
    const g = await guest(); const co = await ok(call('POST', '/v1/companies', K.k.O, { name: 'Indus Textiles' }), 201);
    const v = async () => (await ok(call('GET', `/v1/guests/${g}`, K.k.O))).version;
    await code(call('PATCH', `/v1/guests/${g}`, K.k.O, { companyId: '00000000-0000-4000-8000-000000000000', version: await v() }), 422, 'COMPANY_UNKNOWN');
    const x = await ok(call('PATCH', `/v1/guests/${g}`, K.k.O, { companyId: co.id, designation: 'Chief Executive Officer', version: await v() }));
    expect([x.companyId, x.designation]).toEqual([co.id, 'Chief Executive Officer']);
    const p = await profile(g); expect(p.company).toEqual({ id: co.id, name: 'Indus Textiles' }); expect(p.designation).toBe('Chief Executive Officer');
    await ok(call('PATCH', `/v1/guests/${g}`, K.k.O, { companyId: null, designation: null, version: await v() }));
    expect((await profile(g)).company).toBeNull();
  });
  it('has a welcome drink and parking among the standard preferences, with a note', async () => {
    const g = await guest();
    const p = await ok(call('PUT', `/v1/guests/${g}/preferences`, K.k.O, { items: [{ optionId: (await opt('WELCOME_BLACK_COFFEE')).id }, { optionId: (await opt('PARKING_INSIDE')).id, note: 'LEA-1234' }] }));
    expect(p.preferences.map((x: any) => [x.category, x.note])).toEqual([['DRINK', null], ['PARKING', 'LEA-1234']]);
  });
  it('shows what the guest orders most and the orders of the last stay, without cancelled ones', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00'); const g = await guest();
    expect((await profile(g)).food).toEqual({ most: [], lastStay: null });
    const outlet = (await ok(call('POST', u(w, 'outlets'), K.k.O, { name: 'Terrace', kind: 'RESTAURANT' }), 201)).id;
    const menu = (await ok(call('POST', u(w, `outlets/${outlet}/menus`), K.k.O, { name: 'All day' }), 201)).id;
    const cat = (await ok(call('POST', u(w, `menus/${menu}/categories`), K.k.O, { name: 'Mains' }), 201)).id;
    const dish = async (name: string) => (await ok(call('POST', u(w, 'menu-items'), K.k.O, { categoryId: cat, name, price: '1850' }), 201)).id;
    const [steak, biryani, tea] = [await dish('Steak'), await dish('Biryani'), await dish('Tea')];
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['102']!);
    const order = (lines: unknown[]) => ok(call('POST', u(w, 'fnb/orders'), K.k.O, { reservationRoomId: r.lines[0]!.id, lines }), 201);
    await order([{ menuItemId: biryani, quantity: 1 }]); await order([{ menuItemId: biryani, quantity: 2 }, { menuItemId: steak, quantity: 1, note: 'Well done' }]);
    const gone = await order([{ menuItemId: tea, quantity: 1 }]); await ok(call('POST', u(w, `fnb/orders/${gone.id}/cancel`), K.k.O, { reason: 'Changed mind' }));
    const f = (await profile(g)).food;
    expect(f.most.map((x: any) => [x.name, x.orders, x.quantity])).toEqual([['Biryani', 2, 3], ['Steak', 1, 1]]);
    expect(f.lastStay.reservationId).toBe(r.id); expect(f.lastStay.items).toHaveLength(3);
    expect(f.lastStay.items.find((x: any) => x.name === 'Steak').note).toBe('Well done');
    expect((await profile(await guest())).food.most).toEqual([]);              // nobody else's
  });
});

describe('consent', () => {
  it('keeps service and marketing apart for each channel, with who recorded it', async () => {
    const g = { id: await guest() };
    await ok(call('PUT', `/v1/guests/${g.id}/consent`, K.k.O, { channel: 'WHATSAPP', purpose: 'SERVICE', granted: true, source: 'ASKED_AT_DESK' }));
    let p = await ok(call('PUT', `/v1/guests/${g.id}/consent`, K.k.O, { channel: 'WHATSAPP', purpose: 'MARKETING', granted: false, source: 'ASKED_AT_DESK' }));
    expect(p.consent.map((c: any) => `${c.channel}:${c.purpose}:${c.granted}`).sort()).toEqual(['WHATSAPP:MARKETING:false', 'WHATSAPP:SERVICE:true']);
    p = await ok(call('PUT', `/v1/guests/${g.id}/consent`, K.k.O, { channel: 'WHATSAPP', purpose: 'MARKETING', granted: true, source: 'GUEST_REQUEST' }));
    const m = p.consent.find((c: any) => c.purpose === 'MARKETING');
    expect(m.granted).toBe(true); expect(m.source).toBe('GUEST_REQUEST'); expect(m.by).toBeTruthy();
  });
});

describe('spend history', () => {
  it('adds up stays, nights and what the guest spent, by kind', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const g = { id: await guest() };
    const r = await book(w, { guestId: g.id, arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['102']!);
    const f = await ok(call('GET', u(w, `reservations/${r.id}/folio`), K.k.O));
    await ok(call('POST', u(w, `folios/${f.folio.id}/charges`), K.k.O, { txnCode: 'LAUNDRY', amount: '800.00', description: 'Shirts' }), 201);
    const s = (await profile(g.id)).summary;
    expect(s.stays).toBe(1); expect(s.firstStay).toBe('2026-11-05');
    const laundry = s.spend.byType.find((x: any) => x.type === 'LAUNDRY');
    expect(laundry.amount.amount).toBe('800.00');
    expect(Number(s.spend.total.amount)).toBeGreaterThanOrEqual(800);
  });
});

describe('duplicates and merging', () => {
  it('finds profiles of the same person and merges them only when a second person approves', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const a = { id: await guest({ fullName: 'Ayesha Khan', phone: '03001112233' }) };
    const b = await ok(call('POST', '/v1/guests', K.k.O, { fullName: 'Ayesha  Khan', phone: '0300-1112233', email: 'ayesha@example.com', nationality: 'PK', allowDuplicate: true }), 201);
    await ok(call('PUT', `/v1/guests/${b.id}/vip-level`, K.k.O, { levelId: (await level('VIP')).id }));
    await ok(call('PUT', `/v1/guests/${b.id}/preferences`, K.k.O, { items: [{ optionId: (await opt('VEGETARIAN')).id }] }));
    const rb = await book(w, { guestId: b.id, arrival: '2026-11-05', departure: '2026-11-06' });
    const dups = (await ok(call('GET', '/v1/guest-duplicates', K.k.O))).items;
    const pair = dups.find((d: any) => [d.a.id, d.b.id].sort().join() === [a.id, b.id].sort().join());
    expect(pair.reasons).toContain('PHONE');
    expect((await profile(a.id)).duplicates.map((d: any) => d.id)).toContain(b.id);

    await code(call('POST', '/v1/guest-merges', K.k.O, { keepId: a.id, mergeId: a.id, reason: 'Same' }), 422, 'MERGE_SAME_GUEST');
    const req = await ok(call('POST', '/v1/guest-merges', K.k.O, { keepId: a.id, mergeId: b.id, reason: 'Same phone, typed twice' }), 201);
    expect(req.status).toBe('PENDING');
    await code(call('POST', '/v1/guest-merges', K.k.O, { keepId: b.id, mergeId: a.id, reason: 'Again' }), 409, 'MERGE_PENDING');
    await code(call('POST', `/v1/guest-merges/${req.id}/approve`, K.k.O, {}), 403, 'MERGE_SECOND_PERSON');
    const second = await staff(w, 'general_manager', 'TENANT');
    const done = await ok(call('POST', `/v1/guest-merges/${req.id}/approve`, second, { note: 'Checked the ID' }));
    expect(done.status).toBe('DONE'); expect(done.moved.reservation).toBe(1); expect(done.moved.preferences).toBe(1);
    // everything is on the kept profile, which took the e-mail and the higher VIP level
    const kept = await ok(call('GET', `/v1/guests/${a.id}`, K.k.O));
    expect(kept.email).toBe('ayesha@example.com'); expect(kept.vip).toBe(true);
    const kp = await profile(a.id);
    expect(kp.vipLevel.code).toBe('VIP'); expect(kp.preferences.map((x: any) => x.code)).toEqual(['VEGETARIAN']);
    expect((await ok(call('GET', u(w, `reservations/${rb.id}`), K.k.O))).guest.id).toBe(a.id);
    // the merged profile points to the kept one, is out of searches, and a booking for it goes to the kept one
    expect((await ok(call('GET', `/v1/guests/${b.id}`, K.k.O))).mergedInto).toBe(a.id);
    expect((await ok(call('GET', '/v1/guests/search?q=Ayesha', K.k.O))).items.map((x: any) => x.id)).toEqual([a.id]);
    const late = await book(w, { guestId: b.id, arrival: '2026-11-08', departure: '2026-11-09' });
    expect((await ok(call('GET', u(w, `reservations/${late.id}`), K.k.O))).guest.id).toBe(a.id);
    await code(call('POST', `/v1/guest-merges/${req.id}/approve`, second, {}), 409, 'MERGE_DECIDED');
    // a turned-down pair no longer shows as a duplicate
    const c = { id: await guest({ fullName: 'Bilal Ahmed', phone: '03004445566' }) };
    const d = await ok(call('POST', '/v1/guests', K.k.O, { fullName: 'Bilal Ahmed', phone: '03007778899', nationality: 'PK', allowDuplicate: true }), 201);
    const r2 = await ok(call('POST', '/v1/guest-merges', K.k.O, { keepId: c.id, mergeId: d.id, reason: 'Same name' }), 201);
    expect((await ok(call('POST', `/v1/guest-merges/${r2.id}/reject`, second, { note: 'Different people: father and son' }))).status).toBe('REJECTED');
    expect((await ok(call('GET', '/v1/guest-duplicates', K.k.O))).items.some((x: any) => [x.a.id, x.b.id].includes(c.id))).toBe(false);
  });
});
