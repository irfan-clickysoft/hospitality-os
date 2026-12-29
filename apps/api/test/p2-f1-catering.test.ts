import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package F1 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): catering menus priced per head (21.11), the food and drink an
// event needs, served and charged with its function or on its own (21.12), and events sold as packages at a price per person whose parts are
// charged as hall, food and other revenue (21.10).

const K = p1Kit('f1cat');
const { call, ok, code, at, hotel, staff, u, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W;
let desk: Record<string, string>, hk: Record<string, string>;
let hall: { id: string }, room: { id: string };
const m: Record<string, any> = {}, pk: Record<string, any> = {}, ev: Record<string, any> = {};
const S = (tail = '') => u(w, `spaces${tail}`);
const E = (tail = '') => u(w, `events${tail}`);
const M = (tail = '') => u(w, `catering-menus${tail}`);
const P = (tail = '') => u(w, `event-packages${tail}`);
const get = (id: string) => ok(call('GET', E(`/${id}`), O()));
const bd = (d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const charges = async (folioId: string) => (await adminDb.selectFrom('folio_posting').select(['txn_code', 'amount_minor', 'quantity']).where('folio_id', '=', folioId).where('posting_type', '=', 'CHARGE').orderBy('posted_at').orderBy('txn_code').execute()).map((x) => ({ ...x, quantity: Number(x.quantity) }));
const mkEvent = async (o: Record<string, unknown>) => ok(call('POST', E(), desk, { kind: 'WEDDING', contactName: 'Mr Raza', contactPhone: '03001234567', ...o }), 201);
const fn = (id: string, o: Record<string, unknown>) => ok(call('POST', E(`/${id}/functions`), desk, { spaceId: hall.id, startTime: '19:00', endTime: '23:00', pricing: 'HALF_DAY', setupStyle: 'BANQUET', attendees: 250, ...o }), 201);

beforeAll(async () => {
  await K.setup();
  w = await hotel({ rooms: 4 });
  at('2026-11-01', '10:00');
  desk = await staff(w, 'front_desk_agent'); hk = await staff(w, 'housekeeper');
  hall = await ok(call('POST', S(), O(), { name: 'Banquet hall', halfDay: '150000', fullDay: '250000' }), 201);
  room = await ok(call('POST', S(), O(), { name: 'Meeting room', hourly: '5000', halfDay: '15000' }), 201);
  await ok(call('PUT', S(`/${hall.id}/setups`), O(), { setups: [{ style: 'BANQUET', capacity: 300 }] }));
});
afterAll(() => K.teardown());

describe('catering menus priced per head (21.11)', () => {
  it('a branch keeps set menus with their courses, a price per head and the kitchen’s smallest number; the desk cannot change them', async () => {
    const dinner = { name: 'Wedding dinner A', nameUr: 'شادی کا کھانا', meal: 'DINNER', courses: ['Chicken karahi', 'Mutton biryani', 'Kheer'], pricePerHead: '2500', minCovers: 100 };
    await code(call('POST', M(), desk, dinner), 403, 'PERMISSION_DENIED');
    await code(call('POST', M(), O(), { ...dinner, meal: 'SUPPER' }), 400, 'VALIDATION_FAILED');
    m.dinner = await ok(call('POST', M(), O(), dinner), 201);
    expect(m.dinner).toMatchObject({ name: 'Wedding dinner A', meal: 'DINNER', courses: ['Chicken karahi', 'Mutton biryani', 'Kheer'], pricePerHead: { amount: '2500.00' }, minCovers: 100, active: true, version: 1 });
    await code(call('POST', M(), O(), { ...dinner, name: ' wedding DINNER a ' }), 409, 'NAME_TAKEN');
    m.tea = await ok(call('POST', M(), O(), { name: 'Hi-tea', meal: 'HI_TEA', courses: ['Samosa', 'Chicken patties', 'Tea'], pricePerHead: '800' }), 201);
    m.coffee = await ok(call('POST', M(), O(), { name: 'Coffee break', meal: 'COFFEE_BREAK', pricePerHead: '300' }), 201);
    expect(m.coffee.courses).toEqual([]);
  });

  it('a menu no longer offered drops off the list but stays on record; a stale change is refused', async () => {
    await code(call('PATCH', M(`/${m.coffee.id}`), O(), { active: false, version: 9 }), 412, 'VERSION_CONFLICT');
    expect(await ok(call('PATCH', M(`/${m.coffee.id}`), O(), { active: false, pricePerHead: '350', version: 1 }))).toMatchObject({ active: false, pricePerHead: { amount: '350.00' }, version: 2 });
    expect((await ok(call('GET', M(), desk))).items.map((x: any) => x.name)).toEqual(['Hi-tea', 'Wedding dinner A']);
    expect((await ok(call('GET', M('?all=true'), desk))).items.map((x: any) => x.name)).toEqual(['Coffee break', 'Hi-tea', 'Wedding dinner A']);
    await code(call('GET', M(), hk), 403, 'PERMISSION_DENIED');
  });
});

describe('event packages at a price per person (21.10)', () => {
  it('a package is the hall, menus and anything else, each with its share of the price per person', async () => {
    const gold = { name: 'Gold wedding', description: 'Hall, dinner, welcome drinks and the stage', minGuests: 150, parts: [
      { kind: 'HALL', name: 'Hall and decor', price: '1000' }, { kind: 'MENU', menuId: m.dinner.id, price: '2500' },
      { kind: 'ITEM', name: 'Welcome drinks', txnCode: 'FNB', price: '200' }, { kind: 'ITEM', name: 'Stage and lights', txnCode: 'MISC', price: '300' }] };
    await code(call('POST', P(), desk, gold), 403, 'PERMISSION_DENIED');
    await code(call('POST', P(), O(), { ...gold, parts: [{ kind: 'MENU', price: '100' }] }), 400, 'VALIDATION_FAILED');                              // a menu part names its menu
    await code(call('POST', P(), O(), { ...gold, parts: [{ kind: 'HALL', name: 'Hall', price: '1' }, { kind: 'HALL', name: 'Hall 2', price: '1' }] }), 400, 'VALIDATION_FAILED');
    await code(call('POST', P(), O(), { ...gold, parts: [{ kind: 'MENU', menuId: w.rt, price: '100' }] }), 422, 'MENU_NOT_FOUND');
    pk.gold = await ok(call('POST', P(), O(), gold), 201);
    expect(pk.gold).toMatchObject({ name: 'Gold wedding', minGuests: 150, perHead: { amount: '4000.00' }, parts: [
      { kind: 'HALL', name: 'Hall and decor', txnCode: 'HALL', price: { amount: '1000.00' } }, { kind: 'MENU', name: 'Wedding dinner A', txnCode: 'FNB', menuId: m.dinner.id },
      { kind: 'ITEM', name: 'Welcome drinks', txnCode: 'FNB' }, { kind: 'ITEM', name: 'Stage and lights', txnCode: 'MISC' }] });
    pk.conf = await ok(call('POST', P(), O(), { name: 'Conference day', parts: [{ kind: 'MENU', menuId: m.tea.id, price: '800' }, { kind: 'ITEM', name: 'Stationery', txnCode: 'MISC', price: '200' }] }), 201);
    expect(pk.conf.perHead.amount).toBe('1000.00');
    await code(call('POST', P(), O(), { name: 'gold WEDDING', parts: [{ kind: 'ITEM', name: 'Xy', price: '1' }] }), 409, 'NAME_TAKEN');
    expect((await ok(call('GET', P(), desk))).items.map((x: any) => x.name)).toEqual(['Conference day', 'Gold wedding']);
  });
});

describe('the food and drink an event needs (21.12)', () => {
  it('a menu for so many covers, at a function or on its own, or anything else by the piece; the kitchen’s smallest number holds', async () => {
    ev.raza = await mkEvent({ name: 'Raza wedding', firstDate: '2026-11-20', lastDate: '2026-11-21', expectedGuests: 250 });
    ev.mehndi = await fn(ev.raza.id, { title: 'Mehndi', date: '2026-11-20' });
    const F = E(`/${ev.raza.id}/fnb`);
    await code(call('POST', F, hk, { date: '2026-11-20', menuId: m.dinner.id, quantity: 120 }), 403, 'PERMISSION_DENIED');
    const low = await code(call('POST', F, desk, { date: '2026-11-20', menuId: m.dinner.id, quantity: 80 }), 422, 'BELOW_MINIMUM');
    expect(low.minimum).toBe(100);
    await code(call('POST', F, desk, { date: '2026-11-20', menuId: m.dinner.id, name: 'Dinner', unitPrice: '1', quantity: 120 }), 400, 'VALIDATION_FAILED');
    await code(call('POST', F, desk, { date: '2026-11-22', menuId: m.dinner.id, quantity: 120 }), 422, 'OUTSIDE_EVENT_DATES');
    await code(call('POST', F, desk, { date: '2026-11-21', menuId: m.dinner.id, quantity: 120, functionId: ev.mehndi.id }), 422, 'FUNCTION_OTHER_DAY');
    await code(call('POST', F, desk, { date: '2026-11-21', menuId: m.coffee.id, quantity: 50 }), 422, 'MENU_NOT_FOUND');                               // no longer offered
    await ok(call('POST', F, desk, { date: '2026-11-20', serveAt: '21:00', menuId: m.dinner.id, quantity: 120, functionId: ev.mehndi.id, note: '20 vegetarian' }), 201);
    const cake = await ok(call('POST', F, desk, { date: '2026-11-21', name: 'Wedding cake', unitPrice: '15000', quantity: 1 }), 201);
    await ok(call('POST', F, desk, { date: '2026-11-21', serveAt: '11:00', name: 'Tea and coffee', unitPrice: '300', quantity: 50 }), 201);
    const e = await get(ev.raza.id);
    expect(e.fnb.map((l: any) => [l.date, l.serveAt, l.name, l.function, l.quantity, l.unitPrice.amount, l.total.amount, l.status])).toEqual([
      ['2026-11-20', '21:00', 'Wedding dinner A', 'Mehndi', 120, '2500.00', '300000.00', 'PLANNED'],
      ['2026-11-21', '11:00', 'Tea and coffee', null, 50, '300.00', '15000.00', 'PLANNED'],
      ['2026-11-21', null, 'Wedding cake', null, 1, '15000.00', '15000.00', 'PLANNED']]);                       // with no time, last in its day
    expect(e.fnb[0]).toMatchObject({ meal: 'DINNER', courses: ['Chicken karahi', 'Mutton biryani', 'Kheer'], note: '20 vegetarian', inPackage: false, charged: false });
    expect(e.estimate).toMatchObject({ halls: { amount: '150000.00' }, fnb: { amount: '330000.00' }, package: { amount: '0.00' }, total: { amount: '480000.00' } });
    expect(e.package).toBeNull();
    ev.cake = cake.id;
  });

  it('covers change until it is served; a line still planned can be taken off', async () => {
    const e = await get(ev.raza.id);
    const dinner = e.fnb[0];
    await code(call('PATCH', E(`/${ev.raza.id}/fnb/${dinner.id}`), desk, { quantity: 90, version: dinner.version }), 422, 'BELOW_MINIMUM');
    await code(call('PATCH', E(`/${ev.raza.id}/fnb/${dinner.id}`), desk, { quantity: 130, version: 99 }), 412, 'VERSION_CONFLICT');
    await ok(call('PATCH', E(`/${ev.raza.id}/fnb/${dinner.id}`), desk, { quantity: 130, version: dinner.version }));
    const del = await call('DELETE', E(`/${ev.raza.id}/fnb/${ev.cake}`), desk);
    expect(del.statusCode).toBe(204);
    const after = await get(ev.raza.id);
    expect(after.fnb.map((l: any) => [l.name, l.quantity])).toEqual([['Wedding dinner A', 130], ['Tea and coffee', 50]]);
    expect(after.estimate.fnb.amount).toBe('340000.00');
  });

  it('food is served with its function and charged on the event’s bill as food; food on its own is served from the event, not before its day', async () => {
    const tea = (await get(ev.raza.id)).fnb[1];
    await code(call('POST', E(`/${ev.raza.id}/fnb/${tea.id}/serve`), desk), 409, 'NOT_STARTED');
    at('2026-11-20', '19:30'); await bd('2026-11-20');
    await ok(call('POST', S(`/bookings/${ev.mehndi.id}/complete`), desk));
    let e = await get(ev.raza.id);
    expect(e.fnb.map((l: any) => [l.name, l.status, l.charged])).toEqual([['Wedding dinner A', 'SERVED', true], ['Tea and coffee', 'PLANNED', false]]);
    expect(await charges(e.bill.folioId)).toEqual([{ txn_code: 'FNB', amount_minor: '32500000', quantity: 130 }, { txn_code: 'HALL', amount_minor: '15000000', quantity: 1 }]);
    await code(call('PATCH', E(`/${ev.raza.id}/fnb/${e.fnb[0].id}`), desk, { quantity: 140, version: e.fnb[0].version }), 409, 'LINE_DONE');
    await code(call('DELETE', E(`/${ev.raza.id}/fnb/${e.fnb[0].id}`), desk), 409, 'LINE_DONE');
    at('2026-11-21', '11:30'); await bd('2026-11-21');
    await ok(call('POST', E(`/${ev.raza.id}/fnb/${tea.id}/serve`), desk));
    await code(call('POST', E(`/${ev.raza.id}/fnb/${tea.id}/serve`), desk), 409, 'LINE_DONE');
    e = await get(ev.raza.id);
    expect(e.bill.balance.amount).toBe('490000.00');                                                      // 150,000 hall + 325,000 dinner + 15,000 tea
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', ev.raza.id).where('action', 'like', 'event.fnb%').orderBy('occurred_at').execute();
    expect(audit.map((a) => a.action)).toEqual(['event.fnb.add', 'event.fnb.add', 'event.fnb.add', 'event.fnb.change', 'event.fnb.remove', 'event.fnb.serve']);
    await code(call('POST', E(`/${ev.raza.id}/cancel`), O(), { reason: 'Changed plans' }), 409, 'EVENT_HAS_CHARGES');
  });
});

describe('an event sold on a package (21.10)', () => {
  it('the package is sold for the guests guaranteed, its menus go on the food list, and its halls charge nothing of their own', async () => {
    ev.khan = await mkEvent({ name: 'Khan wedding', firstDate: '2026-11-25', lastDate: '2026-11-26', expectedGuests: 200 });
    const PK = E(`/${ev.khan.id}/package`);
    const low = await code(call('PUT', PK, desk, { packageId: pk.gold.id, guests: 100 }), 422, 'BELOW_MINIMUM');
    expect(low.minimum).toBe(150);
    await code(call('PUT', PK, hk, { packageId: pk.gold.id, guests: 200 }), 403, 'PERMISSION_DENIED');
    await ok(call('PUT', PK, desk, { packageId: pk.gold.id, guests: 200 }));
    let e = await get(ev.khan.id);
    expect(e.package).toMatchObject({ name: 'Gold wedding', guests: 200, billedGuests: null, chargedAt: null, perHead: { amount: '4000.00' }, total: { amount: '800000.00' }, includesHall: true });
    expect(e.package.lines.map((l: any) => [l.kind, l.name, l.txnCode, l.price.amount])).toEqual([['HALL', 'Hall and decor', 'HALL', '1000.00'], ['MENU', 'Wedding dinner A', 'FNB', '2500.00'],
      ['ITEM', 'Welcome drinks', 'FNB', '200.00'], ['ITEM', 'Stage and lights', 'MISC', '300.00']]);
    expect(e.fnb.map((l: any) => [l.date, l.name, l.quantity, l.unitPrice.amount, l.inPackage])).toEqual([['2026-11-25', 'Wedding dinner A', 200, '0.00', true]]);
    ev.baraat = await fn(ev.khan.id, { title: 'Baraat', date: '2026-11-25' });
    expect(ev.baraat).toMatchObject({ inPackage: true, amount: { amount: '0.00' } });
    ev.walima = await fn(ev.khan.id, { title: 'Walima', date: '2026-11-26', inPackage: false });
    expect(ev.walima).toMatchObject({ inPackage: false, amount: { amount: '150000.00' } });
    e = await get(ev.khan.id);
    expect(e.estimate).toMatchObject({ halls: { amount: '150000.00' }, fnb: { amount: '0.00' }, package: { amount: '800000.00' }, total: { amount: '950000.00' } });
  });

  it('the package’s food follows its guests, can be moved to a function, and is not taken off or recounted on its own', async () => {
    let line = (await get(ev.khan.id)).fnb[0];
    await code(call('PATCH', E(`/${ev.khan.id}/fnb/${line.id}`), desk, { quantity: 180, version: line.version }), 409, 'IN_PACKAGE');
    await code(call('DELETE', E(`/${ev.khan.id}/fnb/${line.id}`), desk), 409, 'IN_PACKAGE');
    await code(call('PATCH', E(`/${ev.khan.id}/fnb/${line.id}`), desk, { functionId: ev.walima.id, version: line.version }), 422, 'FUNCTION_OTHER_DAY');
    await ok(call('PATCH', E(`/${ev.khan.id}/fnb/${line.id}`), desk, { functionId: ev.baraat.id, serveAt: '21:30', version: line.version }));
    await ok(call('PUT', E(`/${ev.khan.id}/package`), desk, { packageId: pk.gold.id, guests: 220 }));
    line = (await get(ev.khan.id)).fnb[0];
    expect(line).toMatchObject({ function: 'Baraat', serveAt: '21:30', quantity: 220 });
    await code(call('DELETE', E(`/${ev.khan.id}/package`), desk), 409, 'PACKAGE_IN_USE');                              // the baraat is booked as part of it
    await code(call('PUT', E(`/${ev.khan.id}/package`), desk, { packageId: pk.conf.id, guests: 220 }), 409, 'PACKAGE_IN_USE');
  });

  it('a later change to the package does not change what was sold', async () => {
    const parts = pk.gold.parts.map((p: any) => ({ kind: p.kind, name: p.name, menuId: p.menuId, txnCode: p.txnCode === 'HALL' ? undefined : p.txnCode, price: p.kind === 'HALL' ? '1500' : p.price.amount }));
    const changed = await ok(call('PATCH', P(`/${pk.gold.id}`), O(), { parts, version: pk.gold.version }));
    expect(changed.perHead.amount).toBe('4500.00');
    expect((await get(ev.khan.id)).package.perHead.amount).toBe('4000.00');
  });

  it('the package is charged once, from the event’s first day, for the guests guaranteed or more if more came, as hall, food and other revenue', async () => {
    const CH = E(`/${ev.khan.id}/package/charge`);
    await code(call('POST', CH, desk, {}), 409, 'NOT_STARTED');
    at('2026-11-25', '19:30'); await bd('2026-11-25');
    expect(await ok(call('POST', S(`/bookings/${ev.baraat.id}/complete`), desk))).toMatchObject({ status: 'COMPLETED', inPackage: true });
    let e = await get(ev.khan.id);
    expect(e.fnb[0]).toMatchObject({ status: 'SERVED', charged: false });                                // the package pays for it
    expect(await charges(e.bill.folioId)).toEqual([]);
    expect(await ok(call('POST', CH, desk, { guests: 230 }))).toEqual({ guests: 230 });
    await code(call('POST', CH, desk, {}), 409, 'PACKAGE_CHARGED');
    await code(call('PUT', E(`/${ev.khan.id}/package`), desk, { packageId: pk.gold.id, guests: 240 }), 409, 'PACKAGE_CHARGED');
    e = await get(ev.khan.id);
    expect(e.package).toMatchObject({ guests: 220, billedGuests: 230, total: { amount: '920000.00' } });
    const c = await charges(e.bill.folioId);
    expect(c.map((x) => [x.txn_code, x.amount_minor, x.quantity]).sort()).toEqual([['FNB', '4600000', 230], ['FNB', '57500000', 230], ['HALL', '23000000', 230], ['MISC', '6900000', 230]]);
    expect(e.bill.balance.amount).toBe('920000.00');
    await ok(call('POST', E(`/${ev.khan.id}/invoices`), desk, {}), 201);
    const inv = await adminDb.selectFrom('invoice').select(['total_minor']).where('folio_id', '=', e.bill.folioId).executeTakeFirstOrThrow();
    expect(inv.total_minor).toBe('92000000');
    await code(call('POST', E(`/${ev.khan.id}/cancel`), O(), { reason: 'Guests fell out' }), 409, 'EVENT_HAS_CHARGES');
  });

  it('a package without the hall leaves the halls charged; a package with nothing used can be taken off, and its food with it', async () => {
    ev.seminar = await mkEvent({ name: 'Pharma seminar', kind: 'CONFERENCE', firstDate: '2026-11-28', lastDate: '2026-11-28' });
    await ok(call('PUT', E(`/${ev.seminar.id}/package`), desk, { packageId: pk.conf.id, guests: 40 }));
    await code(call('POST', E(`/${ev.seminar.id}/functions`), desk, { spaceId: room.id, title: 'Morning', date: '2026-11-28', startTime: '09:00', endTime: '13:00', pricing: 'HALF_DAY', inPackage: true }), 422, 'NO_HALL_IN_PACKAGE');
    const f = await ok(call('POST', E(`/${ev.seminar.id}/functions`), desk, { spaceId: room.id, title: 'Morning', date: '2026-11-28', startTime: '09:00', endTime: '13:00', pricing: 'HALF_DAY' }), 201);
    expect(f).toMatchObject({ inPackage: false, amount: { amount: '15000.00' } });
    expect((await get(ev.seminar.id)).fnb.map((l: any) => [l.name, l.quantity, l.inPackage])).toEqual([['Hi-tea', 40, true]]);
    const del = await call('DELETE', E(`/${ev.seminar.id}/package`), desk);
    expect(del.statusCode).toBe(204);
    const e = await get(ev.seminar.id);
    expect([e.package, e.fnb]).toEqual([null, []]);
    await code(call('POST', E(`/${ev.seminar.id}/package/charge`), desk, {}), 409, 'NO_PACKAGE');
    ev.morning = f;
  });
});

describe('food when plans change', () => {
  it('a function’s food moves with it, and is cancelled with it', async () => {
    const F = E(`/${ev.seminar.id}/fnb`);
    await ok(call('PATCH', E(`/${ev.seminar.id}`), desk, { lastDate: '2026-11-29', version: (await get(ev.seminar.id)).version }));
    await ok(call('POST', F, desk, { date: '2026-11-28', serveAt: '11:00', menuId: m.tea.id, quantity: 40, functionId: ev.morning.id }), 201);
    const b = (await get(ev.seminar.id)).functions[0];
    await ok(call('PATCH', S(`/bookings/${ev.morning.id}`), desk, { date: '2026-11-29', version: b.version }));
    expect((await get(ev.seminar.id)).fnb.map((l: any) => [l.date, l.function])).toEqual([['2026-11-29', 'Morning']]);
    await ok(call('POST', S(`/bookings/${ev.morning.id}/cancel`), O(), { reason: 'Moved online' }));
    expect((await get(ev.seminar.id)).fnb.map((l: any) => [l.name, l.status])).toEqual([['Hi-tea', 'CANCELLED']]);
  });

  it('new dates that leave food behind are refused; cancelling the event cancels the food still planned', async () => {
    await ok(call('POST', E(`/${ev.seminar.id}/fnb`), desk, { date: '2026-11-29', name: 'Lunch boxes', unitPrice: '900', quantity: 40 }), 201);
    const e = await get(ev.seminar.id);
    const r = await code(call('PATCH', E(`/${ev.seminar.id}`), desk, { lastDate: '2026-11-28', version: e.version }), 409, 'OUTSIDE_EVENT_DATES');
    expect(r.fnb).toEqual([{ name: 'Lunch boxes', date: '2026-11-29' }]);
    await ok(call('POST', E(`/${ev.seminar.id}/cancel`), O(), { reason: 'Sponsor pulled out' }));
    expect((await adminDb.selectFrom('event_fnb').select('status').where('event_id', '=', ev.seminar.id).orderBy('created_at').execute()).map((x) => x.status)).toEqual(['CANCELLED', 'CANCELLED']);
    await code(call('POST', E(`/${ev.seminar.id}/fnb`), desk, { date: '2026-11-29', name: 'Lunch boxes', unitPrice: '900', quantity: 40 }), 409, 'EVENT_CANCELLED');
  });

  it('food already served and charged stops the event being cancelled, like a function on the bill', async () => {
    const x = await mkEvent({ name: 'Board dinner', kind: 'MEETING', firstDate: '2026-11-25', lastDate: '2026-11-25' });
    await ok(call('POST', E(`/${x.id}/fnb`), desk, { date: '2026-11-25', name: 'Plated dinner', unitPrice: '3000', quantity: 12 }), 201);
    const line = (await get(x.id)).fnb[0];
    await ok(call('POST', E(`/${x.id}/fnb/${line.id}/serve`), desk));
    const r = await code(call('POST', E(`/${x.id}/cancel`), O(), { reason: 'Board changed the date' }), 409, 'EVENT_HAS_CHARGES');
    expect(r.detail).toContain('Plated dinner');
  });
});
