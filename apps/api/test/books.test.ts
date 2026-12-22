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
const key = () => ({ 'idempotency-key': `bk-${++n}-${Date.now()}` });
const upload = (url: string, headers: Record<string, string>, data: Buffer, name: string) => {
  const b = '----hosboundary';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const pdf = () => Buffer.from('%PDF-1.4\n% bill\n%%EOF\n');

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'books'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@books.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc);
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });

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
  const g = await ok(call('POST', '/v1/guests', O, { fullName: guest, phone: `0300${String(5000000 + ++n).slice(-7)}`, nationality: 'PK' }), 201);
  return (await ok(call('POST', `/v1/properties/${pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)) as { id: string; confirmationNo: string };
}
const pay = async (pid: string, resId: string, body: Record<string, unknown>, h = O) => (await ok(call('POST', `/v1/properties/${pid}/reservations/${resId}/payments`, h, { kind: 'PAYMENT', ...body }, key()), 201)).payment as { id: string };
const verify = (pid: string, id: string) => ok(call('POST', `/v1/properties/${pid}/payments/${id}/verify`, A, { approve: true }));
const row = (l: any) => [l.date, l.party, l.branch?.name ?? null, l.in?.amount ?? null, l.out?.amount ?? null, l.balance?.amount ?? null];

let blvd: string, creek: string, meezan: string;

describe('the Bank Book', () => {
  it('lists every receipt into one hotel account with the guest or company and the branch, takes expenses straight into the book with their bills, and keeps a running balance from the opening', async () => {
    blvd = await branch('BKB', 'Boulevard'); creek = await branch('BKC', 'Creek');
    meezan = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Meezan — Sunset BnB', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', ownerType: 'COMPANY' }), 201)).id;

    const ali = await book(blvd, 'Ali Raza'); const sara = await book(creek, 'Sara Khan');
    const p1 = await pay(blvd, ali.id, { method: 'BANK_TRANSFER', amount: '5000', reference: 'FT-1', counterparty: 'Ali (HBL)', paymentAccountId: meezan });
    const p2 = await pay(creek, sara.id, { method: 'BANK_TRANSFER', amount: '3000', reference: 'FT-2', counterparty: 'Sara', paymentAccountId: meezan });
    const Q = `accountId=${meezan}&from=2026-11-01&to=2026-11-30`;
    // waiting transfers are not in the book yet: they are counted apart, so the balance is the money really there
    let bb = await ok(call('GET', `/v1/books/bank?${Q}`, A));
    expect(bb.lines).toEqual([]); expect(bb.pending).toEqual({ count: 2, amount: { amount: '8000.00', currency: 'PKR' } }); expect(bb.account.label).toBe('Meezan Bank ••••5678');
    await verify(blvd, p1.id); await verify(creek, p2.id);
    // a company's transfer, once approved
    const co = await ok(call('POST', '/v1/companies', OM, { name: 'Engro Corp', creditLimit: '100000' }), 201);
    const rc = await ok(call('POST', `/v1/companies/${co.id}/receipts`, O, { method: 'BANK_TRANSFER', amount: '20000', receivedOn: '2026-11-04', reference: 'ENGRO-778', counterparty: 'Engro (HBL)', paymentAccountId: meezan }), 201);
    await ok(call('POST', `/v1/ar/receipts/${rc.id}/verify`, A, { approve: true }));

    // an expense paid from the bank, entered in the book, with its bill
    const ex = await ok(call('POST', '/v1/books/entries', A, { book: 'BANK', accountId: meezan, branchId: blvd, kind: 'EXPENSE', date: '2026-11-05', amount: '4500', party: 'K-Electric', category: 'Utilities', purpose: 'Electricity bill, October', reference: 'KE-99812' }), 201);
    expect(ex.number).toBe('BB-0001');
    const bill = await ok(upload(`/v1/books/entries/${ex.id}/files`, A, pdf(), 'KE bill.pdf'), 201);
    expect((await ok(call('GET', `/v1/books/entries/${ex.id}/files`, A))).items.map((f: any) => f.name)).toEqual(['KE bill.pdf']);

    // no opening yet: the book starts at nothing
    bb = await ok(call('GET', `/v1/books/bank?${Q}`, A));
    expect(bb.opening.amount).toBe('0.00');
    expect(bb.lines.map(row)).toEqual([
      ['2026-11-04', 'Engro Corp', null, '20000.00', null, '20000.00'],
      ['2026-11-05', 'Ali Raza', 'Boulevard', '5000.00', null, '25000.00'],
      ['2026-11-05', 'Sara Khan', 'Creek', '3000.00', null, '28000.00'],
      ['2026-11-05', 'K-Electric', 'Boulevard', null, '4500.00', '23500.00'],
    ]);
    expect(bb.lines[1].doc).toBe(ali.confirmationNo); expect(bb.lines[1].reference).toBe('FT-1');
    expect(bb.lines[3].entry).toMatchObject({ number: 'BB-0001', category: 'Utilities', purpose: 'Electricity bill, October', files: 1 });

    // the opening balance from the bank statement; the closing and net follow
    await code(call('PUT', '/v1/books/openings', A, { book: 'BANK', accountId: meezan, asOf: '2026-11-06', amount: '100000' }), 409, 'ENTRIES_BEFORE_START');
    await ok(call('PUT', '/v1/books/openings', A, { book: 'BANK', accountId: meezan, asOf: '2026-11-01', amount: '100000' }));
    bb = await ok(call('GET', `/v1/books/bank?${Q}`, A));
    expect([bb.opening.amount, bb.totals.in.amount, bb.totals.out.amount, bb.net.amount, bb.closing.amount]).toEqual(['100000.00', '28000.00', '4500.00', '23500.00', '123500.00']);
    // a later period carries the balance forward
    const later = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-05&to=2026-11-05`, A));
    expect([later.opening.amount, later.lines.length, later.closing.amount]).toEqual(['120000.00', 3, '123500.00']);

    // one branch's share of the account: its own lines, and no balance, since the account is shared
    const mine = await ok(call('GET', `/v1/books/bank?${Q}&branchId=${blvd}`, A));
    expect(mine.lines.map((l: any) => l.party)).toEqual(['Ali Raza', 'K-Electric']); expect([mine.partial, mine.opening, mine.closing, mine.net.amount]).toEqual([true, null, null, '500.00']);

    // a refund sent from the account is money out
    await ok(call('POST', `/v1/properties/${blvd}/payments/${p1.id}/refund`, OM, { amount: '1000', method: 'BANK_TRANSFER', counterparty: 'Ali Raza IBAN', reason: 'One night less', paymentAccountId: meezan }, key()), 201);
    // like any transfer it waits for approval first
    const refund = await adminDb.selectFrom('payment').select('id').where('payment_account_id', '=', meezan).where('kind', '=', 'REFUND').where('status', '=', 'PENDING_VERIFICATION').executeTakeFirstOrThrow();
    await verify(blvd, refund.id);
    bb = await ok(call('GET', `/v1/books/bank?${Q}`, A));
    expect(bb.lines.at(-1)).toMatchObject({ party: 'Ali Raza', what: 'REFUND', out: { amount: '1000.00' } }); expect(bb.closing.amount).toBe('122500.00');

    // a wrong entry is voided with a reason: it stays in the book, struck out, and stops counting
    await code(call('POST', `/v1/books/entries/${ex.id}/void`, A, { reason: 'x' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', `/v1/books/entries/${ex.id}/void`, A, { reason: 'Entered on the wrong account' }));
    await code(call('POST', `/v1/books/entries/${ex.id}/void`, A, { reason: 'Entered on the wrong account' }), 409, 'ALREADY_VOIDED');
    bb = await ok(call('GET', `/v1/books/bank?${Q}`, A));
    const gone = bb.lines.find((l: any) => l.entry?.number === 'BB-0001');
    expect([gone.balance, gone.entry.voided.reason]).toEqual([null, 'Entered on the wrong account']); expect(bb.closing.amount).toBe('127000.00');
    // its bill stays with it as evidence
    await code(app.inject({ method: 'DELETE', url: `/v1/books/entries/${ex.id}/files/${bill.id}`, headers: A }), 409, 'ATTACHMENT_LOCKED');

    // other receipts straight into the bank: interest, a refund from a supplier
    await ok(call('POST', '/v1/books/entries', A, { book: 'BANK', accountId: meezan, kind: 'RECEIPT', date: '2026-11-05', amount: '750', party: 'Meezan Bank', purpose: 'Profit on savings, October' }), 201);
    bb = await ok(call('GET', `/v1/books/bank?${Q}`, A)); expect(bb.lines.at(-1)).toMatchObject({ party: 'Meezan Bank', branch: null, in: { amount: '750.00' } });
  });

  it('refuses what would not add up: future dates, dates before the book starts, amounts of nothing, closed or unknown accounts', async () => {
    const e = { book: 'BANK', accountId: meezan, kind: 'EXPENSE', amount: '100', party: 'Someone', purpose: 'Something bought' };
    await code(call('POST', '/v1/books/entries', A, { ...e, date: '2027-01-15' }), 400, 'DATE_IN_FUTURE');
    await code(call('POST', '/v1/books/entries', A, { ...e, date: '2026-10-30' }), 400, 'BEFORE_BOOK_START');
    await code(call('POST', '/v1/books/entries', A, { ...e, date: '2026-11-05', amount: '0' }), 400, 'AMOUNT_INVALID');
    await code(call('POST', '/v1/books/entries', A, { ...e, date: '2026-11-05', accountId: '00000000-0000-4000-8000-000000000000' }), 404, 'NOT_FOUND');
    await code(call('POST', '/v1/books/entries', A, { ...e, date: '2026-11-05', kind: 'TRANSFER' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/books/entries', A, { book: 'CASH', kind: 'EXPENSE', date: '2026-11-05', amount: '100', party: 'Someone', purpose: 'Something bought' }), 400, 'VALIDATION_FAILED');
  });
});

describe('the Cash Book', () => {
  it('shows each branch’s cash from its opening: guest cash received, cash expenses, cash banked and cash sent to head office, with a line per day', async () => {
    const cashier = await addUser(T.tenantId, `cashier${++n}@books.test`); await assignRole(T.tenantId, cashier, 'cashier', 'PROPERTY', blvd); const C = as(T.tenantId, cashier);
    await ok(call('PUT', '/v1/books/openings', A, { book: 'CASH', branchId: blvd, asOf: '2026-11-04', amount: '2000' }));
    // the day before: a cash expense
    await ok(call('POST', '/v1/books/entries', A, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-04', amount: '1500', party: 'Al-Fatah Store', category: 'Kitchen', purpose: 'Tea, milk and sugar' }), 201);
    // today: a guest pays cash at the desk
    const s = await ok(call('POST', `/v1/properties/${blvd}/cashier/sessions`, C, { openingFloat: '0', registerName: 'Front desk' }), 201);
    const hamza = await book(blvd, 'Hamza Tariq');
    await pay(blvd, hamza.id, { method: 'CASH', amount: '20000' }, C);
    // cash taken to the bank: out of the cash book, into the bank book, both at once
    const tr = await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', branchId: blvd }, to: { book: 'BANK', accountId: meezan }, date: '2026-11-05', amount: '10000', purpose: 'Cash deposited at Meezan', reference: 'DS-551' }), 201);
    expect(tr.entries.map((e: any) => e.number)).toEqual(['CB-0002', 'BB-0003']);
    await ok(call('POST', `/v1/properties/${blvd}/cashier/sessions/${s.id}/close`, C, { counted: '20000' }));

    const cb = await ok(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-01&to=2026-11-30`, A));
    expect(cb.startsOn).toBe('2026-11-04');
    expect(cb.lines.map(row)).toEqual([
      ['2026-11-04', 'Al-Fatah Store', 'Boulevard', null, '1500.00', '500.00'],
      ['2026-11-05', 'Hamza Tariq', 'Boulevard', '20000.00', null, '20500.00'],
      ['2026-11-05', 'Meezan Bank ••••5678', 'Boulevard', null, '10000.00', '10500.00'],
    ]);
    expect(cb.lines[2].entry.transferWith).toBe('Meezan Bank ••••5678');
    expect(cb.days.map((d: any) => [d.date, d.opening.amount, d.in.amount, d.out.amount, d.closing.amount])).toEqual([['2026-11-04', '2000.00', '0.00', '1500.00', '500.00'], ['2026-11-05', '500.00', '20000.00', '10000.00', '10500.00']]);
    expect([cb.opening.amount, cb.totals.in.amount, cb.totals.out.amount, cb.closing.amount]).toEqual(['2000.00', '20000.00', '11500.00', '10500.00']);
    // the bank side says where the money came from
    const bb = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-05&to=2026-11-05`, A));
    expect(bb.lines.find((l: any) => l.entry?.number === 'BB-0003')).toMatchObject({ party: 'Cash · Boulevard', branch: { name: 'Boulevard' }, in: { amount: '10000.00' }, entry: { transferWith: 'Cash · Boulevard' } });

    // cash handed to head office leaves the branch's cash book
    await ok(call('POST', `/v1/properties/${blvd}/cash-safe/handovers`, OM, { amount: '5000', receivedByName: 'M Hamza', receivedByTitle: 'CFO', safeBefore: '20000', note: 'The rest stays for change' }), 201);
    const after = await ok(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-05&to=2026-11-05`, A));
    expect(after.lines.find((l: any) => l.source === 'HANDOVER')).toMatchObject({ party: 'M Hamza', out: { amount: '5000.00' }, note: 'The rest stays for change' }); expect([after.opening.amount, after.closing.amount]).toEqual(['500.00', '5500.00']);

    // voiding one half of a move voids both
    await ok(call('POST', `/v1/books/entries/${tr.entries[1].id}/void`, A, { reason: 'Deposit slip was for Creek' }));
    const both = await adminDb.selectFrom('book_entry').select(['seq', 'voided_at']).where('transfer_id', '=', tr.transferId).execute();
    expect(both.every((e) => e.voided_at !== null)).toBe(true);
    // Creek has its own cash book
    const ck = await ok(call('GET', `/v1/books/cash?branchId=${creek}&from=2026-11-01&to=2026-11-30`, A)); expect([ck.lines.length, ck.closing.amount]).toEqual([0, '0.00']);
  });

  it('keeps each branch to its own books: a branch accountant sees and records only for their branch, the desk not at all', async () => {
    const ba = await addUser(T.tenantId, `ba${++n}@books.test`); await assignRole(T.tenantId, ba, 'branch_accountant', 'PROPERTY', creek); const B = as(T.tenantId, ba);
    const desk = await addUser(T.tenantId, `fd${++n}@books.test`); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', creek); const D = as(T.tenantId, desk);
    const set = await ok(call('GET', '/v1/books', B));
    expect(set.branches.map((b: any) => b.name)).toEqual(['Creek']); expect(set.companyWide).toBe(false); expect(set.banks.map((b: any) => b.label)).toContain('Meezan Bank ••••5678');
    await code(call('GET', `/v1/books/cash?branchId=${blvd}&from=2026-11-01&to=2026-11-30`, B), 403, 'BRANCH_NOT_ALLOWED');
    // in a shared account a branch sees only its own lines, and not the balance
    const bb = await ok(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-01&to=2026-11-30`, B));
    expect(bb.partial).toBe(true); expect(bb.closing).toBeNull(); expect(bb.lines.every((l: any) => l.branch?.name === 'Creek')).toBe(true); expect(bb.lines.map((l: any) => l.party)).toEqual(['Sara Khan']);
    await code(call('GET', `/v1/books/bank?accountId=${meezan}&from=2026-11-01&to=2026-11-30&branchId=${blvd}`, B), 403, 'BRANCH_NOT_ALLOWED');
    // an account only Creek uses is Creek's to see whole, balance and all
    const creekOnly = (await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'HBL — Creek', bankName: 'HBL', last4: '4410', ownerType: 'COMPANY', propertyId: creek }), 201)).id;
    await ok(call('PUT', '/v1/books/openings', A, { book: 'BANK', accountId: creekOnly, asOf: '2026-11-01', amount: '9000' }));
    const own = await ok(call('GET', `/v1/books/bank?accountId=${creekOnly}&from=2026-11-01&to=2026-11-30`, B));
    expect([own.partial, own.opening.amount, own.closing.amount]).toEqual([false, '9000.00', '9000.00']);
    await ok(call('POST', '/v1/books/entries', B, { book: 'CASH', branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '800', party: 'Plumber', purpose: 'Fixed the leak in 103' }), 201);
    await code(call('POST', '/v1/books/entries', B, { book: 'CASH', branchId: blvd, kind: 'EXPENSE', date: '2026-11-05', amount: '800', party: 'Plumber', purpose: 'Fixed a leak' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('POST', '/v1/books/entries', B, { book: 'BANK', accountId: meezan, kind: 'EXPENSE', date: '2026-11-05', amount: '800', party: 'Plumber', purpose: 'Fixed a leak' }), 403, 'BRANCH_NOT_ALLOWED');
    await code(call('PUT', '/v1/books/openings', B, { book: 'BANK', accountId: meezan, asOf: '2026-11-01', amount: '1' }), 403, 'COMPANY_WIDE_ONLY');
    await code(call('GET', '/v1/books', D), 403, 'PERMISSION_DENIED');
    await code(call('POST', '/v1/books/entries', D, { book: 'CASH', branchId: creek, kind: 'EXPENSE', date: '2026-11-05', amount: '1', party: 'Me', purpose: 'Something' }), 403, 'PERMISSION_DENIED');
    // every entry is in the audit trail
    expect((await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('action', 'like', 'books.%').execute()).map((a) => a.action)).toEqual(expect.arrayContaining(['books.entry.add', 'books.entry.void', 'books.transfer', 'books.opening.set']));
  });
});
