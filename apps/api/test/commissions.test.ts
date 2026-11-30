import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { adminDb, as, createTestApp, provision, testClock } from './harness.js';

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

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'otacomm'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `CM${++n}`, name: `Commission ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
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
async function stay(w: W, source: string, arrival: string, departure: string, room: string) {
  await setBd(w, arrival); at(arrival, '12:00');
  const q = (await call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(8100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source, lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  const line = r.lines[0].id as string;
  await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
  await setBd(w, departure); at(departure, '11:00');
  await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
  return r.id as string;
}
const acct = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return BigInt(r.dr ?? 0) - BigInt(r.cr ?? 0); };

describe('OTA and agent commission', () => {
  it('uses the rate in force for each stay, accrues at checkout, and settles by paying against the invoice or by the OTA keeping it', async () => {
    const w = await hotel(); await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    // rates: Booking.com 10% (we pay their invoice); later 12% from 10 Nov; the other OTAs keep 15% out of what they pay us
    await code(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 120, settlement: 'WE_PAY' }), 400, 'VALIDATION_FAILED');
    await ok(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 10, settlement: 'WE_PAY', effectiveFrom: '2026-11-01' })); await ok(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 12, settlement: 'WE_PAY', effectiveFrom: '2026-11-10' }));
    await ok(call('PUT', u(w, 'commission/rates/OTA_OTHER'), O, { pct: 15, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01' }));
    const rates = (await ok(call('GET', u(w, 'commission/rates'), O))).items; expect(rates.find((r: any) => r.source === 'OTA_BOOKING_COM').history.map((h: any) => [h.from, h.pct])).toEqual([['2026-11-10', 12], ['2026-11-01', 10]]);
    // a stay completed under the old rate, then two under the new one (before tax: 2 nights × 12,000)
    await stay(w, 'OTA_BOOKING_COM', '2026-11-05', '2026-11-07', '101');
    const first = await ok(call('POST', u(w, 'commission/accrue'), O), 201); expect(first).toMatchObject({ accrued: 1, total: '2400.00' });                     // 10% of 24,000
    await stay(w, 'OTA_BOOKING_COM', '2026-11-12', '2026-11-14', '102'); await stay(w, 'OTA_OTHER', '2026-11-12', '2026-11-14', '103'); await stay(w, 'WEBSITE', '2026-11-12', '2026-11-14', '104');
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 2, total: '6480.00' });                                            // 12% of 24,000 + 15% of 24,000; the website stay earns none
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 0 });                                                             // once per stay
    const l = await ok(call('GET', u(w, 'commission/accruals'), O)); expect(l.items.map((x: any) => [x.source, x.pct, x.amount]).sort()).toEqual([['OTA_BOOKING_COM', 10, '2400.00'], ['OTA_BOOKING_COM', 12, '2880.00'], ['OTA_OTHER', 15, '3600.00']]);
    expect(l.totalOwed).toBe('8880.00'); expect(l.bySource.find((x: any) => x.source === 'OTA_OTHER').owed).toBe('3600.00');
    expect(await acct('5120')).toBe(888000n); expect(await acct('2020')).toBe(-888000n);                                                                              // expense, and owed
    // a correction while still owed
    const a1 = l.items.find((x: any) => x.pct === 10).id as string;
    await code(call('POST', u(w, `commission/accruals/${a1}/adjust`), O, { amount: '2500', reason: 'Booking.com boost' }), 403, 'MFA_REQUIRED');
    await ok(call('POST', u(w, `commission/accruals/${a1}/adjust`), OM, { amount: '2500', reason: 'Booking.com boost' }), 201); expect(await acct('5120')).toBe(898000n);
    // settling: only the right kind, and Booking.com's invoice (5,500) differs from what we accrued (2,500 + 2,880 = 5,380)
    const bk = (await ok(call('GET', u(w, 'commission/accruals?source=OTA_BOOKING_COM'), O))).items.map((x: any) => x.id) as string[]; const oth = (await ok(call('GET', u(w, 'commission/accruals?source=OTA_OTHER'), O))).items.map((x: any) => x.id) as string[];
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: oth, how: 'PAID', method: 'CARD_SLIP', reference: 'X1' }), 409, 'COMMISSION_WRONG_KIND');
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: bk, how: 'DEDUCTED', reference: 'X2' }), 409, 'COMMISSION_WRONG_KIND');
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: bk, how: 'PAID', reference: 'INV-NOV' }), 422, 'METHOD_REQUIRED');
    const paid = await ok(call('POST', u(w, 'commission/settle'), OM, { ids: bk, how: 'PAID', method: 'CARD_SLIP', actual: '5500', reference: 'BKG-INV-NOV' }), 201); expect(paid).toMatchObject({ stays: 2, accrued: '5380.00', paid: '5500.00', difference: '120.00' });
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: bk, how: 'PAID', method: 'CARD_SLIP', reference: 'again' }), 409, 'COMMISSION_SETTLED');
    await code(call('POST', u(w, 'commission/accruals/' + bk[0] + '/adjust'), OM, { amount: '1', reason: 'too late' }), 409, 'COMMISSION_SETTLED');
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: oth, how: 'DEDUCTED', actual: '3000', reference: 'AGD-NOV' }), 422, 'COMMISSION_DEDUCTED_EXACT');
    await ok(call('POST', u(w, 'commission/settle'), OM, { ids: oth, how: 'DEDUCTED', reference: 'AGD-NOV' }), 201);
    // the books: everything owed is cleared; expense = what Booking.com invoiced + what the other OTA kept; the receivable was reduced by what was kept
    expect(await acct('2020')).toBe(0n); expect(await acct('5120')).toBe(550000n + 360000n); expect(await acct('1210')).toBe(-360000n);
    expect((await ok(call('GET', u(w, 'commission/accruals?status=ACCRUED'), O))).items).toHaveLength(0);
    expect((await ok(call('GET', '/v1/finance/pms', OM))).openExceptions).toBe(0);
  });
});
