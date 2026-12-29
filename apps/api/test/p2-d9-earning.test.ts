import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { LoyaltyScheduler, monthsBefore, tierFor } from '../src/loyalty/earning.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D9 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): earning rules (23.05) for stays, nights and spend (23.12, 23.13),
// and the nightly run that counts finished stays once and moves members between tiers by what they stayed and spent (23.04, 23.10).

const K = p1Kit('d9earn');
const { call, ok, code, at, hotel, setBd, staff, guest, book, checkIn, u, adminDb } = K;
const O = () => K.k.O, OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W, creek: W;
const run = () => ok(call('POST', '/v1/loyalty/run', O(), {}));
const audit = async (x: W, day: string) => { at(day, '23:30'); await ok(call('POST', u(x, 'night-audit/runs'), O(), {})); };
const checkOut = (x: W, r: { id: string; lines: Array<{ id: string }> }) => ok(call('POST', u(x, `reservations/${r.id}/rooms/${r.lines[0]!.id}/check-out`), OM(), { balanceReason: 'test: settled elsewhere' }));
const join = async (guestId: string) => (await ok(call('POST', u(w, 'loyalty/members'), O(), { guestId }), 201)) as { id: string; version: number };
const card = async (guestId: string) => (await ok(call('GET', `/v1/guests/${guestId}/loyalty`, O()))).member;
const history = (id: string) => ok(call('GET', `/v1/loyalty/members/${id}`, O()));
const programme = () => ok(call('GET', '/v1/loyalty', O()));
const save = async (o: Record<string, unknown>) => {
  const p = (await programme()).programme;
  return ok(call('PUT', '/v1/loyalty', O(), { name: 'Sunset Rewards', active: true, numberPrefix: 'SR', guestPageJoin: false, ...(p ? { version: p.version } : {}), ...o }));
};
const ids: Record<string, string> = {};
const members: Record<string, { id: string; version: number }> = {};

beforeAll(async () => {
  await K.setup();
  w = await hotel(); creek = await hotel();
  await setBd(w, '2026-11-05'); await setBd(creek, '2026-11-05'); at('2026-11-05', '09:00');
});
afterAll(() => K.teardown());

describe('earning rules', () => {
  it('are set by managers for every branch or one; a rule on spend says how much earns the points, and on what', async () => {
    const p = await save({});
    expect(p.programme.earnFrom).toBe('2026-11-05');                                           // stays that end from the day it was switched on earn
    expect(p.programme.qualifyMonths).toBe(12);
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('POST', '/v1/loyalty/rules', desk, { name: 'Every stay', basis: 'STAY', points: 100 })).statusCode).toBe(403);
    await code(call('POST', '/v1/loyalty/rules', O(), { name: 'Spend', basis: 'SPEND', points: 10 }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/loyalty/rules', O(), { name: 'Nights', basis: 'NIGHT', points: 10, perAmount: '100' }), 400, 'VALIDATION_FAILED');
    ids.stay = (await ok(call('POST', '/v1/loyalty/rules', O(), { name: 'Every stay', nameUr: 'ہر قیام', basis: 'STAY', points: 100 }), 201)).id;
    ids.night = (await ok(call('POST', '/v1/loyalty/rules', O(), { name: 'Every night', basis: 'NIGHT', points: 50 }), 201)).id;
    ids.room = (await ok(call('POST', '/v1/loyalty/rules', O(), { name: 'Room spend', basis: 'SPEND', points: 10, perAmount: '1000', spendOn: 'ROOM' }), 201)).id;
    const c = await ok(call('POST', '/v1/loyalty/rules', O(), { name: 'Creek spend', basis: 'SPEND', points: 1, perAmount: '100', spendOn: 'ALL', propertyId: creek.pid }), 201);
    expect(c).toMatchObject({ basis: 'SPEND', perAmount: { amount: '100.00', currency: 'PKR' }, spendOn: 'ALL', propertyId: creek.pid, branch: expect.stringContaining('d9earn'), active: true });
    await code(call('PATCH', `/v1/loyalty/rules/${ids.night}`, O(), { perAmount: '500', version: 1 }), 422, 'NOT_A_SPEND_RULE');
    await code(call('PATCH', `/v1/loyalty/rules/${ids.night}`, O(), { points: 60, version: 9 }), 409, 'VERSION_CONFLICT');
    const listed = await ok(call('GET', '/v1/loyalty/rules', desk));                           // the desk sees how points are earned
    expect(listed.items.map((x: any) => [x.name, x.basis, x.points])).toEqual([['Every stay', 'STAY', 100], ['Every night', 'NIGHT', 50], ['Room spend', 'SPEND', 10], ['Creek spend', 'SPEND', 1]]);
  });
});

describe('the nightly run', () => {
  it('counts a stay once its branch has closed the day it ended, for the booker and a member who shared the room', async () => {
    const G = await guest({ fullName: 'Ghazala Booker' }), S = await guest({ fullName: 'Saad Sharer' }), H = await guest({ fullName: 'Hamid Later' });
    members.G = await join(G); members.S = await join(S);
    Object.assign(ids, { G, S, H });
    const rG = await book(w, { guestId: G, arrival: '2026-11-05', departure: '2026-11-07', adults: 2 });
    const rH = await book(w, { guestId: H, arrival: '2026-11-05', departure: '2026-11-06' });
    const share = await ok(call('POST', u(w, `reservations/${rG.id}/rooms/${rG.lines[0].id}/shares`), O(), { guestId: S, percent: 50 }), 201);
    await checkIn(w, rG, w.room['101']!); await checkIn(w, rH, w.room['102']!);
    const f = await ok(call('GET', u(w, `reservations/${rG.id}/folio`), O()));
    await ok(call('POST', u(w, `folios/${f.folio.id}/charges`), O(), { txnCode: 'LAUNDRY', amount: '800.00', description: 'Shirts' }), 201);
    await audit(w, '2026-11-05');
    at('2026-11-06', '10:00'); await checkOut(w, rH);
    expect(await run()).toEqual({ stays: 0, points: 0, up: 0, down: 0 });                     // the day it ended is still open: the check-out could be undone
    await audit(w, '2026-11-06');
    at('2026-11-07', '09:00'); members.H = await join(H);                                       // joined the day after their stay ended
    // the sharer pays their bill, then the room checks out
    const till = await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    const owed = (await ok(call('GET', u(w, `reservations/${rG.id}/windows`), O()))).windows[1].balance.amount as string;
    await ok(call('POST', u(w, `folios/${share.bill.folioId}/payments`), O(), { method: 'CASH', amount: owed }, K.key()), 201);
    await checkOut(w, rG);
    await ok(call('POST', u(w, `cashier/sessions/${till.id}/close`), O(), { counted: String(1000 + Number(owed)) }));
    expect((await run()).stays).toBe(0);
    await audit(w, '2026-11-07');
    at('2026-11-08', '05:00');
    const r = await run();
    expect(r).toMatchObject({ stays: 2, up: 0, down: 0 });
    // each paid half the room (12,000 a night for two nights); the laundry was on the booker's bill
    const stays = await adminDb.selectFrom('loyalty_stay').select(['member_id', 'nights', 'spend_minor', 'room_minor', 'ended_on', 'points']).where('reservation_id', '=', rG.id).orderBy('spend_minor', 'desc').execute();
    expect(stays.map((x) => [x.member_id, x.nights, x.spend_minor, x.room_minor, x.ended_on])).toEqual([[members.G.id, 2, '1280000', '1200000', '2026-11-07'], [members.S.id, 2, '1200000', '1200000', '2026-11-07']]);
    expect(stays.map((x) => x.points)).toEqual([320, 320]);                                    // 100 for the stay, 2 × 50 for the nights, 12 × 10 for the room: not the Creek rule
    expect(r.points).toBe(640);
    const h = await history(members.G.id);
    expect(h.points.map((x: any) => [x.kind, x.points, x.rule?.name, x.booking?.id, x.branch]).sort()).toEqual([
      ['EARN', 100, 'Every night', rG.id, expect.any(String)], ['EARN', 100, 'Every stay', rG.id, expect.any(String)], ['EARN', 120, 'Room spend', rG.id, expect.any(String)]].sort());
    expect(h.member.points).toBe(320);
    expect((await history(members.H.id)).points).toEqual([]);                                  // H's stay ended before they joined
    expect(await run()).toEqual({ stays: 0, points: 0, up: 0, down: 0 });                     // once only
    // the history keeps it: the app can neither change nor remove a counted stay
    const can = await sql<{ p: string; ok: boolean }>`SELECT p, has_table_privilege('hos_app', 'loyalty_stay', p) AS ok FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) p`.execute(adminDb);
    expect(can.rows.filter((x) => x.ok).map((x) => x.p)).toEqual(['SELECT', 'INSERT']);
  });
});

describe('a stay for the day only', () => {
  it('counts as a stay with no nights, and the rule for its branch applies', async () => {
    const v = (await ok(call('GET', `/v1/properties/${creek.pid}`, O()))).version;
    await ok(call('PATCH', `/v1/properties/${creek.pid}`, O(), { shortStayRule: { tiers: [{ upToHours: 4, percent: 40 }] }, version: v }));
    const D = await guest({ fullName: 'Dania Dayuse' });
    at('2026-11-05', '09:00');
    const m = (await ok(call('POST', u(creek, 'loyalty/members'), O(), { guestId: D }), 201)) as { id: string };
    const r = await book(creek, { guestId: D, arrival: '2026-11-05', departure: '2026-11-06' });
    await ok(call('PUT', u(creek, `reservations/${r.id}/rooms/${r.lines[0].id}/day-use`), O(), { from: '10:00', to: '14:00' }));
    at('2026-11-05', '10:05'); await checkIn(creek, r, creek.room['101']!);
    at('2026-11-05', '14:00');
    const till = await ok(call('POST', u(creek, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
    await ok(call('POST', u(creek, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: '4800' }, K.key()), 201);
    await ok(call('POST', u(creek, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), O(), {}));
    await ok(call('POST', u(creek, `cashier/sessions/${till.id}/close`), O(), { counted: '5800' }));
    await audit(creek, '2026-11-05');
    at('2026-11-08', '05:30');
    expect(await run()).toMatchObject({ stays: 1, points: 188 });                              // 100 for the stay; no nights; 4 × 10 on the room; 48 × 1 at Creek
    const st = await adminDb.selectFrom('loyalty_stay').select(['nights', 'spend_minor', 'ended_on']).where('member_id', '=', m.id).executeTakeFirstOrThrow();
    expect(st).toEqual({ nights: 0, spend_minor: '480000', ended_on: '2026-11-05' });
    expect((await history(m.id)).points.map((x: any) => [x.rule.name, x.points]).sort()).toEqual([['Creek spend', 48], ['Every stay', 100], ['Room spend', 40]]);
  });
});

describe('qualification', () => {
  it('moves a member up as soon as they reach a better tier, and shows what is left for the next', async () => {
    const tiers = (await programme()).tiers as Array<{ id: string; code: string; version: number }>;
    const t = (c: string) => tiers.find((x) => x.code === c)!;
    Object.assign(ids, { member: t('MEMBER').id, silver: t('SILVER').id, gold: t('GOLD').id });
    await code(call('PATCH', `/v1/loyalty/tiers/${ids.member}`, O(), { qualify: { nights: 1 }, version: t('MEMBER').version }), 422, 'ENTRY_TIER_FREE');
    const silver = await ok(call('PATCH', `/v1/loyalty/tiers/${ids.silver}`, O(), { qualify: { nights: 2 }, version: t('SILVER').version }));
    expect(silver.qualify).toEqual({ nights: 2, stays: null, spend: null });
    const gold = await ok(call('PATCH', `/v1/loyalty/tiers/${ids.gold}`, O(), { qualify: { stays: 5, spend: '100000' }, version: t('GOLD').version }));
    expect(gold.qualify).toEqual({ nights: null, stays: 5, spend: { amount: '100000.00', currency: 'PKR' } });
    let c = await card(ids.G!);
    expect(c.progress).toMatchObject({ months: 12, stays: 1, nights: 2, spend: { amount: '12800.00' }, next: { name: 'Silver', reached: true, left: { nights: 0, stays: null, spend: null } }, hold: null });
    expect(await run()).toMatchObject({ up: 2, down: 0 });                                     // the booker and the sharer both stayed two nights
    c = await card(ids.G!);
    expect(c.tier.name).toBe('Silver'); expect(c.tierSince).toBe('2026-11-08');
    expect(c.progress).toMatchObject({ next: { name: 'Gold', reached: false, left: { nights: null, stays: 4, spend: { amount: '87200.00' } } }, hold: { reached: true, until: '2027-11-08' } });
    const change = (await history(members.G.id)).tiers[0];
    expect(change).toMatchObject({ source: 'QUALIFIED', from: { name: 'Member' }, to: { name: 'Silver' }, basis: { nights: 2, stays: 1, spend: { amount: '12800.00', currency: 'PKR' }, months: 12 } });
    expect((await run()).up).toBe(0);
  });

  it('moves a member down only after a full look-back without qualifying again, and never out of a tier given by hand', async () => {
    // both stays now fall before the look-back; the booker has held Silver for over a year, the sharer only since this week
    await adminDb.updateTable('loyalty_stay').set({ ended_on: '2025-06-01' }).where('member_id', 'in', [members.G.id, members.S.id]).execute();
    await adminDb.updateTable('loyalty_member').set({ tier_since: '2025-10-01' }).where('id', '=', members.G.id).execute();
    expect(await run()).toMatchObject({ up: 0, down: 1 });
    expect((await card(ids.G!)).tier.name).toBe('Member');
    expect((await card(ids.S!)).tier.name).toBe('Silver');
    expect((await card(ids.S!)).progress.hold).toEqual({ reached: false, until: '2027-11-08' });
    // a tier with no qualification is given by hand, and the run leaves it
    const amb = await ok(call('POST', '/v1/loyalty/tiers', O(), { name: 'Ambassador', rank: 4 }), 201);
    expect(amb.qualify).toBeNull();
    const g = await card(ids.G!);
    await ok(call('PATCH', `/v1/loyalty/members/${members.G.id}`, O(), { tierId: amb.id, reason: 'Hotel friend', version: g.version }));
    await adminDb.updateTable('loyalty_member').set({ tier_since: '2025-01-01' }).where('id', '=', members.G.id).execute();
    expect((await run()).down).toBe(0);
    expect((await card(ids.G!)).tier.name).toBe('Ambassador');
    // a longer look-back brings the old stays back into it
    expect((await save({ qualifyMonths: 24 })).programme.qualifyMonths).toBe(24);
    expect((await card(ids.S!)).progress).toMatchObject({ months: 24, nights: 2, hold: { reached: true, until: '2028-11-08' } });
  });

  it('picks the best tier reached, and never one given by hand only', () => {
    const tier = (rank: number, q: { n?: number; s?: number; m?: string }) => ({ id: `t${rank}`, rank, qualify_nights: q.n ?? null, qualify_stays: q.s ?? null, qualify_spend_minor: q.m ?? null }) as any;
    const tiers = [tier(1, {}), tier(2, { n: 5 }), tier(3, { s: 3, m: '10000000' }), tier(4, {})];
    expect(tierFor(tiers, { stays: 1, nights: 4, spend: 0n }).rank).toBe(1);
    expect(tierFor(tiers, { stays: 1, nights: 5, spend: 0n }).rank).toBe(2);
    expect(tierFor(tiers, { stays: 1, nights: 5, spend: 10000000n }).rank).toBe(3);
    expect(tierFor(tiers, { stays: 3, nights: 0, spend: 0n }).rank).toBe(3);
    expect(monthsBefore('2026-03-31', 1)).toBe('2026-02-28');
    expect(monthsBefore('2026-11-08', -12)).toBe('2027-11-08');
  });
});

describe('switching off', () => {
  it('stops the run, and a stay that ended while the programme was off never earns', async () => {
    const M = await guest(); const m = await join(M);
    const r = await book(w, { guestId: M, arrival: '2026-11-08', departure: '2026-11-09' });
    at('2026-11-08', '14:00'); await checkIn(w, r, w.room['103']!);
    await audit(w, '2026-11-08');
    at('2026-11-09', '10:00'); await checkOut(w, r);
    await save({ active: false });
    await code(call('POST', '/v1/loyalty/run', O(), {}), 409, 'PROGRAMME_OFF');
    await audit(w, '2026-11-09');
    at('2026-11-10', '09:00');
    expect((await save({ active: true })).programme.earnFrom).toBe('2026-11-10');
    expect((await run()).stays).toBe(0);
    expect((await history(m.id)).points).toEqual([]);
    // the booking page tells a member how points are earned at that branch
    const tk = (await ok(call('GET', u(w, `reservations/${r.id}/guest-link`), O()))).token as string;
    const page = await ok(call('GET', `/v1/guest/booking/${tk}`, {}));
    expect(page.loyalty.earn).toEqual([{ name: 'Every stay', nameUr: 'ہر قیام' }, { name: 'Every night', nameUr: null }, { name: 'Room spend', nameUr: null }]);
  });
});

describe('the nightly job', () => {
  it('runs once a day for each business, from 04:00 at its first branch', async () => {
    const sched = K.k.app.get(LoyaltyScheduler);
    const lastRun = async () => (await adminDb.selectFrom('loyalty_programme').select(['last_run_on', 'last_run_at']).where('tenant_id', '=', K.k.T.tenantId).executeTakeFirstOrThrow());
    at('2026-11-11', '03:00'); await sched.round();
    expect((await lastRun()).last_run_on).toBeNull();
    at('2026-11-11', '04:30'); await sched.round();
    const first = await lastRun();
    expect(first.last_run_on).toBe('2026-11-11');
    at('2026-11-11', '05:00'); await sched.round();
    expect((await lastRun()).last_run_at).toEqual(first.last_run_at);                          // once a day
    expect((await programme()).programme.lastRun).toMatchObject({ stays: 0, points: 0 });
  });
});
