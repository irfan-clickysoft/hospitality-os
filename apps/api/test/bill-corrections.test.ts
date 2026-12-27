import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Someone at the desk types 5,000 for 500. They ask for it to be put right, a manager or finance approves, and only then does the bill change.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>; let OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `bc-${++n}-${Date.now()}` });

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'billfix'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function branch() {
  const pcode = `BC${++n}`;
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: pcode, name: `Corrections ${pcode}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 106 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@billfix.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
  return { pid, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk: await person('front_desk_agent'), other: await person('front_desk_agent'), bfm: await person('branch_finance_manager'), gm: await person('general_manager') };
}
type B = Awaited<ReturnType<typeof branch>>;
const u = (b: B, tail: string) => `/v1/properties/${b.pid}/${tail}`;
/** A guest in the house for one night from the 1st. */
async function guest(b: B, room = '101') {
  const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-01', departure: '2026-11-02', adults: 2 })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options.find((x: any) => x.plan.code === 'BAR').quoteToken }] }, key()), 201);
  await ok(call('POST', u(b, `reservations/${r.id}/rooms/${r.lines[0].id}/check-in`), O, { roomId: b.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: `35202123456${String(n % 90).padStart(2, '0')}`, nationality: 'PK' }] }));
  const f = await ok(call('GET', u(b, `reservations/${r.id}/folio`), O));
  return { id: r.id as string, line: r.lines[0].id as string, fid: f.folio.id as string };
}
type G = Awaited<ReturnType<typeof guest>>;
const bill = (b: B, g: G, h = O) => ok(call('GET', u(b, `reservations/${g.id}/folio`), h));
const laundry = (b: B, g: G, amount: string, extra: Record<string, string> = {}) => call('POST', u(b, `folios/${g.fid}/charges`), b.desk.h, { txnCode: 'LAUNDRY', amount, description: 'Laundry, 2 shirts' }, extra);
const ask = (b: B, g: G, postingId: string, body: Record<string, unknown>, h = b.desk.h) => call('POST', u(b, `folios/${g.fid}/postings/${postingId}/corrections`), h, body);
const inbox = async (b: B, h: Record<string, string>) => (await ok(call('GET', u(b, 'inbox'), h))).items as Array<{ kind: string; title?: string; reservationId?: string }>;
const live = (f: any) => f.postings.filter((p: any) => !p.reversed && p.type !== 'REVERSAL').map((p: any) => [p.description, p.amount.amount]);

describe('a wrong charge on a guest’s bill', () => {
  it('the desk asks for the right amount, finance approves, and the bill changes in one step', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    await code(call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/reverse`), b.desk.hm, { reason: 'Typed 5000 for 500' }), 403, 'PERMISSION_DENIED');       // still not theirs to do

    const r = await ok(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 201);
    expect(r).toMatchObject({ no: expect.stringMatching(/^BCR-\d{4}$/), status: 'REQUESTED', mine: true, right: { amount: '500.00' }, rooms: '101', billOpen: true, line: { id: c.postingId, description: 'Laundry, 2 shirts', amount: { amount: '5000.00' }, stands: true } });
    await code(ask(b, g, c.postingId, { reason: 'Again' }, b.other.h), 409, 'CORRECTION_OPEN');                                                                    // one open request per line
    expect((await bill(b, g)).folio.balance.amount).toBe('5000.00');                                                                                              // nothing has moved yet
    expect((await bill(b, g)).corrections.map((x: any) => [x.no, x.status])).toEqual([[r.no, 'REQUESTED']]);

    // whoever approves refunds sees it; the desk does not, and cannot approve
    expect((await inbox(b, b.bfm.h)).filter((i) => i.kind === 'BILL_FIX_TO_APPROVE')).toHaveLength(1);
    expect((await inbox(b, b.desk.h)).some((i) => i.kind.startsWith('BILL_FIX'))).toBe(false);
    await code(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.other.hm, {}), 403, 'PERMISSION_DENIED');
    await code(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.bfm.h, {}), 403, 'MFA_REQUIRED');
    const listed = await ok(call('GET', '/v1/bill-corrections', b.bfm.hm)); expect(listed.items.map((x: any) => x.no)).toEqual([r.no]);

    const d = await ok(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.bfm.hm, {}));
    expect(d).toMatchObject({ status: 'DONE', decidedBy: expect.any(String), line: { stands: false } });
    const f = await bill(b, g);
    expect(f.folio.balance.amount).toBe('500.00');
    expect(live(f)).toEqual([['Laundry, 2 shirts', '500.00']]);
    expect(f.postings.find((p: any) => p.id === c.postingId)).toMatchObject({ reversed: true, amount: { amount: '5000.00' } });                                 // the wrong line is still there to see
    await code(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.bfm.hm, {}), 409, 'REQUEST_DECIDED');
    expect((await inbox(b, b.bfm.h)).some((i) => i.kind.startsWith('BILL_FIX'))).toBe(false);
    expect((await ok(call('GET', u(b, 'folio-check'), O))).ok).toBe(true);
  });

  it('a line that should not be there is taken off with its tax and discount; turning down leaves the bill alone and tells the desk why', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '1000'), 201);
    await ok(call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/discount`), b.desk.h, { pct: 10, reason: 'Regular guest' }), 201);
    const r = await ok(ask(b, g, c.postingId, { reason: 'Another room’s laundry' }), 201);
    expect(r.right).toBeNull();
    await code(call('POST', `/v1/bill-corrections/${r.id}/reject`, b.gm.hm, { note: '' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', `/v1/bill-corrections/${r.id}/reject`, b.gm.hm, { note: 'It is on the laundry slip' }));
    expect((await bill(b, g)).folio.balance.amount).toBe('900.00');
    expect((await inbox(b, b.desk.h)).find((i) => i.kind === 'BILL_FIX_TURNED_DOWN')).toMatchObject({ reservationId: g.id, title: expect.stringContaining('It is on the laundry slip') });

    const again = await ok(ask(b, g, c.postingId, { reason: 'The slip says 106, not 101' }), 201);                                                                 // it can be asked again
    await ok(call('POST', `/v1/bill-corrections/${again.id}/approve`, b.gm.hm, {}));
    const f = await bill(b, g); expect(f.folio.balance.amount).toBe('0.00'); expect(live(f)).toEqual([]);
    const closed = await ok(call('GET', '/v1/bill-corrections?status=closed', b.gm.hm)); expect(closed.items.map((x: any) => x.status)).toEqual(['DONE', 'REJECTED']);
  });

  it('nobody approves their own request, only the one who asked withdraws it, and another branch’s finance cannot touch it', async () => {
    const b = await branch(); const far = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '700'), 201);
    const mine = await ok(ask(b, g, c.postingId, { reason: 'Wrong room' }, b.gm.h), 201);                                                                          // a manager may ask too, but someone else decides
    await code(call('POST', `/v1/bill-corrections/${mine.id}/approve`, b.gm.hm, {}), 403, 'OWN_REQUEST');
    await code(call('POST', `/v1/bill-corrections/${mine.id}/approve`, far.bfm.hm, {}), 403, 'BRANCH_NOT_ALLOWED');
    expect((await ok(call('GET', '/v1/bill-corrections', far.bfm.hm))).items).toEqual([]);
    await code(call('POST', `/v1/bill-corrections/${mine.id}/withdraw`, b.desk.h, {}), 403, 'NOT_YOURS');
    expect(await ok(call('POST', `/v1/bill-corrections/${mine.id}/withdraw`, b.gm.h, {}))).toMatchObject({ status: 'CANCELLED' });
    await code(call('POST', `/v1/bill-corrections/${mine.id}/approve`, b.bfm.hm, {}), 409, 'REQUEST_DECIDED');
    expect((await bill(b, g)).folio.balance.amount).toBe('700.00');
  });

  it('a manager puts the right amount in one step, which also answers a request waiting on that line', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    const r = await ok(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 201);
    const done = await ok(call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/reverse`), b.gm.hm, { reason: 'Typed 5000 for 500', rightAmount: '550' }));
    expect(done).toMatchObject({ postingId: expect.any(String), balance: { amount: '550.00' } });
    expect((await bill(b, g)).corrections[0]).toMatchObject({ id: r.id, status: 'DONE' });
    await code(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.bfm.hm, {}), 409, 'REQUEST_DECIDED');
    // without an amount it is the plain reversal it always was
    await ok(call('POST', u(b, `folios/${g.fid}/postings/${done.postingId}/reverse`), b.gm.hm, { reason: 'Not this guest' }));
    expect((await bill(b, g)).folio.balance.amount).toBe('0.00');
  });

  it('says at once what cannot be corrected this way', async () => {
    const b = await branch(); const g = await guest(b);
    const drawer = await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const c = await ok(laundry(b, g, '500'), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '500' }, key()), 201);
    const pay = (await bill(b, g)).postings.find((p: any) => p.type === 'PAYMENT').id;
    await code(ask(b, g, pay, { reason: 'Wrong payment' }), 422, 'USE_PAYMENT_FLOW');
    await code(ask(b, g, c.postingId, { rightAmount: '500', reason: 'No change' }), 422, 'SAME_AMOUNT');
    await code(ask(b, g, c.postingId, { rightAmount: '0', reason: 'Nothing' }), 422, 'AMOUNT_INVALID');
    // a room night can be asked off the bill, but a new price for it is not typed here
    await ok(call('POST', u(b, `cashier/sessions/${drawer.id}/close`), b.desk.h, { counted: '500' }));
    await ok(call('POST', u(b, 'night-audit/runs'), OM, {}));
    const night = (await bill(b, g)).postings.find((p: any) => p.sourceType === 'ROOM_NIGHT' && p.type === 'CHARGE').id;
    await code(ask(b, g, night, { rightAmount: '9000', reason: 'Agreed price' }), 422, 'RIGHT_AMOUNT_NOT_ALLOWED');
    await ok(ask(b, g, night, { reason: 'Owner’s guest, no room charge' }), 201);
  });

  it('a bill that closed before anyone answered is said to be closed; reopened, the correction goes through', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    const r = await ok(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 201);
    await adminDb.updateTable('folio').set({ status: 'CLOSED', closed_at: new Date() }).where('id', '=', g.fid).execute();
    await code(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.gm.hm, {}), 409, 'FOLIO_NOT_OPEN');
    expect((await ok(call('GET', '/v1/bill-corrections', b.gm.hm))).items.find((x: any) => x.id === r.id)).toMatchObject({ status: 'REQUESTED', billOpen: false });
    await ok(call('POST', u(b, `folios/${g.fid}/reopen`), b.gm.hm, { reason: 'Laundry was wrong' }));
    await ok(call('POST', `/v1/bill-corrections/${r.id}/approve`, b.gm.hm, {}));
    expect((await bill(b, g)).folio.balance.amount).toBe('500.00');
  });

  it('two people asking in the same moment get two numbers, and one line gets one request', async () => {
    const b = await branch(); const g = await guest(b);
    const [x, y] = [await ok(laundry(b, g, '100'), 201), await ok(laundry(b, g, '200'), 201)];
    const two = await Promise.all([ask(b, g, x.postingId, { reason: 'One' }), ask(b, g, y.postingId, { reason: 'Two' }, b.other.h)]);
    expect(two.map((r) => r.statusCode)).toEqual([201, 201]); expect(new Set(two.map((r) => r.json().no)).size).toBe(2);
    const z = await ok(laundry(b, g, '300'), 201);
    const same = await Promise.all([ask(b, g, z.postingId, { reason: 'One' }), ask(b, g, z.postingId, { reason: 'Two' }, b.other.h)]);
    expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });
});

describe('adding a charge', () => {
  it('the same request sent twice is one charge; a new one is a new charge', async () => {
    const b = await branch(); const g = await guest(b); const k = key();
    const first = await ok(laundry(b, g, '5000', k), 201);
    const again = await ok(laundry(b, g, '5000', k), 201);
    expect(again).toMatchObject({ postingId: first.postingId, total: { amount: '5000.00' }, replayed: true });
    expect((await bill(b, g)).folio.balance.amount).toBe('5000.00');
    await ok(laundry(b, g, '5000', key()), 201); await ok(laundry(b, g, '5000'), 201);                                                                               // two real ones, one of them from an app that sends no key
    expect((await bill(b, g)).folio.balance.amount).toBe('15000.00');
    const both = key(); const [p, q] = await Promise.all([laundry(b, g, '100', both), laundry(b, g, '100', both)]);
    expect([p.statusCode, q.statusCode]).toEqual([201, 201]); expect(p.json().postingId).toBe(q.json().postingId);
  });
});
