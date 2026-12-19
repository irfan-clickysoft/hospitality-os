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
const key = () => ({ 'idempotency-key': `ro-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'reopen'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RO${++n}`, name: `Reopen ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof sunset>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@reopen.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W, body: Record<string, unknown> = {}, h = O) => call('POST', u(w, 'night-audit/runs'), h, body);
const folioOf = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
const reopenCheck = (w: W, h = O) => call('GET', u(w, 'night-audit/reopen'), h);
const reopen = (w: W, runId: string, reason = 'Late guest arrived after the audit', h = OM) => call('POST', u(w, 'night-audit/reopen'), h, { runId, reason });
const roomNights = async (w: W, b: { id: string }) => (await folioOf(w, b)).postings.filter((p: any) => p.sourceType === 'ROOM_NIGHT').map((p: any) => [p.businessDate, p.amount.amount, p.reversed]);

describe('reopening the last closed day', () => {
  it('brings the audit’s no-shows back as arrivals, takes their fee off and removes the day’s figures; closing again counts everything once', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const g1 = await book(w, { departure: '2026-11-07' }), late = await book(w), never = await book(w);
    await setBd(w, '2026-11-05'); await checkIn(w, g1, '101');
    at('2026-11-05', '23:40');
    const first = await ok(audit(w));
    expect(await bdOf(w)).toBe('2026-11-06');
    expect((await ok(call('GET', u(w, `reservations/${late.id}`), O))).status).toBe('NO_SHOW');

    // what reopening would do
    const check = await ok(reopenCheck(w));
    expect(check).toMatchObject({ canReopen: true, businessDate: '2026-11-06', reopensTo: '2026-11-05', run: { id: first.id, businessDate: '2026-11-05' }, blockers: [] });
    expect(check.noShows.map((x: any) => [x.reservationId, x.fee.amount]).sort()).toEqual([[late.id, '12000.00'], [never.id, '12000.00']].sort());

    // the owner or a General Manager, with the second factor, a reason and the run they looked at
    await code(reopen(w, first.id, 'Late guest', O), 403, 'MFA_REQUIRED');
    await code(reopen(w, first.id, 'abc'), 400, 'VALIDATION_FAILED');
    await code(reopen(w, '00000000-0000-4000-8000-000000000000'), 409, 'STALE_REOPEN');
    const done = await ok(reopen(w, first.id));
    expect(done).toMatchObject({ businessDate: '2026-11-05', reopenedDay: '2026-11-05', from: '2026-11-06', noShowsKept: [], noShowFeesTakenOff: '24000.00', statsRemoved: 1 });
    expect(done.noShowsBack).toHaveLength(2);
    expect(await bdOf(w)).toBe('2026-11-05');

    // the no-shows are arrivals again with nothing to pay; the in-house guest's night stays on the bill
    for (const b of [late, never]) {
      const r = await ok(call('GET', u(w, `reservations/${b.id}`), O));
      expect(r.status).toBe('CONFIRMED');
      expect((await folioOf(w, b)).folio.balance.amount).toBe('0.00');
    }
    expect(await roomNights(w, g1)).toEqual([['2026-11-05', '12000.00', false]]);
    await code(call('GET', u(w, 'night-audit/reports/2026-11-05'), O), 404, 'NOT_FOUND');
    const st = await ok(call('GET', u(w, 'night-audit/status'), O));
    expect(st).toMatchObject({ businessDate: '2026-11-05', currentRun: null, lastCompleted: null, reopened: { reason: 'Late guest arrived after the audit' } });
    const runs = (await ok(call('GET', u(w, 'night-audit/runs'), O))).items;
    expect(runs[0]).toMatchObject({ id: first.id, status: 'REOPENED', reopenReason: 'Late guest arrived after the audit' });
    const logged = await adminDb.selectFrom('audit_log').select(['reason_code', 'note']).where('tenant_id', '=', T.tenantId).where('action', '=', 'night_audit.reopen').where('resource_id', '=', first.id).executeTakeFirstOrThrow();
    expect(logged).toMatchObject({ reason_code: 'DAY_REOPENED', note: 'Late guest arrived after the audit' });
    await code(reopen(w, first.id), 409, 'NOTHING_TO_REOPEN');                                         // that was the only closed day

    // the late guest arrives; the other one still does not come; the day is closed again
    await checkIn(w, late, '102');
    at('2026-11-05', '23:55');
    const second = await ok(audit(w));
    expect(second.status).toBe('COMPLETED'); expect(await bdOf(w)).toBe('2026-11-06');
    expect(await roomNights(w, g1)).toEqual([['2026-11-05', '12000.00', false]]);                    // not charged twice
    expect(await roomNights(w, late)).toEqual([['2026-11-05', '12000.00', false]]);
    const neverFolio = await folioOf(w, never);
    expect(neverFolio.postings.map((p: any) => [p.txnCode, p.amount.amount])).toEqual([['NOSHOW_FEE', '12000.00'], ['NOSHOW_FEE', '-12000.00'], ['NOSHOW_FEE', '12000.00']]);
    expect(neverFolio.folio.balance.amount).toBe('12000.00');
    const rep = await ok(call('GET', u(w, 'night-audit/reports/2026-11-05'), O));
    expect(rep.runId).toBe(second.id);
    expect(rep.occupancy).toMatchObject({ roomsSold: 2 }); expect(rep.movement).toMatchObject({ arrivals: 2, noShows: 1 });
    expect(rep.revenue).toMatchObject({ room: { amount: '24000.00' }, fees: { amount: '12000.00' } });
    expect(await adminDb.selectFrom('daily_property_stats').select('run_id').where('property_id', '=', w.pid).execute()).toEqual([{ run_id: second.id }]);
    await expect(adminDb.deleteFrom('daily_revenue_line').where('property_id', '=', w.pid).execute()).rejects.toThrow(/append-only/);   // the new day's figures are fixed again
    await expect(adminDb.updateTable('night_audit_run').set({ status: 'COMPLETED' }).where('id', '=', first.id).execute()).rejects.toThrow(/reopened/);
    expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
    expect((await ok(call('GET', u(w, 'inventory-check'), O))).issues).toEqual([]);
  });

  it('is refused once anything is recorded on the next day, and is for the owner or a General Manager only', async () => {
    const w = await sunset(); const admin = await staff(w, 'property_admin'); const gm = await staff(w, 'general_manager');
    at('2026-11-05', '10:00');
    await code(reopenCheck(w).then(async (r) => { expect(r.json()).toMatchObject({ canReopen: false, blockers: [{ kind: 'NOTHING_CLOSED' }] }); return reopen(w, '00000000-0000-4000-8000-000000000000'); }), 409, 'NOTHING_TO_REOPEN');
    const g1 = await book(w, { departure: '2026-11-07' }); await setBd(w, '2026-11-05'); await checkIn(w, g1, '101');
    at('2026-11-05', '23:40'); const run = await ok(audit(w));
    await code(reopen(w, run.id, 'Wrong day closed', admin.hm), 403, 'PERMISSION_DENIED');          // a property admin may override the audit but not undo it
    const fid = (await folioOf(w, g1)).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O, { txnCode: 'FNB', amount: '800', description: 'Breakfast' }), 201);   // dated the 6th
    const check = await ok(reopenCheck(w, gm.h));
    expect(check).toMatchObject({ canReopen: false, blockers: [{ kind: 'POSTINGS', count: 1 }] });
    const refused = await code(reopen(w, run.id, 'Wrong day closed', gm.hm), 409, 'REOPEN_BLOCKED');
    expect(refused.blockers).toEqual([{ kind: 'POSTINGS', count: 1 }]);
    expect(await bdOf(w)).toBe('2026-11-06');
    expect((await ok(call('GET', u(w, 'night-audit/reports/2026-11-05'), O))).runId).toBe(run.id);   // nothing changed

    // a General Manager on another branch with nothing yet on the next day
    const w2 = await sunset(); const gm2 = await staff(w2, 'general_manager');
    at('2026-11-05', '10:00'); await setBd(w2, '2026-11-05');
    at('2026-11-05', '23:40'); const r2 = await ok(audit(w2));
    const s = await ok(call('POST', u(w2, 'cashier/sessions'), O, { openingFloat: '0' }), 201);        // a drawer opened on the 6th
    expect((await ok(reopenCheck(w2, gm2.h))).blockers).toEqual([{ kind: 'CASHIER', count: 1 }]);
    await ok(call('POST', u(w2, `cashier/sessions/${s.id}/close`), O, { counted: '0' }));
    expect((await ok(reopenCheck(w2, gm2.h))).blockers).toEqual([{ kind: 'CASHIER', count: 1 }]);      // counted on the 6th: still the 6th's
  });

  it('a guest who leaves early on the reopened day, or whose check-in is undone, does not pay for the night the audit had charged', async () => {
    const w = await sunset();
    at('2026-11-04', '10:00');
    const stay = await book(w, { arrival: '2026-11-04', departure: '2026-11-08' });
    await setBd(w, '2026-11-04'); await checkIn(w, stay, '101');
    at('2026-11-04', '23:40'); await ok(audit(w));
    at('2026-11-05', '10:00');
    const walkIn = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, walkIn, '102');
    at('2026-11-05', '23:40'); const run = await ok(audit(w));
    expect(await roomNights(w, stay)).toEqual([['2026-11-04', '12000.00', false], ['2026-11-05', '12000.00', false]]);
    await ok(reopen(w, run.id, 'Room 101 left this morning; 102 never stayed'));

    // 101 actually left on the 5th: the night of the 5th comes off
    const out = await ok(call('POST', u(w, `reservations/${stay.id}/rooms/${stay.line}/check-out`), OM, { reason: 'Left in the morning, not checked out', balanceReason: 'test: settled elsewhere' }));
    expect(out.checkOut.earlyDeparture).toBe(true);
    expect(await roomNights(w, stay)).toEqual([['2026-11-04', '12000.00', false], ['2026-11-05', '12000.00', true]]);
    expect((await folioOf(w, stay)).folio.balance.amount).toBe('12000.00');
    // 102 was checked in by mistake: undoing it takes the night off too
    await ok(call('POST', u(w, `reservations/${walkIn.id}/rooms/${walkIn.line}/undo-check-in`), O, { reason: 'Checked in to the wrong booking' }));
    expect(await roomNights(w, walkIn)).toEqual([['2026-11-05', '12000.00', true]]);
    expect((await folioOf(w, walkIn)).folio.balance.amount).toBe('0.00');
    expect((await ok(call('GET', u(w, 'folio-check'), O))).ok).toBe(true);
    at('2026-11-05', '23:50'); await ok(audit(w));
    expect(await roomNights(w, stay)).toHaveLength(2);                                                 // the guest who left is not charged again
  });
});
