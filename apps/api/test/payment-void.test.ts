import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Cancelling a payment entered by mistake: cash until the night run (its closed drawer is corrected), a finance manager's own right, and a bill that is already closed.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `pv-${++n}-${Date.now()}` });

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'payvoid'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function branch() {
  const pcode = `PV${++n}`;
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: pcode, name: `Refunds ${pcode}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@payvoid.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
  return { pid, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk: await person('front_desk_agent'), finance: await person('accountant'), gm: await person('general_manager'), bfm: await person('branch_finance_manager') };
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
const inbox = async (b: B, h: Record<string, string>) => (await ok(call('GET', u(b, 'inbox'), h))).items as Array<{ kind: string }>;
const CARD = () => ({ method: 'CARD_SLIP', amount: '36000', reference: `RRN${n}${Date.now()}`, approvalCode: 'AB12' });
const voidIt = (b: B, paymentId: string, h: Record<string, string>, reason = 'Entered by mistake') => call('POST', u(b, `payments/${paymentId}/void`), h, { reason });
const facts = (b: B, paymentId: string, h: Record<string, string>) => call('GET', u(b, `payments/${paymentId}/void-check`), h);
const openDrawer = async (b: B) => (await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '1000' }), 201)).id as string;
const closeDrawer = (b: B, id: string, counted: string) => ok(call('POST', u(b, `cashier/sessions/${id}/close`), b.desk.h, { counted }));
const drawer = (b: B, id: string, h = b.desk.h) => ok(call('GET', u(b, `cashier/sessions/${id}`), h));
const clean = async (b: B) => expect((await ok(call('GET', u(b, 'folio-check'), O))).issues).toEqual([]);

describe('cancelling a payment', () => {
  it('cash never received: finance approves after the drawer is closed, and the drawer then matches its count; after the night run it is a refund', async () => {
    const b = await branch(); const s = await openDrawer(b); const g = await guestPaidInFull(b);
    const later = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '500' }, key()), 201);
    const q = await ok(ask(b, g.paymentId, { kind: 'VOID', reason: 'Guest had no cash' }), 201);

    // the desk is told before it closes the drawer, and whoever closes the day before that
    const cur = await ok(call('GET', u(b, 'cashier/sessions/current'), b.desk.h));
    expect(cur.waitingVoids).toEqual([{ no: q.no, guest: expect.stringMatching(/^Leaver/), confirmationNo: expect.any(String), amount: { amount: '36000.00', currency: 'PKR' } }]);
    const waiting = async () => (await ok(call('GET', u(b, 'night-audit/status'), O))).exceptions.find((e: any) => e.kind === 'VOID_WAITING');
    expect(await waiting()).toMatchObject({ severity: 'WARNING', overridable: false, count: 1, items: [{ no: q.no, amount: '36000.00', method: 'CASH' }] });

    expect((await closeDrawer(b, s, '1500')).variance.amount).toBe('-36000.00');
    // finance sees what the count says before deciding: 36,000 short, and exactly right without this payment
    const inList = (await ok(call('GET', '/v1/refund-requests', b.bfm.hm))).items.find((x: any) => x.id === q.id);
    expect(inList.cancel).toMatchObject({ can: true, why: null, reopensBill: false, balanceAfter: { amount: '-500.00' }, drawer: { register: 'Front desk', reviewed: false, counted: { amount: '1500.00' }, difference: { amount: '-36000.00' }, differenceAfter: { amount: '0.00' } } });
    expect((await folio(b, g.id)).requests[0].cancel).toBeUndefined();                                              // the desk's bill does not show another drawer's figures

    expect(await ok(call('POST', `/v1/refund-requests/${q.id}/approve`, b.bfm.hm, {}))).toMatchObject({ status: 'DONE' });
    const after = await drawer(b, s);
    expect(after).toMatchObject({ status: 'CLOSED', counted: { amount: '1500.00' }, expected: { amount: '1500.00' }, variance: { amount: '0.00' } });
    expect(after.corrections).toEqual([expect.objectContaining({ amount: { amount: '36000.00', currency: 'PKR' }, reason: `Guest had no cash (${q.no})`, guest: expect.stringMatching(/^Leaver/) })]);
    expect(await waiting()).toBeUndefined();

    // the day closes: its cash is final
    await setBd(b, '2026-11-06');
    expect(await ok(facts(b, later.payment.id, b.finance.h))).toMatchObject({ can: false, why: 'USE_REFUND', drawer: null });
    await code(voidIt(b, later.payment.id, b.finance.hm), 409, 'USE_REFUND');
    await code(ask(b, later.payment.id, { kind: 'VOID', reason: 'Too late' }), 409, 'USE_REFUND');
    await clean(b);
  });

  it('a request nobody answered before the night run: finance is told it can only be a refund now', async () => {
    const b = await branch(); const s = await openDrawer(b); const g = await guestPaidInFull(b);
    const q = await ok(ask(b, g.paymentId, { kind: 'VOID', reason: 'Entered twice' }), 201);
    await closeDrawer(b, s, '37000'); await setBd(b, '2026-11-06');
    expect((await ok(call('GET', '/v1/refund-requests', b.finance.hm))).items.find((x: any) => x.id === q.id).cancel).toMatchObject({ can: false, why: 'USE_REFUND' });
    await code(call('POST', `/v1/refund-requests/${q.id}/approve`, b.finance.hm, {}), 409, 'USE_REFUND');
    expect((await folio(b, g.id)).requests[0].status).toBe('REQUESTED');
    await ok(call('POST', `/v1/refund-requests/${q.id}/reject`, b.finance.hm, { note: 'The day is closed: ask for a refund' }));
  });

  it('a drawer the manager had already checked goes back to them when its figures change', async () => {
    const b = await branch(); const s = await openDrawer(b); const g = await guestPaidInFull(b);
    await closeDrawer(b, s, '1000');
    await ok(call('POST', u(b, `cashier/sessions/${s}/review`), b.gm.hm, { note: '36,000 short, asking the desk' }));
    expect((await ok(facts(b, g.paymentId, b.finance.h))).drawer).toMatchObject({ reviewed: true, difference: { amount: '-36000.00' }, differenceAfter: { amount: '0.00' } });
    await ok(voidIt(b, g.paymentId, b.finance.hm));
    expect(await drawer(b, s, b.gm.h)).toMatchObject({ status: 'CLOSED', reviewedBy: null, variance: { amount: '0.00' }, reviewNote: '36,000 short, asking the desk' });
    await ok(call('POST', u(b, `cashier/sessions/${s}/review`), b.gm.hm, {}));
    const log = await adminDb.selectFrom('audit_log').select(['before', 'after', 'note']).where('resource_id', '=', s).where('action', '=', 'cashier.correct').executeTakeFirstOrThrow();
    expect(log).toMatchObject({ before: { variance: '-3600000', status: 'REVIEWED' }, after: { variance: '0', paymentId: g.paymentId }, note: 'Entered by mistake' });
  });

  it('a branch finance manager cancels a payment without the desk asking, and cannot touch charges; the desk cannot cancel', async () => {
    const b = await branch(); const g = await guestPaidInFull(b, CARD());
    await code(voidIt(b, g.paymentId, b.desk.hm), 403, 'PERMISSION_DENIED');
    await code(facts(b, g.paymentId, b.desk.h), 403, 'PERMISSION_DENIED');
    await code(voidIt(b, g.paymentId, b.bfm.h), 403, 'MFA_REQUIRED');
    const f = await folio(b, g.id);
    const charge = await ok(call('POST', u(b, `folios/${f.folio.id}/charges`), b.desk.h, { txnCode: 'MISC', amount: '100', description: 'Laundry' }), 201);
    const line = (await folio(b, g.id)).postings.find((p: any) => p.type === 'CHARGE').id; expect(charge).toBeTruthy();
    await code(call('POST', u(b, `folios/${f.folio.id}/postings/${line}/reverse`), b.bfm.hm, { reason: 'Not theirs to do' }), 403, 'PERMISSION_DENIED');
    expect((await ok(voidIt(b, g.paymentId, b.bfm.hm))).payment.status).toBe('VOIDED');
    const row = await adminDb.selectFrom('payment').select(['voided_by', 'voided_at', 'void_reason']).where('id', '=', g.paymentId).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ voided_by: b.bfm.id, void_reason: 'Entered by mistake' }); expect(row.voided_at).toBeTruthy();
    expect((await folio(b, g.id)).payments[0]).toMatchObject({ status: 'VOIDED', voidReason: 'Entered by mistake', voidedByName: expect.any(String) });
    // another branch's finance manager has no say here
    const other = await branch(); const g2 = await guestPaidInFull(b.pid === other.pid ? b : other, CARD());
    await code(voidIt(other, g2.paymentId, b.bfm.hm), 403, 'PERMISSION_DENIED');
  });

  it('cancelled directly while a request for it was waiting: the request is answered, not left open', async () => {
    const b = await branch();
    const g = await guestPaidInFull(b, CARD());
    const q = await ok(ask(b, g.paymentId, { kind: 'VOID', reason: 'Wrong guest' }), 201);
    await ok(voidIt(b, g.paymentId, b.finance.hm, 'Belongs to room 102'));
    expect((await folio(b, g.id)).requests.find((x: any) => x.id === q.id)).toMatchObject({ status: 'DONE', decisionNote: 'Belongs to room 102' });
    const c = await branch(); const g2 = await guestPaidInFull(c, CARD());
    const r = await ok(ask(c, g2.paymentId, { kind: 'REFUND', amount: '1000', method: 'WALLET', counterparty: '0300 0000000', reason: 'Goodwill' }), 201);
    await ok(voidIt(c, g2.paymentId, c.finance.hm, 'Never went through'));
    expect((await folio(c, g2.id)).requests.find((x: any) => x.id === r.id)).toMatchObject({ status: 'REJECTED', decisionNote: 'The payment itself was cancelled: Never went through' });
    expect((await inbox(c, c.finance.h)).some((i) => i.kind === 'REFUND_TO_APPROVE')).toBe(false);
  });

  it('a refund finance approved may already be on its way: the payment cannot be cancelled until it is recorded as sent or turned down', async () => {
    const c = await branch(); const g = await guestPaidInFull(c, CARD());
    const r = await ok(ask(c, g.paymentId, { kind: 'REFUND', amount: '1000', method: 'WALLET', counterparty: '0300 0000000', reason: 'Goodwill' }), 201);
    await ok(call('POST', `/v1/refund-requests/${r.id}/approve`, c.finance.hm, {}));
    await code(voidIt(c, g.paymentId, c.bfm.hm, 'Never went through'), 409, 'REFUND_APPROVED');
    expect((await folio(c, g.id)).payments[0]).toMatchObject({ status: 'CAPTURED' });
    expect((await folio(c, g.id)).requests.find((x: any) => x.id === r.id)).toMatchObject({ status: 'APPROVED' });
    // turned down (finance had not sent it): the payment can go
    await ok(call('POST', `/v1/refund-requests/${r.id}/reject`, c.bfm.hm, { note: 'Not sent: the card payment never went through' }));
    await ok(voidIt(c, g.paymentId, c.bfm.hm, 'Never went through'));
    expect((await folio(c, g.id)).payments[0]).toMatchObject({ status: 'VOIDED' });
  });

  it('finance approves while a manager cancels the same payment: it comes off the bill once, and the drawer is corrected once', async () => {
    const b = await branch(); const s = await openDrawer(b); const g = await guestPaidInFull(b);
    const q = await ok(ask(b, g.paymentId, { kind: 'VOID', reason: 'Guest had no cash' }), 201);
    await closeDrawer(b, s, '1000');
    const both = await Promise.all([call('POST', `/v1/refund-requests/${q.id}/approve`, b.finance.hm, {}), voidIt(b, g.paymentId, b.bfm.hm)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await folio(b, g.id)).postings.filter((p: any) => p.type === 'REVERSAL')).toHaveLength(1);
    expect(await drawer(b, s)).toMatchObject({ expected: { amount: '1000.00' }, variance: { amount: '0.00' } });
    expect((await folio(b, g.id)).requests[0].status).toBe('DONE');
    await clean(b);
  });

  it('nobody cancels cash out of their own closed drawer: while it is open they may, after that someone else does', async () => {
    const b = await branch(); const mine = await ok(call('POST', u(b, 'cashier/sessions'), b.gm.h, { openingFloat: '0' }), 201);
    const g = await guestPaidInFull(b, CARD());
    const cash = async (amount: string) => (await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.gm.h, { method: 'CASH', amount }, key()), 201)).payment.id as string;
    const early = await cash('300'); const late = await cash('700');
    await ok(voidIt(b, early, b.gm.hm));                                                                              // the drawer is open: it will be counted without it
    await ok(call('POST', u(b, `cashier/sessions/${mine.id}/close`), b.gm.h, { counted: '0' }));
    expect(await ok(facts(b, late, b.gm.h))).toMatchObject({ can: false, why: 'OWN_DRAWER', drawer: null });
    await code(voidIt(b, late, b.gm.hm), 403, 'OWN_DRAWER');
    // nor by approving somebody else's request
    const q = await ok(ask(b, late, { kind: 'VOID', reason: 'Never received' }), 201);
    await code(call('POST', `/v1/refund-requests/${q.id}/approve`, b.gm.hm, {}), 403, 'OWN_DRAWER');
    expect((await ok(call('GET', '/v1/refund-requests', b.gm.hm))).items.find((x: any) => x.id === q.id).cancel).toMatchObject({ can: false, why: 'OWN_DRAWER' });
    expect(await ok(call('POST', `/v1/refund-requests/${q.id}/approve`, b.finance.hm, {}))).toMatchObject({ status: 'DONE' });
    await clean(b);
  });

  it('whoever cancels cash in another cashier\'s open drawer does not count that drawer: someone else does, and finds the cash (D-102)', async () => {
    const b = await branch(); await setBd(b, '2026-11-05');
    const drawerId = await openDrawer(b);                                                       // the desk's drawer, 1,000 float
    const g = await guestPaidInFull(b, { method: 'CASH', amount: '10000' });                   // the guest pays 10,000 cash at the desk
    // the cashier has gone home; a branch finance manager cancels the guest's cash while the drawer is still open (allowed)
    await ok(voidIt(b, g.paymentId, b.bfm.hm, 'Entered twice'));
    // and may then not count it: the count would leave out the 10,000 and match
    await code(call('POST', u(b, `cashier/sessions/${drawerId}/close`), b.bfm.h, { counted: '1000', note: 'Cashier went home' }), 403, 'CANCELLED_IN_DRAWER');
    expect((await drawer(b, drawerId, b.gm.h)).status).toBe('OPEN');
    // the general manager counts it instead and finds the cash still there: the difference is for the reviewer to explain
    expect(await ok(call('POST', u(b, `cashier/sessions/${drawerId}/close`), b.gm.h, { counted: '11000', note: 'Cashier went home' })))
      .toMatchObject({ status: 'CLOSED', closedBy: b.gm.id, variance: { amount: '10000.00' } });
    await code(call('POST', u(b, `cashier/sessions/${drawerId}/review`), b.finance.h, {}), 422, 'NOTE_REQUIRED');
    // the cashier may still close their own drawer after a manager cancelled cash in it
    const own = await openDrawer(b);
    const p2 = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '500' }, key()), 201);
    await ok(voidIt(b, p2.payment.id, b.bfm.hm, 'Entered twice'));
    expect(await closeDrawer(b, own, '1000')).toMatchObject({ status: 'CLOSED', variance: { amount: '0.00' } });
  });

  it('cash taken while someone else closes the drawer waits for the count, then finds the drawer closed: it never lands in a counted drawer (D-111)', async () => {
    const b = await branch(); await setBd(b, '2026-11-05');
    const drawerId = await openDrawer(b);                                                       // the desk's drawer, 1,000 float
    const g = await guestPaidInFull(b, { method: 'CASH', amount: '5000' });
    /** Requests of this test waiting on a lock, as the database sees them. */
    const waiting = async (n: number) => {
      for (let i = 0; i < 100; i++) {
        const r = await sql<{ n: number }>`SELECT count(DISTINCT pid)::int AS n FROM pg_locks WHERE NOT granted AND pid <> pg_backend_pid()`.execute(adminDb);
        if (r.rows[0]!.n >= n) return;
        await new Promise((x) => setTimeout(x, 50));
      }
      throw new Error(`expected ${n} requests waiting on a lock`);
    };
    let both: Promise<Array<Awaited<ReturnType<typeof call>>>> = Promise.resolve([]);
    // the general manager's close is held inside its transaction once it has locked and counted the drawer: its audit entry waits for this lock
    await adminDb.transaction().execute(async (t) => {
      await sql`LOCK TABLE audit_log IN SHARE MODE`.execute(t);
      const closing = Promise.resolve(call('POST', u(b, `cashier/sessions/${drawerId}/close`), b.gm.h, { counted: '6000', note: 'Cashier went home' }));   // sent now, not when awaited
      await waiting(1);
      // the cashier, still at the desk, takes 10,000 more cash into the drawer being counted
      const paying = Promise.resolve(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: '10000' }, key()));
      await waiting(2);
      both = Promise.all([closing, paying]);
    });
    const [closed, paid] = await both;
    expect(closed!.statusCode, closed!.body).toBe(200);
    expect(paid!.statusCode, paid!.body).toBe(409); expect(paid!.json().code).toBe('NO_OPEN_SESSION');
    const cash = await sql<{ s: string }>`SELECT coalesce(sum(amount_minor), 0)::text AS s FROM payment WHERE cashier_session_id = ${drawerId} AND status = 'CAPTURED' AND method = 'CASH'`.execute(adminDb);
    expect(cash.rows[0]!.s).toBe('500000');                                                   // only the 5,000 counted
    expect(await drawer(b, drawerId, b.gm.h)).toMatchObject({ status: 'CLOSED', variance: { amount: '0.00' } });
  });

  it('paid twice: the second payment is cancelled while its refund was waiting, and the bill closes', async () => {
    const b = await branch(); const g = await guestPaidInFull(b, CARD());
    const twice = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { ...CARD(), amount: '12000' }, key()), 201);
    await setBd(b, '2026-11-08');
    const r = await ok(ask(b, twice.payment.id, { kind: 'REFUND', amount: '12000', method: 'WALLET', counterparty: '0300 0000000', reason: 'Paid twice' }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}));
    expect((await folio(b, g.id)).folio.status).toBe('OPEN');                                                          // a refund is still to be paid from it
    await ok(voidIt(b, twice.payment.id, b.finance.hm, 'The second slip never went through'));
    const f = await folio(b, g.id);
    expect(f.folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } }); expect(f.requests.find((x: any) => x.id === r.id).status).toBe('REJECTED');
  });

  it('a closed bill: the desk asks, finance approves, the bill opens with what the guest owes, and closes itself once it is paid', async () => {
    const b = await branch(); const g = await guestPaidInFull(b, CARD());
    await setBd(b, '2026-11-08');
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}));
    expect((await folio(b, g.id)).folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
    await code(ask(b, g.paymentId, { kind: 'REFUND', amount: '100', method: 'CASH', reason: 'Goodwill' }), 409, 'FOLIO_NOT_OPEN');   // a refund still needs the bill opened first
    const q = await ok(ask(b, g.paymentId, { kind: 'VOID', reason: 'Card slip belongs to another guest' }), 201);
    expect((await ok(call('GET', '/v1/refund-requests', b.finance.hm))).items.find((x: any) => x.id === q.id).cancel).toMatchObject({ can: true, reopensBill: true, balanceAfter: { amount: '36000.00' }, drawer: null });
    await ok(call('POST', `/v1/refund-requests/${q.id}/approve`, b.finance.hm, {}));
    expect((await folio(b, g.id)).folio).toMatchObject({ status: 'OPEN', balance: { amount: '36000.00' }, closedAt: null });
    await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, CARD(), key()), 201);
    expect((await folio(b, g.id)).folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
    await clean(b);
  });

  it('a transfer that settles a reopened bill closes it when finance verifies it, not before', async () => {
    const b = await branch(); const g = await guestPaidInFull(b, CARD());
    await setBd(b, '2026-11-08'); await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}));
    await ok(voidIt(b, g.paymentId, b.bfm.hm));
    const p = await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'BANK_TRANSFER', amount: '36000', reference: 'IBFT-5512', counterparty: 'Meezan Bank' }, key()), 201);
    expect((await folio(b, g.id)).folio.status).toBe('OPEN');
    await ok(call('POST', u(b, `payments/${p.payment.id}/verify`), b.finance.hm, { approve: true }));
    expect((await folio(b, g.id)).folio).toMatchObject({ status: 'CLOSED', balance: { amount: '0.00' } });
  });

  it('finance reopens a closed bill with a reason and closes it again; the desk and a branch finance manager cannot reopen it', async () => {
    const b = await branch(); const g = await guestPaidInFull(b, CARD());
    await setBd(b, '2026-11-08'); await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}));
    const id = (await folio(b, g.id)).folio.id; const act = (what: string, h: Record<string, string>, body?: unknown) => call('POST', u(b, `folios/${id}/${what}`), h, body);
    await code(act('reopen', b.desk.hm, { reason: 'Please' }), 403, 'PERMISSION_DENIED'); await code(act('reopen', b.bfm.hm, { reason: 'Please' }), 403, 'PERMISSION_DENIED');
    await ok(act('reopen', b.finance.hm, { reason: 'Guest was overcharged' }));
    expect((await folio(b, g.id)).folio.status).toBe('OPEN');
    await code(act('close', b.bfm.h), 403, 'PERMISSION_DENIED');
    await ok(act('close', b.finance.h));
    expect((await folio(b, g.id)).folio).toMatchObject({ status: 'CLOSED', closedAt: expect.any(String) });
  });
});
