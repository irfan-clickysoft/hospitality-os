import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>, K: Record<string, string>;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };

async function branch(code: string, name: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code, name })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 102 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute();
  return pid;
}
const tb = async (branchId?: string) => ok(call('GET', `/v1/finance/reports/trial-balance?from=2026-11-01&to=2026-12-31${branchId ? `&branchId=${branchId}` : ''}`, O));
/** An account's net balance in the trial balance, debit positive. */
const net = (t: any, c: string) => { const r = t.rows.find((x: any) => x.code === c); return r ? Number(r.closingDr) - Number(r.closingCr) : 0; };
const posted = async () => (await ok(call('GET', '/v1/finance/vouchers?status=POSTED', O))).items as Array<{ id: string; voucherNo: string; type: string; narration: string }>;

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'bkpost'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@bkpost.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('Bank Book, Cash Book and Petty Cash in the ledger', () => {
  it('posts expenses against their head, other receipts, moves between books and petty cash issues; voids and corrections come out exactly; nothing is posted before posting starts, and catching up posts what was missed', async () => {
    const blvd = await branch('BPB', 'Boulevard'); const creek = await branch('BPC', 'Creek');
    const keeper = await addUser(T.tenantId, 'keeper@bkpost.test'); await assignRole(T.tenantId, keeper, 'branch_accountant', 'PROPERTY', creek); K = as(T.tenantId, keeper);
    const meezan = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0109999999', ownerType: 'COMPANY' }), 201)).id as string;

    // posting is off: the book works as before, and offers no ledger accounts
    expect((await ok(call('GET', '/v1/books', A))).ledger).toBeNull();
    const early = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-03', amount: '2500', party: 'Plumber', category: 'Repairs & Maintenance', purpose: 'Kitchen tap' }), 201);

    await ok(call('POST', '/v1/finance/accounts/starter', OM));
    await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    const setup = await ok(call('GET', '/v1/books', A));
    expect(setup.ledger.from).toBe('2026-11-01');
    const acct = (c: string) => [...setup.ledger.expense, ...setup.ledger.other].find((a: any) => a.code === c)?.id as string;
    expect(setup.ledger.expense.map((a: any) => a.code)).toEqual(expect.arrayContaining(['5020', '5100', '5150', '5200']));
    expect(setup.ledger.other.map((a: any) => a.code)).toEqual(expect.arrayContaining(['1800', '2140', '3010', '4080']));
    for (const kept of ['1010', '1040', '1200', '2010', '2100', '1000']) expect(acct(kept)).toBeUndefined();       // money, guests, companies, suppliers and headings are not chosen here
    expect(setup.ledger.defaults.EXPENSE).toBe(acct('5200')); expect(setup.ledger.defaults.RECEIPT).toBe(acct('1800'));
    expect((await ok(call('GET', '/v1/finance/pms', O))).booksWaiting).toBe(1);      // the entry made before posting was switched on

    // a bank expense before the bank account has a ledger account: the entry stands, the posting waits in the exceptions list
    const bill = await ok(call('POST', '/v1/books/entries', A, { book: 'BANK', accountId: meezan, branchId: blvd, kind: 'EXPENSE', date: '2026-11-04', amount: '18000', party: 'K-Electric', purpose: 'October electricity', reference: 'CHQ-1', ledgerAccountId: acct('5020') }), 201);
    const ex = (await ok(call('GET', '/v1/finance/pms/exceptions', O))).items;
    expect(ex).toHaveLength(1); expect(ex[0]).toMatchObject({ module: 'BOOK_ENTRY', eventId: bill.id }); expect(ex[0].reason).toContain('Meezan');
    await code(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-04', amount: '1', party: 'Shop', purpose: 'Test', ledgerAccountId: acct('5020').replace(/.$/, (c: string) => (c === '0' ? '1' : '0')) }), 400, 'ACCOUNT_UNKNOWN');
    const cashAcct = (await adminDb.selectFrom('gl_account').select('id').where('tenant_id', '=', T.tenantId).where('code', '=', '1010').executeTakeFirstOrThrow()).id;
    await code(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-04', amount: '1', party: 'Shop', purpose: 'Test', ledgerAccountId: cashAcct }), 400, 'ACCOUNT_NOT_ALLOWED');

    const bankGl = (await ok(call('POST', `/v1/finance/banks/${meezan}/ledger-account`, OM))).code as string;
    expect(await ok(call('POST', '/v1/finance/pms/retry', OM))).toMatchObject({ tried: 1, fixed: 1, booksPosted: 1 });
    let t = await tb(); expect(t.balanced).toBe(true);
    expect(net(t, '5020')).toBe(18000); expect(net(t, bankGl)).toBe(-18000);
    expect(net(t, '5100')).toBe(2500); expect(net(t, '1010')).toBe(-2500);         // the early entry found its head by its category's name
    expect((await ok(call('GET', '/v1/finance/pms', O))).booksWaiting).toBe(0);

    // another receipt with no head chosen lands in unallocated receipts; cash drawn from the bank is a contra voucher
    const rec = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'RECEIPT', date: '2026-11-05', amount: '50000', party: 'Mr Irfan', purpose: 'Cash put in by the owner' }), 201);
    const tr = await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'BANK', accountId: meezan }, to: { book: 'CASH', branchId: blvd }, date: '2026-11-05', amount: '30000', purpose: 'Cash withdrawn for the week', reference: 'CHQ-2' }), 201);
    t = await tb(); expect(net(t, '1800')).toBe(-50000); expect(net(t, '1010')).toBe(-2500 + 50000 + 30000); expect(net(t, bankGl)).toBe(-18000 - 30000);
    expect(net(await tb(blvd), '1010')).toBe(77500);                                // every line carries the branch
    let vs = await posted();
    expect(vs.map((v) => v.type).sort()).toEqual(['BPV', 'CPV', 'CRV', 'CTV']);
    expect(vs.find((v) => v.type === 'CTV')!.narration).toMatch(/^BB-\d{4} → CB-\d{4}: Cash withdrawn/);
    const cb = await ok(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-01&to=2026-11-30`, A));
    const recLine = cb.lines.find((l: any) => l.id === rec.id);
    expect(recLine.entry.ledger).toMatchObject({ waiting: false, account: { code: '1800' } }); expect(recLine.entry.ledger.voucher.number).toMatch(/^CRV-2026-/);
    expect(cb.lines.find((l: any) => l.entry?.transferWith).entry.ledger.voucher.number).toMatch(/^CTV-2026-/);

    // the accountant corrects the head: a journal moves it; then voiding takes out the entry and the correction together
    await ok(call('PUT', `/v1/books/entries/${rec.id}/account`, A, { accountId: acct('3010') }));
    t = await tb(); expect(net(t, '1800')).toBe(0); expect(net(t, '3010')).toBe(-50000);
    expect((await ok(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-01&to=2026-11-30`, A))).lines.find((l: any) => l.id === rec.id).entry.category).toBe('Owner Capital');
    await code(call('PUT', `/v1/books/entries/${tr.entries[0].id}/account`, A, { accountId: acct('5200') }), 409, 'NOT_FOR_TRANSFER');
    await ok(call('POST', `/v1/books/entries/${rec.id}/void`, A, { reason: 'owner took it back' }));
    await ok(call('POST', `/v1/books/entries/${bill.id}/void`, A, { reason: 'paid by the head office instead' }));
    t = await tb(); expect(t.balanced).toBe(true);
    for (const c of ['1800', '3010', '5020']) expect(net(t, c)).toBe(0);
    expect(net(t, '1010')).toBe(-2500 + 30000); expect(net(t, bankGl)).toBe(-30000);
    vs = await posted(); const voidV = vs.filter((v) => v.narration.startsWith('Void of '));
    expect(voidV.map((v) => v.type).sort()).toEqual(['BPV', 'CRV']);
    // a book's voucher is corrected in the book, not reversed by hand
    await code(call('POST', `/v1/finance/vouchers/${vs.find((v) => v.type === 'CTV')!.id}/reverse`, OM, { date: '2026-11-05', reason: 'try' }), 409, 'FROM_BOOK');

    // petty cash: an issue from the bank, the keeper's expenses against their heads, an issue in head-office cash
    await ok(call('PUT', `/v1/petty/funds/${creek}`, A, { issueAmount: '100000', openingDate: '2026-11-01' }));
    expect((await ok(call('GET', '/v1/petty', K))).ledger.expense.length).toBeGreaterThan(5);
    await ok(call('POST', '/v1/petty/issues', A, { branchId: creek, source: 'BANK', accountId: meezan, date: '2026-11-02', reference: 'IBFT-9' }), 201);
    const fuel = await ok(call('POST', '/v1/petty/entries', K, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '4000', party: 'PSO', purpose: 'Generator diesel', ledgerAccountId: acct('5150'), noBillReason: 'pump gave none' }), 201);
    const tea = await ok(call('POST', '/v1/petty/entries', K, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '600', party: 'Tea stall', purpose: 'Staff tea', category: 'Staff Meals & Welfare', noBillReason: 'street stall' }), 201);
    t = await tb(creek); expect(net(t, '1040')).toBe(100000 - 4600); expect(net(t, '5150')).toBe(4000); expect(net(t, '5190')).toBe(600);
    await ok(call('POST', `/v1/petty/entries/${tea.id}/void`, K, { reason: 'entered on the wrong branch' }));
    expect(net(await tb(creek), '5190')).toBe(0);
    const pb = await ok(call('GET', `/v1/petty/funds/${creek}?from=2026-11-01&to=2026-11-30`, K));
    expect(pb.lines.find((l: any) => l.id === fuel.id).ledger).toMatchObject({ waiting: false, account: { code: '5150' } });
    expect(pb.lines.find((l: any) => l.issue).ledger.voucher.number).toMatch(/^CTV-2026-/);
    expect(net(await tb(creek), '1040')).toBe(Number(pb.closing.amount));          // the petty cash account matches the petty cash book

    await ok(call('PUT', `/v1/petty/funds/${blvd}`, A, { issueAmount: '50000', openingDate: '2026-11-01' }));
    const ho = await ok(call('POST', '/v1/petty/issues', A, { branchId: blvd, source: 'HEAD_OFFICE_CASH', date: '2026-11-05' }), 201);
    t = await tb(); expect(net(await tb(blvd), '1040')).toBe(50000); expect(net(t, '1010')).toBe(-2500 + 30000 - 50000);   // head-office cash, with no branch
    await ok(call('POST', `/v1/petty/issues/${ho.id}/undo`, A, { reason: 'sent by bank instead' }));
    t = await tb(); expect(t.balanced).toBe(true); expect(net(await tb(blvd), '1040')).toBe(0); expect(net(t, '1010')).toBe(27500);

    // two people correct the same entry's head at the same moment: they take turns, so the expense is counted once, under the head that ended up on the entry
    const lamps = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-05', amount: '700', party: 'Shop', purpose: 'Lamps', ledgerAccountId: acct('5200') }), 201);
    const t0 = await tb(); const moved = (t1: any, c: string) => net(t1, c) - net(t0, c);
    const both = await Promise.all(['5020', '5100'].map((c) => call('PUT', `/v1/books/entries/${lamps.id}/account`, A, { accountId: acct(c) })));
    expect(both.map((r) => r.statusCode)).toEqual([200, 200]);
    const head = (await ok(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-01&to=2026-11-30`, A))).lines.find((l: any) => l.id === lamps.id).entry.ledger.account.code as string;
    t = await tb(); expect(t.balanced).toBe(true);
    expect(moved(t, '5200')).toBe(-700); expect(moved(t, head)).toBe(700); expect(moved(t, head === '5020' ? '5100' : '5020')).toBe(0);
    // a void and a change of head at once: whichever goes second sees the first; either way the entry comes out of the ledger whole
    const race = await Promise.all([call('POST', `/v1/books/entries/${lamps.id}/void`, A, { reason: 'bought twice' }), call('PUT', `/v1/books/entries/${lamps.id}/account`, A, { accountId: acct('5150') })]);
    expect(race[0].statusCode, race[0].body).toBe(200); expect([200, 409]).toContain(race[1].statusCode);
    t = await tb(); expect(t.balanced).toBe(true);
    for (const c of ['5020', '5100', '5150']) expect(moved(t, c)).toBe(0);
    expect(moved(t, '5200')).toBe(-700); expect(moved(t, '1010')).toBe(700);                        // the entry as it stood before t0, gone with the void

    // switched off: entries go on being kept, and nothing more is posted
    await ok(call('POST', '/v1/finance/pms/disable', OM)); const before = (await posted()).length;
    await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-05', amount: '100', party: 'Shop', purpose: 'Bulbs' }), 201);
    expect((await posted()).length).toBe(before);
    const audit = await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('action', '=', 'books.entry.account').execute();
    expect(audit).toHaveLength(race[1].statusCode === 200 ? 4 : 3);
  });
});
