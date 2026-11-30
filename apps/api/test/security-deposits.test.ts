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
const key = () => ({ 'idempotency-key': `sd-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'secdep'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `SD${++n}`, name: `Deposits ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@secdep.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
async function book(w: W) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  return (await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)).id as string;
}
const liability = async () => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.credit_minor').as('cr')).select((e) => e.fn.sum('e.debit_minor').as('dr')).where('e.tenant_id', '=', T.tenantId).where('a.code', '=', '2110').executeTakeFirstOrThrow(); return BigInt(r.cr ?? 0) - BigInt(r.dr ?? 0); };

describe('security deposits', () => {
  it('are taken, held as a liability apart from the bill, handed back or applied; cash is counted in the drawer', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', w.pid).execute();
    await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    const res = await book(w); const cashier = await staff(w, 'cashier');
    const folioBal = async () => ((await ok(call('GET', u(w, `reservations/${res}/folio`), O))).folio?.balance.amount ?? '0.00') as string;
    // cash needs an open session; a card or bank deposit needs its reference
    const body = { amount: '5000', method: 'CASH' };
    await code(call('POST', u(w, `reservations/${res}/security-deposits`), cashier.h, body, key()), 409, 'NO_OPEN_SESSION');
    await code(call('POST', u(w, `reservations/${res}/security-deposits`), cashier.h, { amount: '5000', method: 'BANK_TRANSFER' }, key()), 422, 'REFERENCE_REQUIRED');
    await code(call('POST', u(w, `reservations/${res}/security-deposits`), cashier.h, { ...body, amount: '0' }, key()), 422, 'AMOUNT_INVALID');
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), cashier.h, { openingFloat: '1000' }), 201);
    const k = key(); const dep = await ok(call('POST', u(w, `reservations/${res}/security-deposits`), cashier.h, body, k), 201); expect(dep.number).toBe('SD-0001');
    expect((await ok(call('POST', u(w, `reservations/${res}/security-deposits`), cashier.h, body, k), 200)).replayed).toBe(true);                       // a retry does not take it twice
    // it is held apart from the bill: the folio does not change
    expect(await folioBal()).toBe('0.00');
    const stay = await ok(call('GET', u(w, `reservations/${res}/security-deposits`), cashier.h)); expect(stay.items).toHaveLength(1); expect(stay.items[0]).toMatchObject({ amount: '5000.00', held: '5000.00', status: 'HELD', method: 'CASH' });
    expect((await ok(call('GET', u(w, 'security-deposits?status=HELD'), O))).heldTotal).toBe('5000.00');
    expect(await liability()).toBe(500000n);                                                                                                            // 2110 holds it in the books
    // the drawer should hold the opening float plus the deposit
    expect((await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O))).expected.amount).toBe('6000.00');
    // handing some back: needs the refund permission; cannot hand back more than is held
    await code(call('POST', u(w, `security-deposits/${dep.id}/refund`), cashier.hm, { amount: '1000', reason: 'Checked the room' }), 403, 'PERMISSION_DENIED');
    const mgr = await staff(w, 'general_manager'); const msess = await ok(call('POST', u(w, 'cashier/sessions'), mgr.h, { openingFloat: '0' }), 201);
    await code(call('POST', u(w, `security-deposits/${dep.id}/refund`), mgr.hm, { amount: '9000', reason: 'Too much' }), 409, 'DEPOSIT_EXCEEDS_HELD');
    await ok(call('POST', u(w, `security-deposits/${dep.id}/refund`), mgr.hm, { amount: '1000', reason: 'Part handed back' }), 201);
    expect(await liability()).toBe(400000n); expect((await ok(call('GET', u(w, `reservations/${res}/security-deposits`), O))).items[0]).toMatchObject({ held: '4000.00', refunded: '1000.00' });
    // applying it to the bill: only up to what the guest owes
    await ok(call('POST', u(w, `reservations/${res}/payments`), cashier.h, { method: 'CASH', amount: '1000' }, key()), 201);                        // the guest pays 1,000 on account, so there is a folio
    const fid = (await ok(call('GET', u(w, `reservations/${res}/folio`), O))).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: '1500', description: 'Broken lamp' }), 201); expect(await folioBal()).toBe('500.00');
    await code(call('POST', u(w, `security-deposits/${dep.id}/apply`), O, { amount: '2000', reason: 'Lamp and more' }), 409, 'DEPOSIT_EXCEEDS_OWED');
    const ap = await ok(call('POST', u(w, `security-deposits/${dep.id}/apply`), O, { amount: '500', reason: 'Broken lamp' }), 201); expect(ap.held).toBe('3500.00'); expect(ap.balance.amount).toBe('0.00'); expect(await folioBal()).toBe('0.00');
    expect(await liability()).toBe(350000n);
    // the rest goes back to the guest, and the deposit is settled
    await ok(call('POST', u(w, `security-deposits/${dep.id}/refund`), mgr.hm, { amount: '3500', reason: 'Checked out, room fine' }), 201);
    expect(await liability()).toBe(0n); expect((await ok(call('GET', u(w, 'security-deposits?status=HELD'), O))).items).toHaveLength(0); expect((await ok(call('GET', u(w, 'security-deposits?status=SETTLED'), O))).items).toHaveLength(1);
    // the cash handed back (1,000 + 3,500) came out of the manager's drawer
    expect((await ok(call('GET', u(w, `cashier/sessions/${msess.id}`), O))).expected.amount).toBe('-4500.00');
    // the books agree with the hotel: nothing left unposted
    const st = await ok(call('GET', '/v1/finance/pms', OM)); expect(st.openExceptions).toBe(0);
    // a cancelled booking cannot take a deposit
    const gone = await book(w); await ok(call('POST', u(w, `reservations/${gone}/cancel`), OM, { reason: 'Guest cancelled', waiveFee: true }));
    await code(call('POST', u(w, `reservations/${gone}/security-deposits`), cashier.h, body, key()), 409, 'DEPOSIT_RESERVATION_STATE');
  });
});
