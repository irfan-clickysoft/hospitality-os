import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RevenueProtectScheduler } from '../src/revenue-protect/followup.service.js';
import { p1Kit } from './p1-kit.js';

// Phase 2 D8 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): a no-show risk score from the guest's history, the booking's source and its lead time.
// Each booking is scored when it is made, from the guest's own record at the branch and from how the branch's own bookings with the same source and a lead time
// in the same band have ended. A payment policy can be aimed at the risky ones, and their follow-up runs sooner. Nothing here refuses or cancels a booking.
const K = p1Kit('d8risk');
const { call, ok, code, at, hotel, u, setBd, staff, guest, book, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);

type W = Awaited<ReturnType<typeof hotel>>;
type Factor = { factor: string; points: number; params?: Record<string, unknown> };
const rp = (w: W, tail: string) => u(w, `revenue-protect/${tail}`);
const mark = (id: string, status: string) => adminDb.updateTable('reservation').set({ status: status as never }).where('id', '=', id).execute();

describe('no-show risk', () => {
  let w: W, GM: Record<string, string>, noShowGuest: string, regular: string, policyId: string;

  it('counts how the branch’s own bookings ended, per source and lead time, leaving out walk-ins and cancelled ones', async () => {
    w = await hotel({ rooms: 8 }); GM = await staff(w, 'general_manager');
    const s = await ok(call('GET', rp(w, 'settings'), K.k.O));
    expect(s.risk).toMatchObject({ historyDays: 365, minSample: 20, highRatePct: 15 });
    await ok(call('PUT', rp(w, 'settings'), K.k.OM, { risk: { ...s.risk, minSample: 5 } }));
    expect((await ok(call('GET', rp(w, 'no-show-rates'), K.k.O))).overall).toEqual({ noShows: 0, total: 0, rate: null });

    // booked on 1 November for 3 to 7 November: two to five days ahead
    at('2026-11-01', '10:00');
    noShowGuest = await guest(); regular = await guest();
    const web: string[] = [], phone: string[] = [];
    for (let k = 0; k < 10; k++) { const d = `2026-11-0${3 + (k % 4)}`; web.push((await book(w, { source: 'WEBSITE', arrival: d, departure: `2026-11-0${4 + (k % 4)}`, guestId: k === 0 ? noShowGuest : undefined })).id); }
    for (let k = 0; k < 12; k++) { const d = `2026-11-0${3 + (k % 4)}`; phone.push((await book(w, { source: 'PHONE', arrival: d, departure: `2026-11-0${4 + (k % 4)}`, guestId: k === 0 ? regular : undefined })).id); }
    for (const id of web.slice(0, 4)) await mark(id, 'NO_SHOW');
    for (const id of web.slice(4)) await mark(id, 'CHECKED_OUT');
    for (const id of phone) await mark(id, 'CHECKED_OUT');
    await mark(phone[10]!, 'CANCELLED');
    await adminDb.updateTable('reservation').set({ source: 'WALK_IN' }).where('id', '=', phone[11]!).execute();
    await setBd(w, '2026-11-10');

    const r = await ok(call('GET', rp(w, 'no-show-rates'), K.k.O));
    expect(r).toMatchObject({ from: '2025-11-11', to: '2026-11-10', minSample: 5, highRatePct: 15, points: { source: 15, leadTime: 10 }, overall: { noShows: 4, total: 20, rate: 20 } });
    expect(r.bySource).toEqual([
      { key: 'PHONE', noShows: 0, total: 10, rate: 0, counts: false },
      { key: 'WEBSITE', noShows: 4, total: 10, rate: 40, counts: true },
    ]);
    expect(r.byLead.map((b: { key: string; total: number; rate: number | null; counts: boolean }) => [b.key, b.total, b.rate, b.counts])).toEqual([
      ['D0_1', 0, null, false], ['D2_7', 20, 20, true], ['D8_30', 0, null, false], ['D31_90', 0, null, false], ['D91_PLUS', 0, null, false],
    ]);
    // the desk can see the rates; settings stay with managers
    expect((await call('GET', rp(w, 'no-show-rates'), await staff(w, 'front_desk_agent'))).statusCode).toBe(200);
  });

  it('scores each booking when it is made, and a policy aimed at risky bookings asks them for more', async () => {
    const d = await ok(call('POST', rp(w, 'policies'), GM, { key: 'risky', name: 'Risky bookings pay in full', conditions: { riskLevels: ['HIGH', 'CRITICAL'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 24 } } }), 201);
    await ok(call('POST', rp(w, `policies/${d.id}/publish`), K.k.OM)); policyId = d.id;
    at('2026-11-10', '10:00');

    // a guest with a no-show here, booking on the website four days ahead: 25 + 15 + 10
    const risky = await book(w, { source: 'WEBSITE', arrival: '2026-11-14', departure: '2026-11-16', guestId: noShowGuest });
    const v = await ok(call('GET', rp(w, `bookings/${risky.id}`), K.k.O));
    expect(v.bookedRisk).toMatchObject({ level: 'HIGH', score: 50 });
    expect(v.bookedRisk.factors).toEqual([
      { factor: 'PRIOR_NO_SHOW', points: 25 },
      { factor: 'NO_SHOW_PRONE_SOURCE', points: 15, params: { source: 'WEBSITE', rate: 40, of: 10 } },
      { factor: 'NO_SHOW_PRONE_LEAD_TIME', points: 10, params: { band: 'D2_7', rate: 20, of: 20 } },
    ]);
    expect(v.terms[0]).toMatchObject({ basis: 'POLICY', required: { amount: v.value.amount } });
    expect(v.terms[0].detail.policy.key).toBe('risky');
    expect(v.terms[0].detail.explanation.map((e: { code: string }) => e.code)).toContain('RISK_AT_BOOKING');
    expect(v.segment).toBe('HIGH_RISK');
    // the live score adds what has happened since: the advance is outstanding
    expect(v.risk.factors.map((f: Factor) => f.factor)).toEqual(expect.arrayContaining(['PRIOR_NO_SHOW', 'NO_SHOW_PRONE_SOURCE', 'NO_SHOW_PRONE_LEAD_TIME']));

    // a guest who stayed here before, booking by phone: no risky source, and their stay counts for them
    const calm = await book(w, { source: 'PHONE', arrival: '2026-11-20', departure: '2026-11-22', guestId: regular });
    const c = await ok(call('GET', rp(w, `bookings/${calm.id}`), K.k.O));
    expect(c.bookedRisk).toEqual({ level: 'LOW', score: 0, factors: [{ factor: 'RETURNING_GUEST', points: -10, params: { stays: 1 } }] });
    expect(c.terms[0].basis).toBe('RATE_PLAN');
    expect(c.segment).not.toBe('HIGH_RISK');
    expect(c.risk.factors.map((f: Factor) => f.factor)).toContain('RETURNING_GUEST');
  });

  it('the policy simulator shows the risk a booking like it would carry', async () => {
    const base = { roomTypeId: w.rt, ratePlanId: w.bar, arrival: '2026-11-14', departure: '2026-11-16', source: 'WEBSITE', channel: 'DIRECT' };
    const hi = await ok(call('POST', rp(w, 'policies/simulate'), K.k.O, { ...base, guestClasses: ['PRIOR_NO_SHOW'] }));
    expect(hi.terms.risk).toMatchObject({ level: 'HIGH', score: 50 });
    expect(hi.terms.policy.key).toBe('risky');
    const mid = await ok(call('POST', rp(w, 'policies/simulate'), K.k.O, { ...base, guestClasses: ['NEW'] }));
    expect(mid.terms.risk).toMatchObject({ level: 'MEDIUM', score: 25 });
    expect(mid.terms.policy).toBeNull();
    expect(mid.candidates.find((x: { name: string }) => x.name === 'Risky bookings pay in full').failed).toEqual(['riskLevels']);
  });

  it('checks the settings and conditions it is given', async () => {
    const s = await ok(call('GET', rp(w, 'settings'), K.k.O));
    await code(call('PUT', rp(w, 'settings'), K.k.OM, { risk: { ...s.risk, minSample: 2 } }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', rp(w, 'settings'), K.k.OM, { risk: { ...s.risk, highRatePct: 0 } }), 400, 'VALIDATION_FAILED');
    await code(call('POST', rp(w, 'policies'), GM, { key: 'none', name: 'No levels', conditions: { riskLevels: [] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 2 } } }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', rp(w, 'settings'), await staff(w, 'front_desk_agent'), { risk: { ...s.risk, minSample: 10 } }), 403, 'PERMISSION_DENIED');
  });

  it('runs a risky booking’s follow-up sooner', async () => {
    // every other booking owes its first night by the next day; the risky ones still owe it all
    const adv = await ok(call('POST', rp(w, 'policies'), GM, { key: 'advance', name: 'First night in advance', requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 } } }), 201);
    await ok(call('POST', rp(w, `policies/${adv.id}/publish`), K.k.OM));
    const s = await ok(call('GET', rp(w, 'settings'), K.k.O));
    await ok(call('PUT', rp(w, 'settings'), K.k.OM, { followUp: { ...s.followUp, active: true, autoEmail: false } }));
    at('2026-11-10', '12:00');
    const risky = await book(w, { source: 'WEBSITE', arrival: '2026-11-15', departure: '2026-11-16', guestId: noShowGuest });
    const plain = await book(w, { source: 'WEBSITE', arrival: '2026-11-15', departure: '2026-11-16' });
    at('2026-11-10', '12:40');
    await K.k.app.get(RevenueProtectScheduler).round();
    const tasks = (id: string) => adminDb.selectFrom('rp_task').select(['step_key', 'segment']).where('reservation_id', '=', id).execute();
    expect((await ok(call('GET', rp(w, `bookings/${risky.id}`), K.k.O))).segment).toBe('HIGH_RISK');
    expect(await tasks(risky.id)).toEqual([{ step_key: 'remind-1', segment: 'HIGH_RISK' }]);       // reminded after 30 minutes, not an hour
    expect(await tasks(plain.id)).toEqual([]);
    at('2026-11-10', '13:05');
    await K.k.app.get(RevenueProtectScheduler).round();
    expect(await tasks(plain.id)).toEqual([{ step_key: 'remind-1', segment: 'FUTURE' }]);
  });

  it('without risk levels in the plan, bookings carry no score and a policy aimed at one never applies', async () => {
    await adminDb.insertInto('revenue_protect_plan').values({ tenant_id: K.k.T.tenantId, tier: 'BASIC', features_on: ['RP_POLICIES'], set_by: K.k.T.ownerUserId }).execute();
    try {
      await code(call('GET', rp(w, 'no-show-rates'), K.k.O), 403, 'NOT_IN_PLAN');
      const b = await book(w, { source: 'WEBSITE', arrival: '2026-11-21', departure: '2026-11-22', guestId: noShowGuest });
      const t = (await adminDb.selectFrom('reservation_payment_terms').select(['terms']).where('reservation_id', '=', b.id).executeTakeFirstOrThrow()).terms as { policy: { key: string }; risk?: unknown };
      expect(t.policy.key).toBe('advance');                                                       // not the risky one, though this guest has a no-show here
      expect(t.risk).toBeUndefined();
    } finally { await adminDb.deleteFrom('revenue_protect_plan').where('tenant_id', '=', K.k.T.tenantId).execute(); }
  });
});
