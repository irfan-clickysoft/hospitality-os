import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, O: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string> = {}, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code, x.body).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `gc-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gchange'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => at('2026-11-01', '09:00'));

/** Standard rooms 101–103 at 12,000 and one suite, 201, at 20,000. Free cancellation until 72 hours before arrival, then one night. */
async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GC${++n}`, name: `Changes ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  const suite = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STE', name: 'Suite', maxAdults: 2, maxChildren: 0, maxOccupancy: 2, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 103 });
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: suite, from: 201, to: 201 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: suite, amount: '20000', extraAdult: '0', extraChild: '0' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, suite, bar, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@gchange.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return as(T.tenantId, id); };
async function book(w: W, o: { arrival?: string; departure?: string; rooms?: number; name?: string; source?: string; companyId?: string } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-10', departure: o.departure ?? '2026-11-12', adults: 2, channel: 'PHONE', roomTypeId: w.rt, ...(o.companyId ? { companyId: o.companyId } : {}) })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: o.name ?? `Guest ${++n}`, phone: `0301${String(6000000 + ++n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: o.source ?? 'PHONE', ...(o.companyId ? { companyId: o.companyId } : {}), lines: Array.from({ length: o.rooms ?? 1 }, () => ({ quoteToken: q.options[0].quoteToken })) }, key()), 201);
  const token = (await ok(call('GET', u(w, `reservations/${r.id}/guest-link`), O))).token as string;
  return { id: r.id as string, no: r.confirmationNo as string, lines: r.lines.map((l: any) => l.id) as string[], token, g: `/v1/guest/booking/${token}` };
}
type B = Awaited<ReturnType<typeof book>>;
const page = (b: B) => ok(call('GET', b.g));
const preview = (b: B, change: object) => call('POST', `${b.g}/changes/preview`, {}, { change });
const send = (b: B, change: object, f: any, note?: string) => call('POST', `${b.g}/changes`, {}, { change, ...(note ? { note } : {}), seen: { total: f.after.total.amount, fee: f.fee?.amount ?? null } });
/** What the guest does on the page: look at the price, then send it. */
const ask = async (b: B, change: object) => { const f = await ok(preview(b, change)); return { f, id: (await ok(send(b, change, f), 201)).id as string }; };
const apply = (w: W, id: string, h = O, body: object = {}) => call('POST', u(w, `guest-requests/${id}/apply`), h, body);
const detail = (w: W, b: B) => ok(call('GET', u(w, `reservations/${b.id}`), O));
const checkIn = (w: W, b: B, room: string, k = 0) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[k]}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const assign = (w: W, b: B, room: string) => ok(call('PUT', u(w, `reservations/${b.id}/rooms/${b.lines[0]}/assignment`), O, { roomId: w.room[room] }));
const free = async (w: W, date: string) => { const r = await adminDb.selectFrom('inventory_day').selectAll().where('property_id', '=', w.pid).where('room_type_id', '=', w.rt).where('business_date', '=', date).executeTakeFirstOrThrow(); return r as Record<string, any>; };
const pay = (w: W, b: B, body: Record<string, unknown>) => ok(call('POST', u(w, `reservations/${b.id}/payments`), O, body, key()), 201);
/** Finance finds the transfer on the bank statement. */
const verify = async (w: W, b: B) => { const acc = await addUser(T.tenantId, `acc${++n}@gchange.test`); await assignRole(T.tenantId, acc, 'accountant', 'PROPERTY', w.pid); const p = await adminDb.selectFrom('payment as p').innerJoin('folio as f', 'f.id', 'p.folio_id').select('p.id').where('f.reservation_id', '=', b.id).where('p.status', '=', 'PENDING_VERIFICATION').executeTakeFirstOrThrow(); return ok(call('POST', u(w, `payments/${p.id}/verify`), as(T.tenantId, acc, { mfa: true }), { approve: true })); };
const upload = (url: string, headers: Record<string, string>, data: Buffer, fields: Record<string, string> = {}) => {
  const b = '----hosboundary'; const text = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  const payload = Buffer.concat([Buffer.from(`${text}--${b}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');

describe('a guest changes the dates', () => {
  it('sees the price first, and looking changes nothing: not the booking, the rooms for sale, the bill or the record', async () => {
    const w = await hotel(); const b = await book(w);
    expect((await page(b)).change).toEqual({ dates: true, stayLonger: false, addRoom: true, removeRoom: false, cancel: true, blocked: null });
    const was = { d: await detail(w, b), inv: await free(w, '2026-11-13'), audit: (await adminDb.selectFrom('audit_log').select('id').where('resource_id', '=', b.id).execute()).length, events: (await adminDb.selectFrom('outbox_event').select('id').where('aggregate_id', '=', b.id).execute()).length };
    const f = await ok(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-11', departure: '2026-11-14' }));
    expect(f).toMatchObject({ before: { nights: 2, total: { amount: '24000.00' } }, after: { nights: 3, arrival: '2026-11-11', total: { amount: '36000.00' }, balance: { amount: '36000.00' } }, difference: { amount: '12000.00' }, fee: null, refund: null });
    expect(await detail(w, b)).toEqual(was.d); expect(await free(w, '2026-11-13')).toEqual(was.inv);
    expect((await adminDb.selectFrom('audit_log').select('id').where('resource_id', '=', b.id).execute()).length).toBe(was.audit);
    expect((await adminDb.selectFrom('outbox_event').select('id').where('aggregate_id', '=', b.id).execute()).length).toBe(was.events);
    await code(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-10', departure: '2026-11-12' }), 422, 'NO_CHANGE');
    await code(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-12', departure: '2026-11-12' }), 422, 'VALIDATION_FAILED');
    await code(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-10-28', departure: '2026-11-12' }), 422, 'DATE_IN_PAST');
  });

  it('sends it, the front desk makes it in one press at that price, and it is answered once', async () => {
    const w = await hotel(); const b = await book(w); const desk = await staff(w, 'front_desk_agent');
    const change = { kind: 'CHANGE_DATES', arrival: '2026-11-11', departure: '2026-11-14' }; const f = await ok(preview(b, change));
    const stale = await code(send(b, change, { after: { total: { amount: '1.00' } }, fee: null }), 409, 'PRICE_CHANGED'); expect(stale.figures.after.total.amount).toBe('36000.00');       // never held to a price that is not the price
    const id = (await ok(send(b, change, f, 'Our flight moved'), 201)).id;
    await code(send(b, { ...change, departure: '2026-11-15' }, await ok(preview(b, { ...change, departure: '2026-11-15' }))), 409, 'CHANGE_WAITING');           // one at a time
    const mine = (await page(b)).requests[0]; expect(mine).toMatchObject({ id, kind: 'CHANGE_DATES', status: 'NEW', note: 'Our flight moved', change: { ask: change, shown: { after: { total: { amount: '36000.00' } } } } });
    const list = await ok(call('GET', u(w, 'guest-requests'), desk)); expect(list.items[0]).toMatchObject({ id, kind: 'CHANGE_DATES', change: { ask: change, rooms: [] } });
    expect((await ok(call('GET', u(w, 'inbox'), desk))).items.map((x: any) => x.kind)).toContain('GUEST_REQUEST_CHANGE_DATES');
    expect((await detail(w, b)).arrival ?? (await detail(w, b)).lines[0].arrival).toBe('2026-11-10');                // not until the hotel says so
    const r = await ok(apply(w, id, desk)); expect(r).toMatchObject({ status: 'DONE', figures: { after: { total: { amount: '36000.00' } } } });
    const now = await page(b); expect(now.booking).toMatchObject({ arrival: '2026-11-11', departure: '2026-11-14' }); expect(now.requests[0].status).toBe('DONE'); expect(now.pricing.total.amount).toBe('36000.00');
    await code(apply(w, id, desk), 409, 'ALREADY_ANSWERED');
    await code(call('PATCH', u(w, `guest-requests/${id}`), desk, { status: 'DECLINED', staffNote: 'Too late' }), 409, 'ALREADY_ANSWERED');
  });

  it('gives back the room number when that room is taken on the new dates, and still sells the change', async () => {
    const w = await hotel(); const b = await book(w); const other = await book(w, { arrival: '2026-11-13', departure: '2026-11-15', name: 'Someone Private' });
    await assign(w, b, '101'); await assign(w, other, '101');
    expect((await page(b)).rooms[0].roomNumber).toBe('101');
    const { id } = await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-12', departure: '2026-11-14' }); await ok(apply(w, id));
    const p = await page(b); expect(p.rooms[0]).toMatchObject({ roomNumber: null, arrival: '2026-11-12' });
  });

  it('says plainly when the hotel is full, without saying who is in it', async () => {
    const w = await hotel(); const b = await book(w); for (let k = 0; k < 3; k++) await book(w, { arrival: '2026-11-20', departure: '2026-11-22', name: 'Someone Private' });
    const r = await preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-20', departure: '2026-11-22' });
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe('NOT_AVAILABLE'); expect(r.body).not.toMatch(/Private/);
  });

  it('can move one room of several', async () => {
    const w = await hotel(); const b = await book(w, { rooms: 2 });
    const { id, f } = await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-10', departure: '2026-11-13', roomIds: [b.lines[1]] }); expect(f.difference.amount).toBe('12000.00');
    expect((await ok(call('GET', u(w, 'guest-requests'), O))).items[0].change.rooms).toEqual([{ no: 2, type: 'Standard', number: null }]);
    await ok(apply(w, id)); expect((await page(b)).rooms.map((r: any) => r.departure)).toEqual(['2026-11-12', '2026-11-13']);
    const other = await book(w); await code(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-10', departure: '2026-11-13', roomIds: [other.lines[0]] }), 409, 'CHANGE_NOT_POSSIBLE');         // another booking's room is not theirs to move
  });

  it('does not take a new price by surprise: when it has moved since the guest looked, the desk decides', async () => {
    const w = await hotel(); const b = await book(w); const { id } = await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-10', departure: '2026-11-13' });
    await adminDb.updateTable('rate_base').set({ amount_minor: '1500000' } as never).where('room_type_id', '=', w.rt).execute();
    const r = await code(apply(w, id), 409, 'PRICE_CHANGED'); expect(r).toMatchObject({ shown: { after: { total: { amount: '36000.00' } } }, figures: { after: { total: { amount: '39000.00' } } } });
    expect((await page(b)).pricing.total.amount).toBe('24000.00');
    await ok(apply(w, id, O, { acceptNewPrice: true })); expect((await page(b)).pricing.total.amount).toBe('39000.00');
  });
});

describe('a guest adds or takes away a room', () => {
  it('offers only what is free, with the price for the stay, and adds it to the same booking', async () => {
    const w = await hotel(); const b = await book(w); await book(w, { rooms: 2 });                  // the standard rooms are now all sold
    const r = await ok(call('GET', `${b.g}/changes/rooms?adults=2`)); expect(r).toMatchObject({ arrival: '2026-11-10', nights: 2 }); expect(r.items).toMatchObject([{ id: w.suite, name: 'Suite', total: { amount: '40000.00' } }]);
    expect((await ok(call('GET', `${b.g}/changes/rooms?adults=3`))).items).toEqual([]);               // three do not fit in the suite
    const change = { kind: 'ADD_ROOM', roomTypeId: w.suite, adults: 2, children: 0 }; const { id, f } = await ask(b, change); expect(f).toMatchObject({ after: { rooms: 2, total: { amount: '64000.00' } }, difference: { amount: '40000.00' } });
    expect((await ok(call('GET', u(w, 'guest-requests'), O))).items[0].change).toMatchObject({ roomType: 'Suite' });
    await ok(apply(w, id)); const p = await page(b); expect(p.rooms.map((x: any) => x.roomType.name)).toEqual(['Standard', 'Suite']); expect(p.change.removeRoom).toBe(true);
    await code(preview(b, change), 409, 'NOT_AVAILABLE');
    expect((await detail(w, b)).lines).toHaveLength(2);
  });

  it('takes a room away free of charge in time, and with the fee the booking says when it is late', async () => {
    const w = await hotel(); const b = await book(w, { rooms: 3 });
    const { id, f } = await ask(b, { kind: 'REMOVE_ROOM', roomId: b.lines[1] }); expect(f).toMatchObject({ fee: null, after: { rooms: 2, total: { amount: '48000.00' } } });
    await ok(apply(w, id)); expect((await page(b)).rooms).toHaveLength(2);
    at('2026-11-09', '12:00');                                                    // about a day before
    const late = await ask(b, { kind: 'REMOVE_ROOM', roomId: b.lines[2] }); expect(late.f).toMatchObject({ fee: { amount: '12000.00' }, after: { rooms: 1, total: { amount: '36000.00' } } });
    await ok(apply(w, late.id)); expect((await page(b)).change).toMatchObject({ removeRoom: false, cancel: true });
    await code(preview(b, { kind: 'REMOVE_ROOM', roomId: b.lines[0] }), 409, 'CHANGE_NOT_POSSIBLE');         // the last room is a cancellation
  });

  it('asks for the advance of the rooms that are left', async () => {
    const w = await hotel(); const b = await book(w, { rooms: 2 }); const need = async () => (await adminDb.selectFrom('reservation').select(['deposit_required_minor', 'at_risk']).where('id', '=', b.id).executeTakeFirstOrThrow());
    expect(await need()).toEqual({ deposit_required_minor: '2400000', at_risk: true }); await ok(apply(w, (await ask(b, { kind: 'REMOVE_ROOM', roomId: b.lines[0] })).id)); expect((await need()).deposit_required_minor).toBe('1200000');
    await ok(apply(w, (await ask(b, { kind: 'ADD_ROOM', roomTypeId: w.suite, adults: 2 })).id)); expect((await need()).deposit_required_minor).toBe('3200000');
  });
});

describe('a guest cancels', () => {
  it('in time is free even if the desk answers after the deadline, and what was paid is owed back', async () => {
    const w = await hotel(); const b = await book(w); await pay(w, b, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '12000', reference: 'TT-90001', counterparty: 'HBL' });
    await verify(w, b);
    at('2026-11-07', '11:00');                                                    // 75 hours before 2 PM on the 10th
    const { id, f } = await ask(b, { kind: 'CANCEL_BOOKING', reason: 'ILLNESS_EMERGENCY' }); expect(f).toMatchObject({ fee: null, refund: { amount: '12000.00' }, after: { rooms: 0 } });
    await setBd(w, '2026-11-09'); at('2026-11-09', '18:00');                       // the desk only sees it the evening before
    const r = await ok(apply(w, id)); expect(r.figures).toMatchObject({ fee: null, refund: { amount: '12000.00' } });
    const line = await adminDb.selectFrom('reservation_room').select(['status', 'cancel_code', 'cancel_initiator']).where('id', '=', b.lines[0]!).executeTakeFirstOrThrow(); expect(line).toEqual({ status: 'CANCELLED', cancel_code: 'ILLNESS_EMERGENCY', cancel_initiator: 'GUEST' });
    const now = await page(b); expect(now.booking.status).toBe('CANCELLED'); expect(now.change).toMatchObject({ cancel: false, blocked: 'CLOSED' }); expect(now.closed).toEqual({ fee: null, paid: { amount: '12000.00', currency: 'PKR' }, owed: null, refund: { amount: '12000.00', currency: 'PKR' } });
  });

  it('late shows the fee first, and then what is owed', async () => {
    const w = await hotel(); const b = await book(w); await pay(w, b, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '5000', reference: 'TT-90002', counterparty: 'HBL' }); await verify(w, b);
    at('2026-11-09', '12:00'); const f = await ok(preview(b, { kind: 'CANCEL_BOOKING' })); expect(f.fee.amount).toBe('12000.00');
    const id = (await ok(send(b, { kind: 'CANCEL_BOOKING' }, f), 201)).id; await ok(apply(w, id));
    const c = (await page(b)).closed; expect(c).toMatchObject({ fee: { amount: '12000.00' }, paid: { amount: '5000.00' }, owed: { amount: '7000.00' }, refund: null });
  });

  it('needs somebody who may cancel; anybody who may change bookings can answer no, with a reason', async () => {
    const w = await hotel(); const b = await book(w); const { id } = await ask(b, { kind: 'CANCEL_BOOKING' });
    const hk = await staff(w, 'housekeeper'); expect((await apply(w, id, hk)).statusCode).toBe(403);
    const other = await hotel(); await code(call('POST', u(other, `guest-requests/${id}/apply`), O, {}), 404, 'NOT_FOUND');              // another branch's desk
    await code(call('PATCH', u(w, `guest-requests/${id}`), O, { status: 'DECLINED' }), 422, 'NOTE_NEEDED');
    // done means the booking was changed: only applying the change marks it so
    await code(call('PATCH', u(w, `guest-requests/${id}`), O, { status: 'DONE', staffNote: 'Cancelled' }), 409, 'USE_APPLY');
    expect((await page(b)).requests[0]).toMatchObject({ status: 'NEW' }); expect((await detail(w, b)).status).toBe('CONFIRMED');
    await ok(call('PATCH', u(w, `guest-requests/${id}`), O, { status: 'DECLINED', staffNote: 'Please call us first' }));
    expect((await page(b)).requests[0]).toMatchObject({ status: 'DECLINED', staffNote: 'Please call us first' });
    expect((await detail(w, b)).status).toBe('CONFIRMED');
  });

  it('can take it back while nobody has answered, and then the desk cannot apply it', async () => {
    const w = await hotel(); const b = await book(w); const { id } = await ask(b, { kind: 'CANCEL_BOOKING' }); const other = await book(w);
    await code(call('POST', `${other.g}/changes/${id}/withdraw`), 404, 'NOT_FOUND');                      // only on their own link
    await ok(call('POST', `${b.g}/changes/${id}/withdraw`)); await code(call('POST', `${b.g}/changes/${id}/withdraw`), 409, 'ALREADY_ANSWERED');
    await code(apply(w, id), 409, 'ALREADY_ANSWERED'); await code(call('PATCH', u(w, `guest-requests/${id}`), O, { status: 'DONE' }), 409, 'ALREADY_ANSWERED');
    expect((await ok(call('GET', u(w, 'guest-requests'), O))).items).toEqual([]);
    await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-10', departure: '2026-11-13' });             // and can ask for something else
  });

  it('once the desk has cancelled the booking itself, the request is over', async () => {
    const w = await hotel(); const b = await book(w); const { id } = await ask(b, { kind: 'CANCEL_BOOKING' });
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O, { reason: 'Guest called', code: 'PLANS_CHANGED' }));
    expect((await ok(call('GET', u(w, 'guest-requests'), O))).items).toEqual([]); await code(apply(w, id), 409, 'CHANGE_NOT_POSSIBLE');
  });
});

describe('who may change what', () => {
  it('bookings made through a site, a company or a group are changed there, not here', async () => {
    const w = await hotel(); const ota = await book(w, { source: 'OTA_AIRBNB' }); expect((await page(ota)).change).toMatchObject({ dates: false, cancel: false, blocked: 'BOOKED_ELSEWHERE' }); await code(preview(ota, { kind: 'CANCEL_BOOKING' }), 409, 'CHANGE_NOT_POSSIBLE');
    const b = await book(w); const c = await ok(call('POST', '/v1/companies', O, { name: 'Acme Traders', creditLimit: '0', termsDays: 30 }), 201);
    await adminDb.updateTable('reservation').set({ company_id: c.id }).where('id', '=', b.id).execute(); const p = await page(b); expect(p.change.blocked).toBe('COMPANY'); expect(p.payments).toBeNull(); await code(preview(b, { kind: 'CANCEL_BOOKING' }), 409, 'CHANGE_NOT_POSSIBLE');
    const wrong = `${b.token.slice(0, -4)}0000`; await code(call('POST', `/v1/guest/booking/${wrong}/changes/preview`, {}, { change: { kind: 'CANCEL_BOOKING' } }), 404, 'NOT_FOUND');
  });

  it('a guest who has checked in can add nights, and nothing else', async () => {
    const w = await hotel(); const b = await book(w, { arrival: '2026-11-01', departure: '2026-11-03' }); at('2026-11-01', '15:00'); await checkIn(w, b, '101');
    expect((await page(b)).change).toEqual({ dates: false, stayLonger: true, addRoom: false, removeRoom: false, cancel: false, blocked: null });
    await code(preview(b, { kind: 'CANCEL_BOOKING' }), 409, 'CHANGE_NOT_POSSIBLE'); await code(preview(b, { kind: 'CHANGE_DATES', arrival: '2026-11-01', departure: '2026-11-02' }), 422, 'ONLY_LATER');
    const { id, f } = await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-01', departure: '2026-11-05' }); expect(f).toMatchObject({ difference: { amount: '24000.00' }, anotherRoom: false });
    await ok(apply(w, id)); expect((await page(b)).booking.departure).toBe('2026-11-05');
  });

  it('when somebody else has their room for the extra nights, the guest hears only that they would move, and staff choose the room', async () => {
    const w = await hotel(); const b = await book(w, { arrival: '2026-11-01', departure: '2026-11-03' }); const next = await book(w, { arrival: '2026-11-03', departure: '2026-11-05', name: 'Someone Private' });
    at('2026-11-01', '15:00'); await checkIn(w, b, '101'); await assign(w, next, '101');
    const change = { kind: 'CHANGE_DATES', arrival: '2026-11-01', departure: '2026-11-05' }; const r = await preview(b, change); expect(r.statusCode, r.body).toBe(200); expect(r.json().anotherRoom).toBe(true); expect(r.body).not.toMatch(/Private|10[123]/);
    const id = (await ok(send(b, change, r.json()), 201)).id; expect((await call('GET', b.g)).body).not.toMatch(/Private/);
    await code(apply(w, id), 409, 'ROOM_WANTED'); expect((await page(b)).booking.departure).toBe('2026-11-03');
  });

  it('a change from before check-in does not block a new one after it', async () => {
    const w = await hotel(); const b = await book(w, { arrival: '2026-11-01', departure: '2026-11-03' }); await ask(b, { kind: 'CANCEL_BOOKING' }); at('2026-11-01', '15:00'); await checkIn(w, b, '101');
    expect((await ok(call('GET', u(w, 'guest-requests'), O))).items).toEqual([]); await ask(b, { kind: 'CHANGE_DATES', arrival: '2026-11-01', departure: '2026-11-04' });
  });
});

describe('what the guest has paid', () => {
  it('counts a slip that is still being checked: 24,000 less 5,000 leaves 19,000; and the slip opens again on their own link only', async () => {
    const w = await hotel(); const b = await book(w); const other = await book(w);
    const s = await ok(upload(`${b.g}/slips`, {}, PDF, { amount: '5000', reference: 'FT-5000', bank: 'Meezan' }), 201);
    const p = (await page(b)).payments; expect(p).toMatchObject({ checking: { amount: '5000.00' }, left: { amount: '19000.00' }, items: [{ type: 'SLIP', state: 'CHECKING', amount: { amount: '5000.00' }, reference: 'FT-5000', fromBank: 'Meezan', slips: [{ id: s.id, pdf: true }] }] });
    const f = await call('GET', `${b.g}/slips/${s.id}/file`); expect(f.statusCode).toBe(200); expect(f.headers).toMatchObject({ 'content-type': 'application/pdf', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' });
    expect((await call('GET', `${other.g}/slips/${s.id}/file`)).statusCode).toBe(404);
    // the desk enters it: one payment, counted once, still being checked
    const rec = await ok(call('POST', u(w, `payment-slips/${s.id}/record`), O, { kind: 'DEPOSIT', amount: '5000', reference: 'FT-5000', counterparty: 'Meezan' }));
    const q = (await page(b)).payments; expect(q.items).toHaveLength(1); expect(q).toMatchObject({ left: { amount: '19000.00' }, items: [{ id: rec.payment.id, type: 'PAYMENT', state: 'CHECKING', receiptNo: null, slips: [{ id: s.id }] }] });
    expect((await call('GET', `${b.g}/payments/${rec.payment.id}/receipt`)).statusCode).toBe(404);          // no receipt until it is confirmed
    await adminDb.updateTable('payment').set({ status: 'CAPTURED' }).where('id', '=', rec.payment.id).execute();
    const rc = await call('GET', `${b.g}/payments/${rec.payment.id}/receipt`); expect(rc.statusCode).toBe(200); expect(rc.body).toContain('5,000'); expect((await call('GET', `${other.g}/payments/${rec.payment.id}/receipt`)).statusCode).toBe(404);
  });

  it('a slip the desk attached is not served to the guest, and no account number is ever on the page', async () => {
    const w = await hotel(); const b = await book(w);
    const acc = await call('POST', '/v1/payment-accounts', O, { kind: 'BANK', name: 'Meezan main', bankName: 'Meezan Bank', accountTitle: 'Sunset', accountNumber: '01230987654321', currency: 'PKR' });
    const r = await pay(w, b, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '4000', reference: 'TT-1', counterparty: 'HBL', ...(acc.statusCode === 201 ? { paymentAccountId: acc.json().id } : {}) });
    const s = await ok(upload(u(w, `payments/${r.payment.id}/slip`), O, PNG), 201); expect((await call('GET', `${b.g}/slips/${s.id ?? s.slip?.id}/file`)).statusCode).toBe(404);
    const body = (await call('GET', b.g)).body; expect(body).not.toContain('01230987654321'); expect(JSON.parse(body).payments.items[0]).toMatchObject({ state: 'CHECKING', slips: [] });
  });
});

describe('what the branch tells its guests', () => {
  it('both phone numbers, its footer line, its look, and its house rules as a document', async () => {
    const w = await hotel(); const b = await book(w); const v = (await ok(call('GET', `/v1/properties/${w.pid}`, O))).version;
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { phone: '0321 1234567', landline: '021 35840000', receiptFooter: 'Thank you for staying', brandColor: '#0f5e6b', registrationRules: 'No smoking', version: v }));
    let p = await page(b); expect(p.stay).toMatchObject({ callNumber: '0321 1234567', landline: '021 35840000' }); expect(p.property).toMatchObject({ footer: 'Thank you for staying', color: '#0f5e6b', logoUrl: null }); expect(p.rules).toEqual({ list: [], text: 'No smoking', file: null });
    expect((await call('GET', `${b.g}/house-rules`)).statusCode).toBe(404);
    const hk = await staff(w, 'housekeeper'); expect((await upload(u(w, 'guest-info/house-rules'), hk, PDF)).statusCode).toBe(403);
    expect((await ok(upload(u(w, 'guest-info/house-rules'), O, PDF), 201)).houseRulesFile).toEqual({ pdf: true }); expect((await upload(u(w, 'guest-info/house-rules'), O, Buffer.from('not a document at all'))).statusCode).toBe(400);
    p = await page(b); expect(p.rules.file).toEqual({ pdf: true }); const f = await call('GET', `${b.g}/house-rules`); expect(f.statusCode).toBe(200); expect(f.headers['content-type']).toBe('application/pdf');
    await ok(call('PUT', u(w, 'guest-info'), O, { houseRules: 'Quiet after 11' })); expect((await page(b)).rules.text).toBe('Quiet after 11');       // the list written for guests comes first, and saving it keeps the document
    // the guest accepts them: the day and the wording are kept
    await ok(call('PUT', `${b.g}/pre-checkin`, {}, { guests: [{ fullName: 'Ali Raza', ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: '3520212345671' }], agree: true }));
    await ok(call('PUT', u(w, 'guest-info'), O, { houseRules: 'Something else' })); expect((await page(b)).preCheckin.sent.agreedAt).toBeTruthy();
    expect((await adminDb.selectFrom('pre_checkin').select('agreed_text').where('reservation_id', '=', b.id).executeTakeFirstOrThrow()).agreed_text).toEqual({ houseRules: 'Quiet after 11', terms: null, document: true });
    expect((await ok(call('DELETE', u(w, 'guest-info/house-rules'), O))).houseRulesFile).toBeNull(); expect((await call('GET', `${b.g}/house-rules`)).statusCode).toBe(404);
  });

  it('serves a room photo at the size of the screen, and only at the sizes there are', async () => {
    const { default: sharp } = await import('sharp'); const w = await hotel(); const b = await book(w);
    const big = await sharp({ create: { width: 2400, height: 1600, channels: 3, background: '#7a8' } }).jpeg().toBuffer();
    await ok(upload(u(w, `room-types/${w.rt}/media`), O, big), 201); const url = (await page(b)).rooms[0].media[0].url;
    const s = await call('GET', `${url}?w=480`); expect(s.headers['content-type']).toBe('image/webp'); expect((await sharp(s.rawPayload).metadata()).width).toBe(480);
    const odd = await call('GET', `${url}?w=477`); expect(odd.headers['content-type']).toBe('image/jpeg'); expect(odd.rawPayload.length).toBe(big.length);
    const again = await call('GET', `${url}?w=480`); expect(again.rawPayload.equals(s.rawPayload)).toBe(true);
  });
});
