import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// The desk asks for a refund (or a void), finance approves, and only then does money move. A guest leaving with a credit need not wait.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `rr-${++n}-${Date.now()}` });

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'refreq'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function branch() {
  const pcode = `RR${++n}`;
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: pcode, name: `Refunds ${pcode}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@refreq.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
  return { pid, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk: await person('front_desk_agent'), finance: await person('accountant'), gm: await person('general_manager') };
}
type B = Awaited<ReturnType<typeof branch>>;
const u = (b: B, tail: string) => `/v1/properties/${b.pid}/${tail}`;
const setBd = (b: B, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', b.pid).execute();
/** A guest booked for three nights from the 5th, in the house, who paid the whole stay at the desk. */
async function guestPaidInFull(b: B, pay: Record<string, unknown> = { method: 'CASH', amount: '36000' }) {
  await setBd(b, '2026-11-05');
  const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-08', adults: 2 })).json();
  const opt = q.options.find((x: any) => x.plan.code === 'BAR');
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Leaver ${++n}`, phone: `0300${String(5000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201);
  const res = { id: r.id as string, line: r.lines[0].id as string };
  await ok(call('POST', u(b, `reservations/${res.id}/rooms/${res.line}/check-in`), O, { roomId: b.room['101'], occupants: [{ fullName: 'Leaver', isPrimary: true, idType: 'CNIC', idNumber: `35202123456${String(n % 90).padStart(2, '0')}`, nationality: 'PK' }] }));
  const p = await ok(call('POST', u(b, `reservations/${res.id}/payments`), b.desk.h, pay, key()), 201);
  return { ...res, paymentId: p.payment.id as string };
}
const folio = (b: B, id: string) => ok(call('GET', u(b, `reservations/${id}/folio`), O));
const ask = (b: B, paymentId: string, body: Record<string, unknown>, h = b.desk.h) => call('POST', u(b, `payments/${paymentId}/requests`), h, body);
const inbox = async (b: B, h: Record<string, string>) => (await ok(call('GET', u(b, 'inbox'), h))).items as Array<{ kind: string; amount?: { amount: string }; reservationId?: string }>;

describe('refund requests', () => {
  it('the desk asks, the guest leaves at once, finance approves and the desk pays the cash out of its drawer; the bill closes when it is paid', async () => {
    const b = await branch();
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    await setBd(b, '2026-11-07');                                                                       // a family emergency: leaving a night early
    expect((await folio(b, g.id)).projection.balanceLeavingToday.amount).toBe('-12000.00');
    await code(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Family emergency' }), 409, 'BALANCE_DUE');

    const r = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '12000', reason: 'Left early, family emergency: last night refunded' }), 201);
    expect(r).toMatchObject({ no: expect.stringMatching(/^RFR-\d{4}$/), kind: 'REFUND', status: 'REQUESTED', method: 'CASH', amount: { amount: '12000.00' }, mine: true, payment: { id: g.paymentId } });
    await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '100', reason: 'Again' }), 409, 'REQUEST_OPEN');     // one open request per payment
    await code(call('POST', `/v1/refund-requests/${r.id}/approve`, b.desk.hm, {}), 403, 'PERMISSION_DENIED');   // the desk cannot approve

    // the guest goes now; the bill stays open with the refund pending
    const out = await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Family emergency' }));
    expect(out.checkOut.refundPending).toEqual({ amount: '12000.00', currency: 'PKR' });
    let f = await folio(b, g.id);
    expect(f.folio).toMatchObject({ status: 'OPEN', balance: { amount: '-12000.00' } });
    expect(f.requests.map((x: any) => [x.no, x.status])).toEqual([[r.no, 'REQUESTED']]);

    // finance sees it waiting, and approves it with a fresh second factor
    expect((await inbox(b, b.finance.h)).some((i) => i.kind === 'REFUND_TO_APPROVE' && i.amount?.amount === '12000.00')).toBe(true);
    expect((await ok(call('GET', '/v1/refund-requests', b.finance.hm))).items.map((x: any) => x.id)).toContain(r.id);
    await code(call('POST', `/v1/refund-requests/${r.id}/approve`, b.finance.h, {}), 403, 'MFA_REQUIRED');
    await code(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.desk.h), 409, 'REFUND_NOT_APPROVED');
    expect(await ok(call('POST', `/v1/refund-requests/${r.id}/approve`, b.finance.hm, { note: 'OK, emergency' }))).toMatchObject({ status: 'APPROVED', decisionNote: 'OK, emergency' });
    expect((await inbox(b, b.desk.h)).find((i) => i.kind === 'REFUND_TO_PAY')).toMatchObject({ reservationId: g.id, amount: { amount: '12000.00' } });

    // finance holds no drawer: the desk pays the cash out of its own
    await code(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.finance.hm), 403, 'PERMISSION_DENIED');
    const done = await ok(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.desk.h));
    expect(done).toMatchObject({ status: 'DONE', refundReceiptNo: expect.stringMatching(/^RFD-/) });
    f = await folio(b, g.id);
    expect(f.folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
    expect(f.payments.find((p: any) => p.kind === 'REFUND')).toMatchObject({ method: 'CASH', status: 'CAPTURED', amount: { amount: '12000.00' } });
    expect((await inbox(b, b.desk.h)).some((i) => i.kind === 'REFUND_TO_PAY')).toBe(false);
    await code(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.desk.h), 409, 'REQUEST_CLOSED');                 // paid once only
  });

  it('nobody approves their own request; a refund that is not the credit does not let the guest leave; turning one down needs a reason', async () => {
    const b = await branch();
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    await setBd(b, '2026-11-07');
    const own = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '12000', reason: 'Manager asks' }, b.gm.h), 201);
    await code(call('POST', `/v1/refund-requests/${own.id}/approve`, b.gm.hm, {}), 403, 'OWN_REQUEST');
    await code(call('POST', `/v1/refund-requests/${own.id}/cancel`, b.desk.h, {}), 403, 'NOT_YOURS');
    expect(await ok(call('POST', `/v1/refund-requests/${own.id}/cancel`, b.gm.h, { note: 'Desk will ask' }))).toMatchObject({ status: 'CANCELLED' });

    const wrong = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '5000', reason: 'Half the night' }), 201);
    await code(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Leaving' }), 409, 'REFUND_NOT_CREDIT');
    await code(call('POST', `/v1/refund-requests/${wrong.id}/reject`, b.finance.hm, {}), 400, 'VALIDATION_FAILED');
    expect(await ok(call('POST', `/v1/refund-requests/${wrong.id}/reject`, b.finance.hm, { note: 'The whole night is the guest’s' }))).toMatchObject({ status: 'REJECTED' });
    expect((await inbox(b, b.desk.h)).some((i) => i.kind === 'REFUND_TURNED_DOWN')).toBe(true);
    await code(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Leaving' }), 409, 'BALANCE_DUE');   // turned down: the credit stands again
    await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '40000', reason: 'Too much' }), 422, 'REFUND_TOO_LARGE');
  });

  it('a bank refund is approved, then finance records it as sent with the reference; the desk cannot pay it in cash', async () => {
    const b = await branch();
    const g = await guestPaidInFull(b, { method: 'CARD_SLIP', amount: '36000', reference: `RRN${n}`, approvalCode: 'AB12' });
    await setBd(b, '2026-11-07');
    await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '12000', method: 'BANK_TRANSFER', reason: 'Left early' }), 422, 'COUNTERPARTY_REQUIRED');
    const r = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '12000', method: 'BANK_TRANSFER', counterparty: 'Meezan •••• 4411, Z. Elahi', reason: 'Left early' }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Left early' }));
    await code(call('POST', `/v1/refund-requests/${r.id}/sent`, b.finance.hm, { reference: 'IBFT-77881' }), 409, 'REFUND_NOT_APPROVED');
    await ok(call('POST', `/v1/refund-requests/${r.id}/approve`, b.finance.hm, {}));
    expect((await inbox(b, b.finance.h)).some((i) => i.kind === 'REFUND_TO_SEND')).toBe(true);
    await code(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.desk.h), 409, 'NOT_CASH');
    await code(call('POST', `/v1/refund-requests/${r.id}/sent`, b.finance.hm, {}), 400, 'VALIDATION_FAILED');
    expect(await ok(call('POST', `/v1/refund-requests/${r.id}/sent`, b.finance.hm, { reference: 'IBFT-77881' }))).toMatchObject({ status: 'DONE', reference: 'IBFT-77881' });
    const f = await folio(b, g.id);
    expect(f.folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
    const refund = await adminDb.selectFrom('payment').select(['status', 'method', 'reference', 'counterparty', 'verified_by']).where('folio_id', '=', f.folio.id).where('kind', '=', 'REFUND').executeTakeFirstOrThrow();
    expect(refund).toEqual({ status: 'CAPTURED', method: 'BANK_TRANSFER', reference: 'IBFT-77881', counterparty: 'Meezan •••• 4411, Z. Elahi', verified_by: b.finance.id });
  });

  it('a payment entered twice is voided once finance approves; cash from a day that is closed must be refunded instead', async () => {
    const b = await branch();
    const s = await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    const twice = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '36000' }, key()), 201);
    expect((await folio(b, g.id)).folio.balance.amount).toBe('-72000.00');
    const v = await ok(ask(b, twice.payment.id, { kind: 'VOID', reason: 'Entered twice' }), 201);
    expect(v).toMatchObject({ kind: 'VOID', method: null, amount: { amount: '36000.00' } });
    expect(await ok(call('POST', `/v1/refund-requests/${v.id}/approve`, b.finance.hm, {}))).toMatchObject({ status: 'DONE' });
    const f = await folio(b, g.id);
    expect(f.folio.balance.amount).toBe('-36000.00');
    expect(f.payments.find((p: any) => p.id === twice.payment.id).status).toBe('VOIDED');
    // once the day is closed, a cash payment can only be refunded
    await ok(call('POST', u(b, `cashier/sessions/${s.id}/close`), b.desk.h, { counted: '36000' }));
    await setBd(b, '2026-11-06');
    await code(ask(b, g.paymentId, { kind: 'VOID', reason: 'Late' }), 409, 'USE_REFUND');
  });

  it('the guest’s credit is given back once: not by a request and a direct refund, nor by two requests on two payments of the bill', async () => {
    const b = await branch();
    const OM = as(T.tenantId, T.ownerUserId, { mfa: true });
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    const extra = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '2000' }, key()), 201);   // 2,000 more than the stay
    await setBd(b, '2026-11-08');
    const r = await ok(ask(b, extra.payment.id, { kind: 'REFUND', amount: '2000', reason: 'Paid too much' }), 201);
    const out = await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Leaving' }));
    expect(out.checkOut.refundPending).toEqual({ amount: '2000.00', currency: 'PKR' });
    expect((await folio(b, g.id)).folio.balance.amount).toBe('-2000.00');

    // the same 2,000 again: on the other payment of the bill, or straight from a manager, while the request is open
    const twice = await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '2000', reason: 'Paid too much' }), 409, 'REFUND_EXCEEDS_CREDIT');
    expect(twice).toMatchObject({ creditLeft: { amount: '0.00' }, requests: [r.no] });
    const direct = { amount: '2000', reason: 'Paid too much', method: 'BANK_TRANSFER', counterparty: 'HBL 1234' };
    await code(call('POST', u(b, `payments/${g.paymentId}/refund`), OM, direct, key()), 409, 'REFUND_EXCEEDS_CREDIT');
    await code(call('POST', u(b, `payments/${extra.payment.id}/refund`), OM, { ...direct, amount: '1' }, key()), 409, 'REFUND_EXCEEDS_CREDIT');

    // the request is paid once, and the bill closes at zero
    await ok(call('POST', `/v1/refund-requests/${r.id}/approve`, b.finance.hm, {}));
    expect(await ok(call('POST', `/v1/refund-requests/${r.id}/pay-cash`, b.desk.h))).toMatchObject({ status: 'DONE' });
    const f = await folio(b, g.id);
    expect(f.folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
    const refunded = await adminDb.selectFrom('payment').select('amount_minor').where('folio_id', '=', f.folio.id).where('kind', '=', 'REFUND').where('status', 'in', ['CAPTURED', 'PENDING_VERIFICATION']).execute();
    expect(refunded.map((x) => String(x.amount_minor))).toEqual(['200000']);
  });

  it('a direct refund made first leaves nothing for a request; a request is checked again when it is approved and when it is paid', async () => {
    const b = await branch();
    const OM = as(T.tenantId, T.ownerUserId, { mfa: true });
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    const extra = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '10000' }, key()), 201);
    const fid = (await folio(b, g.id)).folio.id as string;
    await ok(call('POST', u(b, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: '30000', description: 'Two nights' }), 201);   // 46,000 paid, 30,000 charged: 16,000 in credit
    // a bank refund waiting to be checked holds its part of the credit, even though it is on another payment
    await ok(call('POST', u(b, `payments/${extra.payment.id}/refund`), OM, { amount: '10000', reason: 'Paid twice', method: 'BANK_TRANSFER', counterparty: 'HBL 1234' }, key()), 201);
    await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '7000', reason: 'More' }), 409, 'REFUND_EXCEEDS_CREDIT');
    const a = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '6000', reason: 'The rest' }), 201);
    await ok(call('POST', `/v1/refund-requests/${a.id}/cancel`, b.desk.h, {}));
    const r = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '6000', reason: 'The rest' }), 201);
    // something is charged before finance looks: the credit is no longer there to give back
    await ok(call('POST', u(b, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: '1000', description: 'Laundry' }), 201);
    await code(call('POST', `/v1/refund-requests/${r.id}/approve`, b.finance.hm, {}), 409, 'REFUND_EXCEEDS_CREDIT');
    await ok(call('POST', `/v1/refund-requests/${r.id}/cancel`, b.desk.h, {}));
    const s = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '5000', reason: 'The rest, less laundry' }), 201);
    await ok(call('POST', `/v1/refund-requests/${s.id}/approve`, b.finance.hm, {}));
    await ok(call('POST', u(b, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: '500', description: 'Water' }), 201);   // charged after approval, before the cash is handed over
    await code(call('POST', `/v1/refund-requests/${s.id}/pay-cash`, b.desk.h), 409, 'REFUND_EXCEEDS_CREDIT');
  });

  it('once the guest has left on a refund, taking it back is a check-out with a balance: the desk cannot, a manager can with a reason', async () => {
    const b = await branch();
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    await setBd(b, '2026-11-07');
    const r = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '12000', reason: 'Left early' }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, { reason: 'Left early' }));
    await code(call('POST', `/v1/refund-requests/${r.id}/cancel`, b.desk.hm, { note: 'Changed my mind' }), 403, 'GUEST_LEFT');
    expect((await folio(b, g.id)).requests.map((x: any) => x.status)).toEqual(['REQUESTED']);

    // a manager's own request: the permission, a fresh second factor and a reason
    const c = await branch();
    await ok(call('POST', u(c, 'cashier/sessions'), c.desk.h, { openingFloat: '0' }), 201);
    const g2 = await guestPaidInFull(c);
    await setBd(c, '2026-11-07');
    const m = await ok(ask(c, g2.paymentId, { kind: 'REFUND', amount: '12000', reason: 'Left early' }, c.gm.h), 201);
    await ok(call('POST', u(c, `reservations/${g2.id}/rooms/${g2.line}/check-out`), c.gm.h, { reason: 'Left early' }));
    await code(call('POST', `/v1/refund-requests/${m.id}/cancel`, c.gm.h, { note: 'Guest donates it' }), 403, 'MFA_REQUIRED');
    await code(call('POST', `/v1/refund-requests/${m.id}/cancel`, c.gm.hm, {}), 422, 'NOTE_REQUIRED');
    expect(await ok(call('POST', `/v1/refund-requests/${m.id}/cancel`, c.gm.hm, { note: 'Guest asked us to keep it for next stay' }))).toMatchObject({ status: 'CANCELLED' });
    const flagged = await adminDb.selectFrom('audit_log').select(['action', 'reason_code', 'note']).where('actor_id', '=', c.gm.id).where('action', '=', 'frontdesk.checkout_with_balance').execute();
    expect(flagged).toEqual([{ action: 'frontdesk.checkout_with_balance', reason_code: 'CHECKOUT_WITH_BALANCE', note: 'Guest asked us to keep it for next stay' }]);
  });

  it('finance sees and decides only the branches it covers', async () => {
    const a = await branch(); const b = await branch();
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b);
    const r = await ok(ask(b, g.paymentId, { kind: 'REFUND', amount: '1000', reason: 'Goodwill' }), 201);
    expect((await ok(call('GET', '/v1/refund-requests', a.finance.hm))).items.map((x: any) => x.id)).not.toContain(r.id);
    await code(call('POST', `/v1/refund-requests/${r.id}/approve`, a.finance.hm, {}), 403, 'BRANCH_NOT_ALLOWED');
    expect((await inbox(a, a.finance.h)).some((i) => i.kind === 'REFUND_TO_APPROVE')).toBe(false);
  });
});
