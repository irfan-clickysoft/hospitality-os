import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

/** The desk's discount limit from end to end: the role is given the way the staff screen gives it, and then every way the desk can lower a price is tried. */
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) => app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `dl-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'dlm'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

/** A branch with rooms at 10,000 a night, someone at its front desk and a manager. */
async function branch() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `DL${++n}`, name: `Desk ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 106 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT' })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '10000', extraAdult: '2000', extraChild: '1000' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute(); at('2026-11-05', '10:00');
  const desk = (await ok(call('POST', '/v1/users', OM, { email: `desk${++n}@dlm.test`, fullName: 'Front Desk' }), 201)).id as string;
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', desk).execute();
  await ok(call('POST', `/v1/users/${desk}/roles/bulk`, OM, { roleKeys: ['front_desk_agent', 'cashier'], scopeType: 'PROPERTY', scopeId: pid }), 201);          // what the staff screen sends, limit left at the usual one
  const mgr = await addUser(T.tenantId, `mgr${++n}@dlm.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', mgr).execute(); await assignRole(T.tenantId, mgr, 'general_manager', 'PROPERTY', pid);
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk, D: as(T.tenantId, desk), mgr, M: as(T.tenantId, mgr), MM: as(T.tenantId, mgr, { mfa: true }) };
}
type W = Awaited<ReturnType<typeof branch>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const option = async (w: W, body: Record<string, unknown>, h: Record<string, string>) => (await ok(call('POST', u(w, 'quotes'), h, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE', ...body }))).options[0];
const reserve = async (w: W, token: string, h: Record<string, string>) => { const r = await ok(call('POST', u(w, 'reservations'), h, { guest: { fullName: `Guest ${++n}`, phone: `0300${String(7200000 + n).slice(-7)}`, nationality: 'PK' }, source: 'PHONE', lines: [{ quoteToken: token }], discountReason: { code: 'NEGOTIATED' } }, key()), 201); return { id: r.id as string, line: r.lines[0].id as string }; };
const inHouse = async (w: W, b: { id: string; line: string }, room: string) => { await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), w.D, { roomId: w.room[room], occupants: [{ fullName: 'Some Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] })); return (await ok(call('GET', u(w, `reservations/${b.id}/folio`), w.D))); };

describe('someone given the front desk role on the staff screen', () => {
  it('books at 10% off alone; above it the booking waits for a manager; changing the limit takes effect at once', async () => {
    const w = await branch();
    expect((await option(w, { discountPct: 10 }, w.D))).toMatchObject({ bookable: true, discount: { status: 'APPLIED' } });
    for (const over of [{ discountPct: 11 }, { discountAmount: '1100' }, { agreedTotal: '5000' }, { nightPrices: [{ date: '2026-11-05', price: '8000' }] }]) expect(await option(w, over, w.D), JSON.stringify(over)).toMatchObject({ bookable: false, quoteToken: null, discount: { status: 'APPROVAL_REQUIRED' } });
    expect((await option(w, { discountPct: 50 }, w.M)).bookable).toBe(true);
    await ok(call('PUT', `/v1/users/${w.desk}/discount-limit`, OM, { scopeType: 'PROPERTY', scopeId: w.pid, maxDiscountPct: 20 }));
    expect((await option(w, { discountPct: 20 }, w.D)).bookable).toBe(true); expect((await option(w, { discountPct: 21 }, w.D)).bookable).toBe(false);
    await ok(call('PUT', `/v1/users/${w.desk}/discount-limit`, OM, { scopeType: 'PROPERTY', scopeId: w.pid, maxDiscountPct: null }));
    expect((await option(w, { discountPct: 60 }, w.D)).bookable).toBe(true);
  });

  it('on the bill the limit counts everything taken off a charge, so 10% twice is refused; one taken back no longer counts', async () => {
    const w = await branch(); const b = await reserve(w, (await option(w, {}, w.D)).quoteToken, w.D); const f = await inHouse(w, b, '101'); const fid = f.folio.id as string;
    const c = (await ok(call('POST', u(w, `folios/${fid}/charges`), w.D, { txnCode: 'FNB', amount: '1000', description: 'Dinner' }), 201)).postingId as string;
    const off = (h: Record<string, string>, pct: number, id = c) => call('POST', u(w, `folios/${fid}/postings/${id}/discount`), h, { pct, reason: 'Asked nicely' });
    await code(off(w.D, 11), 403, 'APPROVAL_REQUIRED');
    const first = await ok(off(w.D, 6), 201);
    const no = await code(off(w.D, 5), 403, 'APPROVAL_REQUIRED'); expect(no.detail).toContain('11%');
    await ok(off(w.D, 4), 201);                                                             // 10% in all
    await code(off(w.D, 0.5), 403, 'APPROVAL_REQUIRED');
    await ok(call('POST', u(w, `folios/${fid}/postings/${first.postingId}/reverse`), w.MM, { reason: 'Not agreed' }));
    await ok(off(w.D, 6), 201);                                                             // the 6% was taken back
    await ok(off(w.M, 30), 201); await code(off(w.D, 1), 403, 'APPROVAL_REQUIRED');         // a manager may go further; the desk may not add to it
  });

  it('a room booked at 10% off cannot get another discount from the desk on its bill; one booked at the rate can', async () => {
    const w = await branch();
    const cheap = await reserve(w, (await option(w, { discountPct: 10 }, w.D)).quoteToken, w.D); const full = await reserve(w, (await option(w, {}, w.D)).quoteToken, w.D);
    const f1 = await inHouse(w, cheap, '101'), f2 = await inHouse(w, full, '102');
    at('2026-11-05', '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {})); at('2026-11-06', '09:00');
    const room = async (b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}/folio`), w.D))).postings.find((p: any) => p.txnCode === 'ROOM').id as string;
    const off = async (h: Record<string, string>, f: any, b: { id: string }, pct: number) => call('POST', u(w, `folios/${f.folio.id}/postings/${await room(b)}/discount`), h, { pct, reason: 'Asked nicely' });
    expect((await code(off(w.D, f1, cheap, 5), 403, 'APPROVAL_REQUIRED')).detail).toContain('15%');
    await ok(off(w.D, f2, full, 10), 201);
    await ok(off(w.M, f1, cheap, 5), 201);
  });
});

describe('a quotation with a discount above the limit', () => {
  const body = (w: W, pct: string) => ({ customerName: 'Acme Retreat', phone: '0300 1234567', validUntil: '2026-11-20', discount: { kind: 'NONE' }, discountReason: 'Asked for a better price', lines: [{ roomTypeId: w.rt, rooms: 2, arrival: '2026-11-10', departure: '2026-11-12', adults: 2, discount: { kind: 'PCT', value: pct } }] });

  it('is written by the desk, sent by a manager, and then booked by the desk at the agreed price, with the manager on record', async () => {
    const w = await branch();
    expect((await ok(call('POST', u(w, 'quotations/price'), w.D, body(w, '30')))).needsManager).toBe(true);
    const q = await ok(call('POST', u(w, 'quotations'), w.D, body(w, '30')), 201); const get = async (h: Record<string, string>) => ok(call('GET', u(w, `quotations/${q.id}`), h));
    expect((await get(w.D)).needsManager).toBe(true); expect((await get(w.M)).needsManager).toBe(false);
    await code(call('POST', u(w, `quotations/${q.id}/link`), w.D, {}), 403, 'QUOTE_NEEDS_MANAGER');
    await code(call('POST', u(w, `quotations/${q.id}/message`), w.D, {}), 403, 'QUOTE_NEEDS_MANAGER');
    expect((await get(w.D)).status).toBe('DRAFT');
    await ok(call('POST', u(w, `quotations/${q.id}/link`), w.M, {}));
    expect(await get(w.D)).toMatchObject({ status: 'SENT', needsManager: false });
    await ok(call('POST', u(w, `quotations/${q.id}/link`), w.D, {}));                       // the same link and price, sent again by the desk
    await ok(call('POST', u(w, `quotations/${q.id}/mark`), w.D, { status: 'ACCEPTED' }));
    const made = await ok(call('POST', u(w, `quotations/${q.id}/convert`), w.D, {}));
    const lines = await adminDb.selectFrom('reservation_room').select(['subtotal_minor', 'discount_minor', 'discount_given_by', 'discount_approved_by']).where('reservation_id', '=', made.bookings[0].id).execute();
    expect(lines).toEqual([1, 2].map(() => ({ subtotal_minor: '2000000', discount_minor: '600000', discount_given_by: w.desk, discount_approved_by: w.mgr })));
  });

  it('within the limit the desk does it all; one the desk sent before it had a limit is booked by a manager', async () => {
    const w = await branch();
    const small = await ok(call('POST', u(w, 'quotations'), w.D, body(w, '10')), 201);
    await ok(call('POST', u(w, `quotations/${small.id}/link`), w.D, {}));
    const r = await ok(call('POST', u(w, `quotations/${small.id}/convert`), w.D, {}));
    expect((await adminDb.selectFrom('reservation_room').select('discount_approved_by').where('reservation_id', '=', r.bookings[0].id).executeTakeFirstOrThrow()).discount_approved_by).toBeNull();
    const limit = (maxDiscountPct: number | null) => ok(call('PUT', `/v1/users/${w.desk}/discount-limit`, OM, { scopeType: 'PROPERTY', scopeId: w.pid, maxDiscountPct }));
    await limit(null);
    const old = await ok(call('POST', u(w, 'quotations'), w.D, body(w, '40')), 201); await ok(call('POST', u(w, `quotations/${old.id}/link`), w.D, {}));
    await limit(10);
    expect((await ok(call('GET', u(w, `quotations/${old.id}`), w.D))).needsManager).toBe(true);
    await code(call('POST', u(w, `quotations/${old.id}/convert`), w.D, {}), 403, 'QUOTE_NEEDS_MANAGER');
    await ok(call('POST', u(w, `quotations/${old.id}/convert`), w.M, {}));
  });
});

describe('a booking a manager gave a bigger discount, changed at the desk before the guest arrives', () => {
  const change = async (w: W, b: { id: string; line: string }, body: object, h: Record<string, string>, tail = '') => {
    const l = (await ok(call('GET', u(w, `reservations/${b.id}`), h))).lines[0];
    return call(tail ? 'POST' : 'PATCH', u(w, `reservations/${b.id}/rooms/${b.line}${tail}`), h, { ...body, reason: 'The guest asked', version: l.version });
  };
  const book = async (w: W, h: Record<string, string>, body: Record<string, unknown>) => reserve(w, (await option(w, { arrival: '2026-11-10', departure: '2026-11-12', ...body }, h)).quoteToken, h);

  it('more nights at that price need a manager, in the preview and when saved; fewer nights or other dates do not', async () => {
    const w = await branch(); const b = await book(w, w.M, { discountPct: 40 });
    for (const tail of ['/modify-preview', '']) { const no = await code(change(w, b, { departure: '2026-11-20' }, w.D, tail), 403, 'APPROVAL_REQUIRED'); expect(no.detail).toContain('40%'); }
    expect((await ok(change(w, b, { arrival: '2026-11-15', departure: '2026-11-17' }, w.D))).change.newTotal.amount).toBe('12000.00');        // the same two nights, a few days later
    expect((await ok(change(w, b, { departure: '2026-11-16' }, w.D))).change.newTotal.amount).toBe('6000.00');
    expect((await ok(change(w, b, { departure: '2026-11-18' }, w.M))).change.newTotal.amount).toBe('18000.00');                               // the manager may
  });
  it('a room of another type at that price needs a manager too', async () => {
    const w = await branch(); const b = await book(w, w.M, { discountPct: 40 });
    const exe = (await ok(call('POST', `/v1/properties/${w.pid}/room-types`, O, { code: 'EXE', name: 'Executive', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 }), 201)).id as string;
    await ok(call('POST', `/v1/properties/${w.pid}/rooms/bulk`, O, { roomTypeId: exe, from: 201, to: 202 }), 201);
    const plan = (await ok(call('GET', `/v1/properties/${w.pid}/rate-plans`, O))).items[0].id as string;
    await ok(call('PUT', `/v1/properties/${w.pid}/rate-plans/${plan}/base-rates`, O, { items: [{ roomTypeId: exe, amount: '20000' }] }));
    await code(change(w, b, { roomTypeId: exe }, w.D), 403, 'APPROVAL_REQUIRED');
    expect((await ok(change(w, b, { roomTypeId: exe }, w.M))).change.newTotal.amount).toBe('24000.00');
  });
  it('within the desk’s own limit nothing changes: more nights at 10% off', async () => {
    const w = await branch(); const b = await book(w, w.D, { discountPct: 10 });
    expect((await ok(change(w, b, { departure: '2026-11-14' }, w.D))).change.newTotal.amount).toBe('36000.00');
  });
});
