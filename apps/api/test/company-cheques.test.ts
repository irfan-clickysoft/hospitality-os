import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { expectedBy, sameBank } from '../src/companies/cheques.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>, D: Record<string, string>;
let alHabib: string, meezan: string, pid: string; let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const upload = (url: string, headers: Record<string, string>, filename: string, data: Buffer) => {
  const b = 'XBOUNDX';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/pdf\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const day = (d: string) => testClock.set(zonedToUtcMs(d, '11:00', 'Asia/Karachi'));
const pdf = () => Buffer.from('%PDF-1.4\n% cheque\n%%EOF\n');

// Thursday 5 November 2026
beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'chq'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@chq.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  const desk = await addUser(T.tenantId, 'desk@chq.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'TENANT', null); D = as(T.tenantId, desk);
  day('2026-11-05');
  pid = (await ok(call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: 'CHQ', name: 'Cheque House' }), 201)).id;
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute();
  const account = async (bankName: string, last4: string) => (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `${bankName} account`, bankName, last4, ownerType: 'COMPANY' }), 201)).id as string;
  alHabib = await account('Bank Al Habib', '1122'); meezan = await account('Meezan Bank', '3344');
});
afterAll(async () => { await app.close(); testClock.reset(); });

const company = async () => (await ok(call('POST', '/v1/companies', OM, { name: `Orchid Traders ${++n}`, creditLimit: '500000' }), 201)).id as string;
const record = (cid: string, body: Record<string, unknown> = {}, h = O) => call('POST', `/v1/companies/${cid}/receipts`, h, { method: 'CHEQUE', amount: '50000', receivedOn: '2026-11-05', reference: `CHQ-${++n}`, drawnOn: 'Habib Bank (HBL)', ...body });
const deposit = (id: string, body: Record<string, unknown> = {}, h = O) => call('POST', `/v1/ar/receipts/${id}/deposit`, h, { depositedOn: '2026-11-05', paymentAccountId: alHabib, ...body });
const verify = (id: string, body: Record<string, unknown>, h = A) => call('POST', `/v1/ar/receipts/${id}/verify`, h, body);
const owed = async (cid: string) => (await ok(call('GET', `/v1/companies/${cid}`, O))).owed.amount as string;
const bank = (accountId = alHabib) => ok(call('GET', `/v1/books/bank?accountId=${accountId}&from=2026-11-01&to=2026-11-30`, A));
const list = async (cid: string) => (await ok(call('GET', `/v1/ar/receipts?companyId=${cid}`, A))).items as any[];

describe('the day a cheque should clear', () => {
  it('is three working days on for another bank and the next working day at the same one, with Saturday and Sunday not counted', () => {
    expect(expectedBy('2026-11-03', false)).toBe('2026-11-06');                    // Tuesday → Friday
    expect(expectedBy('2026-11-05', false)).toBe('2026-11-10');                    // Thursday → Tuesday
    expect(expectedBy('2026-11-06', true)).toBe('2026-11-09');                     // Friday → Monday
    expect(expectedBy('2026-11-07', false)).toBe('2026-11-11');                    // paid in on a Saturday
  });
  it('knows a bank by its name or its short name, and never takes Habib Bank for Bank Al Habib', () => {
    expect(sameBank('Habib Bank (HBL)', 'Bank Al Habib')).toBe(false); expect(sameBank('Habib Metro Bank', 'Habib Bank (HBL)')).toBe(false);
    expect(sameBank('Habib Bank (HBL)', 'HBL')).toBe(true); expect(sameBank('Habib Bank (HBL)', 'Habib Bank Limited')).toBe(true); expect(sameBank('meezan bank', 'Meezan Bank Ltd.')).toBe(true);
    expect(sameBank(null, 'Meezan Bank')).toBe(false); expect(sameBank('', '')).toBe(false);
  });
});

describe('a cheque from a company', () => {
  it('drawn on another bank is received, paid in, waits for the bank, and counts from the day it cleared: in the company’s account, the Bank Book and the ledger', async () => {
    const F = (t: string) => `/v1/finance/${t}`; await ok(call('POST', F('accounts/starter'), OM)); await ok(call('POST', F('pms/enable'), OM, { from: '2026-11-01' }));
    const c = await company();
    // received: still in the hotel's hands, in no account
    const r = await ok(record(c, { chequeDate: '2026-11-04' }), 201);
    expect(r).toMatchObject({ status: 'PENDING_VERIFICATION', accountId: null, cheque: { stage: 'IN_HAND', drawnOn: 'Habib Bank (HBL)', chequeDate: '2026-11-04', depositedOn: null, expectedOn: null, late: false } });
    await code(verify(r.id, { approve: true, clearedOn: '2026-11-05' }), 409, 'CHEQUE_NOT_DEPOSITED');
    await code(deposit(r.id, { paymentAccountId: undefined }), 422, 'PAYMENT_ACCOUNT_REQUIRED');
    expect((await bank()).clearing).toBeNull();

    // paid into Bank Al Habib on Thursday: the money should be there on Tuesday
    expect(await ok(call('GET', `/v1/ar/clearing-date?depositedOn=2026-11-05&accountId=${alHabib}&drawnOn=${encodeURIComponent('Habib Bank (HBL)')}`, O))).toEqual({ expectedOn: '2026-11-10', sameBank: false, workingDays: 3 });
    expect(await ok(deposit(r.id))).toMatchObject({ accountId: alHabib, status: 'PENDING_VERIFICATION', cheque: { stage: 'CLEARING', depositedOn: '2026-11-05', expectedOn: '2026-11-10', late: false } });
    let b = await bank(); expect(b.lines).toEqual([]); expect(b.pending).toBeNull(); expect(b.clearing).toEqual({ count: 1, amount: { amount: '50000.00', currency: 'PKR' }, by: '2026-11-10' });
    expect(await owed(c)).toBe('0.00');
    const st = await ok(call('GET', `/v1/companies/${c}/statement?from=2026-11-01&to=2026-11-30`, A));
    expect(st.closing.amount).toBe('0.00'); expect(st.clearing).toEqual([expect.objectContaining({ method: 'CHEQUE', reference: r.reference, drawnOn: 'Habib Bank (HBL)', depositedOn: '2026-11-05', expectedOn: '2026-11-10', amount: { amount: '50000.00', currency: 'PKR' } })]);
    const html = (await call('GET', `/v1/companies/${c}/statement/print?from=2026-11-01&to=2026-11-30`, A)).body; expect(html).toContain('not yet cleared by the bank'); expect(html).toContain('expected by 2026-11-10');

    // late on Wednesday; the wrong day of the deposit can be put right while it waits
    day('2026-11-11'); expect((await list(c))[0].cheque.late).toBe(true);
    expect((await ok(deposit(r.id, { depositedOn: '2026-11-06' }))).cheque).toMatchObject({ depositedOn: '2026-11-06', expectedOn: '2026-11-11', late: false });

    // the money arrived on the 9th: someone else says so, with the day on the bank statement
    await code(verify(r.id, { approve: true, clearedOn: '2026-11-09' }, O), 403, 'SELF_VERIFICATION');
    await code(verify(r.id, { approve: true, accountId: alHabib }), 422, 'CLEARED_ON_REQUIRED');
    await code(verify(r.id, { approve: true, clearedOn: '2026-11-05', accountId: alHabib }), 422, 'CLEARED_BEFORE_DEPOSIT');
    await code(verify(r.id, { approve: true, clearedOn: '2026-11-20', accountId: alHabib }), 400, 'DATE_IN_FUTURE');
    expect(await ok(verify(r.id, { approve: true, clearedOn: '2026-11-09', accountId: alHabib }))).toMatchObject({ status: 'CAPTURED', cheque: { stage: 'CLEARED', clearedOn: '2026-11-09' }, onAccount: { amount: '50000.00' } });
    expect(await owed(c)).toBe('-50000.00');
    b = await bank(); expect(b.clearing).toBeNull(); expect(b.lines.map((l: any) => [l.date, l.in.amount])).toEqual([['2026-11-09', '50000.00']]);
    const after = await ok(call('GET', `/v1/companies/${c}/statement?from=2026-11-01&to=2026-11-30`, A));
    expect(after.clearing).toEqual([]); expect(after.lines.map((l: any) => [l.date, l.kind])).toEqual([['2026-11-09', 'RECEIPT']]);
    const j = await adminDb.selectFrom('gl_entry').select(['posting_date', 'debit_minor', 'credit_minor']).where('tenant_id', '=', T.tenantId).execute();
    expect(j.map((x) => [String(x.posting_date).slice(0, 10), String(BigInt(x.debit_minor) - BigInt(x.credit_minor))]).sort()).toEqual([['2026-11-09', '-5000000'], ['2026-11-09', '5000000']]);
    await code(deposit(r.id), 409, 'NOT_PENDING');
    day('2026-11-05');
  });

  it('paid in the day it is received, or a pay order at the hotel’s own bank, takes the shorter time; the expected day can be set by hand', async () => {
    const c = await company();
    const r = await ok(record(c, { method: 'PAY_ORDER', drawnOn: 'Bank AL Habib', depositedOn: '2026-11-05', paymentAccountId: alHabib }), 201);
    expect(r).toMatchObject({ method: 'PAY_ORDER', accountId: alHabib, cheque: { stage: 'CLEARING', expectedOn: '2026-11-06' } });
    expect((await ok(record(c, { depositedOn: '2026-11-05', paymentAccountId: meezan, expectedOn: '2026-11-12' }), 201)).cheque.expectedOn).toBe('2026-11-12');
    // a transfer is money already: it has none of this
    const t = await ok(record(c, { method: 'BANK_TRANSFER', paymentAccountId: meezan, depositedOn: '2026-11-05', counterparty: 'HBL' }), 201); expect(t.cheque).toBeNull();
    await code(deposit(t.id), 409, 'NOT_A_CHEQUE'); await code(verify(t.id, { approve: false, returned: true, note: 'came back' }), 409, 'NOT_A_CHEQUE');
    expect((await ok(verify(t.id, { approve: true }))).status).toBe('CAPTURED');
    expect((await list(c)).map((x) => [x.method, x.status, x.account])).toEqual([['BANK_TRANSFER', 'CAPTURED', 'Meezan Bank account'], ['CHEQUE', 'PENDING_VERIFICATION', 'Meezan Bank account'], ['PAY_ORDER', 'PENDING_VERIFICATION', 'Bank Al Habib account']]);
  });

  it('refuses dates that cannot be: before the date on the cheque, before it was received, in the future, expected before it was paid in', async () => {
    const c = await company(); const r = await ok(record(c, { chequeDate: '2026-11-20' }), 201);
    await code(deposit(r.id), 422, 'CHEQUE_POST_DATED'); await code(deposit(r.id, { depositedOn: '2026-11-04' }), 422, 'CHEQUE_BEFORE_RECEIVED'); await code(deposit(r.id, { depositedOn: '2026-11-21' }), 400, 'DATE_IN_FUTURE');
    const q = await ok(record(c), 201); await code(deposit(q.id, { expectedOn: '2026-11-04' }), 422, 'CHEQUE_EXPECTED_EARLY');
    await code(record(c, { depositedOn: '2026-11-05', paymentAccountId: undefined }), 422, 'PAYMENT_ACCOUNT_REQUIRED');
    await code(deposit(q.id, {}, D), 403, 'PERMISSION_DENIED');
  });

  it('that the bank sends back unpaid is closed as returned with the reason, never counts, and the same cheque can be recorded again', async () => {
    const c = await company(); const r = await ok(record(c, { reference: '00456781' }), 201);
    await code(verify(r.id, { approve: false, returned: true, note: 'Funds insufficient' }), 409, 'CHEQUE_NOT_DEPOSITED');
    await ok(deposit(r.id)); await code(verify(r.id, { approve: false, returned: true }), 422, 'NOTE_REQUIRED');
    expect(await ok(verify(r.id, { approve: false, returned: true, note: 'Funds insufficient', accountId: alHabib }))).toMatchObject({ status: 'REJECTED', decisionNote: 'Funds insufficient', cheque: { stage: 'RETURNED', depositedOn: '2026-11-05' } });
    expect(await owed(c)).toBe('0.00'); expect((await bank()).lines.some((l: any) => l.reference === '00456781')).toBe(false);
    const again = await ok(record(c, { reference: '00456781' }), 201); expect(again.cheque.stage).toBe('IN_HAND');
    await code(record(c, { reference: '00456781' }), 409, 'DUPLICATE_REFERENCE');
    // never paid in: it can only be rejected as entered by mistake
    expect((await ok(verify(again.id, { approve: false, note: 'Entered twice' }))).cheque.stage).toBe('REJECTED');
  });

  it('is decided by someone who neither recorded it nor paid it in, against the account they looked at', async () => {
    const acc2 = await addUser(T.tenantId, 'acc2@chq.test'); await assignRole(T.tenantId, acc2, 'accountant', 'TENANT', null); const A2 = as(T.tenantId, acc2);
    // the person who chose the account cannot also say the money arrived in it
    const c = await company(); const r = await ok(record(c), 201);
    expect(await ok(deposit(r.id, { paymentAccountId: meezan }, A))).toMatchObject({ depositedBy: expect.any(String), accountId: meezan });
    expect((await list(c))[0].depositedBy).not.toBe(T.ownerUserId);
    const pending = (await ok(call('GET', '/v1/bank-transfers/pending', A))).banks.flatMap((b: any) => b.items).find((i: any) => i.id === r.id);
    expect(pending).toMatchObject({ mine: false, paidInByMe: true });
    await code(verify(r.id, { approve: true, clearedOn: '2026-11-05', accountId: meezan }), 403, 'PAID_IN_BY_YOU');
    await code(verify(r.id, { approve: false, returned: true, note: 'Funds insufficient', accountId: meezan }), 403, 'PAID_IN_BY_YOU');
    expect((await ok(verify(r.id, { approve: true, clearedOn: '2026-11-05', accountId: meezan }, A2))).status).toBe('CAPTURED');
    // with two people: the one who recorded it pays it in again, and the other decides
    const q = await ok(record(c), 201); await ok(deposit(q.id, { paymentAccountId: meezan }, A)); await ok(deposit(q.id, { paymentAccountId: meezan }));
    expect((await ok(verify(q.id, { approve: true, clearedOn: '2026-11-05', accountId: meezan }))).status).toBe('CAPTURED');

    // moved to another account after the checker looked: approving what they saw is refused
    const m = await ok(record(c, { depositedOn: '2026-11-05', paymentAccountId: alHabib }), 201);
    await ok(deposit(m.id, { paymentAccountId: meezan }));
    await code(verify(m.id, { approve: true, clearedOn: '2026-11-05' }), 422, 'ACCOUNT_REQUIRED');
    expect(await code(verify(m.id, { approve: true, clearedOn: '2026-11-05', accountId: alHabib }), 409, 'CHEQUE_CHANGED')).toMatchObject({ accountId: meezan });
    await code(verify(m.id, { approve: false, returned: true, note: 'Funds insufficient', accountId: alHabib }), 409, 'CHEQUE_CHANGED');
    expect((await list(c)).find((x) => x.id === m.id).status).toBe('PENDING_VERIFICATION');
    expect((await ok(verify(m.id, { approve: true, clearedOn: '2026-11-05', accountId: meezan }))).accountId).toBe(meezan);
    // a mistake is no statement about a bank: it needs no account
    const z = await ok(record(c), 201); expect((await ok(verify(z.id, { approve: false, note: 'Entered twice' }))).status).toBe('REJECTED');
  });

  it('keeps its pictures: added by whoever records payments, seen by finance, and fixed once the payment is decided', async () => {
    const c = await company(); const r = await ok(record(c), 201); const url = `/v1/ar/receipts/${r.id}/files`;
    const f = await ok(upload(url, O, 'cheque front.pdf', pdf()), 201); await ok(upload(url, A, 'deposit slip.pdf', pdf()), 201);
    expect((await ok(call('GET', url, A))).items).toHaveLength(2); expect((await list(c))[0].files).toBe(2);
    const got = await call('GET', `${url}/${f.id}`, A); expect(got.statusCode).toBe(200); expect(got.headers['content-type']).toContain('application/pdf');
    await code(call('GET', url, D), 403, 'PERMISSION_DENIED'); await code(upload(url, D, 'x.pdf', pdf()), 403, 'PERMISSION_DENIED');
    // seeing the company is not enough: a sales executive sees the payment and how many papers it has, never the papers
    const se = await addUser(T.tenantId, `sales${r.id.slice(0, 4)}@chq.test`); await assignRole(T.tenantId, se, 'sales_executive', 'TENANT', null); const S = as(T.tenantId, se);
    expect((await ok(call('GET', `/v1/ar/receipts?companyId=${c}`, S))).items[0].files).toBe(2);
    await code(call('GET', url, S), 403, 'PERMISSION_DENIED'); await code(call('GET', `${url}/${f.id}`, S), 403, 'PERMISSION_DENIED');
    const other = await provision(app, 'chqother'); await code(call('GET', url, as(other.tenantId, other.ownerUserId)), 404, 'NOT_FOUND');
    await ok(call('DELETE', `${url}/${f.id}`, O)); expect((await list(c))[0].files).toBe(1);
    await ok(deposit(r.id)); await ok(verify(r.id, { approve: true, clearedOn: '2026-11-05', accountId: alHabib }));
    const kept = (await ok(call('GET', url, A))).items; expect(kept).toHaveLength(1); expect((await call('DELETE', `${url}/${kept[0].id}`, O)).statusCode).toBe(409);
  });

  it('is on the page of transfers to approve: cheques still with the hotel in a list of their own, cheques paid in under the account they went into', async () => {
    const c = await company(); const hand = await ok(record(c, { reference: 'HAND-1' }), 201); const paid = await ok(record(c, { reference: 'PAID-1', depositedOn: '2026-11-05', paymentAccountId: meezan }), 201);
    await ok(upload(`/v1/ar/receipts/${paid.id}/files`, O, 'cheque.pdf', pdf()), 201);
    const { banks } = await ok(call('GET', '/v1/bank-transfers/pending', A));
    const find = (ref: string) => banks.flatMap((b: any) => b.items.map((i: any) => ({ b, i }))).find((x: any) => x.i.reference === ref)!;
    expect(find('HAND-1').b).toMatchObject({ inHand: true, account: null }); expect(find('HAND-1').i.cheque.stage).toBe('IN_HAND');
    expect(find('PAID-1').b).toMatchObject({ inHand: false, account: { bankName: 'Meezan Bank' } }); expect(find('PAID-1').i).toMatchObject({ slipCount: 1, date: '2026-11-05', cheque: { stage: 'CLEARING', drawnOn: 'Habib Bank (HBL)', expectedOn: '2026-11-10' } });
    void hand;
  });
});

describe('the papers and dates of a company’s cheque', () => {
  it('counts a pay order and a cheque with the same number as the same paper, while neither was turned down', async () => {
    const c = await company(); const po = await ok(record(c, { method: 'PAY_ORDER', reference: 'PO-777001' }), 201);
    expect(await code(record(c, { reference: ' po-777001 ' }), 409, 'DUPLICATE_REFERENCE')).toMatchObject({ detail: expect.stringContaining('as a pay order') });
    await ok(record(c, { method: 'BANK_TRANSFER', reference: 'PO-777001', drawnOn: undefined, paymentAccountId: meezan }), 201);              // a transfer's reference is another kind of number
    await ok(record(await company(), { reference: 'PO-777001' }), 201);                                              // another company's paper
    await ok(verify(po.id, { approve: false, note: 'Entered as the wrong kind' }));
    expect((await ok(record(c, { reference: 'PO-777001' }), 201)).method).toBe('CHEQUE');
    await code(record(c, { method: 'PAY_ORDER', reference: 'PO-777001' }), 409, 'DUPLICATE_REFERENCE');
  });

  it('takes no day after the hotel’s own today as the day it cleared, however late in the day it is', async () => {
    const c = await company(); const r = await ok(record(c, { depositedOn: '2026-11-05', paymentAccountId: alHabib }), 201);
    try {
      testClock.set(zonedToUtcMs('2026-11-05', '16:00', 'Asia/Karachi'));
      await code(verify(r.id, { approve: true, clearedOn: '2026-11-06', accountId: alHabib }), 400, 'DATE_IN_FUTURE');
      testClock.set(zonedToUtcMs('2026-11-05', '23:50', 'Asia/Karachi'));
      await code(verify(r.id, { approve: true, clearedOn: '2026-11-06', accountId: alHabib }), 400, 'DATE_IN_FUTURE');
      testClock.set(zonedToUtcMs('2026-11-06', '00:10', 'Asia/Karachi'));
      expect((await ok(verify(r.id, { approve: true, clearedOn: '2026-11-06', accountId: alHabib }))).cheque).toMatchObject({ stage: 'CLEARED', clearedOn: '2026-11-06' });
    } finally { day('2026-11-05'); }
  });

  it('is late from the hotel’s first minute of the day after it should have cleared', async () => {
    const c = await company(); const r = await ok(record(c, { reference: 'LATE-1', depositedOn: '2026-11-05', paymentAccountId: alHabib }), 201);
    expect(r.cheque).toMatchObject({ stage: 'CLEARING', expectedOn: '2026-11-10', late: false });
    const late = async () => [(await list(c)).find((x) => x.id === r.id).cheque.late,
      (await ok(call('GET', '/v1/bank-transfers/pending', A))).banks.flatMap((b: any) => b.items).find((i: any) => i.id === r.id).cheque.late];
    try {
      testClock.set(zonedToUtcMs('2026-11-10', '23:50', 'Asia/Karachi')); expect(await late()).toEqual([false, false]);
      testClock.set(zonedToUtcMs('2026-11-11', '00:30', 'Asia/Karachi')); expect(await late()).toEqual([true, true]);   // still the 10th in UTC
    } finally { day('2026-11-05'); }
  });

  it('keeps no new paper once the payment is decided, and reads no more than the largest paper allowed', async () => {
    const c = await company(); const r = await ok(record(c), 201); const url = `/v1/ar/receipts/${r.id}/files`;
    await code(upload(url, O, 'big.pdf', Buffer.concat([pdf(), Buffer.alloc(11 * 1024 * 1024)])), 413, 'MEDIA_TOO_LARGE');
    await ok(upload(url, O, 'cheque.pdf', pdf()), 201);
    await ok(deposit(r.id)); await ok(verify(r.id, { approve: true, clearedOn: '2026-11-05', accountId: alHabib }));
    await code(upload(url, O, 'later.pdf', pdf()), 409, 'ATTACHMENT_LOCKED');
    const turned = await ok(record(c), 201); await ok(verify(turned.id, { approve: false, note: 'Entered twice' }));
    await code(upload(`/v1/ar/receipts/${turned.id}/files`, O, 'later.pdf', pdf()), 409, 'ATTACHMENT_LOCKED');
    expect((await ok(call('GET', url, A))).items).toHaveLength(1);
  });
});
