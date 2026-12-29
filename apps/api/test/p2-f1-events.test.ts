import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package F1 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#f1): halls say how many they take in each setup style (21.04, 21.09)
// and the halls that fit a function come first (21.08); an event record (a wedding, a conference) ties its functions in the halls, its agenda,
// its guests' rooms (a group) and one bill (21.01, 21.02).

const K = p1Kit('f1ev');
const { call, ok, code, key, at, hotel, staff, u, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W;
let desk: Record<string, string>, sales: Record<string, string>, hk: Record<string, string>;
let hall: { id: string }, room: { id: string };
const ev: Record<string, any> = {};
const S = (tail = '') => u(w, `spaces${tail}`);
const E = (tail = '') => u(w, `events${tail}`);
const get = (id: string) => ok(call('GET', E(`/${id}`), O()));
const wedding = { name: 'Ali & Sara wedding', kind: 'WEDDING', contactName: 'Mr Raza', contactPhone: '03001234567', contactEmail: 'Raza@Family.test', firstDate: '2026-11-20', lastDate: '2026-11-22', expectedGuests: 250 };
const fn = (o: Record<string, unknown> = {}) => ({ spaceId: hall.id, title: 'Mehndi', date: '2026-11-20', startTime: '19:00', endTime: '23:00', pricing: 'HALF_DAY', setupStyle: 'BANQUET', attendees: 250, ...o });
const mkGroup = async (name: string) => (await ok(call('POST', u(w, 'groups'), O(), { name, contactName: 'Mr Raza', contactPhone: '03001234567', cutoffDate: '2026-11-15',
  blocks: [{ roomTypeId: w.rt, arrival: '2026-11-20', departure: '2026-11-22', rooms: 2 }] }), 201)).id as string;
const pay = (folioId: string, amount: string) => call('POST', u(w, `folios/${folioId}/payments`), O(), { method: 'CARD_SLIP', amount, cardLast4: '4242', reference: `RRN${Date.now() % 1e6}`, approvalCode: 'A12345', kind: 'DEPOSIT' }, key());

beforeAll(async () => {
  await K.setup();
  w = await hotel({ rooms: 12 });
  at('2026-11-01', '10:00');
  desk = await staff(w, 'front_desk_agent'); sales = await staff(w, 'sales_executive'); hk = await staff(w, 'housekeeper');
});
afterAll(() => K.teardown());

describe('halls by setup style (21.04, 21.09) and the halls that fit (21.08)', () => {
  it('a hall says how many it takes in each way it is set up; its capacity is the largest', async () => {
    hall = await ok(call('POST', S(), O(), { name: 'Banquet hall', nameUr: 'بینکوئٹ ہال', halfDay: '150000', fullDay: '250000', bufferMinutes: 60 }), 201);
    room = await ok(call('POST', S(), O(), { name: 'Meeting room', hourly: '5000', halfDay: '15000' }), 201);
    await code(call('PUT', S(`/${hall.id}/setups`), desk, { setups: [{ style: 'BANQUET', capacity: 300 }] }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', S(`/${hall.id}/setups`), O(), { setups: [{ style: 'BANQUET', capacity: 300 }, { style: 'BANQUET', capacity: 200 }] }), 400, 'VALIDATION_FAILED');
    const h = await ok(call('PUT', S(`/${hall.id}/setups`), O(), { setups: [{ style: 'BANQUET', capacity: 300 }, { style: 'THEATRE', capacity: 500 }, { style: 'RECEPTION', capacity: 600 }] }));
    expect(h).toMatchObject({ capacity: 600, setups: [{ style: 'RECEPTION', capacity: 600 }, { style: 'THEATRE', capacity: 500 }, { style: 'BANQUET', capacity: 300 }] });
    await ok(call('PUT', S(`/${room.id}/setups`), O(), { setups: [{ style: 'BOARDROOM', capacity: 12 }, { style: 'THEATRE', capacity: 40 }] }));
    const l = await ok(call('GET', S(), desk));
    expect(l.items.map((s: any) => [s.name, s.capacity, s.setups.length])).toEqual([['Banquet hall', 600, 3], ['Meeting room', 40, 2]]);
  });

  it('a hire set up a way the hall is not, or with more people than it then takes, is refused', async () => {
    const base = { spaceId: room.id, eventName: 'Board meeting', hostName: 'Mr Khan', date: '2026-11-05', startTime: '10:00', endTime: '12:00', pricing: 'HOURLY', billTo: 'SEPARATE' };
    await code(call('POST', S('/bookings'), O(), { ...base, setupStyle: 'BANQUET' }), 422, 'SETUP_NOT_OFFERED');
    const over = await code(call('POST', S('/bookings'), O(), { ...base, setupStyle: 'BOARDROOM', attendees: 15 }), 422, 'OVER_CAPACITY');
    expect(over.capacity).toBe(12);
    await code(call('POST', S('/bookings'), O(), { ...base, attendees: 45 }), 422, 'OVER_CAPACITY');                       // with no setup, the hall's largest
    const b = await ok(call('POST', S('/bookings'), O(), { ...base, setupStyle: 'BOARDROOM', attendees: 10 }), 201);
    expect(b).toMatchObject({ setupStyle: 'BOARDROOM', attendees: 10, event: null });
    await code(call('PATCH', S(`/bookings/${b.id}`), O(), { attendees: 30, version: b.version }), 422, 'OVER_CAPACITY');     // more people need another setup
    expect(await ok(call('PATCH', S(`/bookings/${b.id}`), O(), { attendees: 30, setupStyle: 'THEATRE', version: b.version }))).toMatchObject({ setupStyle: 'THEATRE', attendees: 30 });
  });

  it('for a function, the halls that fit and are free come first, the smallest first', async () => {
    const q = (s: string) => ok(call('GET', S(`/fits?date=2026-11-05&${s}`), desk));
    let r = await q('startTime=14:00&endTime=17:00&attendees=30&setupStyle=THEATRE');
    expect(r.items.map((x: any) => [x.name, x.takes, x.bigEnough, x.free])).toEqual([['Meeting room', 40, true, true], ['Banquet hall', 500, true, true]]);
    r = await q('startTime=10:30&endTime=11:30&attendees=30&setupStyle=THEATRE');                           // the meeting room is taken then
    expect(r.items.map((x: any) => [x.name, x.free])).toEqual([['Banquet hall', true], ['Meeting room', false]]);
    expect(r.items[1].clash).toMatchObject({ eventName: 'Board meeting' });
    r = await q('startTime=14:00&endTime=17:00&attendees=200&setupStyle=BANQUET');
    expect(r.items.map((x: any) => [x.name, x.takes, x.offered, x.bigEnough])).toEqual([['Banquet hall', 300, true, true], ['Meeting room', null, false, false]]);
    await code(call('GET', S('/fits?date=2026-11-05&startTime=17:00&endTime=14:00'), desk), 422, 'TIME_RANGE_INVALID');
  });
});

describe('the event record (21.01, 21.02)', () => {
  it('a wedding is one record with its contact, its dates and a bill of its own; the desk and sales can make one, housekeeping cannot', async () => {
    await code(call('POST', E(), hk, wedding), 403, 'PERMISSION_DENIED');
    await code(call('POST', E(), O(), { ...wedding, lastDate: '2026-11-19' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', E(), O(), { ...wedding, firstDate: '2026-10-30', lastDate: '2026-10-31' }), 422, 'DATE_IN_PAST');
    const e = await ok(call('POST', E(), desk, wedding), 201);
    expect(e).toMatchObject({ number: expect.stringMatching(/-EV00001$/), name: 'Ali & Sara wedding', kind: 'WEDDING', status: 'TENTATIVE', contactEmail: 'raza@family.test', firstDate: '2026-11-20', lastDate: '2026-11-22',
      expectedGuests: 250, group: null, functions: [], agenda: [], bill: { folioNo: expect.stringMatching(/-F\d{6}$/), status: 'OPEN', withGroup: false, balance: { amount: '0.00' } } });
    const f = await adminDb.selectFrom('folio').select(['folio_type', 'group_id']).where('id', '=', e.bill.folioId).executeTakeFirstOrThrow();
    expect(f).toEqual({ folio_type: 'MASTER', group_id: null });
    ev.wedding = e;
    ev.conf = await ok(call('POST', E(), sales, { name: 'Pharma conference', kind: 'CONFERENCE', contactName: 'Dr Aslam', firstDate: '2026-11-25', lastDate: '2026-11-26', expectedGuests: 120 }), 201);
    expect(ev.conf.number).toMatch(/-EV00002$/);
    const l = await ok(call('GET', E(), desk));
    expect(l.items.map((x: any) => [x.name, x.functions, x.group])).toEqual([['Ali & Sara wedding', 0, null], ['Pharma conference', 0, null]]);
  });

  it('its functions are hall hires on the event’s bill, within its dates and set up for its people', async () => {
    const id = ev.wedding.id;
    await code(call('POST', E(`/${id}/functions`), hk, fn()), 403, 'PERMISSION_DENIED');
    await code(call('POST', E(`/${id}/functions`), O(), fn({ date: '2026-11-23' })), 422, 'OUTSIDE_EVENT_DATES');
    await code(call('POST', E(`/${id}/functions`), O(), fn({ attendees: 350 })), 422, 'OVER_CAPACITY');
    const m = await ok(call('POST', E(`/${id}/functions`), desk, fn()), 201);
    expect(m).toMatchObject({ eventName: 'Mehndi', hostName: 'Mr Raza', billTo: 'EVENT', setupStyle: 'BANQUET', attendees: 250, amount: { amount: '150000.00' }, status: 'BOOKED',
      event: { id, number: ev.wedding.number, name: 'Ali & Sara wedding' }, bill: { folioId: ev.wedding.bill.folioId } });
    await code(call('POST', E(`/${id}/functions`), O(), fn({ title: 'Dholki', startTime: '22:00', endTime: '23:30', pricing: 'FULL_DAY' })), 409, 'SPACE_TAKEN');
    ev.baraat = await ok(call('POST', E(`/${id}/functions`), O(), fn({ title: 'Baraat', date: '2026-11-21', startTime: '12:00', endTime: '20:00', pricing: 'FULL_DAY', attendees: 300 })), 201);
    ev.mehndi = m;
    await code(call('PATCH', S(`/bookings/${m.id}`), O(), { date: '2026-11-24', version: m.version }), 422, 'OUTSIDE_EVENT_DATES');
    const cal = await ok(call('GET', S('/bookings?from=2026-11-20&to=2026-11-22'), desk));
    expect(cal.items.map((h: any) => [h.eventName, h.event?.number])).toEqual([['Mehndi', ev.wedding.number], ['Baraat', ev.wedding.number]]);
    const e = await get(id);
    expect(e.functions.map((f: any) => f.eventName)).toEqual(['Mehndi', 'Baraat']);
    expect(e.hallTotal.amount).toBe('400000.00');
    // a function is not invoiced or billed to a company on its own: its charge is the event's
    await code(call('POST', S(`/bookings/${m.id}/invoices`), O(), {}), 422, 'EVENT_FUNCTION');
  });

  it('its agenda says what happens when, on its own or within a function', async () => {
    const id = ev.wedding.id;
    await code(call('POST', E(`/${id}/agenda`), O(), { date: '2026-11-23', startTime: '10:00', title: 'Brunch' }), 422, 'OUTSIDE_EVENT_DATES');
    await code(call('POST', E(`/${id}/agenda`), O(), { date: '2026-11-21', startTime: '10:00', title: 'Brunch', functionId: ev.conf.id }), 422, 'FUNCTION_UNKNOWN');
    await code(call('POST', E(`/${id}/agenda`), O(), { date: '2026-11-21', startTime: '14:00', endTime: '13:00', title: 'Nikah' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', E(`/${id}/agenda`), desk, { date: '2026-11-21', startTime: '13:00', endTime: '14:00', title: 'Nikah', functionId: ev.baraat.id }), 201);
    await ok(call('POST', E(`/${id}/agenda`), desk, { date: '2026-11-21', startTime: '12:30', title: 'Baraat arrives', functionId: ev.baraat.id, note: 'Band at the gate' }), 201);
    const gone = await ok(call('POST', E(`/${id}/agenda`), desk, { date: '2026-11-20', startTime: '18:00', title: 'Photos on the lawn' }), 201);
    expect((await call('DELETE', E(`/${id}/agenda/${gone.id}`), desk)).statusCode).toBe(204);
    const e = await get(id);
    expect(e.agenda.map((a: any) => [a.date, a.startTime, a.endTime, a.title, a.function])).toEqual([['2026-11-21', '12:30', null, 'Baraat arrives', 'Baraat'], ['2026-11-21', '13:00', '14:00', 'Nikah', 'Baraat']]);
  });

  it('it moves from tentative to definite; its dates cannot leave a function behind', async () => {
    const id = ev.wedding.id;
    expect((await ok(call('PUT', E(`/${id}/status`), desk, { status: 'DEFINITE' }))).status).toBe('DEFINITE');
    await code(call('PUT', E(`/${id}/status`), desk, { status: 'DEFINITE' }), 409, 'NO_CHANGE');
    const e = await get(id);
    const out = await code(call('PATCH', E(`/${id}`), O(), { firstDate: '2026-11-21', version: e.version }), 409, 'OUTSIDE_EVENT_DATES');
    expect(out.functions).toEqual([{ number: ev.mehndi.number, title: 'Mehndi', date: '2026-11-20' }]);
    await code(call('PATCH', E(`/${id}`), O(), { expectedGuests: 260, version: e.version - 1 }), 412, 'VERSION_CONFLICT');
    expect(await ok(call('PATCH', E(`/${id}`), O(), { expectedGuests: 260, lastDate: '2026-11-23', version: e.version }))).toMatchObject({ expectedGuests: 260, lastDate: '2026-11-23' });
  });
});

describe('the rooms and the one bill', () => {
  it('the event’s guests stay in a group whose bill is the event’s bill', async () => {
    const g = await mkGroup('Ali & Sara wedding guests');
    const e = await ok(call('PUT', E(`/${ev.wedding.id}/group`), desk, { groupId: g }));
    expect(e.group).toMatchObject({ id: g, code: expect.stringMatching(/^GRP-\d{4}$/), name: 'Ali & Sara wedding guests', roomNights: 4, pickedUp: 0, bookings: 0 });
    expect(e.bill).toMatchObject({ folioId: ev.wedding.bill.folioId, withGroup: true });
    const gb = await ok(call('GET', u(w, `groups/${g}/bill`), O()));
    expect(gb.folio.id).toBe(ev.wedding.bill.folioId);                                                       // one bill: the group's and the event's
    await code(call('PUT', E(`/${ev.conf.id}/group`), O(), { groupId: g }), 409, 'GROUP_HAS_EVENT');
    await code(call('PUT', E(`/${ev.wedding.id}/group`), O(), { groupId: await mkGroup('Other') }), 409, 'EVENT_HAS_GROUP');
    ev.group = g;
  });

  it('a group that already has its bill brings it: the event moves onto it, functions and all, while the event’s own bill is empty', async () => {
    const g = await mkGroup('Pharma delegates');
    const gb = await ok(call('POST', u(w, `groups/${g}/bill`), O()), 201);
    const f = await ok(call('POST', E(`/${ev.conf.id}/functions`), O(), { spaceId: hall.id, title: 'Day 1 sessions', date: '2026-11-25', startTime: '09:00', endTime: '17:00', pricing: 'FULL_DAY', setupStyle: 'THEATRE', attendees: 120 }), 201);
    const own = ev.conf.bill.folioId;
    const e = await ok(call('PUT', E(`/${ev.conf.id}/group`), O(), { groupId: g }));
    expect(e.bill.folioId).toBe(gb.folioId);
    expect(gb.folioId).not.toBe(own);
    expect(e.functions[0]).toMatchObject({ id: f.id, bill: { folioId: e.bill.folioId } });
    expect((await adminDb.selectFrom('folio').select('status').where('id', '=', own).executeTakeFirstOrThrow()).status).toBe('VOID');
    // made for a group that has a bill, an event uses it from the start
    const g2 = await mkGroup('Seminar delegates'); const b2 = await ok(call('GET', u(w, `groups/${g2}/bill`), O()));
    expect(b2.folio).toBeNull();
    const s = await ok(call('POST', E(), O(), { name: 'Seminar', kind: 'MEETING', contactName: 'Ms Noor', firstDate: '2026-11-27', lastDate: '2026-11-27', groupId: g2 }), 201);
    expect(s.bill.withGroup).toBe(true);
    expect((await ok(call('GET', u(w, `groups/${g2}/bill`), O()))).folio.id).toBe(s.bill.folioId);
    ev.seminar = s;
  });

  it('when both already have money or charges on their bills, they are not joined', async () => {
    const x = await ok(call('POST', E(), O(), { name: 'Gala dinner', kind: 'PARTY', contactName: 'Mr Butt', firstDate: '2026-11-28', lastDate: '2026-11-28' }), 201);
    await ok(pay(x.bill.folioId, '20000'), 201);
    const g = await mkGroup('Gala guests'); await ok(call('POST', u(w, `groups/${g}/bill`), O()), 201);
    await code(call('PUT', E(`/${x.id}/group`), O(), { groupId: g }), 409, 'BOTH_HAVE_BILLS');
    ev.gala = x;
  });

  it('a deposit goes on the event’s bill; a function done is charged there; the event’s invoice names the event', async () => {
    const id = ev.wedding.id;
    await ok(pay(ev.wedding.bill.folioId, '100000'), 201);
    at('2026-11-20', '19:30');
    await adminDb.updateTable('property').set({ business_date: '2026-11-20' }).where('id', '=', w.pid).execute();
    const done = await ok(call('POST', S(`/bookings/${ev.mehndi.id}/complete`), desk));
    expect(done).toMatchObject({ status: 'COMPLETED', bill: { folioId: ev.wedding.bill.folioId } });
    const e = await get(id);
    expect(e.bill.balance.amount).toBe('50000.00');                                                        // 150,000 for the mehndi less the 100,000 deposit
    const p = await adminDb.selectFrom('folio_posting').select(['txn_code', 'amount_minor']).where('folio_id', '=', e.bill.folioId).where('posting_type', '=', 'CHARGE').execute();
    expect(p).toEqual([{ txn_code: 'HALL', amount_minor: '15000000' }]);
    await code(call('POST', E(`/${id}/invoices`), hk, {}), 403, 'PERMISSION_DENIED');
    await ok(call('POST', E(`/${id}/invoices`), desk, {}), 201);
    const inv = (await get(id)).invoices;
    expect(inv).toHaveLength(1);
    expect(inv[0]).toMatchObject({ docType: 'TAX_INVOICE' });
    const doc = await adminDb.selectFrom('invoice').select(['bill_to', 'reference']).where('id', '=', inv[0].id).executeTakeFirstOrThrow();
    expect(doc.reference).toMatchObject({ eventNumber: ev.wedding.number, eventName: 'Ali & Sara wedding', eventFrom: '2026-11-20', eventTo: '2026-11-23' });
    expect(doc.bill_to).toMatchObject({ name: 'Mr Raza' });
    await code(call('POST', E(`/${id}/invoices`), desk, {}), 422, 'NOTHING_TO_INVOICE');
  });
});

describe('cancelling an event', () => {
  it('is not done while a function is on the bill, or money is on its own bill', async () => {
    await code(call('POST', E(`/${ev.wedding.id}/cancel`), O(), { reason: 'Family emergency' }), 409, 'EVENT_HAS_CHARGES');
    await code(call('POST', E(`/${ev.gala.id}/cancel`), O(), { reason: 'Sponsor pulled out' }), 409, 'BILL_HAS_PAYMENTS');
  });

  it('cancels the functions to come; its own bill is voided, a group’s bill stays with the group', async () => {
    const f = await ok(call('POST', E(`/${ev.seminar.id}/functions`), O(), { spaceId: room.id, title: 'Seminar', date: '2026-11-27', startTime: '10:00', endTime: '13:00', pricing: 'HALF_DAY', setupStyle: 'THEATRE', attendees: 35 }), 201);
    await code(call('POST', E(`/${ev.seminar.id}/cancel`), O(), { reason: 'no' }), 400, 'VALIDATION_FAILED');
    const e = await ok(call('POST', E(`/${ev.seminar.id}/cancel`), desk, { reason: 'Speaker unwell' }));
    expect(e).toMatchObject({ status: 'CANCELLED', cancelReason: 'Speaker unwell', bill: { status: 'OPEN', withGroup: true } });
    expect(e.functions).toEqual([expect.objectContaining({ id: f.id, status: 'CANCELLED', cancelReason: 'Event cancelled: Speaker unwell' })]);
    await code(call('POST', E(`/${ev.seminar.id}/functions`), O(), { spaceId: room.id, title: 'Again', date: '2026-11-27', startTime: '10:00', endTime: '11:00', pricing: 'HOURLY' }), 409, 'EVENT_CANCELLED');
    await code(call('PUT', E(`/${ev.seminar.id}/status`), O(), { status: 'DEFINITE' }), 409, 'EVENT_CANCELLED');
    const lone = await ok(call('POST', E(), O(), { name: 'Birthday', kind: 'PARTY', contactName: 'Ms Hina', firstDate: '2026-11-29', lastDate: '2026-11-29' }), 201);
    const c = await ok(call('POST', E(`/${lone.id}/cancel`), O(), { reason: 'Moved to another venue' }));
    expect(c.bill.status).toBe('VOID');
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', lone.id).orderBy('occurred_at').execute();
    expect(audit.map((a) => a.action)).toEqual(['event.create', 'event.cancel']);
  });
});
