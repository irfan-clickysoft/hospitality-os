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
const key = () => ({ 'idempotency-key': `gb-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'grpt'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GB${++n}`, name: `GroupBill ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  return { pid, rt };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const _unused = async (c: string) => { const r = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', (j) => j.onRef('a.id', '=', 'e.account_id').onRef('a.tenant_id', '=', 'e.tenant_id')).select((e) => e.fn.sum('e.debit_minor').as('dr')).select((e) => e.fn.sum('e.credit_minor').as('cr')).where('e.tenant_id', '=', T.tenantId).where('a.code', '=', c).executeTakeFirstOrThrow(); return BigInt(r.dr ?? 0) - BigInt(r.cr ?? 0); };

describe('group blocks and pickup report', () => {
  it('lists each group with what it holds, has taken, is waiting for and gave back, and flags the ones near their cutoff with little taken', async () => {
    const w = await hotel(); at('2026-11-02', '10:00'); await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', w.pid).execute();
    const mk = async (name: string, cutoff: string, rooms: number, a: string, d: string) => (await ok(call('POST', u(w, 'groups'), O, { name, contactName: 'Contact Person', cutoffDate: cutoff, blocks: [{ roomTypeId: w.rt, arrival: a, departure: d, rooms }] }), 201)).id as string;
    const g1 = await mk('Malik wedding', '2026-11-06', 4, '2026-11-20', '2026-11-22'); const g2 = await mk('Ali tour', '2026-11-25', 2, '2026-11-30', '2026-12-02'); const g3 = await mk('Cancelled party', '2026-11-10', 1, '2026-11-26', '2026-11-27');
    const book = async (g: string, a: string, d: string) => { const q = (await call('POST', u(w, 'quotes'), O, { arrival: a, departure: d, adults: 2, channel: 'PHONE', groupId: g })).json(); const gu = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7700000 + n).slice(-7)}`, nationality: 'PK' }), 201);
      return ok(call('POST', u(w, `groups/${g}/reservations`), O, { guestId: gu.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201); };
    await book(g1, '2026-11-20', '2026-11-22');                                                                                        // 2 of 8 room-nights
    await ok(call('POST', u(w, `groups/${g3}/cancel`), O), 201);
    const rpt = (q = '') => ok(call('GET', u(w, `insights/group-pickup?from=2026-11-01&to=2026-12-31${q}`), O));
    const r = await rpt(); const row = (code: string) => r.rows.find((x: any) => x.name === code);
    expect(r.rows.map((x: any) => x.name)).toEqual(['Malik wedding', 'Ali tour']);                                                        // the cancelled group is left out by default
    expect(row('Malik wedding')).toMatchObject({ code: 'GRP-0001', held: 8, picked: 2, waiting: 6, given: 0, pickupPct: 25, daysLeft: 4, bookings: 1, state: 'At risk' });
    expect(row('Ali tour')).toMatchObject({ held: 4, picked: 0, waiting: 4, daysLeft: 23, state: 'On track' });
    const k = (key: string) => r.kpis.find((x: any) => x.key === key).value; expect(k('groups')).toBe(2); expect(k('held')).toBe(12); expect(k('taken')).toBe(2); expect(k('waiting')).toBe(10); expect(k('risk')).toBe(1); expect(k('pct')).toBeCloseTo(16.7, 1);
    expect(Number(row('Malik wedding').revenue)).toBeGreaterThan(0);
    // everything, including the cancelled group (all its room-nights were given back)
    const all = await rpt('&view=ALL'); expect(all.rows.find((x: any) => x.name === 'Cancelled party')).toMatchObject({ held: 1, picked: 0, waiting: 0, given: 1, state: 'Cancelled' });
    // releasing the wedding's unused rooms: nothing waiting, six given back
    await ok(call('POST', u(w, `groups/${g1}/release`), O), 201); expect((await rpt()).rows.find((x: any) => x.name === 'Malik wedding')).toMatchObject({ waiting: 0, given: 6, state: 'Fully taken or released' });
    // only blocks that overlap the dates asked for
    expect((await ok(call('GET', u(w, 'insights/group-pickup?from=2026-12-10&to=2026-12-31'), O))).rows).toHaveLength(0);
    // who may read it
    const hk = await addUser(T.tenantId, `hk${++n}@grpt.test`); await assignRole(T.tenantId, hk, 'housekeeper', 'PROPERTY', w.pid); await code(call('GET', u(w, 'insights/group-pickup?from=2026-11-01&to=2026-12-31'), as(T.tenantId, hk)), 403, 'PERMISSION_DENIED');
    void g2;
  });
});
