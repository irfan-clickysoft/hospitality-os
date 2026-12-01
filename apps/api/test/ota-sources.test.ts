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

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'otasrc'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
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

describe('Airbnb and Agoda as booking sources', () => {
  it('book, earn their own commission rates, and an old "other OTA" booking can be re-tagged until commission rests on it', async () => {
    const w = await hotel(); await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    // each OTA has its own rate and way of settling: Airbnb pays net through Payoneer (15% kept), Agoda wires the net (17% kept); other OTAs earn nothing here
    await ok(call('PUT', u(w, 'commission/rates/OTA_AIRBNB'), O, { pct: 15, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01' })); await ok(call('PUT', u(w, 'commission/rates/OTA_AGODA'), O, { pct: 17, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01' }));
    const rates = (await ok(call('GET', u(w, 'commission/rates'), O))).items; expect(rates.find((r: any) => r.source === 'OTA_AIRBNB').current.pct).toBe(15); expect(rates.find((r: any) => r.source === 'OTA_AGODA').current.pct).toBe(17); expect(rates.find((r: any) => r.source === 'OTA_OTHER').current).toBeNull();
    // bookings carry their own source, and an unknown one is still refused
    const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'OTA' })).json();
    const g = await ok(call('POST', '/v1/guests', O, { fullName: 'Rejected Source', phone: '03005550101', nationality: 'PK' }), 201);
    await code(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'OTA_MADEUP', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 400, 'VALIDATION_FAILED');
    const air = await stay(w, 'OTA_AIRBNB', '2026-11-05', '2026-11-07', '101'); const ago = await stay(w, 'OTA_AGODA', '2026-11-05', '2026-11-07', '102'); const old = await stay(w, 'OTA_OTHER', '2026-11-05', '2026-11-07', '103');
    // an old "other OTA" booking that was really Airbnb: re-tag it before commission is worked out
    const detail = async (id: string) => (await ok(call('GET', u(w, `reservations/${id}`), O)));
    const d0 = await detail(old); expect(d0.source).toBe('OTA_OTHER');
    await code(call('PATCH', u(w, `reservations/${old}`), O, { source: 'NOT_A_SOURCE', version: d0.version }), 400, 'VALIDATION_FAILED');
    const d1 = await ok(call('PATCH', u(w, `reservations/${old}`), O, { source: 'OTA_AIRBNB', version: d0.version })); expect(d1.source).toBe('OTA_AIRBNB');
    // commission: each stay at its own rate on 2 nights × 12,000
    const r = await ok(call('POST', u(w, 'commission/accrue'), O), 201); expect(r).toMatchObject({ accrued: 3, total: '11280.00' });                  // Airbnb 15% on two stays (7,200) + Agoda 17% (4,080)
    const l = await ok(call('GET', u(w, 'commission/accruals'), O)); expect(l.items.filter((x: any) => x.source === 'OTA_AIRBNB').map((x: any) => x.amount)).toEqual(['3600.00', '3600.00']); expect(l.items.find((x: any) => x.source === 'OTA_AGODA')).toMatchObject({ pct: 17, amount: '4080.00' });
    expect(l.bySource.map((x: any) => [x.source, x.owed]).sort()).toEqual([['OTA_AGODA', '4080.00'], ['OTA_AIRBNB', '7200.00']]);
    // once commission rests on a booking its source is fixed
    const d2 = await detail(air); await code(call('PATCH', u(w, `reservations/${air}`), O, { source: 'OTA_AGODA', version: d2.version }), 409, 'SOURCE_LOCKED');
    void ago;
  });
});
