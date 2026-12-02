import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `cm-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'otastm'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `CM${++n}`, name: `Commission ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 108 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
async function stay(w: W, source: string, arrival: string, departure: string, room: string, ext: string, out = true) {
  await setBd(w, arrival); at(arrival, '12:00');
  const q = (await call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'OTA' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(8300000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source, externalRef: ext, lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  const line = r.lines[0].id as string;
  await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
  if (out) { await setBd(w, departure); at(departure, '11:00'); await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' })); }
  return r.id as string;
}
const acct = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return BigInt(r.dr ?? 0) - BigInt(r.cr ?? 0); };
describe('OTA statement matching', () => {
  it('matches payout statements and commission invoices to bookings, settles what agrees and shows what does not', async () => {
    const w = await hotel(); await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    await ok(call('PUT', u(w, 'commission/rates/OTA_AIRBNB'), O, { pct: 15, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01' })); await ok(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 10, settlement: 'WE_PAY', effectiveFrom: '2026-11-01' }));
    for (const [ext, room] of [['HMABC1', '101'], ['HMABC2', '102'], ['HMABC3', '103']] as const) await stay(w, 'OTA_AIRBNB', '2026-11-05', '2026-11-07', room, ext);
    await stay(w, 'OTA_BOOKING_COM', '2026-11-08', '2026-11-10', '104', '4411001'); await stay(w, 'OTA_BOOKING_COM', '2026-11-08', '2026-11-10', '105', '4411002');
    await stay(w, 'OTA_AIRBNB', '2026-11-11', '2026-11-13', '106', 'HMABC4', false);                                                       // still in the house: nothing to settle yet
    await ok(call('POST', u(w, 'commission/accrue'), O), 201);
    const M = u(w, 'commission/matching');
    const airbnb = { source: 'OTA_AIRBNB', reference: 'PAYONEER-NOV', rows: [
      { ref: 'HMABC1', guest: 'Guest', gross: '24,000.00', commission: '3,600.00', net: '20,400.00' },       // exact
      { ref: 'hmabc2', commission: '3700' },                                                                    // Airbnb took 100 more than we worked out (reference matched without case)
      { ref: 'ZZZ999', commission: '100' }, { ref: 'HMABC1', commission: '3600' }, { ref: '', commission: '5' }, { ref: 'HMABC4', commission: '3600' }, { ref: 'HMABC3', gross: '24000', net: '20400' }] };     // not found, repeated, blank, not accrued, commission worked out from gross − net
    const pv = await ok(call('POST', `${M}/preview`, O, airbnb), 200);
    expect(pv.rows.map((r: any) => r.status)).toEqual(['MATCHED', 'DIFFERS', 'NOT_FOUND', 'DUPLICATE_IN_FILE', 'INVALID', 'NOT_ACCRUED', 'MATCHED']);
    expect(pv.rows[1]).toMatchObject({ accrued: '3600.00', commission: '3700.00', difference: '100.00' }); expect(pv.rows[6]).toMatchObject({ commission: '3600.00' });
    expect(pv.summary).toMatchObject({ how: 'DEDUCTED', matched: 2, differs: 1, willSettle: 2, statementTotal: '7200.00' });
    expect((await ok(call('POST', `${M}/preview`, O, { ...airbnb, adjust: true }), 200)).summary.willSettle).toBe(3);
    // settling needs the manager's second factor; the exact rows settle, the one that differs is left
    await code(call('POST', M, O, airbnb), 403, 'MFA_REQUIRED');
    const done = await ok(call('POST', M, OM, airbnb), 201); expect(done).toMatchObject({ settled: 2, left: 5, how: 'DEDUCTED', statement: '7200.00' }); expect(done.rows.map((r: any) => r.outcome)).toEqual(['SETTLED', 'LEFT', 'LEFT', 'LEFT', 'LEFT', 'LEFT', 'SETTLED']);
    await code(call('POST', M, OM, airbnb), 409, 'STATEMENT_EXISTS');
    expect(await acct('1210')).toBe(-720000n);                                                                                                   // the receivable shrank by what Airbnb kept
    // a second statement follows Airbnb's figure for the stay that differed: the commission is corrected, then cleared
    const fix = await ok(call('POST', M, OM, { source: 'OTA_AIRBNB', reference: 'PAYONEER-NOV-2', rows: [{ ref: 'HMABC2', commission: '3700' }], adjust: true }), 201); expect(fix.rows[0]).toMatchObject({ status: 'DIFFERS', outcome: 'ADJUSTED_AND_SETTLED' });
    const open = (await ok(call('GET', u(w, 'commission/accruals?status=ACCRUED'), O))).items; expect(open.map((x: any) => x.source)).toEqual(['OTA_BOOKING_COM', 'OTA_BOOKING_COM']);                // only Booking.com's two remain (the in-house guest has no commission yet)
    expect(await acct('1210')).toBe(-1090000n);
    // Booking.com's monthly invoice: we pay it; the invoice total differs from what we worked out, and that difference is expense
    const bkg = { source: 'OTA_BOOKING_COM', reference: 'BKG-INV-NOV', rows: [{ ref: '4411001', commission: '2400' }, { ref: '4411002', commission: '2500' }] };
    const pv2 = await ok(call('POST', `${M}/preview`, O, bkg), 200); expect(pv2.summary).toMatchObject({ how: 'PAID', matched: 1, differs: 1, willSettle: 2 });
    await code(call('POST', M, OM, bkg), 422, 'METHOD_REQUIRED');
    const paid = await ok(call('POST', M, OM, { ...bkg, method: 'CARD_SLIP' }), 201); expect(paid).toMatchObject({ settled: 2, how: 'PAID', statement: '4900.00', difference: '100.00' });
    expect(await acct('5120')).toBe(1580000n);                                                                                                    // Airbnb's three stays (3,600 + 3,700 + 3,600) and Booking.com's invoice 4,900
    // history of what was matched
    const hist = await ok(call('GET', M, O)); expect(hist.items.map((x: any) => x.reference).sort()).toEqual(['BKG-INV-NOV', 'PAYONEER-NOV', 'PAYONEER-NOV-2']); expect(hist.items.find((x: any) => x.reference === 'BKG-INV-NOV')).toMatchObject({ settled: 2, statement: '4900.00', accrued: '4800.00', difference: '100.00' });
  });
});
