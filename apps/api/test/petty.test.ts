import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>, K: Record<string, string>, D: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const upload = (url: string, headers: Record<string, string>, name: string) => {
  const b = '----hosboundary'; const data = Buffer.from('%PDF-1.4\n% bill\n%%EOF\n');
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const inbox = async (pid: string, h: Record<string, string>) => ((await ok(call('GET', `/v1/properties/${pid}/inbox`, h))).items as Array<{ kind: string; id: string; title?: string; count?: number; amount?: { amount: string } }>).filter((i) => i.kind.startsWith('PETTY_'));

let blvd: string, creek: string, meezan: string;

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'petty'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@petty.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
  const branch = async (c: string, name: string) => {
    const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: c, name })).json().id as string;
    await adminDb.updateTable('property').set({ business_date: '2026-11-05', status: 'LIVE' } as never).where('id', '=', pid).execute();
    return pid;
  };
  blvd = await branch('PTB', 'Boulevard'); creek = await branch('PTC', 'Creek');
  const keeper = await addUser(T.tenantId, 'keeper@petty.test'); await assignRole(T.tenantId, keeper, 'branch_accountant', 'PROPERTY', creek); K = as(T.tenantId, keeper);
  const desk = await addUser(T.tenantId, 'desk@petty.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', creek); D = as(T.tenantId, desk);
  meezan = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan — Sunset BnB', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', ownerType: 'COMPANY' }), 201)).id;
});
afterAll(async () => { await app.close(); testClock.reset(); });

const spend = (h: Record<string, string>, amount: string, party: string, extra: Record<string, unknown> = {}) =>
  ok(call('POST', '/v1/petty/entries', h, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount, party, category: 'Repairs', purpose: `Paid ${party}`, ...extra }), 201) as Promise<{ id: string; number: string }>;

describe('petty cash', () => {
  it('issues each branch its fixed sum, takes expenses with bills, sends the summary at 80% for the CEO to approve, then issues the next sum on request', async () => {
    // head office sets the fund up: 100,000 a time, the summary at 80%
    await code(call('PUT', `/v1/petty/funds/${creek}`, K, { issueAmount: '100000', openingDate: '2026-11-01' }), 403, 'COMPANY_WIDE_ONLY');
    await ok(call('PUT', `/v1/petty/funds/${creek}`, A, { issueAmount: '100000', refillPct: 80, keeper: 'Hamza (Creek)', openingDate: '2026-11-01' }));
    let ov = await ok(call('GET', '/v1/petty', A));
    expect(ov.funds.filter((f: any) => [blvd, creek].includes(f.branchId)).map((f: any) => [f.branch, f.setUp])).toEqual([['Boulevard', false], ['Creek', true]]);
    let fund = ov.funds.find((f: any) => f.branchId === creek);
    expect([fund.issueAmount.amount, fund.balance.amount, fund.usedPct, fund.firstIssueDue, fund.keeper]).toEqual(['100000.00', '0.00', 0, true, 'Hamza (Creek)']);

    // nothing in hand yet: an expense is refused
    await code(call('POST', '/v1/petty/entries', K, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '500', party: 'Shop', purpose: 'Bulbs' }), 409, 'PETTY_SHORT');

    // the first issue, by bank transfer from Meezan: it shows in petty cash and as a payment out of the Bank Book
    await code(call('POST', '/v1/petty/issues', D, { branchId: creek, source: 'BANK', accountId: meezan, date: '2026-11-02' }), 403, 'PERMISSION_DENIED');
    const first = await ok(call('POST', '/v1/petty/issues', A, { branchId: creek, source: 'BANK', accountId: meezan, date: '2026-11-02', reference: 'IBFT-77' }), 201);
    expect([first.entry, first.amount.amount]).toEqual(['PC-0001', '100000.00']);
    // a second issue straight away is refused: the next one follows an approved summary
    await code(call('POST', '/v1/petty/issues', A, { branchId: creek, source: 'BRANCH_CASH', date: '2026-11-02' }), 409, 'NEEDS_APPROVED_SUMMARY');
    const bank = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-01&to=2026-11-30`, A));
    const out = bank.lines.find((l: any) => l.source === 'ENTRY');
    expect([out.party, out.out.amount, out.entry.purpose, out.reference]).toEqual(['Petty cash · Creek', '100000.00', 'First petty cash issue', 'IBFT-77']);
    // and it is undone from petty cash, not from the Bank Book
    await code(call('POST', `/v1/books/entries/${out.entry.id}/void`, A, { reason: 'wrong' }), 409, 'PETTY_ISSUE');

    // the branch spends, with bills
    const e1 = await spend(K, '30000', 'Ali Electric');
    expect(e1.number).toBe('PC-0002');
    await ok(upload(`/v1/petty/entries/${e1.id}/files`, K, 'ali-bill.pdf'), 201);
    const e2 = await spend(K, '25000', 'Karachi Plumbers');
    await ok(upload(`/v1/petty/entries/${e2.id}/files`, K, 'plumber.pdf'), 201);
    // money coming back into petty cash (a refund from a shop) counts against what was spent
    await ok(call('POST', '/v1/petty/entries', K, { branchId: creek, kind: 'RECEIPT', date: '2026-11-05', amount: '1000', party: 'Ali Electric', purpose: 'Returned two unused switches' }), 201);
    // the front desk can neither see nor spend petty cash
    await code(call('POST', '/v1/petty/entries', D, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '10', party: 'Shop', purpose: 'Tea' }), 403, 'PERMISSION_DENIED');
    await code(call('GET', '/v1/petty', D), 403, 'PERMISSION_DENIED');

    // 54% spent: too early for the summary
    fund = (await ok(call('GET', '/v1/petty', K))).funds.find((f: any) => f.branchId === creek);
    expect([fund.balance.amount, fund.spentSinceSummary.amount, fund.usedPct, fund.due]).toEqual(['46000.00', '54000.00', 54, false]);
    await code(call('POST', '/v1/petty/claims', K, { branchId: creek }), 409, 'NOT_YET_DUE');

    // a mistake is voided, with a reason
    const wrong = await spend(K, '2000', 'Typo Traders');
    await ok(call('POST', `/v1/petty/entries/${wrong.id}/void`, K, { reason: 'entered twice' }));
    await code(call('POST', `/v1/petty/entries/${wrong.id}/void`, K, { reason: 'again' }), 409, 'ALREADY_VOIDED');
    // more than what is left is refused
    await code(call('POST', '/v1/petty/entries', K, { branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '46000.01', party: 'Shop', purpose: 'Too much' }), 409, 'PETTY_SHORT');

    // to 82%: due, but one expense has no bill
    const e3 = await spend(K, '28000', 'Fuel station', { category: 'Fuel' });
    let due = await inbox(creek, K);
    expect(due.map((i) => [i.kind, i.count])).toEqual([['PETTY_DUE', 82]]);
    expect((await code(call('POST', '/v1/petty/claims', K, { branchId: creek }), 409, 'BILLS_MISSING')).detail).toContain(e3.number);
    // a reason instead of a bill is enough, for a petty expense with no receipt
    const e4 = await spend(K, '500', 'Rickshaw', { category: 'Transport', noBillReason: 'Rickshaw fares have no receipt' });
    await ok(upload(`/v1/petty/entries/${e3.id}/files`, K, 'fuel.jpg'), 201);
    const c1 = await ok(call('POST', '/v1/petty/claims', K, { branchId: creek, note: 'November, first half' }), 201);
    expect(c1.number).toBe('PCS-0001');
    await code(call('POST', '/v1/petty/claims', K, { branchId: creek }), 409, 'SUMMARY_WAITING');

    // the summary as the CEO sees it: every expense, its bills and the totals by category
    let claim = await ok(call('GET', `/v1/petty/claims/${c1.id}`, O));
    expect([claim.status, claim.spent.amount, claim.count, claim.usedPct, claim.balanceWhenSent.amount, claim.from, claim.to, claim.submittedBy]).toEqual(['SUBMITTED', '82500.00', 5, 82.5, '17500.00', '2026-11-05', '2026-11-05', 'keeper@petty.test']);
    expect(claim.entries.map((e: any) => [e.party, e.out?.amount ?? null, e.in?.amount ?? null, e.files.map((f: any) => f.name)])).toEqual([
      ['Ali Electric', '30000.00', null, ['ali-bill.pdf']], ['Karachi Plumbers', '25000.00', null, ['plumber.pdf']], ['Ali Electric', null, '1000.00', []], ['Fuel station', '28000.00', null, ['fuel.jpg']], ['Rickshaw', '500.00', null, []],
    ]);
    expect(claim.entries.find((e: any) => e.party === 'Rickshaw').noBillReason).toBe('Rickshaw fares have no receipt');
    expect(claim.categories).toEqual([{ category: 'Repairs', amount: { amount: '55000.00', currency: 'PKR' } }, { category: 'Fuel', amount: { amount: '28000.00', currency: 'PKR' } }, { category: 'Transport', amount: { amount: '500.00', currency: 'PKR' } }]);
    // the voided mistake stays out of it
    expect(claim.entries.some((e: any) => e.party === 'Typo Traders')).toBe(false);
    // the bills are fixed while the CEO looks at them; entries in it cannot be voided
    const files = (await ok(call('GET', `/v1/petty/entries/${e1.id}/files`, O)));
    expect(files.locked).toBe(true);
    await code(call('DELETE', `/v1/petty/entries/${e1.id}/files/${files.items[0].id}`, K), 409, 'ATTACHMENT_LOCKED');
    await code(call('POST', `/v1/petty/entries/${e1.id}/void`, K, { reason: 'oops' }), 409, 'IN_SUMMARY');
    // and a petty entry's bills are not reached as a Bank or Cash Book entry
    await code(call('GET', `/v1/books/entries/${e1.id}/files`, A), 404, 'NOT_FOUND');

    // the CEO's inbox shows it; the keeper (who sent it) and the accountant cannot approve it
    expect((await inbox(blvd, O)).map((i) => [i.kind, i.title, i.amount?.amount])).toEqual([['PETTY_TO_APPROVE', 'PCS-0001 · Creek', '82500.00']]);
    await code(call('POST', `/v1/petty/claims/${c1.id}/decide`, K, { approve: true }), 403, 'PERMISSION_DENIED');
    await code(call('POST', `/v1/petty/claims/${c1.id}/decide`, A, { approve: true }), 403, 'PERMISSION_DENIED');
    // sent back, with what to correct: the entries are the branch's again
    await code(call('POST', `/v1/petty/claims/${c1.id}/decide`, O, { approve: false }), 400, 'REASON_REQUIRED');
    await ok(call('POST', `/v1/petty/claims/${c1.id}/decide`, O, { approve: false, note: 'Fuel bill is unreadable, upload a clear copy' }));
    expect((await inbox(creek, K)).map((i) => [i.kind, i.title])).toEqual([['PETTY_RETURNED', 'PCS-0001: Fuel bill is unreadable, upload a clear copy']]);
    expect(await inbox(blvd, O)).toEqual([]);
    const fuelFiles = await ok(call('GET', `/v1/petty/entries/${e3.id}/files`, K));
    await ok(call('DELETE', `/v1/petty/entries/${e3.id}/files/${fuelFiles.items[0].id}`, K));
    await ok(upload(`/v1/petty/entries/${e3.id}/files`, K, 'fuel-clear.jpg'), 201);
    const c2 = await ok(call('POST', '/v1/petty/claims', K, { branchId: creek }), 201);
    expect(c2.number).toBe('PCS-0002');
    // the next issue cannot be applied for before approval
    await code(call('POST', `/v1/petty/claims/${c2.id}/apply`, K), 409, 'NOT_APPROVED');
    // approved by the CEO
    await ok(call('POST', `/v1/petty/claims/${c2.id}/decide`, O, { approve: true, note: 'OK' }));
    await code(call('POST', `/v1/petty/claims/${c2.id}/decide`, O, { approve: true }), 409, 'ALREADY_DECIDED');
    claim = await ok(call('GET', `/v1/petty/claims/${c2.id}`, K));
    expect([claim.status, claim.decidedBy, claim.decisionNote, claim.entries.find((e: any) => e.party === 'Fuel station').files.map((f: any) => f.name)]).toEqual(['APPROVED', 'petty owner', 'OK', ['fuel-clear.jpg']]);
    // bills stay locked once approved
    await code(call('DELETE', `/v1/petty/entries/${e1.id}/files/${files.items[0].id}`, K), 409, 'ATTACHMENT_LOCKED');
    expect((await inbox(creek, K)).map((i) => i.kind)).toEqual(['PETTY_APPROVED']);

    // the branch applies for the next 100,000; finance sees it and pays it, this time from the branch's own cash
    const req = await ok(call('POST', `/v1/petty/claims/${c2.id}/apply`, K), 201);
    await code(call('POST', `/v1/petty/claims/${c2.id}/apply`, K), 409, 'ALREADY_APPLIED');
    expect((await inbox(creek, A)).map((i) => [i.kind, i.amount?.amount])).toEqual([['PETTY_TO_ISSUE', '100000.00']]);
    expect(await inbox(creek, K)).toEqual([]);
    await code(call('POST', '/v1/petty/issues', K, { branchId: creek, issueId: req.id, source: 'BRANCH_CASH', date: '2026-11-05' }), 403, 'SELF_ISSUE');
    await ok(call('PUT', '/v1/books/openings', A, { book: 'CASH', branchId: creek, asOf: '2026-11-01', amount: '150000' }));
    const second = await ok(call('POST', '/v1/petty/issues', A, { branchId: creek, issueId: req.id, source: 'BRANCH_CASH', date: '2026-11-05' }), 201);
    expect(second.amount.amount).toBe('100000.00');
    const cash = await ok(call('GET', `/v1/books/cash?branchId=${creek}&from=2026-11-01&to=2026-11-30`, A));
    expect([cash.closing.amount, cash.lines.find((l: any) => l.source === 'ENTRY').party]).toEqual(['50000.00', 'Petty cash · Creek']);
    // the issue is added to what was left: 17,500 + 100,000
    fund = (await ok(call('GET', '/v1/petty', K))).funds.find((f: any) => f.branchId === creek);
    expect([fund.balance.amount, fund.spentSinceSummary.amount, fund.usedPct, fund.due, fund.toApply, fund.requested]).toEqual(['117500.00', '0.00', 0, false, [], []]);

    // the Petty Cash Report: opening, issues, other receipts, payments, closing, every line with its bills and balance, totals by category and the summaries
    const rep = await ok(call('GET', `/v1/petty/funds/${creek}?from=2026-11-01&to=2026-11-30`, A));
    expect([rep.opening.amount, rep.issued.amount, rep.otherReceipts.amount, rep.paid.amount, rep.closing.amount]).toEqual(['0.00', '200000.00', '1000.00', '83500.00', '117500.00']);
    expect(rep.lines.map((l: any) => [l.number, l.party, l.in?.amount ?? null, l.out?.amount ?? null, l.balance?.amount ?? null, l.claim?.number ?? null])).toEqual([
      ['PC-0001', 'Meezan Bank ••••5678', '100000.00', null, '100000.00', null],
      ['PC-0002', 'Ali Electric', null, '30000.00', '70000.00', 'PCS-0002'],
      ['PC-0003', 'Karachi Plumbers', null, '25000.00', '45000.00', 'PCS-0002'],
      ['PC-0004', 'Ali Electric', '1000.00', null, '46000.00', 'PCS-0002'],
      ['PC-0005', 'Typo Traders', null, '2000.00', null, null],
      ['PC-0006', 'Fuel station', null, '28000.00', '18000.00', 'PCS-0002'],
      ['PC-0007', 'Rickshaw', null, '500.00', '17500.00', 'PCS-0002'],
      ['PC-0008', 'Cash · Creek', '100000.00', null, '117500.00', null],
    ]);
    expect(rep.lines[0].issue).toBe(true);
    expect(rep.lines[1].bills.map((b: any) => b.name)).toEqual(['ali-bill.pdf']);
    expect(rep.lines[4].voided.reason).toBe('entered twice');
    expect(rep.claims.map((c: any) => [c.number, c.status, c.nextIssue?.status ?? null])).toEqual([['PCS-0002', 'APPROVED', 'ISSUED'], ['PCS-0001', 'RETURNED', null]]);
    // a later period carries the balance forward
    const dec = await ok(call('GET', `/v1/petty/funds/${creek}?from=2026-12-01&to=2026-12-31`, A));
    expect([dec.opening.amount, dec.closing.amount, dec.lines.length]).toEqual(['117500.00', '117500.00', 0]);

    // an issue recorded wrongly is undone (both sides) and paid again correctly
    const issue2 = (await adminDb.selectFrom('petty_issue').select('id').where('claim_id', '=', c2.id).executeTakeFirstOrThrow()).id;
    await ok(call('POST', `/v1/petty/issues/${issue2}/undo`, A, { reason: 'Paid from the bank, not from cash' }));
    expect((await ok(call('GET', `/v1/books/cash?branchId=${creek}&from=2026-11-01&to=2026-11-30`, A))).closing.amount).toBe('150000.00');
    expect((await inbox(creek, A)).map((i) => i.kind)).toEqual(['PETTY_TO_ISSUE']);
    await ok(call('POST', '/v1/petty/issues', A, { branchId: creek, issueId: req.id, source: 'BANK', accountId: meezan, date: '2026-11-05' }), 201);

    // what was done is in the audit trail
    const acts = (await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('action', 'like', 'petty.%').execute()).map((x) => x.action);
    for (const a of ['petty.fund.set', 'petty.issue', 'petty.entry.add', 'petty.entry.void', 'petty.claim.submit', 'petty.claim.return', 'petty.claim.approve', 'petty.issue.apply', 'petty.issue.undo']) expect(acts).toContain(a);
  });

  it('keeps each branch to its own petty cash', async () => {
    await ok(call('PUT', `/v1/petty/funds/${blvd}`, A, { issueAmount: '100000', openingBalance: '20000', openingDate: '2026-11-01' }));
    // the Creek keeper sees only Creek and cannot spend Boulevard's
    const ov = await ok(call('GET', '/v1/petty', K));
    expect(ov.funds.map((f: any) => f.branch)).toEqual(['Creek']);
    await code(call('POST', '/v1/petty/entries', K, { branchId: blvd, kind: 'EXPENSE', date: '2026-11-05', amount: '100', party: 'Shop', purpose: 'Tea' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('GET', `/v1/petty/funds/${blvd}?from=2026-11-01&to=2026-11-30`, K), 403, 'BRANCH_NOT_ALLOWED');
    // a branch that already had petty cash in hand starts from it
    const b = await ok(call('GET', `/v1/petty/funds/${blvd}?from=2026-11-01&to=2026-11-30`, A));
    expect([b.opening.amount, b.closing.amount, b.fund.firstIssueDue]).toEqual(['20000.00', '20000.00', true]);
    // dates: not in the future, not before the book starts; head office cash needs a company-wide role
    await code(call('POST', '/v1/petty/entries', A, { branchId: blvd, kind: 'EXPENSE', date: '2026-12-25', amount: '100', party: 'Shop', purpose: 'Tea' }), 400, 'DATE_IN_FUTURE');
    await code(call('POST', '/v1/petty/entries', A, { branchId: blvd, kind: 'EXPENSE', date: '2026-10-25', amount: '100', party: 'Shop', purpose: 'Tea' }), 400, 'BEFORE_BOOK_START');
    await code(call('POST', '/v1/petty/issues', K, { branchId: creek, source: 'HEAD_OFFICE_CASH', date: '2026-11-05' }), 403, 'COMPANY_WIDE_ONLY');
    const h = await ok(call('POST', '/v1/petty/issues', A, { branchId: blvd, source: 'HEAD_OFFICE_CASH', date: '2026-11-05', amount: '80000' }), 201);
    expect(h.amount.amount).toBe('80000.00');
    expect((await ok(call('GET', `/v1/petty/funds/${blvd}?from=2026-11-01&to=2026-11-30`, A))).closing.amount).toBe('100000.00');
    // the fund cannot start after entries already made
    await code(call('PUT', `/v1/petty/funds/${blvd}`, A, { issueAmount: '100000', openingDate: '2026-11-10' }), 409, 'ENTRIES_BEFORE_START');
    // a branch with no fund says so
    const x = await ok(call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: 'PTX', name: 'Ramna' }), 201);
    await code(call('POST', '/v1/petty/entries', A, { branchId: x.id, kind: 'EXPENSE', date: '2026-11-05', amount: '100', party: 'Shop', purpose: 'Tea' }), 404, 'NO_PETTY_FUND');
  });
});
