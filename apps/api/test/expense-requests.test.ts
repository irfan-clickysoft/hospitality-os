import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'ereq'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

const U = (t: string) => `/v1/finance/${t}`;
describe('expense requests', () => {
  it('ask before buying: a different person decides, then the real bill is recorded against the request', async () => {
    at('2026-11-10', '10:00');
    const OM = as(T.tenantId, T.ownerUserId, { mfa: true });
    const mkProp = async () => (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `ER${++n}`, name: `Branch ${n}` })).json().id as string;
    const p1 = await mkProp(), p2 = await mkProp();
    const mk = async (role: string, scope: 'TENANT' | 'PROPERTY' = 'TENANT', pid: string | null = null) => { const id = await addUser(T.tenantId, `${role}${++n}@ereq.test`); await assignRole(T.tenantId, id, role, scope, pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
    const prep = await mk('accountant'), ba = await mk('branch_accountant', 'PROPERTY', p1);
    await ok(call('POST', U('accounts/starter'), OM));
    const sup = (await ok(call('POST', U('suppliers'), prep.h, { name: 'Hardware Mart', paymentTermsDays: 7 }), 201)).id as string;
    const req = { branchId: p1, title: 'New water pump', reason: 'The old pump failed twice this month', account: '5060', amount: '40000' };
    // validation
    await code(call('POST', U('requests'), prep.h, { ...req, account: '4010' }), 400, 'ACCOUNT_KIND');
    await code(call('POST', U('requests'), prep.h, { ...req, amount: '0' }), 400, 'AMOUNT_INVALID');
    await code(call('POST', U('requests'), ba.h, { ...req, branchId: p2 }), 403, 'BRANCH_NOT_ALLOWED');
    const a = await ok(call('POST', U('requests'), prep.h, { ...req, supplierId: sup }), 201); expect(a.number).toBe('ER-0001');
    const b = await ok(call('POST', U('requests'), prep.h, { ...req, title: 'Paint', branchId: p2 }), 201); expect(b.number).toBe('ER-0002');
    // a branch role only sees its own branch
    expect(((await ok(call('GET', U('requests'), ba.h))).items as any[]).map((x) => x.number)).toEqual(['ER-0001']);
    expect(((await ok(call('GET', U('requests'), prep.h))).items as any[]).map((x) => x.number)).toEqual(['ER-0002', 'ER-0001']);
    // nothing can be billed before approval
    await code(call('POST', U(`requests/${a.id}/bill`), prep.h, { billNo: 'INV-1', billDate: '2026-11-12', amount: '40000' }), 409, 'REQUEST_NOT_APPROVED');
    // the requester cannot decide their own request; rejection needs a reason
    await code(call('POST', U(`requests/${a.id}/decide`), prep.hm, { approve: true }), 403, 'REQUEST_SELF_APPROVAL');
    await code(call('POST', U(`requests/${b.id}/decide`), OM, { approve: false }), 400, 'NOTE_REQUIRED');
    await ok(call('POST', U(`requests/${b.id}/decide`), OM, { approve: false, note: 'Not this quarter' }), 201);
    await code(call('POST', U(`requests/${b.id}/decide`), OM, { approve: true }), 409, 'REQUEST_NOT_PENDING');
    // approve, then record the real bill (slightly over what was approved)
    await ok(call('POST', U(`requests/${a.id}/decide`), OM, { approve: true }), 201);
    const bill = await ok(call('POST', U(`requests/${a.id}/bill`), prep.h, { billNo: 'INV-1', billDate: '2026-11-12', amount: '42500' }), 201); expect(bill.billId).toBeTruthy();
    await code(call('POST', U(`requests/${a.id}/bill`), prep.h, { billNo: 'INV-2', billDate: '2026-11-12', amount: '42500' }), 409, 'REQUEST_NOT_APPROVED');
    const row = (await ok(call('GET', U('requests?status=BILLED'), prep.h))).items[0]; expect(row).toMatchObject({ number: 'ER-0001', status: 'BILLED', amount: '40000.00', billed: '42500.00', overBy: '2500.00', billNo: 'INV-1' });
    const bills = (await ok(call('GET', U(`supplier-bills?supplierId=${sup}`), prep.h))).items as any[]; expect(bills.find((x) => x.billNo === 'INV-1')).toMatchObject({ status: 'DRAFT', total: '42500.00' });
    // cancel a pending one; a rejected one cannot be cancelled
    const c = await ok(call('POST', U('requests'), prep.h, { ...req, title: 'Curtains' }), 201); await ok(call('POST', U(`requests/${c.id}/cancel`), prep.h), 201);
    await code(call('POST', U(`requests/${c.id}/decide`), OM, { approve: true }), 409, 'REQUEST_NOT_PENDING'); await code(call('POST', U(`requests/${b.id}/cancel`), prep.h), 409, 'REQUEST_NOT_PENDING');
    // an approved request without a supplier needs one when billed
    const d = await ok(call('POST', U('requests'), prep.h, { ...req, title: 'Tools' }), 201); await ok(call('POST', U(`requests/${d.id}/decide`), OM, { approve: true }), 201);
    await code(call('POST', U(`requests/${d.id}/bill`), prep.h, { billNo: 'INV-3', billDate: '2026-11-13', amount: '1000' }), 400, 'REQUEST_SUPPLIER_REQUIRED');
    await ok(call('POST', U(`requests/${d.id}/bill`), prep.h, { supplierId: sup, billNo: 'INV-3', billDate: '2026-11-13', amount: '1000' }), 201);
  });
});
