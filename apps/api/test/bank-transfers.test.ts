import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `bt-${++n}-${Date.now()}` });

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'btv'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  testClock.set(zonedToUtcMs('2026-11-05', '10:00', 'Asia/Karachi'));
});
afterAll(async () => { await app.close(); testClock.reset(); });

async function branch(code: string) {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code, name: `Sunset ${code}` })).json().id as string;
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
  const g = await ok(call('POST', '/v1/guests', O, { fullName: guest, phone: `0300${String(7000000 + ++n).slice(-7)}`, nationality: 'PK' }), 201);
  return (await ok(call('POST', `/v1/properties/${pid}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)) as { id: string; confirmationNo: string };
}
const transfer = async (pid: string, resId: string, accountId: string, amount: string, o: Record<string, unknown> = {}) =>
  (await ok(call('POST', `/v1/properties/${pid}/reservations/${resId}/payments`, O, { method: 'BANK_TRANSFER', kind: 'PAYMENT', amount, reference: `TRF-${++n}`, counterparty: 'Sender', paymentAccountId: accountId, ...o }, key()), 201)).payment as { id: string };

describe('bank transfers waiting for approval, bank by bank', () => {
  it('lists every branch’s transfers under the hotel account they went into, with its bank and last four digits, the totals still to approve, and drops each one as it is decided', async () => {
    const creek = await branch('BTC'); const blvd = await branch('BTB');
    // the hotel's accounts, as Finance → Banks sets them up: one bank for both branches, one personal account at Boulevard only
    const faysal = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Faysal Bank — Sunset', bankName: 'Faysal Bank', accountTitle: 'Sunset BnB', accountNumber: '3456-7890123-4521', ownerType: 'COMPANY' }), 201);
    const alfalah = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: 'Bank Alfalah — Farooq Saleh', bankName: 'Bank Alfalah', last4: '7788', ownerType: 'PERSONAL', ownerName: 'Farooq Saleh', propertyId: blvd }), 201);
    expect(faysal.last4).toBe('4521');

    const ali = await book(creek, 'Ali Raza'); const sara = await book(blvd, 'Sara Khan');
    const p1 = await transfer(creek, ali.id, faysal.id, '5000', { counterparty: 'Ali Raza (Meezan)', reference: 'FT 2612 180041' });
    const p2 = await transfer(blvd, sara.id, faysal.id, '2500');
    const p3 = await transfer(blvd, sara.id, alfalah.id, '4000', { kind: 'DEPOSIT' });
    // money going out also waits: a refund sent from Faysal, once a payment there is approved
    const acc = await addUser(T.tenantId, `acc${++n}@btv.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); const A = as(T.tenantId, acc);
    const early = await transfer(creek, ali.id, faysal.id, '3000');
    await ok(call('POST', `/v1/properties/${creek}/payments/${early.id}/verify`, A, { approve: true }));
    const refund = (await ok(call('POST', `/v1/properties/${creek}/payments/${early.id}/refund`, OM, { amount: '1000', method: 'BANK_TRANSFER', counterparty: 'Ali Raza IBAN', reason: 'Booked one night less', paymentAccountId: faysal.id }, key()), 201)).payment;
    // a company's cheque/transfer waits there too
    const co = await ok(call('POST', '/v1/companies', OM, { name: 'Engro Corp', creditLimit: '100000' }), 201);
    const rc = await ok(call('POST', `/v1/companies/${co.id}/receipts`, O, { method: 'BANK_TRANSFER', amount: '20000', receivedOn: '2026-11-04', reference: 'ENGRO-778', counterparty: 'Engro (HBL)', paymentAccountId: faysal.id }), 201);

    const all = await ok(call('GET', '/v1/bank-transfers/pending', A));
    expect(all.banks.map((b: any) => [b.account?.bankName, b.account?.last4, b.count])).toEqual([['Bank Alfalah', '7788', 1], ['Faysal Bank', '4521', 4]]);
    const [alf, fay] = all.banks;
    expect(alf.account).toMatchObject({ name: 'Bank Alfalah — Farooq Saleh', ownerType: 'PERSONAL', ownerName: 'Farooq Saleh', flagged: true });
    expect(alf).toMatchObject({ in: { amount: '4000.00' }, out: { amount: '0.00' } });
    expect(alf.items[0]).toMatchObject({ id: p3.id, kind: 'DEPOSIT', branch: { code: 'BTB' }, guest: 'Sara Khan', confirmationNo: sara.confirmationNo, mine: false, enteredBy: expect.any(String) });
    expect(fay).toMatchObject({ account: { accountTitle: 'Sunset BnB', flagged: false }, in: { amount: '27500.00' }, inCount: 3, out: { amount: '1000.00' }, outCount: 1 });
    // the order the statement shows them in: the company's receipt dated the 4th first
    expect(fay.items.map((x: any) => x.id)).toEqual([rc.id, p1.id, p2.id, refund.id]);
    expect(fay.items[0]).toMatchObject({ source: 'COMPANY', kind: 'RECEIPT', company: 'Engro Corp', branch: null, reference: 'ENGRO-778', date: '2026-11-04' });
    expect(fay.items[1]).toMatchObject({ source: 'GUEST', counterparty: 'Ali Raza (Meezan)', branch: { id: creek, code: 'BTC' }, date: '2026-11-05' });
    expect(all.totals).toEqual([expect.objectContaining({ currency: 'PKR', count: 5, in: { amount: '31500.00', currency: 'PKR' }, inCount: 4, out: { amount: '1000.00', currency: 'PKR' }, outCount: 1 })]);
    expect(JSON.stringify(all)).not.toContain('7890123');                              // only the last four digits, never the account number

    // the person who entered them sees them marked as theirs: someone else must approve
    expect((await ok(call('GET', '/v1/bank-transfers/pending', O))).banks[1].items.every((x: any) => x.mine)).toBe(true);
    // one branch only (the cashier screen): its own transfers, never a company's
    const onlyCreek = await ok(call('GET', `/v1/bank-transfers/pending?propertyId=${creek}`, A));
    expect(onlyCreek.banks.flatMap((b: any) => b.items.map((x: any) => x.id))).toEqual([p1.id, refund.id]);
    await code(call('GET', '/v1/bank-transfers/pending?propertyId=creek', A), 400, 'VALIDATION_FAILED');
    // a manager of one branch sees that branch's transfers, not the other's
    const mgr = await addUser(T.tenantId, `mgr${++n}@btv.test`); await assignRole(T.tenantId, mgr, 'property_admin', 'PROPERTY', blvd);
    const theirs = await ok(call('GET', '/v1/bank-transfers/pending', as(T.tenantId, mgr)));
    expect(theirs.banks.flatMap((b: any) => b.items.filter((x: any) => x.source === 'GUEST').map((x: any) => x.id)).sort()).toEqual([p2.id, p3.id].sort());
    // front desk cannot see the list
    const clerk = await addUser(T.tenantId, `fd${++n}@btv.test`); await assignRole(T.tenantId, clerk, 'front_desk_agent', 'TENANT', null);
    await code(call('GET', '/v1/bank-transfers/pending', as(T.tenantId, clerk)), 403, 'PERMISSION_DENIED');

    // finance ticks them off one by one: each one decided leaves the list and the totals
    await ok(call('POST', `/v1/properties/${creek}/payments/${p1.id}/verify`, A, { approve: true }));
    await ok(call('POST', `/v1/properties/${blvd}/payments/${p3.id}/verify`, A, { approve: false, note: 'Not on the Alfalah statement' }));
    await ok(call('POST', `/v1/ar/receipts/${rc.id}/verify`, A, { approve: true }));
    const after = await ok(call('GET', '/v1/bank-transfers/pending', A));
    expect(after.banks.map((b: any) => [b.account?.bankName, b.items.map((x: any) => x.id)])).toEqual([['Faysal Bank', [p2.id, refund.id]]]);
    expect(after.totals[0]).toMatchObject({ count: 2, in: { amount: '2500.00' }, out: { amount: '1000.00' } });
    expect(after.banks[0].items.every((x: any) => x.sameRef.length === 0)).toBe(true);

    // the same bank reference entered again (another booking, written differently): flagged with the booking that already has it, so one transfer is not counted twice
    const again = await transfer(blvd, sara.id, faysal.id, '5000', { reference: 'ft2612-180041' });
    const flagged = (await ok(call('GET', '/v1/bank-transfers/pending', A))).banks[0].items.find((x: any) => x.id === again.id);
    expect(flagged.sameRef).toEqual([ali.confirmationNo]);
  });
});
