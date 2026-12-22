import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `ho-${++n}-${Date.now()}` });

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
  app = await createTestApp(); T = await provision(app, 'hocash'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@hocash.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('head office cash', () => {
  it('keeps a Cash Book of the cash the branches hand over and what head office does with it, and the ledger moves it from the branch to head office', async () => {
    const blvd = await branch('HOB', 'Boulevard'); const creek = await branch('HOC', 'Creek');
    const keeper = await addUser(T.tenantId, 'keeper@hocash.test'); await assignRole(T.tenantId, keeper, 'branch_accountant', 'PROPERTY', creek); const K = as(T.tenantId, keeper);
    const cashier = await addUser(T.tenantId, 'cashier@hocash.test'); await assignRole(T.tenantId, cashier, 'cashier', 'PROPERTY', blvd); const C = as(T.tenantId, cashier);
    const meezan = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0107777777', ownerType: 'COMPANY' }), 201)).id as string;

    // a day's cash at Boulevard, closed into the safe, and part of it handed to head office before ledger posting was switched on
    const s = await ok(call('POST', `/v1/properties/${blvd}/cashier/sessions`, C, { openingFloat: '0', registerName: 'Front desk' }), 201);
    const guest = await book(blvd, 'Hamza Tariq');
    await ok(call('POST', `/v1/properties/${blvd}/reservations/${guest.id}/payments`, C, { kind: 'PAYMENT', method: 'CASH', amount: '20000' }, key()), 201);
    await ok(call('POST', `/v1/properties/${blvd}/cashier/sessions/${s.id}/close`, C, { counted: '20000' }));
    await ok(call('POST', `/v1/properties/${blvd}/cash-safe/handovers`, OM, { amount: '5000', receivedByName: 'M Hamza', receivedByTitle: 'CFO', safeBefore: '20000', note: 'Keeping change' }), 201);

    await ok(call('POST', '/v1/finance/accounts/starter', OM));
    await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    expect((await ok(call('GET', '/v1/finance/pms', O))).booksWaiting).toBe(1);      // the handover made before posting was switched on
    // once posting is on, a handover is posted at once (an hour later the same day, so the book lists it second)
    testClock.set(zonedToUtcMs('2026-11-05', '11:00', 'Asia/Karachi'));
    await ok(call('POST', `/v1/properties/${blvd}/cash-safe/handovers`, OM, { amount: '3000', receivedByName: 'M Hamza', safeBefore: '15000', note: 'Second run' }), 201);
    expect((await ok(call('GET', '/v1/finance/pms', O))).booksWaiting).toBe(1);
    expect((await ok(call('POST', '/v1/finance/pms/retry', OM))).booksPosted).toBe(1);
    expect((await ok(call('GET', '/v1/finance/pms', O))).booksWaiting).toBe(0);
    const hv = await adminDb.selectFrom('voucher').select(['voucher_type', 'narration']).where('tenant_id', '=', T.tenantId).where('source_module', '=', 'BOOK_HANDOVER').orderBy('voucher_no').execute();
    expect(hv.map((v) => v.voucher_type)).toEqual(['CTV', 'CTV']);
    expect(hv.map((v) => v.narration)).toEqual(expect.arrayContaining(['Cash handed over by Boulevard to M Hamza: Keeping change', 'Cash handed over by Boulevard to M Hamza: Second run']));
    const moved = await cashByBranch('1010', 'BOOK_HANDOVER');
    expect([moved.get(null), moved.get(blvd)]).toEqual([8000, -8000]);              // out of Boulevard's cash, into head office's
    let cash = await cashByBranch('1010');
    expect(cash.get(null)).toBe(8000);

    // head office's Cash Book: the handovers come in, from the branch, with who received them
    const setup = await ok(call('GET', '/v1/books', A));
    expect(setup.headOffice).toMatchObject({ currency: 'PKR', opening: null });
    let hb = await ok(call('GET', HO, A));
    expect(hb).toMatchObject({ book: 'CASH', headOffice: true, startsOn: null, partial: false });
    expect(hb.lines.map((l: any) => [l.source, l.branch?.name, l.in?.amount, l.balance?.amount])).toEqual([['HANDOVER_IN', 'Boulevard', '5000.00', '5000.00'], ['HANDOVER_IN', 'Boulevard', '3000.00', '8000.00']]);
    expect(hb.lines[0]).toMatchObject({ what: 'HANDOVER_IN', doc: 'M Hamza', note: 'Keeping change' });
    await ok(call('PUT', '/v1/books/openings', A, { book: 'CASH', headOffice: true, asOf: '2026-11-01', amount: '1000' }));
    expect((await ok(call('GET', '/v1/books', A))).headOffice.opening).toEqual({ asOf: '2026-11-01', amount: { amount: '1000.00', currency: 'PKR' } });

    // head office spends some, banks some and pays a branch's petty cash from it
    const bankGl = (await ok(call('POST', `/v1/finance/banks/${meezan}/ledger-account`, OM))).code as string;
    const courier = (await ok(call('GET', '/v1/books', A))).ledger.expense.find((a: any) => a.code === '5150').id as string;
    const exp = await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', headOffice: true, kind: 'EXPENSE', date: '2026-11-05', amount: '1200', party: 'TCS', purpose: 'Documents to the bank', ledgerAccountId: courier }), 201);
    expect(exp.number).toMatch(/^CB-/);
    const dep = await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', headOffice: true }, to: { book: 'BANK', accountId: meezan }, date: '2026-11-05', amount: '5000', purpose: 'Handover cash deposited', reference: 'DS-77' }), 201);
    await ok(call('PUT', `/v1/petty/funds/${creek}`, A, { issueAmount: '2000', openingDate: '2026-11-01' }));
    const issue = await ok(call('POST', '/v1/petty/issues', A, { branchId: creek, source: 'HEAD_OFFICE_CASH', date: '2026-11-05' }), 201);

    hb = await ok(call('GET', HO, A));
    expect(hb.lines.slice(2).map((l: any) => [l.source, l.party, l.branch?.name ?? null, l.out?.amount ?? null, l.entry?.transferWith ?? null])).toEqual([
      ['ENTRY', 'TCS', null, '1200.00', null],
      ['ENTRY', 'Meezan Bank ••••7777', null, '5000.00', 'Meezan Bank ••••7777'],
      ['ENTRY', 'Petty cash · Creek', null, '2000.00', 'Petty cash · Creek'],
    ]);
    expect([hb.opening.amount, hb.totals.in.amount, hb.totals.out.amount, hb.closing.amount]).toEqual(['1000.00', '8000.00', '8200.00', '800.00']);
    expect(hb.lines[2].entry.ledger.voucher.number).toMatch(/^CPV-2026-/);
    expect(hb.lines[3].entry.ledger.voucher.number).toMatch(/^CTV-2026-/);
    // the bank side was head office's deposit, not a branch's
    const bb = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-05&to=2026-11-05`, A));
    expect(bb.lines.find((l: any) => l.entry?.number === dep.entries[1].number)).toMatchObject({ party: 'Cash · Head office', branch: null, in: { amount: '5000.00' } });
    // the petty cash side says where it came from
    const pb = await ok(call('GET', `/v1/petty/funds/${creek}?from=2026-11-01&to=2026-11-30`, A));
    expect(pb.lines.find((l: any) => l.issue)).toMatchObject({ party: 'Cash · Head office', in: { amount: '2000.00' } });

    // the ledger moves head office's cash exactly as its Cash Book does (the opening balance is not a posting)
    cash = await cashByBranch('1010');
    expect(cash.get(null)).toBe(800 - 1000);
    expect((await cashByBranch('1040')).get(creek)).toBe(2000);
    expect((await cashByBranch(bankGl)).get(null)).toBe(5000);
    expect((await cashByBranch('5150')).get(null)).toBe(1200);

    // the issue is undone from Petty Cash, not from the Cash Book; undoing it takes it out of both books and the ledger
    await code(call('POST', `/v1/books/entries/${hb.lines[4].entry.id}/void`, A, { reason: 'wrong' }), 409, 'PETTY_ISSUE');
    await ok(call('POST', `/v1/petty/issues/${issue.id}/undo`, A, { reason: 'Paid from the bank instead' }));
    hb = await ok(call('GET', HO, A));
    expect(hb.lines[4].entry.voided.reason).toBe('Paid from the bank instead'); expect(hb.closing.amount).toBe('2800.00');
    expect((await cashByBranch('1010')).get(null)).toBe(1800);

    // a petty cash issue from head office cash recorded before head office kept a Cash Book (only its petty cash side) still shows as cash out
    const old = await adminDb.selectFrom('book_entry').select((e) => e.fn.max('seq').as('m')).where('tenant_id', '=', T.tenantId).where('book', '=', 'PETTY').executeTakeFirstOrThrow();
    await adminDb.insertInto('book_entry').values({ tenant_id: T.tenantId, seq: Number(old.m ?? 0) + 1, book: 'PETTY', payment_account_id: null, property_id: creek, direction: 'IN', kind: 'TRANSFER', entry_date: '2026-11-04', amount_minor: '50000', currency: 'PKR',
      party: 'Head office (cash)', purpose: 'First petty cash issue', transfer_id: '00000000-0000-4000-8000-0000000000aa', created_by: T.ownerUserId } as never).execute();
    hb = await ok(call('GET', HO, A));
    expect(hb.lines.find((l: any) => l.source === 'PETTY_ISSUE')).toMatchObject({ what: 'PETTY_ISSUE', party: 'Creek', branch: { name: 'Creek' }, out: { amount: '500.00' }, entry: null });
    expect(hb.closing.amount).toBe('2300.00');

    // wrong requests
    await code(call('GET', `/v1/books/cash?headOffice=true&branchId=${blvd}&from=2026-11-01&to=2026-11-30`, A), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', headOffice: true }, to: { book: 'CASH', headOffice: true }, date: '2026-11-05', amount: '10', purpose: 'Test' }), 400, 'SAME_BOOK');
    await code(call('POST', '/v1/books/entries', A, { book: 'BANK', accountId: meezan, headOffice: true, kind: 'EXPENSE', date: '2026-11-05', amount: '10', party: 'Shop', purpose: 'Test' }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', '/v1/books/openings', A, { book: 'CASH', headOffice: true, asOf: '2026-11-06', amount: '0' }), 409, 'ENTRIES_BEFORE_START');

    // a branch role keeps its own branch's books and never sees head office's
    expect((await ok(call('GET', '/v1/books', K))).headOffice).toBeNull();
    await code(call('GET', HO, K), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('POST', '/v1/books/entries', K, { book: 'CASH', headOffice: true, kind: 'EXPENSE', date: '2026-11-05', amount: '10', party: 'Shop', purpose: 'Test' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('POST', '/v1/books/transfers', K, { from: { book: 'CASH', branchId: creek }, to: { book: 'CASH', headOffice: true }, date: '2026-11-05', amount: '10', purpose: 'Test' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('PUT', '/v1/books/openings', K, { book: 'CASH', headOffice: true, asOf: '2026-11-01', amount: '0' }), 403, 'BRANCH_NOT_ALLOWED');

    // the trial balance still balances
    expect((await ok(call('GET', '/v1/finance/reports/trial-balance?from=2026-11-01&to=2026-12-31', O))).balanced).toBe(true);
  });
});
