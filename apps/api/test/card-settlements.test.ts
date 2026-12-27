import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// Card machine, gateway and wallet money reaches the bank days later, less a fee: settling it clears the card account, puts what arrived in the bank and the rest in bank charges.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `cs-${++n}-${Date.now()}` });
const F = (t: string) => `/v1/finance/${t}`;
const CS = (t = '') => `/v1/card-settlements${t}`;
const tb = async (branchId?: string) => ok(call('GET', F(`reports/trial-balance?from=2026-11-01&to=2026-12-31${branchId ? `&branchId=${branchId}` : ''}`), O));
/** An account's net balance in the trial balance, debit positive. */
const net = (t: any, c: string) => { const r = t.rows.find((x: any) => x.code === c); return r ? Number(r.closingDr) - Number(r.closingCr) : 0; };
const csvOf = (rows: string[][]) => ['Date,Description,Reference,Debit,Credit,Balance', ...rows.map((r) => r.join(','))].join('\n');

/** A guest booked from the 5th who paid at the desk into the given account. */
async function paid(h: Hotel, accountId: string, amount: string, method: 'CARD_SLIP' | 'WALLET' = 'CARD_SLIP') {
  const b = await h.book();
  const body = method === 'CARD_SLIP' ? { method, amount, cardLast4: '4242', approvalCode: 'A1B2C3', reference: `RRN${++n}` } : { method, amount, reference: `JC${++n}` };
  const p = await ok(call('POST', h.u(`reservations/${b.id}/payments`), O, { ...body, paymentAccountId: accountId }, key()), 201);
  return { booking: b, paymentId: p.payment.id as string };
}

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'cardset'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@cardset.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-07', '10:00', 'Asia/Karachi'));
  await ok(call('POST', F('accounts/starter'), OM));
  await ok(call('POST', F('pms/enable'), OM, { from: '2026-11-01' }));
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('card settlements', () => {
  it('a card machine deposit for two branches: the fee is checked against the agreed rate, the ledger clears card payments into the bank and bank charges, the statement matches it, and undoing it puts everything back', async () => {
    const h1 = await hotel(app, T); const h2 = await hotel(app, T);
    await h1.businessDate('2026-11-05'); await h2.businessDate('2026-11-05');
    const meezan = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0109999999' }), 201)).id as string;
    const bankGl = (await ok(call('POST', F(`banks/${meezan}/ledger-account`), OM))).code as string;
    const pos = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'CARD_CLEARING', name: 'HBL card machine', bankName: 'HBL' }), 201)).id as string;

    // only a card, gateway or wallet account is settled; its rates are set by finance setup
    await code(call('GET', CS(`/open?accountId=${meezan}`), A), 400, 'NOT_SETTLED_ACCOUNT');
    expect(await ok(call('GET', CS(`/fees/${pos}`), A))).toMatchObject({ card: null, wallet: null });
    await code(call('PUT', CS(`/fees/${pos}`), A, { card: { pct: '1.93' }, wallet: null }), 403, 'MFA_REQUIRED');            // a setup change: a fresh second factor
    await code(call('PUT', CS(`/fees/${pos}`), OM, { card: { pct: '193' }, wallet: null }), 400, 'VALIDATION_FAILED');
    expect(await ok(call('PUT', CS(`/fees/${pos}`), OM, { card: { pct: '1.93' }, wallet: null }))).toMatchObject({ card: { pct: '1.93', fixed: { amount: '0.00' } }, wallet: null });

    const a = await paid(h1, pos, '20000'); const b = await paid(h1, pos, '15000'); const c = await paid(h2, pos, '10000');
    let t = await tb(); expect(t.balanced).toBe(true); expect(net(t, '2130')).toBe(45000);          // card payments wait in "until the bank settles"

    const open = await ok(call('GET', CS(`/open?accountId=${pos}`), A));
    expect(open.lines.map((l: any) => [l.amount.amount, l.expectedFee.amount, l.way])).toEqual([['20000.00', '386.00', 'CARD'], ['15000.00', '289.50', 'CARD'], ['10000.00', '193.00', 'CARD']]);
    const ov = await ok(call('GET', CS(), A));
    expect(ov.accounts.find((x: any) => x.id === pos)).toMatchObject({ open: { count: 3, amount: { amount: '45000.00' }, oldest: '2026-11-05', oldestDays: 0 }, rates: { card: { pct: '1.93' } } });
    expect(ov.banks.map((x: any) => x.id)).toContain(meezan);
    const lines = open.lines.map((l: any) => ({ source: l.source, id: l.id }));

    // what arrived cannot be more than was taken, cannot arrive before the payments, and must arrive in a bank account
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '45001', lines }), 409, 'MORE_THAN_TAKEN');
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-04', received: '44100', lines }), 400, 'DATE_BEFORE_PAYMENTS');
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-09', received: '44100', lines }), 400, 'DATE_IN_FUTURE');
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: pos, date: '2026-11-07', received: '44100', lines }), 400, 'NOT_A_BANK');

    // a branch accountant settles only their own branch's payments
    const keeper = await addUser(T.tenantId, 'keeper@cardset.test'); await assignRole(T.tenantId, keeper, 'branch_accountant', 'PROPERTY', h2.pid); const K = as(T.tenantId, keeper);
    expect((await ok(call('GET', CS(`/open?accountId=${pos}`), K))).lines.map((l: any) => l.id)).toEqual([c.paymentId]);
    await code(call('POST', CS(), K, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '44100', lines }), 403, 'BRANCH_NOT_ALLOWED');

    // the deposit: 45,000 taken, 44,100 arrived, 900 kept against 868.50 expected
    const s = await ok(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '44100', lines, reference: 'HBL-STL-1107' }), 201);
    expect(s).toMatchObject({ number: 'CS-0001', payments: 3, gross: { amount: '45000.00' }, received: { amount: '44100.00' }, fee: { amount: '900.00' }, expectedFee: { amount: '868.50' }, difference: { amount: '31.50' } });
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '100', lines: [lines[0]] }), 409, 'ALREADY_SETTLED');
    expect((await ok(call('GET', CS(`/open?accountId=${pos}`), A))).lines).toHaveLength(0);

    t = await tb(); expect(t.balanced).toBe(true);
    expect(net(t, '2130')).toBe(0); expect(net(t, bankGl)).toBe(44100); expect(net(t, '5130')).toBe(900);
    // each branch carries its own payments and its share of the fee (by its share of the money)
    const t1 = await tb(h1.pid), t2 = await tb(h2.pid);
    expect([net(t1, bankGl), net(t1, '5130'), net(t1, '2130')]).toEqual([34300, 700, 0]);
    expect([net(t2, bankGl), net(t2, '5130'), net(t2, '2130')]).toEqual([9800, 200, 0]);
    const hist = (await ok(call('GET', CS('/history'), A))).items;
    expect(hist[0]).toMatchObject({ number: 'CS-0001', feePct: '2.00', from: { id: pos }, undone: null, ledger: { waiting: false } }); expect(hist[0].ledger.voucher.number).toMatch(/^BRV-/);
    const det = await ok(call('GET', CS(`/${s.id}`), A));
    expect(det.branches.map((x: any) => [x.id, x.received.amount, x.fee.amount]).sort()).toEqual([[h1.pid, '34300.00', '700.00'], [h2.pid, '9800.00', '200.00']].sort());
    expect(det.lines).toHaveLength(3);

    // both Bank Books show it: the card account is cleared, the bank received a line per branch
    const bkCard = await ok(call('GET', `/v1/books/bank?accountId=${pos}&from=2026-11-01&to=2026-11-30`, A));
    expect(bkCard.closing.amount).toBe('0.00');
    const out = bkCard.lines.filter((l: any) => l.source === 'SETTLEMENT');
    expect(out.map((l: any) => [l.what, l.out.amount, l.settlement.number, l.party]).sort()).toEqual([['SETTLED_OUT', '10000.00', 'CS-0001', 'Meezan — Sunset'], ['SETTLED_OUT', '35000.00', 'CS-0001', 'Meezan — Sunset']]);
    const bkBank = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-01&to=2026-11-30`, A));
    expect(bkBank.closing.amount).toBe('44100.00');
    expect(bkBank.lines.map((l: any) => [l.what, l.in.amount, l.settlement.fee.amount]).sort()).toEqual([['SETTLED_IN', '34300.00', '700.00'], ['SETTLED_IN', '9800.00', '200.00']]);

    // a settled payment is with the bank: it can only be refunded now
    expect(await ok(call('GET', h1.u(`payments/${a.paymentId}/void-check`), O))).toMatchObject({ can: false, why: 'SETTLED', settledIn: 'CS-0001' });
    await code(call('POST', h1.u(`payments/${a.paymentId}/void`), OM, { reason: 'Entered by mistake' }), 409, 'SETTLED');

    // the statement shows one deposit of 44,100: it matches the two branch lines of the one voucher
    await ok(call('PUT', F(`settings`), OM, { selfApproveLimit: '1000000' }));
    const imp = await ok(call('POST', F('bank/statements'), A, { bankId: meezan, csv: csvOf([['2026-11-08', 'HBL merchant settlement', 'HBL-STL-1107', '', '44100.00', '44100.00']]) }), 201);
    expect(imp).toMatchObject({ added: 1, autoMatched: 1 });

    // undoing it: refused while the statement is matched to it, then the payments wait again and the ledger is back where it was
    await code(call('POST', CS(`/${s.id}/undo`), A, { reason: 'Wrong bank account' }), 409, 'MATCHED_TO_STATEMENT');
    const sl = (await ok(call('GET', F(`bank/lines?bankId=${meezan}`), A))).items[0];
    await ok(call('POST', F(`bank/lines/${sl.id}/unmatch`), A, { reason: 'Settlement to be undone' }));
    await code(call('POST', CS(`/${s.id}/undo`), A, { reason: 'x' }), 400, 'VALIDATION_FAILED');
    expect(await ok(call('POST', CS(`/${s.id}/undo`), A, { reason: 'Wrong bank account' }))).toMatchObject({ number: 'CS-0001', undone: true });
    await code(call('POST', CS(`/${s.id}/undo`), A, { reason: 'Wrong bank account' }), 409, 'ALREADY_UNDONE');
    t = await tb(); expect(t.balanced).toBe(true);
    expect([net(t, '2130'), net(t, bankGl), net(t, '5130')]).toEqual([45000, 0, 0]);
    expect((await ok(call('GET', CS(`/open?accountId=${pos}`), A))).lines).toHaveLength(3);
    expect((await ok(call('GET', h1.u(`payments/${a.paymentId}/void-check`), O))).why).not.toBe('SETTLED');
    const undone = await ok(call('GET', `/v1/books/bank?accountId=${pos}&from=2026-11-01&to=2026-11-30`, A));
    expect(undone.closing.amount).toBe('45000.00');
    expect(undone.lines.filter((l: any) => l.source === 'SETTLEMENT').every((l: any) => l.settlement.undone?.reason === 'Wrong bank account' && l.balance === null)).toBe(true);
    expect((await ok(call('GET', CS('/history'), A))).items[0]).toMatchObject({ number: 'CS-0001', undone: { reason: 'Wrong bank account' } });

    // settled again, in two deposits: the branch keeps its own
    const s2 = await ok(call('POST', CS(), K, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '9807', lines: [{ source: 'PAYMENT', id: c.paymentId }] }), 201);
    expect(s2).toMatchObject({ number: 'CS-0002', fee: { amount: '193.00' }, difference: { amount: '0.00' } });
    await ok(call('POST', CS(), A, { accountId: pos, bankAccountId: meezan, date: '2026-11-07', received: '34325', lines: [{ source: 'PAYMENT', id: a.paymentId }, { source: 'PAYMENT', id: b.paymentId }] }), 201);
    t = await tb(); expect([net(t, '2130'), net(t, bankGl), net(t, '5130')]).toEqual([0, 44132, 868]);
    expect((await ok(call('GET', CS('/history'), K))).items.map((x: any) => x.number)).toEqual(['CS-0002']);       // a branch sees only settlements of its own branch
  });

  it('a gateway takes cards and wallets at different rates; a deposit into a bank with no ledger account waits in the exceptions list and posts once the account is set up', async () => {
    const h = await hotel(app, T); await h.businessDate('2026-11-05');
    const gw = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'GATEWAY', name: 'PayFast', bankName: 'PayFast' }), 201)).id as string;
    const bank = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Bank Alfalah', bankName: 'Bank Alfalah', accountNumber: '5501-0000222' }), 201)).id as string;
    const card = await paid(h, gw, '10000'); const wallet = await paid(h, gw, '10000', 'WALLET');

    // no rate set for wallets: no expected fee for the deposit as a whole
    await ok(call('PUT', CS(`/fees/${gw}`), OM, { card: { pct: '2.5' }, wallet: null }));
    let open = await ok(call('GET', CS(`/open?accountId=${gw}`), A));
    expect(open.lines.map((l: any) => [l.way, l.expectedFee?.amount ?? null])).toEqual([['CARD', '250.00'], ['WALLET', null]]);
    await ok(call('PUT', CS(`/fees/${gw}`), OM, { card: { pct: '2.5' }, wallet: { pct: '1', fixed: '5' } }));
    open = await ok(call('GET', CS(`/open?accountId=${gw}`), A));
    expect(open.lines.map((l: any) => l.expectedFee.amount)).toEqual(['250.00', '105.00']);
    expect(open.lines.map((l: any) => l.id)).toEqual([card.paymentId, wallet.paymentId]);

    const s = await ok(call('POST', CS(), A, { accountId: gw, bankAccountId: bank, date: '2026-11-07', received: '19645', lines: open.lines.map((l: any) => ({ source: l.source, id: l.id })), note: 'PayFast payout 8812' }), 201);
    expect(s).toMatchObject({ fee: { amount: '355.00' }, expectedFee: { amount: '355.00' }, difference: { amount: '0.00' } });
    const ex = (await ok(call('GET', F('pms/exceptions'), O))).items.filter((x: any) => x.module === 'CARD_SETTLEMENT');
    expect(ex).toHaveLength(1); expect(ex[0]).toMatchObject({ eventId: s.id }); expect(ex[0].reason).toContain('Bank Alfalah');
    expect((await ok(call('GET', CS('/history'), A))).items.find((x: any) => x.id === s.id).ledger).toMatchObject({ voucher: null, waiting: true });
    expect((await ok(call('GET', F('pms'), O))).settlementsWaiting).toBe(1);

    const gl = (await ok(call('POST', F(`banks/${bank}/ledger-account`), OM))).code as string;
    expect(await ok(call('POST', F('pms/retry'), OM))).toMatchObject({ fixed: 1 });
    expect((await ok(call('GET', F('pms'), O))).settlementsWaiting).toBe(0);
    const t = await tb(h.pid); expect(t.balanced).toBe(true);
    expect([net(t, '2130'), net(t, gl), net(t, '5130')]).toEqual([0, 19645, 355]);
    const map = (await ok(call('GET', F('pms'), O))).mappings.find((m: any) => m.key === 'CARD_FEE'); expect(map).toMatchObject({ account: '5130' });
    expect((await adminDb.selectFrom('card_settlement_item').select('method').where('settlement_id', '=', s.id).orderBy('method').execute()).map((x) => x.method)).toEqual(['CARD_SLIP', 'WALLET']);
  });
});

describe('what Card settlements keeps', () => {
  /** A Meezan bank with its ledger account and an HBL card machine, and one hotel whose business day is the 5th. */
  async function setUp() {
    const h = await hotel(app, T); await h.businessDate('2026-11-05');
    const bank = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `Meezan ${++n}`, bankName: 'Meezan Bank', accountNumber: `0101-01${String(n).padStart(8, '0')}` }), 201)).id as string;
    const bankGl = (await ok(call('POST', F(`banks/${bank}/ledger-account`), OM))).code as string;
    const pos = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'CARD_CLEARING', name: `HBL machine ${n}`, bankName: 'HBL' }), 201)).id as string;
    return { h, bank, bankGl, pos };
  }
  const voucherOf = (module: string, id: string) => adminDb.selectFrom('voucher').select(['id', 'status']).where('source_module', '=', module).where('source_event_id', '=', id).executeTakeFirstOrThrow();

  it('a settlement and its undo are taken back only in Card settlements: reversing either voucher by hand is refused, so the money is never moved back twice', async () => {
    const { h, bank, bankGl, pos } = await setUp();
    const { paymentId } = await paid(h, pos, '45000');
    const s = await ok(call('POST', CS(), A, { accountId: pos, bankAccountId: bank, date: '2026-11-07', received: '44100', lines: [{ source: 'PAYMENT', id: paymentId }] }), 201);
    const sv = await voucherOf('CARD_SETTLEMENT', s.id); expect(sv.status).toBe('POSTED');
    let t = await tb(h.pid); expect([net(t, '2130'), net(t, bankGl), net(t, '5130')]).toEqual([0, 44100, 900]);
    await code(call('POST', F(`vouchers/${sv.id}/reverse`), OM, { date: '2026-11-07', reason: 'Wrong deposit' }), 409, 'FROM_SETTLEMENT');
    // undone where it was made: back once, and offered again
    await ok(call('POST', CS(`/${s.id}/undo`), A, { reason: 'Wrong deposit' }));
    t = await tb(h.pid); expect([net(t, '2130'), net(t, bankGl), net(t, '5130')]).toEqual([45000, 0, 0]); expect(t.balanced).toBe(true);
    const uv = await voucherOf('CARD_SETTLEMENT_UNDO', s.id);
    await code(call('POST', F(`vouchers/${uv.id}/reverse`), OM, { date: '2026-11-07', reason: 'Undone by mistake' }), 409, 'FROM_SETTLEMENT');
    expect((await ok(call('GET', CS(`/open?accountId=${pos}`), A))).lines.map((l: any) => l.id)).toEqual([paymentId]);
    // a reversal drafted before this rule is not approved either
    const jv = await ok(call('POST', F('vouchers'), A, { type: 'JV', date: '2026-11-07', narration: 'Drafted earlier', lines: [{ account: '5100', branchId: h.pid, debit: '10' }, { account: '1010', branchId: h.pid, credit: '10' }] }), 201);   // what it holds does not matter here
    await ok(call('POST', F(`vouchers/${jv.id}/submit`), A));
    await adminDb.updateTable('voucher').set({ reverses_voucher_id: sv.id } as never).where('id', '=', jv.id).execute();
    await code(call('POST', F(`vouchers/${jv.id}/approve`), OM), 409, 'FROM_SETTLEMENT');
    t = await tb(h.pid); expect([net(t, '2130'), net(t, bankGl), net(t, '5130')]).toEqual([45000, 0, 0]);
  });
  it('an account that took card money before Card settlements existed starts on the day they came: older payments, cleared by hand then, are neither offered nor settled again; a Bank Book opening still decides', async () => {
    const { h, bank, pos } = await setUp();
    const old = await paid(h, pos, '5000');                                                            // taken on the 5th
    const later = await h.book(); await h.businessDate('2026-11-06');                                   // paid on the 6th
    const now = { paymentId: (await ok(call('POST', h.u(`reservations/${later.id}/payments`), O, { method: 'CARD_SLIP', amount: '3000', cardLast4: '4242', approvalCode: 'A1B2C3', reference: `RRN${++n}`, paymentAccountId: pos }, key()), 201)).payment.id as string };
    expect((await ok(call('GET', CS(`/open?accountId=${pos}`), A))).start).toBeNull();                 // an account made since: no start of its own
    await adminDb.updateTable('payment_account').set({ settle_from: '2026-11-06' } as never).where('id', '=', pos).execute();   // as 0137 sets it for an account that existed before
    let open = await ok(call('GET', CS(`/open?accountId=${pos}`), A));
    expect(open.start).toEqual({ from: '2026-11-06', why: 'BEFORE_SETTLEMENTS' });
    expect(open.lines.map((l: any) => l.id)).toEqual([now.paymentId]);
    expect((await ok(call('GET', CS(), A))).accounts.find((a: any) => a.id === pos).open).toMatchObject({ count: 1, amount: { amount: '3000.00' } });
    await code(call('POST', CS(), A, { accountId: pos, bankAccountId: bank, date: '2026-11-07', received: '4900', lines: [{ source: 'PAYMENT', id: old.paymentId }] }), 409, 'LINE_NOT_OPEN');
    // the hotel had not cleared it after all: a Bank Book opening on an earlier day brings it back
    await ok(call('PUT', '/v1/books/openings', A, { book: 'BANK', accountId: pos, asOf: '2026-11-01', amount: '0' }));
    open = await ok(call('GET', CS(`/open?accountId=${pos}`), A));
    expect(open.start).toEqual({ from: '2026-11-01', why: 'OPENING' });
    expect(open.lines.map((l: any) => l.id)).toEqual([old.paymentId, now.paymentId]);
    await ok(call('POST', CS(), A, { accountId: pos, bankAccountId: bank, date: '2026-11-07', received: '4900', lines: [{ source: 'PAYMENT', id: old.paymentId }] }), 201);
  });
  it('a desk void and a settlement of the same payment at the same moment: one of them wins, never both', async () => {
    const { bank, bankGl, pos } = await setUp(); const h = await hotel(app, T, { std: 20 }); await h.businessDate('2026-11-05');
    const t0 = await tb(h.pid); const won: string[] = [];
    for (let i = 0; i < 10; i++) {
      const b = await h.book({ arrival: '2026-11-05', departure: '2026-11-06' });
      const p = (await ok(call('POST', h.u(`reservations/${b.id}/payments`), O, { method: 'CARD_SLIP', amount: '1000', cardLast4: '4242', approvalCode: 'A1B2C3', reference: `RRN${++n}`, paymentAccountId: pos }, key()), 201)).payment.id as string;
      const voidIt = async (wait: number) => { await new Promise((r) => setTimeout(r, wait)); return call('POST', h.u(`payments/${p}/void`), OM, { reason: 'Entered by mistake' }); };
      const settleIt = async (wait: number) => { await new Promise((r) => setTimeout(r, wait)); return call('POST', CS(), A, { accountId: pos, bankAccountId: bank, date: '2026-11-07', received: '980', lines: [{ source: 'PAYMENT', id: p }] }); };
      const [v, st] = await Promise.all(i % 2 ? [voidIt(3), settleIt(0)] : [voidIt(0), settleIt(0)]);     // every other time the settlement starts a little ahead
      expect([v.statusCode, st.statusCode].filter((x) => x < 300), `${v.body} ${st.body}`).toHaveLength(1);
      if (v.statusCode < 300) { won.push('void'); expect(st.json().code).toBe('LINE_NOT_OPEN'); } else { won.push('settle'); expect(v.json().code).toBe('SETTLED'); }
      const voided = (await adminDb.selectFrom('payment').select('status').where('id', '=', p).executeTakeFirstOrThrow()).status === 'VOIDED';
      const live = await adminDb.selectFrom('card_settlement_item').select('settlement_id').where('source_id', '=', p).where('live', '=', true).executeTakeFirst();
      expect(voided && !!live).toBe(false);
    }
    // whoever won, the card account holds nothing it should not: what was voided left it, what was settled went to the bank
    const s = won.filter((x) => x === 'settle').length; const t = await tb(h.pid);
    expect([net(t, '2130') - net(t0, '2130'), net(t, bankGl) - net(t0, bankGl)]).toEqual([0, 980 * s]); expect(t.balanced).toBe(true);
    const book = await ok(call('GET', `/v1/books/bank?accountId=${pos}&from=2026-11-01&to=2026-11-30`, A)); expect(book.closing.amount).toBe('0.00');
  });
});
