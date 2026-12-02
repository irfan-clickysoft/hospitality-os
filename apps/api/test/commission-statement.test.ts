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

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'comstat'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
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

describe('monthly commission statement', () => {
  it('lists a month\'s commission by source with what is settled and open, to print or open in Excel', async () => {
    const w = await hotel(); await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    await ok(call('PUT', u(w, 'commission/rates/OTA_BOOKING_COM'), O, { pct: 10, settlement: 'WE_PAY', effectiveFrom: '2026-11-01' })); await ok(call('PUT', u(w, 'commission/rates/OTA_AIRBNB'), O, { pct: 15, settlement: 'THEY_DEDUCT', effectiveFrom: '2026-11-01' }));
    await stay(w, 'OTA_BOOKING_COM', '2026-11-05', '2026-11-07', '101'); await stay(w, 'OTA_AIRBNB', '2026-11-05', '2026-11-07', '103'); await stay(w, 'OTA_BOOKING_COM', '2026-11-08', '2026-11-10', '102');       // the business date only moves forward
    await ok(call('POST', u(w, 'commission/accrue'), O), 201);
    // Booking.com's invoice for the month is 4,900 against 4,800 accrued
    const bk = (await ok(call('GET', u(w, 'commission/accruals?source=OTA_BOOKING_COM'), O))).items.map((x: any) => x.id) as string[];
    await ok(call('POST', u(w, 'commission/settle'), OM, { ids: bk, how: 'PAID', method: 'CARD_SLIP', actual: '4900', reference: 'BKG-NOV' }), 201);
    const st = await ok(call('GET', u(w, 'commission/statement?month=2026-11'), O));
    expect(st.total).toMatchObject({ stays: 3, commission: '8400.00', settled: '4800.00', owed: '3600.00' });
    const b = st.sections.find((s: any) => s.source === 'OTA_BOOKING_COM'); expect(b).toMatchObject({ label: 'Booking.com', stays: 2, base: '48000.00', commission: '4800.00', settled: '4800.00', owed: '0.00' }); expect(b.settlements).toEqual([expect.objectContaining({ reference: 'BKG-NOV', how: 'PAID', accrued: '4800.00', paid: '4900.00', difference: '100.00' })]);
    expect(b.rows[0]).toMatchObject({ pct: 10, amount: '2400.00', status: 'SETTLED', reference: 'BKG-NOV' });
    expect(st.sections.find((s: any) => s.source === 'OTA_AIRBNB')).toMatchObject({ stays: 1, commission: '3600.00', owed: '3600.00', settlements: [] });
    // one source, and a month with nothing
    expect((await ok(call('GET', u(w, 'commission/statement?month=2026-11&source=OTA_AIRBNB'), O))).sections).toHaveLength(1); expect((await ok(call('GET', u(w, 'commission/statement?month=2026-12'), O))).sections).toHaveLength(0);
    await code(call('GET', u(w, 'commission/statement?month=2026-13'), O), 400, 'VALIDATION_FAILED');
    // the printable page and the spreadsheet
    const html = await call('GET', u(w, 'commission/statement/print?month=2026-11'), O); expect(html.statusCode).toBe(200); expect(html.headers['content-type']).toContain('text/html'); expect(html.headers['content-security-policy']).toContain("default-src 'none'");
    for (const x of ['COMMISSION STATEMENT', 'Booking.com', 'Airbnb', 'BKG-NOV', '8,400.00', '3,600.00']) expect(html.body).toContain(x); expect(html.body).not.toContain('<script');
    const csv = await call('GET', u(w, 'commission/statement/csv?month=2026-11'), O); expect(csv.statusCode).toBe(200); expect(csv.headers['content-type']).toContain('text/csv'); expect(csv.headers['content-disposition']).toContain('commission-2026-11.csv');
    const lines = csv.body.replace(/^\uFEFF/, '').trim().split('\r\n'); expect(lines).toHaveLength(4); expect(lines[0]).toContain('Source,Booking,Guest'); expect(lines.filter((l: string) => l.startsWith('Booking.com'))).toHaveLength(2); expect(lines.find((l: string) => l.startsWith('Airbnb'))).toContain('3600.00');
    // people without finance access cannot read it
    const fd = await addUser(T.tenantId, `fd${++n}@comstat.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid); await code(call('GET', u(w, 'commission/statement?month=2026-11'), as(T.tenantId, fd)), 403, 'PERMISSION_DENIED');
  });
});
