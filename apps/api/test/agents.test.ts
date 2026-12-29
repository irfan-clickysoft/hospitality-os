import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Phase 2, D5 (first part): commission agents, each with their own percentage or fixed amount, on a booking and through to payment.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const key = () => ({ 'idempotency-key': `ag-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'agents'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `AG${++n}`, name: `Agents ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 112 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, rooms: rooms.map((r) => r.id), next: 0 };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const guest = async () => (await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0301${String(8100000 + n).slice(-7)}`, nationality: 'PK' }), 201)).id as string;
async function book(w: W, body: Record<string, unknown>, arrival = '2026-11-05', departure = '2026-11-07', rooms = 1) {
  await setBd(w, arrival); at(arrival, '12:00');
  const q = await ok(call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE' }));
  return call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: Array.from({ length: rooms }, () => ({ quoteToken: q.options[0].quoteToken })), ...body }, key());
}
/** Checks every room in and out. */
async function stay(w: W, b: any, departure = '2026-11-07') {
  for (const l of b.lines) await ok(call('POST', u(w, `reservations/${b.id}/rooms/${l.id}/check-in`), O, { roomId: w.rooms[w.next++], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
  await setBd(w, departure); at(departure, '11:00');
  for (const l of b.lines) await ok(call('POST', u(w, `reservations/${b.id}/rooms/${l.id}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
}
const agent = (name: string, terms: unknown) => ok(call('POST', '/v1/booking-agents', O, { name, phone: '0300 1112223', terms }), 201);
const detail = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}`), O));

describe('commission agents', () => {
  it('keeps a list only the business changes, with a percentage or a fixed amount', async () => {
    const a = await agent('Ali Khan', { kind: 'PERCENT', pct: 10 });
    expect(a).toMatchObject({ name: 'Ali Khan', active: true, terms: { kind: 'PERCENT', pct: 10, amount: null, base: 'ROOM' } });
    expect((await agent('Bilal', { kind: 'PER_BOOKING', amount: '2000' })).terms).toMatchObject({ kind: 'PER_BOOKING', amount: '2000.00', pct: null });
    await code(call('POST', '/v1/booking-agents', O, { name: ' ali KHAN ', terms: { kind: 'PERCENT', pct: 5 } }), 409, 'AGENT_EXISTS');
    for (const terms of [{ kind: 'PERCENT', pct: 0 }, { kind: 'PERCENT', pct: 101 }, { kind: 'PER_NIGHT', amount: '0' }, { kind: 'PER_NIGHT', pct: 5 }, { kind: 'PERCENT', pct: 5, amount: '10' }]) {
      await code(call('POST', '/v1/booking-agents', O, { name: 'Bad terms', terms }), 400, 'VALIDATION_FAILED');
    }
    const picks = (await ok(call('GET', '/v1/booking-agents', O))).items;
    expect(picks.map((x: any) => x.name)).toEqual(['Ali Khan', 'Bilal']); expect(Object.keys(picks[0]).sort()).toEqual(['id', 'name', 'phone']);       // the desk does not see the terms
    const changed = await ok(call('PATCH', `/v1/booking-agents/${a.id}`, O, { terms: { kind: 'PER_NIGHT', amount: '500' } }));
    expect(changed.terms).toMatchObject({ kind: 'PER_NIGHT', pct: null, amount: '500.00' });
    await ok(call('PATCH', `/v1/booking-agents/${a.id}`, O, { active: false }));
    expect((await ok(call('GET', '/v1/booking-agents', O))).items.map((x: any) => x.name)).toEqual(['Bilal']);

    const w = await hotel(); const gmId = await addUser(T.tenantId, 'gm@agents.test'); await assignRole(T.tenantId, gmId, 'general_manager', 'PROPERTY', w.pid); const gm = as(T.tenantId, gmId);
    await code(call('POST', '/v1/booking-agents', gm, { name: 'Friend', terms: { kind: 'PERCENT', pct: 50 } }), 403, 'PERMISSION_DENIED');       // a branch's manager cannot add to the business's list
    await code(book(w, { agentId: a.id }), 422, 'AGENT_UNKNOWN');                                     // switched off
    // another business cannot see or use this one's agents
    const T2 = await provision(app, 'agents2'); const O2 = as(T2.tenantId, T2.ownerUserId);
    expect((await ok(call('GET', '/v1/booking-agents', O2))).items).toEqual([]);
    await code(call('PATCH', `/v1/booking-agents/${a.id}`, O2, { active: true }), 404, 'NOT_FOUND');
  });

  it('puts an agent on a booking, changes it and takes it off, but never beside an online travel agency', async () => {
    const w = await hotel(); const a = await agent('Changer', { kind: 'PERCENT', pct: 10 });
    await code(book(w, { source: 'OTA_AGODA', agentId: a.id }), 422, 'AGENT_NOT_FOR_OTA');
    let b = await ok(book(w, { agentId: a.id }), 201); expect(b.agent).toEqual({ id: a.id, name: 'Changer' });
    await code(call('PATCH', u(w, `reservations/${b.id}`), O, { source: 'OTA_AGODA', version: b.version }), 422, 'AGENT_NOT_FOR_OTA');
    expect((await detail(w, b.id)).source).toBe('PHONE');
    b = await ok(call('PATCH', u(w, `reservations/${b.id}`), O, { source: 'OTA_AGODA', agentId: null, version: b.version })); expect(b).toMatchObject({ agent: null, source: 'OTA_AGODA' });
    await code(call('PATCH', u(w, `reservations/${b.id}`), O, { agentId: a.id, version: b.version }), 422, 'AGENT_NOT_FOR_OTA');
    b = await ok(call('PATCH', u(w, `reservations/${b.id}`), O, { source: 'WALK_IN', agentId: a.id, version: b.version })); expect(b.agent.name).toBe('Changer');
    b = await ok(call('PATCH', u(w, `reservations/${b.id}`), O, { notesInternal: 'late', version: b.version })); expect(b.agent.name).toBe('Changer');       // other changes leave it
  });

  it('works out each kind at check-out on the terms agreed at booking, pays one agent at a time, and reports it', async () => {
    const w = await hotel(); await ok(call('POST', '/v1/finance/accounts/starter', OM)); await ok(call('POST', '/v1/finance/pms/enable', OM, { from: '2026-11-01' }));
    await ok(call('PUT', u(w, 'commission/rates/TRAVEL_AGENT'), O, { pct: 20, settlement: 'WE_PAY', effectiveFrom: '2026-11-01' }));
    const pct = await agent('Percent', { kind: 'PERCENT', pct: 12.5 }), per = await agent('Per booking', { kind: 'PER_BOOKING', amount: '2000' }), night = await agent('Per night', { kind: 'PER_NIGHT', amount: '500' });
    const b1 = await ok(book(w, { source: 'TRAVEL_AGENT', agentId: pct.id }), 201);
    await ok(call('PATCH', `/v1/booking-agents/${pct.id}`, O, { terms: { kind: 'PERCENT', pct: 50 } }));       // the booking keeps 12.5%
    const b2 = await ok(book(w, { agentId: per.id }, undefined, undefined, 2), 201), b3 = await ok(book(w, { agentId: night.id }, undefined, undefined, 2), 201), b4 = await ok(book(w, { source: 'TRAVEL_AGENT' }), 201);
    await stay(w, b1); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00'); await stay(w, b2); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00'); await stay(w, b3); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00'); await stay(w, b4);
    // 12.5% of 24,000 (not also the 20% of the source) + 2,000 once for two rooms + 2 rooms × 2 nights × 500 + 20% of 24,000 where no agent was named
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 5, total: '11800.00' });
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 0 });
    const items = (await ok(call('GET', u(w, 'commission/accruals'), O))).items as any[];
    expect(items.map((x) => [x.agent?.name ?? null, x.kind, x.rate, x.amount]).sort((p, q) => String(p).localeCompare(String(q)))).toEqual([
      [null, 'PERCENT', null, '4800.00'], ['Per booking', 'PER_BOOKING', '2000.00', '2000.00'], ['Per night', 'PER_NIGHT', '500.00', '1000.00'], ['Per night', 'PER_NIGHT', '500.00', '1000.00'], ['Percent', 'PERCENT', null, '3000.00'],
    ].sort((p, q) => String(p).localeCompare(String(q))));
    const list = async () => (await ok(call('GET', u(w, 'commission/agents'), O))).items as any[];
    expect((await list()).find((x) => x.id === night.id)).toMatchObject({ bookings: 1, owed: '2000.00', settled: '0.00' });

    // locked now
    const d = await detail(w, b1.id); await code(call('PATCH', u(w, `reservations/${b1.id}`), O, { agentId: null, version: d.version }), 409, 'AGENT_LOCKED');
    // the report uses the same terms: 11,800 on 144,000 of room revenue
    const rep = await call('GET', u(w, 'insights/commission-net?from=2026-11-01&to=2026-11-30'), O); expect(rep.statusCode, rep.body).toBe(200); expect(rep.body).toContain('11800.00');

    const ids = (id: string) => items.filter((x) => x.agent?.id === id).map((x) => x.id);
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: [...ids(per.id), ...ids(night.id)], how: 'PAID', method: 'BANK_TRANSFER', reference: 'BOTH' }), 409, 'COMMISSION_MIXED_AGENTS');
    expect(await ok(call('POST', u(w, 'commission/settle'), OM, { ids: ids(night.id), how: 'PAID', method: 'BANK_TRANSFER', reference: 'NIGHT-NOV' }), 201)).toMatchObject({ stays: 2, paid: '2000.00' });
    expect((await list()).find((x) => x.id === night.id)).toMatchObject({ owed: '0.00', settled: '2000.00' });
    expect((await ok(call('GET', u(w, `commission/accruals?agentId=${per.id}`), O))).totalOwed).toBe('2000.00');
    const st = await ok(call('GET', u(w, 'commission/statement?month=2026-11'), O)); expect(st.sections.map((s: any) => s.label).sort()).toEqual(['Agent: Per booking', 'Agent: Per night', 'Agent: Percent', 'Travel agents']);
    const one = await ok(call('GET', u(w, `commission/statement?month=2026-11&agentId=${night.id}`), O)); expect(one.sections).toHaveLength(1); expect(one.sections[0].rows[0].rate).toBe('500.00 per night');
    expect((await call('GET', u(w, `commission/statement/print?month=2026-11&agentId=${night.id}`), O)).body).toContain('Agent: Per night');
  });

  it('lets the agent be changed until the day of check-out closes, and not afterwards: a stay that ended with none is not given one (D-100)', async () => {
    const w = await hotel();                                                  // the business's books keep commission from 1 November (the test before)
    const fdId = await addUser(T.tenantId, `fd${++n}@agents.test`); await assignRole(T.tenantId, fdId, 'front_desk_agent', 'PROPERTY', w.pid); const FD = as(T.tenantId, fdId);
    const pct = await agent('Five percent', { kind: 'PERCENT', pct: 5 }), nightly = await agent('Nightly', { kind: 'PER_NIGHT', amount: '3000' }), once = await agent('Once', { kind: 'PER_BOOKING', amount: '5000' });
    const setAgent = async (id: string, agentId: string | null) => call('PATCH', u(w, `reservations/${id}`), FD, { agentId, version: (await detail(w, id)).version });

    // a phone booking with no agent, checked out on 7 November: that day, the desk may still name one, or take it off again
    const b = await ok(book(w, {}), 201); await stay(w, b);
    await ok(setAgent(b.id, pct.id)); await ok(setAgent(b.id, null));
    // the day closes; the next day, and three weeks later, the desk may no longer name one
    await setBd(w, '2026-11-08'); at('2026-11-08', '10:00');
    await code(setAgent(b.id, nightly.id), 409, 'AGENT_STAY_CLOSED');
    await setBd(w, '2026-11-28'); at('2026-11-28', '10:00');
    await code(setAgent(b.id, nightly.id), 409, 'AGENT_STAY_CLOSED');
    expect((await detail(w, b.id)).agent).toBeNull();

    // a booking brought by the 5% agent: once its day of check-out has closed, the agent is neither swapped nor taken off
    const c = await ok(book(w, { agentId: pct.id }), 201); await stay(w, c);
    await setBd(w, '2026-11-08'); at('2026-11-08', '10:00');
    await code(setAgent(c.id, once.id), 409, 'AGENT_STAY_CLOSED');
    await code(setAgent(c.id, null), 409, 'AGENT_STAY_CLOSED');
    expect((await detail(w, c.id)).agent).toMatchObject({ id: pct.id });
    // so commission goes only to the agent who brought the guest: 5% of 24,000
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 1, total: '1200.00' });
    const owed = (await ok(call('GET', u(w, 'commission/agents'), O))).items as Array<{ id: string; owed: string }>;
    expect(owed.filter((x) => Number(x.owed) > 0).map((x) => [x.id, x.owed])).toEqual([[pct.id, '1200.00']]);
  });

  it('reports an agent paid on the room alone on the room alone: the extra guest is not counted, as at check-out (D-113)', async () => {
    const w = await hotel();
    const room = await agent(`Room only ${n}`, { kind: 'PERCENT', pct: 10 });                                 // the base is the room unless the terms say otherwise
    const all = await agent(`Room and extras ${n}`, { kind: 'PERCENT', pct: 10, base: 'ROOM_EXTRAS' });
    const threeAdults = async (agentId: string) => {
      await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
      const q = await ok(call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 3, channel: 'PHONE' }));
      return ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], agentId }, key()), 201);
    };
    const report = async () => {
      const r = await ok(call('GET', u(w, 'insights/commission-net?from=2026-11-01&to=2026-11-30'), O));
      return r.kpis.find((k: any) => k.key === 'com').value as string;
    };
    // two nights of 12,000 for the room and 3,000 for the third adult: 10% of the room is 2,400, not 3,000
    const b1 = await threeAdults(room.id);
    expect(await report()).toBe('2400.00');
    await stay(w, b1);
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 1, total: '2400.00' });    // what check-out works out
    // terms that count the extras: 10% of 30,000
    await threeAdults(all.id);
    expect(await report()).toBe('5400.00');
  });

  it('says so when a booking moved to a branch in another currency leaves its fixed-amount agent behind; a percentage goes with it (D-112)', async () => {
    const a = await hotel(), bb = await hotel();
    await adminDb.updateTable('property').set({ currency: 'USD' } as never).where('id', '=', bb.pid).execute();
    await setBd(a, '2026-11-05'); await setBd(bb, '2026-11-05'); at('2026-11-05', '12:00');
    const move = async (r: { id: string; lines: Array<{ id: string }> }) => {
      const qb = await ok(call('POST', u(bb, 'quotes'), O, { arrival: '2026-11-20', departure: '2026-11-22', adults: 2, channel: 'PHONE' }));
      return ok(call('POST', u(a, `reservations/${r.id}/move-branch`), OM, { toPropertyId: bb.pid, lines: [{ lineId: r.lines[0]!.id, quoteToken: qb.options[0].quoteToken }], reason: 'Guest prefers the other branch' }, key()));
    };
    // 2,500 a booking, in rupees: it cannot be paid in dollars on the terms agreed
    const fixed = await agent(`Fixed mover ${n}`, { kind: 'PER_BOOKING', amount: '2500' });
    const r = await ok(book(a, { agentId: fixed.id }, '2026-11-20', '2026-11-22'), 201);
    const m = await move(r);
    expect(m.agentLeft).toEqual({ name: fixed.name, amount: { amount: '2500.00', currency: 'PKR' } });
    expect((await detail(bb, m.to.reservationId)).agent).toBeNull();
    const told = { agentId: fixed.id, name: fixed.name, amount: '2500.00', currency: 'PKR' };
    for (const [pid, rid, action] of [[a.pid, r.id, 'MOVED_TO_BRANCH'], [bb.pid, m.to.reservationId, 'MOVED_FROM_BRANCH']] as const) {
      const h = await adminDb.selectFrom('reservation_history').select('details').where('reservation_id', '=', rid).where('action', '=', action).executeTakeFirstOrThrow();
      expect((h.details as Record<string, unknown>).agentLeft, action).toEqual(told);
      const audit = await adminDb.selectFrom('audit_log').select('after').where('property_id', '=', pid).where('resource_id', '=', rid).where('action', '=', 'reservation.moved_branch').executeTakeFirstOrThrow();
      expect((audit.after as Record<string, unknown>).agentLeft, pid).toEqual(told);
    }
    // a percentage of the stay goes with it, in whatever money the stay is: nothing is left behind
    const pct = await agent(`Percent mover ${n}`, { kind: 'PERCENT', pct: 10, base: 'ROOM' });
    const r2 = await ok(book(a, { agentId: pct.id }, '2026-11-20', '2026-11-22'), 201);
    const m2 = await move(r2);
    expect(m2.agentLeft).toBeNull();
    expect((await detail(bb, m2.to.reservationId)).agent?.id).toBe(pct.id);
  });

  it('matches a travel agent\'s statement to that agent\'s stays only: one settlement never pays two agents (D-103)', async () => {
    const w = await hotel();
    const a = await agent(`Alpha ${n}`, { kind: 'PER_BOOKING', amount: '2000' }), b = await agent(`Bravo ${n}`, { kind: 'PERCENT', pct: 10 });
    const ba = await ok(book(w, { source: 'TRAVEL_AGENT', agentId: a.id }), 201); await stay(w, ba);
    const bb = await ok(book(w, { source: 'TRAVEL_AGENT', agentId: b.id }), 201); await stay(w, bb);
    expect(await ok(call('POST', u(w, 'commission/accrue'), O), 201)).toMatchObject({ accrued: 2, total: '4400.00' });   // 2,000 + 10% of 24,000
    const all = (await ok(call('GET', u(w, 'commission/accruals'), O))).items as Array<{ id: string }>;
    await code(call('POST', u(w, 'commission/settle'), OM, { ids: all.map((x) => x.id), how: 'PAID', method: 'BANK_TRANSFER', reference: 'MIX-1' }), 409, 'COMMISSION_MIXED_AGENTS');
    // Alpha's statement lists Bravo's stay as well: Alpha's row is settled, Bravo's is shown as another agent's and left
    const rows = [{ ref: ba.confirmationNo, commission: '2000' }, { ref: bb.confirmationNo, commission: '2400' }];
    const pv = await ok(call('POST', u(w, 'commission/matching/preview'), O, { source: 'TRAVEL_AGENT', reference: 'ALPHA-NOV', method: 'BANK_TRANSFER', rows }));
    expect(pv.rows.map((r: { status: string }) => r.status)).toEqual(['MATCHED', 'OTHER_AGENT']);
    expect(pv.summary).toMatchObject({ willSettle: 1, statementTotal: '2000.00' });
    const done = await ok(call('POST', u(w, 'commission/matching'), OM, { source: 'TRAVEL_AGENT', reference: 'ALPHA-NOV', method: 'BANK_TRANSFER', rows }), 201);
    expect(done).toMatchObject({ settled: 1, left: 1, statement: '2000.00' });
    const left = await adminDb.selectFrom('commission_accrual').select(['agent_id', 'status', 'settlement_id']).where('property_id', '=', w.pid).execute();
    expect(left.map((x) => [x.agent_id, x.status]).sort()).toEqual([[a.id, 'SETTLED'], [b.id, 'ACCRUED']].sort());
    // Alpha's own statement shows what Alpha was paid, and nothing of Bravo's
    const st = await ok(call('GET', u(w, `commission/statement?month=2026-11&agentId=${a.id}`), O));
    expect(st.sections[0].settlements[0]).toMatchObject({ accrued: '2000.00', paid: '2000.00' });
  });
});
