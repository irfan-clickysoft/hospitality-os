import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// The money paths of bill windows (A5) and branch moves (A6): a paid-out takes cash out of the drawer and is not revenue; choosing a company to pay
// a window is for people who may see companies; money that went to another branch with its booking is not given back at the branch it left.
const K = p1Kit('wmm');
const { call, ok, code, at, hotel, u, setBd, book, checkIn, key } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
const person = async (w: W, role: string) => {
  const id = await addUser(K.k.T.tenantId, `${role}${++K.k.n}@wmm.test`);
  await assignRole(K.k.T.tenantId, id, role, 'PROPERTY', w.pid);
  return { id, h: as(K.k.T.tenantId, id), hm: as(K.k.T.tenantId, id, { mfa: true }) };
};
let pmsOn = false;
async function pms() {
  if (pmsOn) return;
  await ok(call('POST', '/v1/finance/accounts/starter', OM()));
  await ok(call('POST', '/v1/finance/pms/enable', OM(), { from: '2026-11-01' }));
  pmsOn = true;
}
const voucherLines = async (postingId: string) => (await sql<{ code: string; dr: string; cr: string }>`SELECT a.code, l.debit_minor::text AS dr, l.credit_minor::text AS cr FROM voucher v
  JOIN voucher_line l ON l.voucher_id = v.id JOIN gl_account a ON a.id = l.account_id WHERE v.source_module = 'PMS_FOLIO' AND v.source_event_id = ${postingId} ORDER BY l.line_no`.execute(adminDb)).rows;
const cashOf = async (w: W) => {
  const t = await ok(call('GET', `/v1/finance/reports/trial-balance?from=2026-11-01&to=2026-12-31&branchId=${w.pid}`, O()));
  const r = t.rows.find((x: any) => x.code === '1010');
  return r ? r.closingDr : '0.00';
};
const balance = async (w: W, resId: string) => (await ok(call('GET', u(w, `reservations/${resId}/folio`), O()))).folio.balance.amount as string;

describe('a paid-out in the books', () => {
  it('takes the cash out of the drawer in the ledger and is not counted as revenue', async () => {
    await pms();
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    const desk = await person(w, 'front_desk_agent');
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk.h, { openingFloat: '5000' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/payments`), desk.h, { method: 'CASH', amount: '3000' }, key()), 201);
    const po = await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), desk.h, { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }, key()), 201);

    // the guest owes it, and the drawer holds that much less: Dr the guest's account, Cr cash, no revenue
    const lines = await voucherLines(po.postingId);
    expect(lines.find((l) => l.code === '1010')).toMatchObject({ dr: '0', cr: '150000' });
    expect(lines.filter((l) => l.code.startsWith('4'))).toEqual([]);
    expect(lines.filter((l) => ['1250', '2100'].includes(l.code)).reduce((a, l) => a + BigInt(l.dr) - BigInt(l.cr), 0n)).toBe(150000n);
    expect(await cashOf(w)).toBe('1500.00');                                    // 3000 in, 1500 out

    // the drawer and the night audit agree: the drawer expects 5000 + 3000 - 1500, and the day's other revenue has nothing from it
    const s = await ok(call('GET', u(w, `cashier/sessions/${sess.id}`), O()));
    expect(s.expected.amount).toBe('6500.00');
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk.h, { counted: s.expected.amount }));
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    const rep = await ok(call('GET', u(w, 'night-audit/reports/2026-11-05'), O()));
    expect(rep.revenue.other.amount).toBe('0.00');
    expect(await cashOf(w)).toBe('1500.00');
    // the guest still owes it on the bill
    const fol = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    expect(fol.postings.filter((p: any) => p.txnCode === 'PAID_OUT').map((p: any) => p.amount.amount)).toEqual(['1500.00']);
  });
});

describe('a company as the payer of a window', () => {
  it('is chosen only by people who may see companies; the desk keeps the booking\'s own company and the one a window already has', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const x = await ok(call('POST', '/v1/companies', OM(), { name: 'Lucky Cement', creditLimit: '500000' }), 201);
    const y = await ok(call('POST', '/v1/companies', OM(), { name: 'Engro', creditLimit: '500000' }), 201);
    const desk = await person(w, 'front_desk_agent');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);

    // the desk cannot choose a company to bill, here or on the bill itself
    await code(call('POST', u(w, `reservations/${r.id}/windows`), desk.h, { label: 'Company', payer: { kind: 'COMPANY', companyId: x.id } }), 403, 'PERMISSION_DENIED');
    expect(await adminDb.selectFrom('folio').select('id').where('reservation_id', '=', r.id).where('company_id', '=', x.id).execute()).toEqual([]);
    // the desk's other windows are as before
    const other = await ok(call('POST', u(w, `reservations/${r.id}/windows`), desk.h, { label: 'Office', payer: { kind: 'OTHER', name: 'Visiting office' } }), 201);
    await code(call('PATCH', u(w, `reservations/${r.id}/windows/${other.id}`), desk.h, { payer: { kind: 'COMPANY', companyId: x.id } }), 403, 'PERMISSION_DENIED');

    // a manager chooses the company; the desk may then rename the window and keep its company, but not move it to another
    const mgr = await person(w, 'general_manager');
    const cw = await ok(call('POST', u(w, `reservations/${r.id}/windows`), mgr.h, { label: 'Company', payer: { kind: 'COMPANY', companyId: x.id } }), 201);
    await ok(call('PATCH', u(w, `reservations/${r.id}/windows/${cw.id}`), desk.h, { label: 'Lucky Cement', payer: { kind: 'COMPANY', companyId: x.id } }));
    await code(call('PATCH', u(w, `reservations/${r.id}/windows/${cw.id}`), desk.h, { payer: { kind: 'COMPANY', companyId: y.id } }), 403, 'PERMISSION_DENIED');
    const ws = await ok(call('GET', u(w, `reservations/${r.id}/windows`), desk.h));
    expect(ws.windows.find((v: any) => v.id === cw.id).payer).toMatchObject({ kind: 'COMPANY', companyId: x.id });

    // a booking that already has a company: the desk may give a window to that company, as it may bill it
    const qy = (await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE', companyId: y.id }))).options[0].quoteToken;
    const r2 = await ok(call('POST', u(w, 'reservations'), O(), { guestId: await K.guest(), source: 'PHONE', lines: [{ quoteToken: qy }] }, key()), 201);
    expect((await adminDb.selectFrom('reservation').select('company_id').where('id', '=', r2.id).executeTakeFirstOrThrow()).company_id).toBe(y.id);
    await ok(call('POST', u(w, `reservations/${r2.id}/windows`), desk.h, { payer: { kind: 'COMPANY', companyId: y.id } }), 201);
    await code(call('POST', u(w, `reservations/${r2.id}/windows`), desk.h, { payer: { kind: 'COMPANY', companyId: x.id } }), 403, 'PERMISSION_DENIED');
  });
});

describe('money that went to another branch with its booking', () => {
  it('is neither cancelled nor refunded at the branch it left, asked before or after the move', async () => {
    await pms();
    const a = await hotel({ rate: '12000' }); const b = await hotel({ rate: '9000' });
    for (const w of [a, b]) await setBd(w, '2026-11-05');
    at('2026-11-05', '10:00');
    await ok(call('POST', u(a, 'cashier/sessions'), O(), { openingFloat: '0' }), 201);
    const desk = await person(a, 'front_desk_agent'); const fin = await person(a, 'accountant');
    const move = async (r: any) => {
      const q = (await ok(call('POST', u(b, 'quotes'), O(), { arrival: '2026-11-08', departure: '2026-11-10', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
      return ok(call('POST', u(a, `reservations/${r.id}/move-branch`), O(), { toPropertyId: b.pid, lines: [{ lineId: r.lines[0].id, quoteToken: q }], reason: 'Guest prefers the other branch' }, key()));
    };
    const deposit = async (r: any, amount: string) => (await ok(call('POST', u(a, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount, kind: 'DEPOSIT' }, key()), 201)).payment.id as string;

    const r = await book(a, { arrival: '2026-11-08', departure: '2026-11-10' });
    const pay = await deposit(r, '5000');
    // a void the desk asked for before the move, and a refund finance approved before it
    const r2 = await book(a, { arrival: '2026-11-08', departure: '2026-11-10' });
    const pay2 = await deposit(r2, '2000');
    const early = await ok(call('POST', u(a, `payments/${pay2}/requests`), desk.h, { kind: 'VOID', reason: 'Deposit taken on the wrong booking' }), 201);
    const r3 = await book(a, { arrival: '2026-11-08', departure: '2026-11-10' });
    const pay3 = await deposit(r3, '3000');
    const rq3 = await ok(call('POST', u(a, `payments/${pay3}/requests`), desk.h, { kind: 'REFUND', amount: '3000', method: 'CASH', reason: 'Guest wants the deposit back' }), 201);
    await ok(call('POST', `/v1/refund-requests/${rq3.id}/approve`, fin.hm, {}));

    const m = await move(r); await move(r2); await move(r3);
    expect(await balance(a, r.id)).toBe('0.00');
    expect(await balance(b, m.to.reservationId)).toBe('-5000.00');

    // at A, the payment says why it cannot be cancelled, and every way of giving it back is refused
    const chk = await ok(call('GET', u(a, `payments/${pay}/void-check`), OM()));
    expect(chk).toMatchObject({ can: false, why: 'MOVED' });
    await code(call('POST', u(a, `payments/${pay}/requests`), desk.h, { kind: 'VOID', reason: 'Deposit should not be on this bill' }), 409, 'MOVED_TO_BRANCH');
    await code(call('POST', u(a, `payments/${pay}/requests`), desk.h, { kind: 'REFUND', amount: '5000', method: 'CASH', reason: 'Guest wants the deposit back' }), 409, 'MOVED_TO_BRANCH');
    await code(call('POST', u(a, `payments/${pay}/void`), OM(), { reason: 'Deposit should not be on this bill' }), 409, 'MOVED_TO_BRANCH');
    await code(call('POST', u(a, `payments/${pay}/refund`), OM(), { amount: '5000', method: 'CASH', reason: 'Guest wants the deposit back' }, key()), 409, 'MOVED_TO_BRANCH');
    // what was asked before the move is not done after it
    await code(call('POST', `/v1/refund-requests/${early.id}/approve`, fin.hm, {}), 409, 'MOVED_TO_BRANCH');
    await code(call('POST', `/v1/refund-requests/${rq3.id}/pay-cash`, desk.h), 409, 'MOVED_TO_BRANCH');

    for (const [id, p] of [[r.id, pay], [r2.id, pay2], [r3.id, pay3]] as const) {
      expect(await balance(a, id)).toBe('0.00');
      expect((await adminDb.selectFrom('payment').select('status').where('id', '=', p).executeTakeFirstOrThrow()).status).toBe('CAPTURED');
    }
    expect(await adminDb.selectFrom('payment').select('id').where('refund_of_payment_id', 'in', [pay, pay2, pay3]).execute()).toEqual([]);
    expect(await balance(b, m.to.reservationId)).toBe('-5000.00');

    // control: a deposit at A on a booking that stayed is cancelled as before
    const r4 = await book(a, { arrival: '2026-11-08', departure: '2026-11-10' });
    const pay4 = await deposit(r4, '1000');
    const vq = await ok(call('POST', u(a, `payments/${pay4}/requests`), desk.h, { kind: 'VOID', reason: 'Taken twice' }), 201);
    expect((await ok(call('POST', `/v1/refund-requests/${vq.id}/approve`, fin.hm, {}))).status).toBe('DONE');
    expect(await balance(a, r4.id)).toBe('0.00');
  });
});
