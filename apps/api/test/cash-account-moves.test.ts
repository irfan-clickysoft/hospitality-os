import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// A branch's handovers and its cash account at the same moment: changing the account, posting the ledger, voiding an old move, and the audit of
// what changed. Thursday 5 November 2026; ledger posting is on from 1 November unless a test switches it off.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>, A: Record<string, string>, AM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `cam-${++n}-${Date.now()}` });
async function branch(code: string, name: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code, name })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 } })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', pid).execute();
  const u = await addUser(T.tenantId, `c${code.toLowerCase()}@cam.test`); await assignRole(T.tenantId, u, 'cashier', 'PROPERTY', pid);
  return { pid, C: as(T.tenantId, u) };
}
async function takings(pid: string, C: Record<string, string>, amount: string) {
  const s = await ok(call('POST', `/v1/properties/${pid}/cashier/sessions`, C, { openingFloat: '0', registerName: 'Front desk' }), 201);
  const q = (await call('POST', `/v1/properties/${pid}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7000000 + ++n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', `/v1/properties/${pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  await ok(call('POST', `/v1/properties/${pid}/reservations/${r.id}/payments`, C, { kind: 'PAYMENT', method: 'CASH', amount }, key()), 201);
  await ok(call('POST', `/v1/properties/${pid}/cashier/sessions/${s.id}/close`, C, { counted: amount }));
}
const hand = (pid: string, amount: string, safeBefore: string, body: Record<string, unknown> = {}) => call('POST', `/v1/properties/${pid}/cash-safe/handovers`, OM, { amount, receivedByName: 'Keeper One', safeBefore, note: 'Part of it', ...body });
const makeAccount = (name: string, pid: string, since = '2026-11-01') => ok(call('POST', '/v1/cash-accounts', AM, { name, keeperName: 'Keeper One', keeperTitle: 'Area manager', branches: [{ id: pid, since }] }), 201);
const cashBook = (id: string) => ok(call('GET', `/v1/books/cash?cashAccountId=${id}&from=2026-11-01&to=2026-11-30`, A));
const glNet = async (code: string, propertyId: string | null) => {
  const rows = await adminDb.selectFrom('voucher_line as l').innerJoin('voucher as v', (j) => j.onRef('v.id', '=', 'l.voucher_id').onRef('v.tenant_id', '=', 'l.tenant_id'))
    .innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'))
    .select(['l.property_id', 'l.debit_minor', 'l.credit_minor', 'a.code']).where('l.tenant_id', '=', T.tenantId).where('v.status', '=', 'POSTED').where('a.code', '=', code).execute();
  return rows.filter((r) => r.property_id === propertyId).reduce((s, r) => s + (Number(r.debit_minor) - Number(r.credit_minor)) / 100, 0);
};
const exceptions = async () => (await adminDb.selectFrom('finance_exception').select(['source_module', 'status', 'reason']).where('tenant_id', '=', T.tenantId).execute());
const onAt = async (id: string) => (await ok(call('GET', '/v1/cash-accounts', A))).items.find((x: any) => x.id === id);
const posting = (on: boolean) => ok(call('POST', `/v1/finance/pms/${on ? 'enable' : 'disable'}`, OM, on ? { from: '2026-11-01' } : undefined));

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'cam'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, 'acc@cam.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); A = as(T.tenantId, acc); AM = as(T.tenantId, acc, { mfa: true });
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
  await ok(call('POST', '/v1/finance/accounts/starter', OM)); await posting(true);
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('a cash account changed while its branch hands cash over', () => {
  it('lets both go through, one after the other, every time', async () => {
    const { pid, C } = await branch('CA1', 'Side by side'); await takings(pid, C, '100');
    const acct = await makeAccount('Side cash', pid); let s = 100; const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      const v = (await onAt(acct.id)).version;
      const [u, h] = await Promise.all([call('PUT', `/v1/cash-accounts/${acct.id}`, AM, { name: `Side cash ${i}`, keeperName: 'Keeper One', keeperTitle: 'Area manager', branches: [{ id: pid, since: '2026-11-01' }], version: v }),
        hand(pid, '1', String(s), { goesTo: acct.id })]);
      if (h.statusCode === 201) s -= 1;
      seen.push(`${u.statusCode}/${h.statusCode}`);
    }
    expect(seen.filter((x) => x !== '200/201')).toEqual([]);
    expect((await cashBook(acct.id)).closing.amount).toBe('20.00');
  });

  it('is in the ledger where the book has it when a posting retry runs at the same moment as the account takes the handover over', async () => {
    const out: Array<{ book: string; ledger: number }> = [];
    for (let i = 0; i < 6; i++) {
      const { pid, C } = await branch(`CR${i}`, `Race ${i}`); await takings(pid, C, '300');
      await posting(false); await ok(hand(pid, '300', '300'), 201); await posting(true);                // recorded while posting was off: posted by the next retry
      const [, made] = await Promise.all([ok(call('POST', '/v1/finance/pms/retry', OM)), new Promise((r) => setTimeout(r, i * 3)).then(() => makeAccount(`Race cash ${i}`, pid))]);
      const code = (await onAt(made.id)).ledger.code as string;
      out.push({ book: (await cashBook(made.id)).closing.amount, ledger: await glNet(code, pid) });
    }
    expect(out.filter((o) => o.book !== '300.00' || o.ledger !== 300)).toEqual([]);
  });
});

describe('a handover an account takes over while ledger posting is off', () => {
  it('waits in the exceptions list, and is moved in the ledger once posting is on and it is tried again', async () => {
    const { pid, C } = await branch('CL1', 'Posting off'); await takings(pid, C, '2000');
    await ok(hand(pid, '2000', '2000'), 201);                                                          // in the ledger as head office's cash
    await posting(false);
    const acct = await makeAccount('Off cash', pid); expect((await cashBook(acct.id)).closing.amount).toBe('2000.00');
    const open = async () => (await exceptions()).filter((e) => e.status === 'OPEN' && e.source_module === 'BOOK_HANDOVER_MOVE');
    expect(await open()).toEqual([expect.objectContaining({ reason: expect.stringContaining('Ledger posting is off') })]);
    await ok(call('POST', '/v1/finance/pms/retry', OM)); expect(await open()).toHaveLength(1);         // still off: it stays
    await posting(true); await ok(call('POST', '/v1/finance/pms/retry', OM));
    expect(await open()).toEqual([]);
    expect(await glNet((await onAt(acct.id)).ledger.code, pid)).toBe(2000);
  });
});

describe('voiding an old move from head office’s cash to a branch’s', () => {
  it('undoes it line by line when it was written with the branch on both sides', async () => {
    const { pid } = await branch('CV1', 'Old move');
    await posting(false);
    const tr = await ok(call('POST', '/v1/books/transfers', A, { from: { book: 'CASH', headOffice: true }, to: { book: 'CASH', branchId: pid }, date: '2026-11-05', amount: '800', purpose: 'Float to branch' }), 201);
    const entry = (await sql<{ id: string; transfer_id: string }>`SELECT id::text, transfer_id::text FROM book_entry WHERE tenant_id = ${T.tenantId} AND property_id = ${pid} AND transfer_id IS NOT NULL`.execute(adminDb)).rows[0]!;
    // the voucher as it was written before cash accounts: head office's cash and the branch's both kept against the branch
    const cash = (await adminDb.selectFrom('gl_account').select('id').where('tenant_id', '=', T.tenantId).where('code', '=', '1010').executeTakeFirstOrThrow()).id;
    const v = await adminDb.insertInto('voucher').values({ tenant_id: T.tenantId, voucher_no: `CTV-OLD-${n}`, voucher_type: 'CTV', voucher_date: '2026-11-05', posting_date: '2026-11-05', narration: 'Old move', total_minor: '80000', source_module: 'BOOK_TRANSFER', source_event_id: entry.transfer_id, created_by: T.ownerUserId } as never).returning('id').executeTakeFirstOrThrow();
    await adminDb.insertInto('voucher_line').values([{ debit_minor: '80000', credit_minor: '0' }, { debit_minor: '0', credit_minor: '80000' }].map((l, i) => ({ tenant_id: T.tenantId, voucher_id: v.id, line_no: i + 1, account_id: cash, property_id: pid, ...l })) as never).execute();
    await adminDb.updateTable('voucher').set({ status: 'POSTED', posted_by: T.ownerUserId, posted_at: new Date().toISOString() } as never).where('id', '=', v.id).execute();
    await posting(true);
    await ok(call('POST', `/v1/books/entries/${entry.id}/void`, A, { reason: 'Enter again' }));
    expect((await exceptions()).filter((e) => e.status === 'OPEN' && e.source_module === 'BOOK_VOID')).toEqual([]);
    const lines = (await sql<{ d: string; c: string; p: string | null }>`SELECT l.debit_minor::text AS d, l.credit_minor::text AS c, l.property_id::text AS p FROM voucher x JOIN voucher_line l ON l.voucher_id = x.id
      WHERE x.tenant_id = ${T.tenantId} AND x.source_module = 'BOOK_VOID' AND x.source_event_id = ${entry.transfer_id} ORDER BY l.line_no`.execute(adminDb)).rows;
    expect(lines).toEqual([{ d: '0', c: '80000', p: pid }, { d: '80000', c: '0', p: pid }]);
    void tr;
  });
});

describe('the audit of a cash account’s branches', () => {
  it('names the branches taken off and the day each had, and the day a branch had before it was changed', async () => {
    const a = await branch('CU1', 'Audit one'); const b = await branch('CU2', 'Audit two');
    const acct = await ok(call('POST', '/v1/cash-accounts', AM, { name: 'Audit cash', keeperName: 'Keeper One', branches: [{ id: a.pid, since: '2026-11-01' }, { id: b.pid, since: '2026-11-02' }] }), 201);
    await ok(call('PUT', `/v1/cash-accounts/${acct.id}`, AM, { name: 'Audit cash', keeperName: 'Keeper One', branches: [{ id: a.pid, since: '2026-11-03' }], version: (await onAt(acct.id)).version }));
    const row = await adminDb.selectFrom('audit_log').select('after').where('tenant_id', '=', T.tenantId).where('action', '=', 'cash_account.update').where('resource_id', '=', acct.id).executeTakeFirstOrThrow();
    expect(row.after).toMatchObject({ takenOff: 1, removed: [{ branch: 'Audit two', since: '2026-11-02' }], branches: [{ branch: 'Audit one', since: '2026-11-03', was: '2026-11-01' }] });
  });
});
