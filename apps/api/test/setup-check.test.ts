import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// "Is it all set up to start from this day?" The hotels' business date here is 20 October 2026; they start on 1 October.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string; let OM: Record<string, string>; let ACC: Record<string, string>; let bank: string;
const START = '2026-10-01';
const raw = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@setup.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const check = (h = ACC, start = START) => ok(raw('GET', `finance/setup-check?start=${start}`, h));
const says = (items: any[]) => Object.fromEntries(items.map((i) => [i.key, i.status === 'OK' ? 'OK' : `${i.status}:${i.say}`]));
const item = (items: any[], key: string) => items.find((i) => i.key === key);
const journal = async (date: string, lines: object[]) => { const v = await ok(raw('POST', 'finance/vouchers', ACC, { type: 'JV', date, narration: 'Correct the balances once', lines }), 201); await ok(raw('POST', `finance/vouchers/${v.id}/submit`, ACC)); return v.id as string; };

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'setupchk'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string]; ACC = await user('acc', 'accountant');
  await adminDb.updateTable('property').set({ status: 'LIVE' }).where('tenant_id', '=', T.tenantId).where('id', 'in', [A, B]).execute();
  testClock.set(Date.parse('2026-10-21T06:00:00Z'));
});
afterAll(async () => { testClock.reset(); await app.close(); });

describe('accounts setup check', () => {
  it('names what is missing before anything is set up', async () => {
    const r = await check(); expect(r).toMatchObject({ start: START, before: '2026-09-30', companyWide: true, banks: [] });
    expect(says(r.company)).toMatchObject({ chart: 'MISSING:none', posting: 'MISSING:none', payroll: 'MISSING:none', vouchers: 'OK', months: 'OK' }); expect(item(r.company, 'kinds')).toBeUndefined();
    expect(says(r.branches.find((b: any) => b.id === A).items)).toEqual({ cashbook: 'MISSING:none', petty: 'ATTENTION:none', bank: 'MISSING:none', day: 'OK', staff: 'MISSING:none' });
    expect(r.cash).toEqual([expect.objectContaining({ id: 'HEAD_OFFICE' })]); expect(r.counts.missing).toBeGreaterThan(5);
    for (const bad of ['', '?start=2026-02-30', '?start=soon']) expect((await raw('GET', `finance/setup-check${bad}`, ACC)).statusCode, bad).toBe(400);
  });

  it('follows the set-up as it is done, and says by how much the ledger and the books differ on the day before', async () => {
    await ok(raw('POST', 'finance/accounts/starter', OM)); await ok(raw('POST', 'finance/pms/enable', OM, { from: '2026-10-05' }));
    let c = (await check()).company; expect(says(c)).toMatchObject({ chart: 'OK', posting: 'ATTENTION:late', kinds: 'OK', entries: 'OK', agree: 'OK' });       // posting starts after the chosen day
    expect(says((await check(ACC, '2026-10-05')).company).posting).toBe('OK');
    bank = (await ok(raw('POST', 'payment-accounts', OM, { kind: 'BANK', name: 'Partner account', bankName: 'Test Bank', accountTitle: 'F Saleh', accountNumber: '0123456789', ownerType: 'PERSONAL', ownerName: 'Farooq Saleh' }), 201)).id;
    let b = (await check()).banks[0]; expect(says(b.items)).toEqual({ details: 'MISSING:none', authorised: 'MISSING:none', ledger: 'MISSING:none', bankbook: 'MISSING:none' }); expect(item(b.items, 'details').names).toEqual(['branches', 'purpose', 'type']);
    await ok(raw('PUT', `finance/banks/${bank}`, OM, { accountType: 'CURRENT', purpose: 'BOTH', branchIds: [A] })); await ok(raw('POST', `finance/banks/${bank}/authorise`, OM, { note: 'Agreed by the partners' })); await ok(raw('POST', `finance/banks/${bank}/ledger-account`, OM));
    await ok(raw('PUT', 'books/openings', ACC, { book: 'BANK', accountId: bank, asOf: '2026-10-03', amount: '50000' })); b = (await check()).banks[0]; expect(says(b.items)).toEqual({ details: 'OK', authorised: 'OK', ledger: 'OK', bankbook: 'ATTENTION:late' });
    await ok(raw('PUT', 'books/openings', ACC, { book: 'BANK', accountId: bank, asOf: START, amount: '50000' })); b = (await check()).banks[0];
    expect(item(b.items, 'balance')).toMatchObject({ status: 'ATTENTION', say: 'less', v: { book: '50000.00', ledger: '0.00', diff: '50000.00', d: '2026-09-30' } }); expect(JSON.stringify(b)).not.toContain('0123456789');

    // one journal on the day before puts it right; while it waits for approval it is listed
    const code = item(b.items, 'ledger').v.code; const jv = await journal('2026-09-30', [{ account: code, branchId: A, debit: '50000' }, { account: '3010', branchId: A, credit: '50000' }]);
    expect(item((await check()).company, 'vouchers')).toMatchObject({ status: 'ATTENTION', v: { n: 1 } }); await ok(raw('POST', `finance/vouchers/${jv}/approve`, OM));
    const r = await check(); expect(says(r.banks[0].items).balance).toBe('OK'); c = says(r.company); expect(c).toMatchObject({ vouchers: 'OK', months: 'LATER:open' }); expect(says(r.branches.find((x: any) => x.id === A).items).bank).toBe('OK'); expect(says(r.branches.find((x: any) => x.id === B).items).bank).toBe('MISSING:none');
    await ok(raw('POST', 'finance/periods/2026-09/close', OM)); expect(says((await check()).company).months).toBe('OK');
  });

  it('compares each branch’s cash and head office’s with its own part of the cash account', async () => {
    await ok(raw('PUT', 'books/openings', ACC, { book: 'CASH', branchId: A, asOf: START, amount: '7000' })); await ok(raw('PUT', 'books/openings', ACC, { book: 'CASH', headOffice: true, asOf: START, amount: '900' }));
    await ok(raw('POST', 'finance/periods/2026-09/reopen', OM, { reason: 'Correct the cash' }));
    const jv = await journal('2026-09-30', [{ account: '1010', branchId: A, debit: '7500' }, { account: '3010', branchId: A, credit: '7500' }]); await ok(raw('POST', `finance/vouchers/${jv}/approve`, OM)); const r = await check();
    expect(item(r.branches.find((x: any) => x.id === A).items, 'balance')).toMatchObject({ say: 'more', v: { book: '7000.00', ledger: '7500.00', diff: '500.00' } }); expect(item(r.cash[0].items, 'balance')).toMatchObject({ say: 'less', v: { ledger: '0.00', diff: '900.00' } });
  });

  it('points at a ledger account shared by two banks, a branch whose day is behind, missing payroll accounts and staff', async () => {
    const two = (await ok(raw('POST', 'payment-accounts', OM, { kind: 'BANK', name: 'Second bank', bankName: 'Test Bank', accountTitle: 'Hotel', accountNumber: '9876543210', ownerType: 'COMPANY' }), 201)).id;
    const code = item((await check()).banks.find((x: any) => x.id === bank).items, 'ledger').v.code; await ok(raw('PUT', `finance/pms/map/PAYACC:${two}`, OM, { account: code }));
    let r = await check(); for (const x of r.banks) { expect(says(x.items).ledger).toBe('ATTENTION:shared'); expect(item(x.items, 'balance')).toBeUndefined(); }
    testClock.set(Date.parse('2026-10-23T06:00:00Z')); await ok(raw('POST', 'payroll/accounts', OM)); await ok(raw('POST', 'payroll/employees', ACC, { fullName: 'Ali Hidden', jobTitle: 'Cleaner', branchId: A, joinedOn: '2026-01-01', payMethod: 'CASH', salary: '31234' }), 201);
    r = await check(); expect(says(r.company).payroll).toBe('OK'); const a = r.branches.find((x: any) => x.id === A).items; expect(says(a)).toMatchObject({ day: 'ATTENTION:behind', staff: 'OK' }); expect(item(a, 'staff').v).toEqual({ n: 1 }); expect(JSON.stringify(r)).not.toMatch(/Ali Hidden|31234/);
    await ok(raw('PUT', 'finance/pms/map/CASH', OM, { account: null })); expect(item((await check()).company, 'kinds')).toMatchObject({ status: 'MISSING', names: ['Cash received'] });
  });

  it('shows a branch role its own branch only, without the company’s part, head office or payroll', async () => {
    const h = await user('gm', 'branch_accountant', B); const r = await check(h); expect(r).toMatchObject({ companyWide: false, company: null, cash: [] }); expect(r.branches.map((x: any) => x.id)).toEqual([B]);
    expect(r.banks.some((x: any) => x.id === bank)).toBe(false); expect(Object.keys(says(r.branches[0].items))).toEqual(['cashbook', 'petty', 'bank', 'day']);
    expect((await raw('GET', `finance/setup-check?start=${START}`, await user('desk', 'front_desk_agent', A))).statusCode).toBe(403);
  });
});
