import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { OperationsService } from '../src/jobs/operations.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>, B: Awaited<ReturnType<typeof provision>>;
const START = Date.parse('2026-11-01T06:00:00Z');
const after = (min: number) => testClock.set(START + min * 60_000);
const round = () => app.get(PlatformJobs).expireHolds();
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'holds-a'); B = await provision(app, 'holds-b'); });
afterAll(async () => { testClock.reset(); await app.close(); });
beforeEach(async () => { testClock.reset(); await round().catch(() => undefined); after(0); });      // whatever earlier tests left behind is out of the way

const free = async (h: Hotel) => (await h.day('STD', '2026-11-05')).held;
let k = 0;
const pay = (h: Hotel, id: string, body: object) => h.call('POST', h.u(`reservations/${id}/payments`), body, { ...h.O, 'idempotency-key': `hold-pay-${++k}-${Date.now()}` });

describe('a hold lets go of its rooms when its time is up', () => {
  it('for every business, by the clock, without anybody signed in; a hold with time left stays', async () => {
    const a = await hotel(app, T), b = await hotel(app, B); const x = await a.book({ holdMinutes: 30 }), y = await b.book({ holdMinutes: 30 }), later = await a.book({ holdMinutes: 90 });
    after(29); expect(await round()).toEqual({ expired: 0, waiting: 0 });
    after(30); expect(await round()).toEqual({ expired: 2, waiting: 0 });
    expect([await a.status(x.id), await b.status(y.id), await a.status(later.id)]).toEqual(['CANCELLED', 'CANCELLED', 'OPTION']);
    expect([await free(a), await free(b)]).toEqual([1, 0]); expect(await a.check()).toEqual({ issues: [], ledger: [] });
    const h = await adminDb.selectFrom('reservation_history').select(['action', 'actor_id', 'details']).where('reservation_id', '=', x.id).orderBy('occurred_at', 'desc').executeTakeFirstOrThrow();
    expect(h).toMatchObject({ action: 'EXPIRE', actor_id: null, details: { code: 'OPTION_EXPIRED' } });
    expect((await adminDb.selectFrom('outbox_event').select('event_type').where('aggregate_id', '=', x.id).execute()).map((e) => e.event_type)).toContain('OptionExpired');
    expect(await round()).toEqual({ expired: 0, waiting: 0 });
  });

  it('two servers at once let go of each hold once', async () => {
    const h = await hotel(app, T, { std: 5 }); for (let k = 0; k < 5; k++) await h.book({ holdMinutes: 30 });
    after(31); const r = await Promise.all([round(), round(), round()]);
    expect(r.reduce((n, x) => n + x.expired, 0)).toBe(5); expect(await free(h)).toBe(0); expect(await h.check()).toEqual({ issues: [], ledger: [] });
  });

  it('one booking that cannot be released does not hold up the others, and is reported', async () => {
    const h = await hotel(app, T), ok = await hotel(app, B); const bad = await h.book({ arrival: '2026-11-10', departure: '2026-11-11', holdMinutes: 30 }), good = await h.book({ holdMinutes: 60 }), other = await ok.book({ holdMinutes: 60 });
    await adminDb.updateTable('inventory_day').set({ held: 0 }).where('property_id', '=', h.pid).where('business_date', '=', '2026-11-10').execute();
    after(61); await expect(round()).rejects.toThrow(/counters are lower than expected/);
    expect([await h.status(bad.id), await h.status(good.id), await ok.status(other.id)]).toEqual(['OPTION', 'CANCELLED', 'CANCELLED']);
    const ops = app.get(OperationsService); after(70); const n = await ops.numbers(); expect(n.holds.overdue).toBeGreaterThanOrEqual(1); expect(ops.alarms(n).some((x) => x.startsWith('HOLDS_LATE'))).toBe(true);
    await adminDb.updateTable('inventory_day').set({ held: 1 }).where('property_id', '=', h.pid).where('room_type_id', '=', h.rt.STD!).where('business_date', '=', '2026-11-10').execute();
    expect((await round()).expired).toBe(1);
  });
});

describe('a hold with money on it is left for a person', () => {
  it('a deposit keeps the room past the end of the hold; the night audit says so; given back, the hold lets go', async () => {
    const h = await hotel(app, T); await h.openCash(); const b = await h.book({ holdMinutes: 30 });
    const p = await h.ok(pay(h, b.id, { method: 'CASH', kind: 'DEPOSIT', amount: '5000' }));
    after(31); expect(await round()).toEqual({ expired: 0, waiting: 1 }); expect(await h.status(b.id)).toBe('OPTION'); expect(await free(h)).toBe(1);
    const st = await h.ok(h.call('GET', h.u('night-audit/status')));
    expect(st.exceptions.find((x: any) => x.kind === 'HOLD_WITH_MONEY')).toMatchObject({ severity: 'WARNING', count: 1, items: [{ confirmationNo: b.no, arrival: '2026-11-05' }] });
    const ops = app.get(OperationsService); after(60); expect((await ops.numbers()).holds).toMatchObject({ overdue: 0, waitingForStaff: 1 });
    await adminDb.updateTable('payment').set({ status: 'VOIDED' }).where('id', '=', p.payment.id).execute();
    expect(await round()).toEqual({ expired: 1, waiting: 0 }); expect(await h.status(b.id)).toBe('CANCELLED');
  });

  it('a bank transfer that waits to be checked counts as money; one that turns out false does not', async () => {
    const h = await hotel(app, T); const b = await h.book({ holdMinutes: 30 });
    const p = await h.ok(pay(h, b.id, { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '10000', reference: 'IBFT-9', counterparty: 'HBL' }));
    after(31); expect(await round()).toEqual({ expired: 0, waiting: 1 });
    const mgr = await addUser(T.tenantId, 'mgr@holds.test'); await assignRole(T.tenantId, mgr, 'property_admin', 'PROPERTY', h.pid);
    await h.ok(h.call('POST', h.u(`payments/${p.payment.id}/verify`), { approve: false, note: 'Not on the statement' }, as(T.tenantId, mgr, { mfa: true })));
    expect(await round()).toEqual({ expired: 1, waiting: 0 });
  });

  it('confirming a paid hold after its time works as before', async () => {
    const h = await hotel(app, T); await h.openCash(); const b = await h.book({ holdMinutes: 30 }); await h.ok(pay(h, b.id, { method: 'CASH', kind: 'DEPOSIT', amount: '5000' }));
    after(45); await round(); await h.ok(h.call('POST', h.u(`reservations/${b.id}/confirm`), {})); expect(await h.status(b.id)).toBe('CONFIRMED');
    expect(await round()).toEqual({ expired: 0, waiting: 0 }); expect(await h.check()).toEqual({ issues: [], ledger: [] });
  });
});
