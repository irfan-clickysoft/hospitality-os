import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `ca-${++n}-${Date.now()}` });

async function branch(code: string, name: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code, name })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 } })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute();
  return pid;
}
async function book(pid: string, guest: string) {
  const q = (await call('POST', `/v1/properties/${pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: guest, phone: `0300${String(6000000 + ++n).slice(-7)}`, nationality: 'PK' }), 201);
  return (await ok(call('POST', `/v1/properties/${pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)) as { id: string };
}
const HO = '/v1/books/cash?headOffice=true&from=2026-11-01&to=2026-11-30';
/** The net of one ledger account per branch (null is head office), debit positive, over every posted voucher. */
async function cashByBranch(code: string, module?: string) {
  let q = adminDb.selectFrom('voucher_line as l').innerJoin('voucher as v', (j) => j.onRef('v.id', '=', 'l.voucher_id').onRef('v.tenant_id', '=', 'l.tenant_id'))
    .innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'))
    .select(['l.property_id', 'l.debit_minor', 'l.credit_minor']).where('l.tenant_id', '=', T.tenantId).where('v.status', '=', 'POSTED').where('a.code', '=', code);
  if (module) q = q.where('v.source_module', '=', module);
  const rows = await q.execute();
  const m = new Map<string | null, number>();
  for (const r of rows) m.set(r.property_id, (m.get(r.property_id) ?? 0) + (Number(r.debit_minor) - Number(r.credit_minor)) / 100);
  return m;
}

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'cashacc'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@cashacc.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });


/** A day's cash at a branch, closed into its safe. */
async function takings(pid: string, C: Record<string, string>, amount: string) {
  const s = await ok(call('POST', `/v1/properties/${pid}/cashier/sessions`, C, { openingFloat: '0', registerName: 'Front desk' }), 201);
  const guest = await book(pid, `Guest ${++n}`);
  await ok(call('POST', `/v1/properties/${pid}/reservations/${guest.id}/payments`, C, { kind: 'PAYMENT', method: 'CASH', amount }, key()), 201);
  await ok(call('POST', `/v1/properties/${pid}/cashier/sessions/${s.id}/close`, C, { counted: amount }));
}
const hand = (pid: string, amount: string, safeBefore: string, to?: string | null) => ok(call('POST', `/v1/properties/${pid}/cash-safe/handovers`, OM, { amount, receivedByName: 'Keeper One', safeBefore, note: 'Part of it', ...(to === undefined ? {} : { cashAccountId: to }) }), 201);
const cashBook = (id: string, h = A, from = '2026-11-01') => call('GET', `/v1/books/cash?cashAccountId=${id}&from=${from}&to=2026-11-30`, h);
const lines = (b: any) => b.lines.map((l: any) => [l.what, l.branch?.name ?? null, l.in?.amount ?? null, l.out?.amount ?? null, l.balance?.amount ?? null]);

describe('cash kept with a person', () => {
  it('gives the cash a branch hands to somebody else its own Cash Book and ledger account, brings over the handovers recorded earlier, and records what is paid from it', async () => {
    const blvd = await branch('CAB', 'Boulevard'); const isb = await branch('CAI', 'Islamabad');
    const user = async (email: string, role: string, pid: string) => { const u = await addUser(T.tenantId, email); await assignRole(T.tenantId, u, role, 'PROPERTY', pid); return as(T.tenantId, u); };
    const CB = await user('cb@cashacc.test', 'cashier', blvd), CI = await user('ci@cashacc.test', 'cashier', isb), KI = await user('ki@cashacc.test', 'branch_accountant', isb), KB = await user('kb@cashacc.test', 'branch_accountant', blvd);
    const bank = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Islamabad bank', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0107777777', ownerType: 'COMPANY' }), 201)).id as string;

    // as it was: every handover counts as head office's, the first one before the ledger was switched on
    await takings(blvd, CB, '20000'); await takings(isb, CI, '30000');
    await hand(blvd, '5000', '20000'); await hand(isb, '4000', '30000');
    await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    await adminDb.updateTable('property').set({ business_date: '2026-11-06' }).where('id', '=', isb).execute(); testClock.set(zonedToUtcMs('2026-11-06', '10:00', 'Asia/Karachi'));
    await hand(isb, '6000', '26000');
    expect((await ok(call('GET', HO, A))).closing.amount).toBe('15000.00');
    expect((await cashByBranch('1010', 'BOOK_HANDOVER')).get(null)).toBe(6000);
    expect((await ok(call('GET', `/v1/properties/${isb}/cash-safe`, O))).goesTo).toBeNull();

    // the account: what choosing a date would bring over is shown first
    const pre = await ok(call('GET', '/v1/cash-accounts', A));
    expect(pre.items).toEqual([]); expect(pre.branches.find((b: any) => b.id === isb)).toMatchObject({ accountId: null, firstHandover: '2026-11-05', businessDate: '2026-11-06' });
    expect(await ok(call('GET', `/v1/cash-accounts/earlier?branchId=${isb}&since=2026-11-06`, A))).toMatchObject({ comes: { count: 1, amount: { amount: '6000.00' } }, back: { count: 0 } });
    expect(await ok(call('GET', `/v1/cash-accounts/earlier?branchId=${isb}&since=2026-11-01`, A))).toMatchObject({ comes: { count: 2, amount: { amount: '10000.00' } } });
    const make = { name: 'Cash in Islamabad', keeperName: 'Keeper One', keeperTitle: 'Area manager', branches: [{ id: isb, since: '2026-11-01' }] };
    await code(call('POST', '/v1/cash-accounts', A, make), 403, 'MFA_REQUIRED');
    const AM = as(T.tenantId, (await adminDb.selectFrom('staff_user').select('id').where('email', '=', 'acc@cashacc.test').executeTakeFirstOrThrow()).id, { mfa: true });
    await code(call('POST', '/v1/cash-accounts', AM, { ...make, branches: [{ id: isb, since: '2026-11-07' }] }), 400, 'CASH_SINCE_FUTURE');
    const acct = await ok(call('POST', '/v1/cash-accounts', AM, make), 201); const id = acct.id as string;
    expect(acct.branches).toEqual([{ branch: 'Islamabad', since: '2026-11-01', cameOver: 2, wentBack: 0 }]);
    await code(call('POST', '/v1/cash-accounts', AM, { ...make, name: 'cash in islamabad ', branches: [] }), 409, 'DUPLICATE');
    await code(call('POST', '/v1/cash-accounts', AM, { ...make, name: 'Another' }), 409, 'BRANCH_HAS_CASH_ACCOUNT');

    // head office keeps Boulevard's cash alone; Islamabad's is in the account's own book, and in the ledger too: one handover was moved there, the other is still to be posted
    expect(lines(await ok(call('GET', HO, A)))).toEqual([['HANDOVER_IN', 'Boulevard', '5000.00', null, '5000.00']]);
    expect(lines(await ok(cashBook(id)))).toEqual([['HANDOVER_IN', 'Islamabad', '4000.00', null, '4000.00'], ['HANDOVER_IN', 'Islamabad', '6000.00', null, '10000.00']]);
    const item = (await ok(call('GET', '/v1/cash-accounts', A))).items[0];
    expect(item).toMatchObject({ name: 'Cash in Islamabad', keeperName: 'Keeper One', balance: { amount: '10000.00' }, ledger: { code: '1011', name: 'Cash – Cash in Islamabad' }, branches: [{ id: isb, name: 'Islamabad', since: '2026-11-01' }] });
    expect((await cashByBranch('1010')).get(null)).toBe(0); expect((await cashByBranch('1011')).get(isb)).toBe(6000);
    await ok(call('POST', '/v1/finance/pms/retry', OM));
    expect((await cashByBranch('1010')).get(null)).toBe(5000); expect((await cashByBranch('1011')).get(isb)).toBe(10000);
    await ok(call('POST', '/v1/finance/pms/retry', OM)); expect((await cashByBranch('1011')).get(isb)).toBe(10000);         // trying again moves nothing twice

    // from now on Islamabad's cash goes there by itself, and to head office only when that is chosen; Boulevard has no such choice
    expect((await ok(call('GET', `/v1/properties/${isb}/cash-safe`, O))).goesTo).toEqual({ id, name: 'Cash in Islamabad', keeper: 'Keeper One', title: 'Area manager' });
    testClock.set(zonedToUtcMs('2026-11-06', '10:30', 'Asia/Karachi'));
    const h3 = await hand(isb, '2000', '20000'); testClock.set(zonedToUtcMs('2026-11-06', '11:00', 'Asia/Karachi'));
    const h4 = await hand(isb, '1000', '18000', null);
    await code(call('POST', `/v1/properties/${blvd}/cash-safe/handovers`, OM, { amount: '100', receivedByName: 'Keeper One', safeBefore: '15000', note: 'Part', cashAccountId: id }), 422, 'CASH_ACCOUNT_NOT_OURS');
    const safe = await ok(call('GET', `/v1/properties/${isb}/cash-safe`, O));
    expect(safe.handovers.map((h: any) => [h.amount.amount, h.to])).toEqual([['1000.00', null], ['2000.00', 'Cash in Islamabad'], ['6000.00', 'Cash in Islamabad'], ['4000.00', 'Cash in Islamabad']]);
    const paper = async (h: string) => (await call('GET', `/v1/properties/${isb}/cash-safe/handovers/${h}/print`, O)).body;
    expect(await paper(h3.id)).toContain('To: <strong>Cash in Islamabad</strong>'); expect(await paper(h3.id)).not.toContain('HEAD OFFICE'); expect(await paper(h4.id)).toContain('CASH HANDOVER TO HEAD OFFICE');
    const own = await ok(call('GET', `/v1/books/cash?branchId=${isb}&from=2026-11-01&to=2026-11-30`, A));
    expect(own.lines.filter((l: any) => l.source === 'HANDOVER').map((l: any) => [l.what, l.doc])).toEqual([['HANDOVER_TO', 'Cash in Islamabad'], ['HANDOVER_TO', 'Cash in Islamabad'], ['HANDOVER_TO', 'Cash in Islamabad'], ['HANDOVER', null]]);

    // what is paid from it: a bill for Islamabad, cash banked, petty cash, an advance to staff, some of it on to head office
    await ok(call('PUT', '/v1/books/openings', A, { book: 'CASH', cashAccountId: id, asOf: '2026-11-01', amount: '500' }));
    const bankGl = (await ok(call('POST', `/v1/finance/banks/${bank}/ledger-account`, OM))).code as string;
    const setup = await ok(call('GET', '/v1/books', A)); const gas = setup.ledger.expense.find((a: any) => a.code === '5150').id as string;
    expect(setup.cashAccounts).toEqual([{ id, name: 'Cash in Islamabad', keeper: 'Keeper One', title: 'Area manager', currency: 'PKR', closed: false, branches: [isb], opening: { asOf: '2026-11-01', amount: { amount: '500.00', currency: 'PKR' } } }]);
    const day = { date: '2026-11-06' };
    const bill = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', cashAccountId: id, branchId: isb, kind: 'EXPENSE', ...day, amount: '3000', party: 'Gas company', purpose: 'Gas bill', ledgerAccountId: gas }), 201);
    await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'BANK', accountId: bank }, ...day, amount: '2500', purpose: 'Cash deposited' }), 201);
    await ok(call('PUT', `/v1/petty/funds/${isb}`, A, { issueAmount: '1500', openingDate: '2026-11-01' }));
    await code(call('POST', '/v1/petty/issues', A, { branchId: isb, source: 'CASH_ACCOUNT', ...day }), 400, 'VALIDATION_FAILED');
    const issue = await ok(call('POST', '/v1/petty/issues', A, { branchId: isb, source: 'CASH_ACCOUNT', cashAccountId: id, ...day }), 201);
    const emp = await ok(call('POST', '/v1/payroll/employees', A, { fullName: 'Sana Iqbal', jobTitle: 'Cleaner', branchId: isb, joinedOn: '2026-01-01', payMethod: 'CASH', salary: '30000' }), 201);
    await ok(call('POST', '/v1/payroll/advances', A, { employeeId: emp.id, amount: '700', ...day, from: { book: 'CASH', cashAccountId: id } }), 201);
    await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'CASH', headOffice: true }, ...day, amount: '1000', purpose: 'Sent on to head office' }), 201);
    const b = await ok(cashBook(id));
    expect(b).toMatchObject({ book: 'CASH', branch: null, cashAccount: { id, name: 'Cash in Islamabad', keeper: 'Keeper One' }, startsOn: '2026-11-01' });
    expect(b.lines.map((l: any) => [l.party, l.branch?.name ?? null, l.out?.amount ?? l.in.amount])).toEqual([['cashacc owner', 'Islamabad', '4000.00'], ['cashacc owner', 'Islamabad', '6000.00'], ['cashacc owner', 'Islamabad', '2000.00'],
      ['Gas company', 'Islamabad', '3000.00'], ['Meezan Bank ••••7777', 'Islamabad', '2500.00'], ['Petty cash · Islamabad', 'Islamabad', '1500.00'], ['Staff', 'Islamabad', '700.00'], ['Cash · Head office', 'Islamabad', '1000.00']]);
    expect([b.opening.amount, b.totals.in.amount, b.totals.out.amount, b.closing.amount]).toEqual(['500.00', '12000.00', '8700.00', '3800.00']);
    const other = await ok(call('GET', `/v1/books/bank?accountId=${bank}&from=2026-11-06&to=2026-11-06`, A)); expect(other.lines[0]).toMatchObject({ party: 'Cash · Cash in Islamabad', branch: { name: 'Islamabad' }, entry: { transferWith: 'Cash · Cash in Islamabad' } });
    const ho = await ok(call('GET', HO, A)); expect(ho.closing.amount).toBe('7000.00'); expect(ho.lines.at(-1)).toMatchObject({ party: 'Cash · Cash in Islamabad', branch: null, in: { amount: '1000.00' } });
    // the ledger holds what the books hold (the opening balance is not a posting), and none of it left Islamabad's own till a second time
    expect((await cashByBranch('1011')).get(isb)).toBe(3800 - 500); expect((await cashByBranch('1010')).get(null)).toBe(7000); expect((await cashByBranch(bankGl)).get(isb)).toBe(2500); expect((await cashByBranch('5150')).get(isb)).toBe(3000); expect((await cashByBranch('1040')).get(isb)).toBe(1500);
    expect((await ok(call('GET', `/v1/books/cash?branchId=${isb}&from=2026-11-01&to=2026-11-30`, A))).closing.amount).toBe('17000.00');
    expect((await ok(call('GET', '/v1/finance/reports/trial-balance?from=2026-11-01&to=2026-12-31', O))).balanced).toBe(true);
    // the daily cash report of the branch reads its own cash in the ledger, not what somebody else keeps
    await ok(call('POST', '/v1/finance/cash/drawers', AM, { propertyId: isb, kind: 'CASH', name: 'Front desk', openingFloat: '0' }), 201);
    const daily = await ok(call('GET', `/v1/finance/reports/daily-cash?date=2026-11-06&branchId=${isb}`, A)); expect(Number(daily.rows[0].cells[4])).toBe((await cashByBranch('1010')).get(isb));
    await ok(call('POST', `/v1/petty/issues/${issue.id}/undo`, A, { reason: 'Issued twice' }));
    expect((await ok(cashBook(id))).closing.amount).toBe('5300.00'); expect((await cashByBranch('1011')).get(isb)).toBe(4800);

    // whoever keeps Islamabad's books keeps this one; another branch, or a set-up change, is not theirs
    expect((await ok(call('GET', '/v1/books', KI))).cashAccounts.map((c: any) => c.id)).toEqual([id]); expect((await ok(call('GET', '/v1/books', KB))).cashAccounts).toEqual([]);
    expect((await ok(cashBook(id, KI))).closing.amount).toBe('5300.00'); await code(cashBook(id, KB), 403, 'BRANCH_NOT_ALLOWED');
    const mine = await ok(call('POST', '/v1/books/entries', KI, { book: 'CASH', cashAccountId: id, branchId: isb, kind: 'EXPENSE', ...day, amount: '300', party: 'Hardware shop', purpose: 'Lock for 104', ledgerAccountId: gas }), 201);
    await code(call('POST', '/v1/books/entries', KB, { book: 'CASH', cashAccountId: id, branchId: blvd, kind: 'EXPENSE', ...day, amount: '300', party: 'Shop', purpose: 'Test' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('POST', '/v1/books/transfers', KB, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'CASH', branchId: blvd }, ...day, amount: '10', purpose: 'Test' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('POST', '/v1/books/transfers', KI, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'CASH', headOffice: true }, ...day, amount: '10', purpose: 'Test' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('GET', `/v1/books/entries/${mine.id}/files`, KB), 403, 'BRANCH_NOT_ALLOWED'); await ok(call('GET', `/v1/books/entries/${mine.id}/files`, KI));
    await code(call('POST', `/v1/books/entries/${bill.id}/void`, KB, { reason: 'Not mine' }), 403, 'BRANCH_NOT_ALLOWED');
    await ok(call('POST', `/v1/books/entries/${mine.id}/void`, KI, { reason: 'Paid by card instead' })); expect((await cashByBranch('1011')).get(isb)).toBe(4800);
    expect((await call('POST', '/v1/cash-accounts', KI, { ...make, name: 'Mine' })).statusCode).toBe(403);

    // a wrong request
    await code(call('GET', `/v1/books/cash?headOffice=true&cashAccountId=${id}&from=2026-11-01&to=2026-11-30`, A), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/books/entries', A, { book: 'BANK', accountId: bank, cashAccountId: id, kind: 'EXPENSE', ...day, amount: '10', party: 'Shop', purpose: 'Test' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'CASH', cashAccountId: id }, ...day, amount: '10', purpose: 'Test' }), 400, 'SAME_BOOK');

    // the date was wrong: the handover before it goes back to head office, in the books and in the ledger; the one somebody chose stays where they said
    const v = (await ok(call('GET', '/v1/cash-accounts', A))).items[0].version as number;
    expect(await ok(call('GET', `/v1/cash-accounts/earlier?branchId=${isb}&since=2026-11-06&accountId=${id}`, A))).toMatchObject({ comes: { count: 0 }, back: { count: 1, amount: { amount: '4000.00' } } });
    await code(call('PUT', `/v1/cash-accounts/${id}`, AM, { ...make, version: v + 1 }), 412, 'VERSION_CONFLICT');
    await ok(call('PUT', `/v1/cash-accounts/${id}`, AM, { ...make, name: 'Islamabad cash', branches: [{ id: isb, since: '2026-11-06' }], version: v }));
    expect((await ok(cashBook(id))).closing.amount).toBe('1300.00'); expect((await ok(call('GET', HO, A))).closing.amount).toBe('11000.00');
    expect((await cashByBranch('1011')).get(isb)).toBe(800); expect((await cashByBranch('1010')).get(null)).toBe(11000);
    expect((await ok(call('GET', '/v1/cash-accounts', A))).items[0].ledger).toEqual({ code: '1011', name: 'Cash – Islamabad cash' });
    await ok(call('PUT', `/v1/cash-accounts/${id}`, AM, { ...make, branches: [{ id: isb, since: '2026-11-05' }], version: v + 1 }));
    expect((await ok(cashBook(id))).closing.amount).toBe('5300.00'); expect((await cashByBranch('1011')).get(isb)).toBe(4800); expect((await cashByBranch('1010')).get(null)).toBe(7000);
    // a handover is never changed: where it went is written beside it, once per correction
    expect((await adminDb.selectFrom('cash_handover_move').select(['n', 'cash_account_id']).where('tenant_id', '=', T.tenantId).orderBy('handover_id').orderBy('n').execute()).length).toBe(4);
    await expect(adminDb.updateTable('cash_handover_move').set({ cash_account_id: null }).where('tenant_id', '=', T.tenantId).execute()).rejects.toThrow(/append-only/);

    // closed only when empty; Islamabad's next handover goes to head office again, and the book can still be read
    await code(call('POST', `/v1/cash-accounts/${id}/close`, AM, { version: v + 2 }), 409, 'CASH_ACCOUNT_NOT_EMPTY');
    await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', cashAccountId: id }, to: { book: 'CASH', headOffice: true }, ...day, amount: '5300', purpose: 'All of it to head office' }), 201);
    await ok(call('POST', `/v1/cash-accounts/${id}/close`, AM, { version: v + 2 }));
    await code(call('POST', '/v1/books/entries', A, { book: 'CASH', cashAccountId: id, kind: 'EXPENSE', ...day, amount: '10', party: 'Shop', purpose: 'Test' }), 409, 'ACCOUNT_CLOSED');
    await hand(isb, '1000', '17000');
    expect((await ok(call('GET', HO, A))).lines.filter((l: any) => l.what === 'HANDOVER_IN').at(-1)).toMatchObject({ branch: { name: 'Islamabad' }, in: { amount: '1000.00' } }); expect((await ok(cashBook(id))).closing.amount).toBe('0.00');
    expect((await ok(call('GET', '/v1/books', A))).cashAccounts[0].closed).toBe(true); expect((await ok(call('GET', '/v1/cash-accounts', A))).items).toEqual([]);
    expect((await ok(call('GET', '/v1/finance/reports/trial-balance?from=2026-11-01&to=2026-12-31', O))).balanced).toBe(true);
  });

  it('writes a move of cash from head office to a branch in both their books', async () => {
    const pid = await branch('CAM', 'Creek');
    const before = Number((await ok(call('GET', HO, A))).closing.amount);
    await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', headOffice: true }, to: { book: 'CASH', branchId: pid }, date: '2026-11-05', amount: '900', purpose: 'Change for the till' }), 201);
    expect(Number((await ok(call('GET', HO, A))).closing.amount)).toBe(before - 900);
    const b = await ok(call('GET', `/v1/books/cash?branchId=${pid}&from=2026-11-01&to=2026-11-30`, A));
    expect(b.lines.map((l: any) => [l.party, l.in?.amount])).toEqual([['Cash · Head office', '900.00']]); expect(b.closing.amount).toBe('900.00');
  });

  it('refuses a handover from a screen that did not know of the branch’s cash account, instead of booking it to head office', async () => {
    testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
    const pid = await branch('CAK', 'Karachi');
    const u = await addUser(T.tenantId, 'ck@cashacc.test'); await assignRole(T.tenantId, u, 'cashier', 'PROPERTY', pid); await takings(pid, as(T.tenantId, u), '8000');
    const AM = as(T.tenantId, (await adminDb.selectFrom('staff_user').select('id').where('email', '=', 'acc@cashacc.test').executeTakeFirstOrThrow()).id, { mfa: true });
    const send = (amount: string, safeBefore: string, place: Record<string, unknown>) => call('POST', `/v1/properties/${pid}/cash-safe/handovers`, OM, { amount, receivedByName: 'Keeper Two', safeBefore, note: 'Part of it', ...place });
    const stored = (id: string) => adminDb.selectFrom('cash_handover').select(['cash_account_id', 'place_chosen']).where('id', '=', id).executeTakeFirstOrThrow();
    // no cash account, and the screen says so: head office, as always
    expect((await ok(call('GET', `/v1/properties/${pid}/cash-safe`, O))).goesTo).toBeNull();
    expect(await stored((await ok(send('1000', '8000', { cashAccountId: null, goesTo: null }), 201)).id)).toEqual({ cash_account_id: null, place_chosen: false });
    // finance sets one up while the screen is still open: what it sends is refused, and nothing is booked
    const acct = await ok(call('POST', '/v1/cash-accounts', AM, { name: 'Cash in Karachi', keeperName: 'Keeper Two', branches: [{ id: pid, since: '2026-11-05' }] }), 201);
    expect(await code(send('1000', '7000', { cashAccountId: null, goesTo: null }), 409, 'CASH_PLACE_CHANGED')).toMatchObject({ goesTo: { id: acct.id, name: 'Cash in Karachi' } });
    expect((await ok(call('GET', `/v1/properties/${pid}/cash-safe`, O))).balance.amount).toBe('7000.00');
    // once the screen shows the account: to it, or to head office when that is chosen
    expect(await stored((await ok(send('1000', '7000', { cashAccountId: acct.id, goesTo: acct.id }), 201)).id)).toEqual({ cash_account_id: acct.id, place_chosen: true });
    expect(await stored((await ok(send('1000', '6000', { cashAccountId: null, goesTo: acct.id }), 201)).id)).toEqual({ cash_account_id: null, place_chosen: true });
    await code(send('1000', '5000', { goesTo: '00000000-0000-4000-8000-000000000000' }), 409, 'CASH_PLACE_CHANGED');
  });

  it('keeps a closed cash account empty: no void or undo brings money back into it, and a close never slips in under a handover', async () => {
    testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
    const accId = (await adminDb.selectFrom('staff_user').select('id').where('email', '=', 'acc@cashacc.test').executeTakeFirstOrThrow()).id; const AM = as(T.tenantId, accId, { mfa: true });
    const open = async (code: string, name: string, amount: string) => {
      const pid = await branch(code, name); const u = await addUser(T.tenantId, `c${code.toLowerCase()}@cashacc.test`); await assignRole(T.tenantId, u, 'cashier', 'PROPERTY', pid); await takings(pid, as(T.tenantId, u), amount);
      const acct = await ok(call('POST', '/v1/cash-accounts', AM, { name: `Cash in ${name}`, keeperName: 'Keeper Three', branches: [{ id: pid, since: '2026-11-05' }] }), 201);
      return { pid, id: acct.id as string };
    };
    const version = async (id: string) => (await ok(call('GET', '/v1/cash-accounts', A))).items.find((x: any) => x.id === id).version as number;
    const day = { date: '2026-11-05' };

    // emptied and closed after a bill, a petty cash issue and a move to head office
    const v = await open('CAV', 'Valley', '5000'); await hand(v.pid, '5000', '5000');
    const gas = (await ok(call('GET', '/v1/books', A))).ledger.expense.find((a: any) => a.code === '5150').id as string;
    const bill = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', cashAccountId: v.id, branchId: v.pid, kind: 'EXPENSE', ...day, amount: '300', party: 'Gas company', purpose: 'Gas bill', ledgerAccountId: gas }), 201);
    await ok(call('PUT', `/v1/petty/funds/${v.pid}`, A, { issueAmount: '500', openingDate: '2026-11-01' }));
    const issue = await ok(call('POST', '/v1/petty/issues', A, { branchId: v.pid, source: 'CASH_ACCOUNT', cashAccountId: v.id, ...day }), 201);
    await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', cashAccountId: v.id }, to: { book: 'CASH', headOffice: true }, ...day, amount: '4200', purpose: 'All of it' }), 201);
    await ok(call('POST', `/v1/cash-accounts/${v.id}/close`, AM, { version: await version(v.id) }));
    // voiding the bill or undoing the issue would put money back into it: refused, and its book stays at nothing
    await code(call('POST', `/v1/books/entries/${bill.id}/void`, A, { reason: 'Paid by the landlord' }), 409, 'ACCOUNT_CLOSED');
    await code(call('POST', `/v1/petty/issues/${issue.id}/undo`, A, { reason: 'Issued twice' }), 409, 'ACCOUNT_CLOSED');
    expect((await ok(cashBook(v.id))).closing.amount).toBe('0.00');

    // a handover already under way when the account is closed: it waits for the close, then is refused instead of landing in the closed account
    const w = await open('CAW', 'Woods', '2000');
    const pending = await adminDb.transaction().execute(async (tx) => {
      await tx.selectFrom('cash_account').select('id').where('id', '=', w.id).forUpdate().execute();           // as the close holds it
      const req = call('POST', `/v1/properties/${w.pid}/cash-safe/handovers`, OM, { amount: '2000', receivedByName: 'Keeper Three', safeBefore: '2000' });
      for (let i = 0; i < 100; i++) {
        const waiting = await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`.execute(adminDb);
        if (waiting.rows[0]!.n > 0) break; await new Promise((r) => setTimeout(r, 20));
      }
      await tx.deleteFrom('cash_account_branch').where('cash_account_id', '=', w.id).execute();
      await tx.updateTable('cash_account').set({ status: 'CLOSED' }).where('id', '=', w.id).execute();
      return { req };
    });
    await code(pending.req, 409, 'CASH_PLACE_CHANGED');
    expect(await adminDb.selectFrom('cash_handover').select('id').where('cash_account_id', '=', w.id).execute()).toEqual([]);
    expect((await ok(call('GET', `/v1/properties/${w.pid}/cash-safe`, O))).balance.amount).toBe('2000.00');
  });
});
