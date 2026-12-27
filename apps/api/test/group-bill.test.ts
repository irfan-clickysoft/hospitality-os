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
const key = () => ({ 'idempotency-key': `gb-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gbill'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GB${++n}`, name: `GroupBill ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  return { pid, rt };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const acct = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return BigInt(r.dr ?? 0) - BigInt(r.cr ?? 0); };

describe('group master bill', () => {
  it('moves guests\' bills onto one group bill, which the group pays; the guest ledger and cash stay correct', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', w.pid).execute();
    await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    const cashierId = await addUser(T.tenantId, `cashier${++n}@gbill.test`); await assignRole(T.tenantId, cashierId, 'cashier', 'PROPERTY', w.pid); const cashier = as(T.tenantId, cashierId);
    await ok(call('POST', u(w, 'cashier/sessions'), cashier, { openingFloat: '0' }), 201);
    // a group with two bookings
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Malik party', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-12', departure: '2026-11-14', rooms: 2 }] }), 201);
    const member = async () => { const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-12', departure: '2026-11-14', adults: 2, channel: 'PHONE' })).json(); const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7300000 + n).slice(-7)}`, nationality: 'PK' }), 201);
      return (await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)).id as string; };
    const a = await member(), b = await member();
    const own = async (res: string, pay: string, charge: string) => { await ok(call('POST', u(w, `reservations/${res}/payments`), cashier, { method: 'CASH', amount: pay }, key()), 201); const fid = (await ok(call('GET', u(w, `reservations/${res}/folio`), O))).folio.id as string; await ok(call('POST', u(w, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: charge, description: 'Extras' }), 201); return fid; };
    const fa = await own(a, '1000', '4000'), fb = await own(b, '500', '2500');                       // A owes 3,000; B owes 2,000
    const bal = async (fid: string) => Number((await ok(call('GET', u(w, `reservations/${fid === fa ? a : b}/folio`), O))).folio.balance.amount);
    const guestLedger = async () => await acct('1250'); const before = await guestLedger(); expect(before).toBe(500000n);
    // the bill does not exist until it is opened (or the first move)
    expect((await ok(call('GET', u(w, `groups/${grp.id}/bill`), O))).folio).toBeNull();
    const view0 = await ok(call('GET', u(w, `groups/${grp.id}/bill`), O)); expect(view0.members.map((m: any) => m.owes).sort()).toEqual(['2000.00', '3000.00']);
    // moving: all of A, part of B; not more than is owed; only members
    const first = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a }), 201); expect(first).toMatchObject({ groupBalance: '3000.00', guestBalance: '0.00' });
    const t2 = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: b, amount: '1500' }), 201); expect(t2.groupBalance).toBe('4500.00'); expect(await bal(fb)).toBe(500);
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: b, amount: '1000' }), 409, 'MOVE_EXCEEDS_OWED');
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a }), 409, 'NOTHING_TO_MOVE');
    const outsider = await (async () => { const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-20', departure: '2026-11-21', adults: 2, channel: 'PHONE' })).json(); const g = await ok(call('POST', '/v1/guests', O, { fullName: `Outsider ${++n}`, phone: `0300${String(7400000 + n).slice(-7)}`, nationality: 'PK' }), 201); return (await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)).id as string; })();
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: outsider }), 404, 'NOT_FOUND');
    // moving between bills does not change what the hotel is owed
    expect(await guestLedger()).toBe(before); expect(await acct('2100')).toBe(0n);
    // taking one back (B's 1,500), then moving it again
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers/${t2.id}/undo`), O, { reason: 'Guest will pay it himself' }), 201); expect(await bal(fb)).toBe(2000);
    const v1 = await ok(call('GET', u(w, `groups/${grp.id}/bill`), O)); expect(v1.folio.balance).toBe('3000.00'); expect(v1.transfers.find((t: any) => t.id === t2.id).reversed).toBe(true);
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers/${t2.id}/undo`), O, { reason: 'Again' }), 409, 'TRANSFER_REVERSED');
    // half of a move is never taken off by itself: the other half is on the other bill
    const back = (await ok(call('GET', u(w, `reservations/${b}/folio`), O))).postings.find((p: any) => p.txnCode === 'GROUP_TRANSFER_BACK').id;
    await code(call('POST', u(w, `folios/${fb}/postings/${back}/reverse`), as(T.tenantId, T.ownerUserId, { mfa: true }), { reason: 'Looks wrong' }), 422, 'USE_GROUP_BILL'); expect(await bal(fb)).toBe(2000);
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: b }), 201); expect(await bal(fb)).toBe(0);
    expect((await ok(call('GET', u(w, `groups/${grp.id}/bill`), O))).folio.balance).toBe('5000.00'); expect(await guestLedger()).toBe(before);
    // the group pays the whole bill once, in cash
    const mf = (await ok(call('GET', u(w, `groups/${grp.id}/bill`), O))).folio.id as string;
    await ok(call('POST', u(w, `folios/${mf}/payments`), cashier, { method: 'CASH', amount: '5000' }, key()), 201);
    expect((await ok(call('GET', u(w, `groups/${grp.id}/bill`), O))).folio.balance).toBe('0.00'); expect(await guestLedger()).toBe(0n); expect(await acct('1010')).toBe(650000n);        // 1,500 from the guests + 5,000 from the group
    // a payment cannot be undone by taking the move back
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers/${first.id}/undo`), O, { reason: 'Mistake' }), 409, 'GROUP_BILL_PAID');
    // closed bill: nothing more moves in
    await ok(call('POST', u(w, `folios/${mf}/close`), O, {}));
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a }), 409, 'GROUP_BILL_CLOSED');
    expect((await ok(call('GET', '/v1/finance/pms', OM))).openExceptions).toBe(0);
  });
});
