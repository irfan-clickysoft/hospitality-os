import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addUser, as, assignRole } from './harness.js';
import { addMonths, pay, unitOf } from '../src/payroll/incentives.js';
import { p1Kit } from './p1-kit.js';

// Phase 3, work package G5 (docs/opera-gap-analysis/04-phase-3-plan.md): the owner sets incentive rules on what Stay360 already keeps (upsells sold, rooms
// cleaned in time, guest scores, sales production, attendance); a month's statement shows what each person earned, and once someone else has approved it
// the amounts reach the sales bonus of the pay run. The month under test is November 2026.
const kit = p1Kit('incent');
const { k, ok, code, call, u, setBd, at, hotel, staff, adminDb, book, checkIn } = kit;
type W = Awaited<ReturnType<typeof hotel>>; type H = Record<string, string>;
const MFA = { 'x-test-mfa': '1' }; const P = '/v1/payroll'; const I = `${P}/incentives`; const N = '2026-11';
let w: W; let w2: W; let ACC: H; let GM: H; let OM: H; let owner2: H; const id: Record<string, string> = {}; const emp: Record<string, string> = {}; const head: Record<string, H> = {};

const login = async (name: string, role: string, branch: W) => { const x = await addUser(k.T.tenantId, `${name}@incent.test`); await assignRole(k.T.tenantId, x, role, 'PROPERTY', branch.pid); id[name] = x; head[name] = as(k.T.tenantId, x); };
const hire = async (name: string, jobTitle: string, over: object = {}, b = w) => { emp[name] = (await ok(call('POST', `${P}/employees`, ACC, { fullName: name, jobTitle, branchId: b.pid, joinedOn: '2026-01-01', payMethod: 'CASH', salary: '30000', ...over }), 201)).id; };
const sheet = async (b = w, m = N, h = ACC) => (await ok(call('GET', `${I}?month=${m}&branchId=${b.pid}`, h))).branches[0];
const person = (s: any, name: string) => s.people.find((p: any) => p.name === name);
const line = (s: any, name: string, rule: string) => person(s, name)?.lines.find((l: any) => l.name === rule);
const rule = async (body: object, h = OM) => (await ok(call('POST', `${I}/rules`, h, { fromMonth: N, ...body }), 201)).id as string;
const send = (payMonth = N, b = w, h = ACC, m = N) => call('POST', `${I}/statements`, h, { month: m, branchId: b.pid, payMonth });
const decide = (sid: string, approve: boolean, note?: string, h = OM) => call('POST', `${I}/statements/${sid}/decide`, h, { approve, ...(note ? { note } : {}) });
const waits = async (h: H, kind: string) => ((await ok(call('GET', u(w, 'inbox'), h))).items as any[]).filter((x) => x.kind === kind);
/** A clean that took this many minutes on a day. */
const clean = (who: string, room: string, day: string, minutes: number, over: object = {}) => adminDb.insertInto('housekeeping_task').values({ tenant_id: k.T.tenantId, property_id: w.pid, room_id: w.room[room]!, task_type: 'CHECKOUT_CLEAN', business_date: day, status: 'DONE', assigned_to: id[who]!, started_at: `${day}T05:00:00Z`, finished_at: new Date(Date.parse(`${day}T05:00:00Z`) + minutes * 60_000), ...over } as never).execute();
const score = async (b: W, overall: number, cleanliness: number | null, day: string) => { const r = await book(b, { arrival: '2026-12-05', departure: '2026-12-06' }); await adminDb.insertInto('guest_feedback').values({ tenant_id: k.T.tenantId, property_id: b.pid, reservation_id: r.id, overall, cleanliness, submitted_at: `${day}T10:00:00Z` } as never).execute(); };

beforeAll(async () => {
  await kit.setup(); OM = k.OM; w = await hotel(); w2 = await hotel(); ACC = await staff(w, 'accountant', 'TENANT'); GM = await staff(w, 'general_manager');
  const o2 = await addUser(k.T.tenantId, 'owner2@incent.test'); await assignRole(k.T.tenantId, o2, 'group_owner', 'TENANT', null as never); owner2 = as(k.T.tenantId, o2, { mfa: true });
  await login('desk', 'front_desk_agent', w); await login('maid', 'housekeeper', w); await login('seller', 'front_desk_agent', w);
});
afterAll(() => kit.teardown());

describe('what a rule pays', () => {
  const t = { measure: 'SALES' as const, pays: 'PERCENT' as const, percentBp: 250, amount: null, target: null, aboveOnly: false, cap: null };
  it('pays a share, an amount for each or one amount, above a target or up to the most, in whole units of the currency', () => {
    expect(pay(t, 12_345_600, 100n)).toEqual({ reached: true, amount: 308_600n });                                    // 2.5% of 123,456 is 3,086.40
    expect(pay(t, 0, 100n)).toEqual({ reached: false, amount: 0n });
    expect(pay({ ...t, target: 10_000_000 }, 9_999_999, 100n).amount).toBe(0n);
    expect(pay({ ...t, target: 10_000_000, aboveOnly: true }, 12_000_000, 100n).amount).toBe(50_000n);
    expect(pay({ ...t, target: 10_000_000, aboveOnly: true }, 10_000_000, 100n)).toEqual({ reached: true, amount: 0n });
    expect(pay({ ...t, cap: 200_000n }, 12_345_600, 100n).amount).toBe(200_000n);
    const each = { ...t, measure: 'CLEANING' as const, pays: 'EACH' as const, percentBp: null, amount: 5_000n };
    expect(pay(each, 12, 100n).amount).toBe(60_000n); expect(pay({ ...each, target: 10, aboveOnly: true }, 12, 100n).amount).toBe(10_000n);
    const fixed = { ...t, pays: 'FIXED' as const, percentBp: null, amount: 300_000n };
    expect(pay({ ...fixed, measure: 'GUEST_SCORE', target: 4.5 }, 4.49, 100n).amount).toBe(0n); expect(pay({ ...fixed, measure: 'GUEST_SCORE', target: 4.5 }, 4.5, 100n).amount).toBe(300_000n);
    expect(pay({ ...fixed, measure: 'ATTENDANCE', target: 0 }, 0, 100n).amount).toBe(300_000n); expect(pay({ ...fixed, measure: 'ATTENDANCE', target: 1 }, 1.5, 100n).amount).toBe(0n);
  });
  it('knows what each measure is counted in, and the months around a year', () => {
    expect([unitOf('UPSELL', 'PERCENT'), unitOf('UPSELL', 'EACH'), unitOf('CLEANING', 'FIXED'), unitOf('GUEST_SCORE', 'FIXED'), unitOf('SALES', 'FIXED'), unitOf('ATTENDANCE', 'FIXED')]).toEqual(['MONEY', 'COUNT', 'COUNT', 'SCORE', 'MONEY', 'DAYS']);
    expect([addMonths('2026-12', 1), addMonths('2027-01', -1)]).toEqual(['2027-01', '2026-12']);
  });
});

describe('the login an employee uses', () => {
  it('ties one login to one employee, keeps it when the form leaves it out, and takes it off when asked', async () => {
    await hire('Hira', 'Front desk', { userId: id.desk }); await hire('Mai', 'Housekeeper', { userId: id.maid }); await hire('Omar', 'Sales', { userId: id.seller }); await hire('Zara', 'Housekeeper'); await hire('New', 'housekeeper', { joinedOn: '2026-11-15' });
    const logins = (await ok(call('GET', `${P}/logins`, ACC))).items; expect(logins.find((x: any) => x.id === id.desk).employeeId).toBe(emp.Hira);
    await code(call('GET', `${P}/logins`, GM), 403, 'PERMISSION_DENIED');
    const form = { fullName: 'Zara', jobTitle: 'Housekeeper', branchId: w.pid, joinedOn: '2026-01-01', payMethod: 'CASH' };
    await code(call('PUT', `${P}/employees/${emp.Zara}`, ACC, { ...form, userId: id.maid }), 409, 'LOGIN_TAKEN');
    await code(call('PUT', `${P}/employees/${emp.Zara}`, ACC, { ...form, userId: w.pid }), 400, 'LOGIN_UNKNOWN');
    const of = async (n: string) => (await ok(call('GET', `${P}/employees`, ACC))).items.find((x: any) => x.fullName === n);
    await ok(call('PUT', `${P}/employees/${emp.Mai}`, ACC, { ...form, fullName: 'Mai' })); expect((await of('Mai')).userId).toBe(id.maid);
    await ok(call('PUT', `${P}/employees/${emp.Mai}`, ACC, { ...form, fullName: 'Mai', userId: null })); expect((await of('Mai')).userId).toBeNull();
    await ok(call('PUT', `${P}/employees/${emp.Mai}`, ACC, { ...form, fullName: 'Mai', userId: id.maid }));
  });
});

describe('the rules', () => {
  it('are the owner’s to set, with a fresh second step; whoever prepares payroll only reads them', async () => {
    const body = { name: 'Nothing', measure: 'SALES', pays: 'PERCENT', percent: '1', fromMonth: N };
    await code(call('POST', `${I}/rules`, { ...ACC, ...MFA }, body), 403, 'PERMISSION_DENIED'); await code(call('POST', `${I}/rules`, { ...GM, ...MFA }, body), 403, 'PERMISSION_DENIED'); await code(call('POST', `${I}/rules`, k.O, body), 403, 'MFA_REQUIRED');
    await code(call('GET', `${I}/rules`, GM), 403, 'PERMISSION_DENIED'); expect((await ok(call('GET', `${I}/rules`, ACC))).items).toEqual([]);
  });
  it('refuse what does not fit together', async () => {
    const bad = (b: object) => code(call('POST', `${I}/rules`, OM, { name: 'A rule', fromMonth: N, ...b }), 400, 'INCENTIVE_RULE_INVALID');
    await bad({ measure: 'CLEANING', pays: 'PERCENT', percent: '2', cleanMinutes: 30, cleanTypes: ['STAYOVER'] }); await bad({ measure: 'SALES', pays: 'EACH', amount: '10' });
    await bad({ measure: 'SALES', pays: 'PERCENT' }); await bad({ measure: 'SALES', pays: 'PERCENT', percent: '0' }); await bad({ measure: 'SALES', pays: 'PERCENT', percent: '101' }); await bad({ measure: 'SALES', pays: 'FIXED', amount: '5000' });
    await bad({ measure: 'SALES', pays: 'FIXED', amount: '5000', target: '0' }); await bad({ measure: 'SALES', pays: 'PERCENT', percent: '2', aboveOnly: true }); await bad({ measure: 'CLEANING', pays: 'EACH', amount: '50' });
    await bad({ measure: 'CLEANING', pays: 'EACH', amount: '50', cleanMinutes: 30, cleanTypes: ['STAYOVER'], target: '1.5' }); await bad({ measure: 'GUEST_SCORE', pays: 'FIXED', amount: '50', target: '4.5' });
    await bad({ measure: 'GUEST_SCORE', pays: 'FIXED', amount: '50', target: '5.5', score: 'OVERALL', minCount: 3 }); await bad({ measure: 'ATTENDANCE', pays: 'FIXED', amount: '50', target: '0.25' }); await bad({ measure: 'ATTENDANCE', pays: 'FIXED', amount: '0', target: '0' });
  });
});

describe('what people reached', () => {
  it('counts what a person sold at the desk and the guest had, not what was cancelled or what a guest took alone', async () => {
    await rule({ name: 'Upsell share', measure: 'UPSELL', pays: 'PERCENT', percent: '10', jobTitles: ['front desk'] }); await rule({ name: 'Each upsell', measure: 'UPSELL', pays: 'EACH', amount: '200', branchId: w.pid, jobTitles: ['Front desk'] });
    const cake = (await ok(call('POST', u(w, 'addons'), k.O, { code: 'CAKE', name: 'Cake', txnCode: 'MISC', price: '3500' }), 201)).id; const offer = (await ok(call('POST', u(w, 'offers'), k.O, { kind: 'EXTRA', name: 'A cake', addonId: cake, price: '2500' }), 201)).id;
    await setBd(w, '2026-11-05'); at('2026-11-05', '10:00'); const take = (r: { id: string; lines: Array<{ id: string }> }, h = head.desk!) => ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/offers/${offer}`), h, {}));
    const a = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); const c = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    for (const r of [a, b, c]) await take(r);
    expect(line(await sheet(), 'Hira', 'Upsell share')).toMatchObject({ value: '0.00', outOf: 0, earned: '0.00' });                      // nobody has arrived yet
    await checkIn(w, a, w.room['101']!); await checkIn(w, b, w.room['102']!);                                                            // the third never came
    let s = await sheet(); expect(line(s, 'Hira', 'Upsell share')).toMatchObject({ value: '5000.00', outOf: 2, reached: true, earned: '500.00', unit: 'MONEY' }); expect(line(s, 'Hira', 'Each upsell')).toMatchObject({ value: '2', earned: '400.00', unit: 'COUNT' });
    const x = (await adminDb.selectFrom('offer_event').select('stay_extra_id').where('reservation_id', '=', b.id).where('kind', '=', 'TAKEN').executeTakeFirstOrThrow()).stay_extra_id!;
    await adminDb.updateTable('stay_extra').set({ cancelled_at: new Date(), cancelled_by: id.desk } as never).where('id', '=', x).execute();
    s = await sheet(); expect(line(s, 'Hira', 'Upsell share')).toMatchObject({ value: '2500.00', outOf: 1, earned: '250.00' }); expect(person(s, 'Mai')).toBeUndefined();          // the rules are for the front desk
    await adminDb.updateTable('offer_event').set({ channel: 'GUEST_PAGE' } as never).where('reservation_id', '=', a.id).where('kind', '=', 'TAKEN').execute(); expect(line(await sheet(), 'Hira', 'Each upsell').value).toBe('0');
    await adminDb.updateTable('offer_event').set({ channel: 'DESK' } as never).where('reservation_id', '=', a.id).where('kind', '=', 'TAKEN').execute();
  });
  it('counts rooms cleaned in time, and not one that was late, never started, sent back or of another kind', async () => {
    await rule({ name: 'Clean in time', measure: 'CLEANING', pays: 'EACH', amount: '50', cleanMinutes: 40, cleanTypes: ['CHECKOUT_CLEAN', 'STAYOVER'], jobTitles: ['Housekeeper'], target: '2', aboveOnly: true });
    for (const [room, mins] of [['101', 40], ['102', 30], ['103', 20], ['104', 41]] as const) await clean('maid', room, '2026-11-10', mins);
    await clean('maid', '105', '2026-11-10', 0); await clean('maid', '106', '2026-11-10', 15, { rework_count: 1 }); await clean('maid', '101', '2026-11-11', 15, { inspection: 'FAILED' }); await clean('maid', '102', '2026-11-11', 15, { task_type: 'DEEP_CLEAN' }); await clean('maid', '102', '2026-12-01', 15);
    const s = await sheet(); expect(line(s, 'Mai', 'Clean in time')).toMatchObject({ value: '3', outOf: 7, target: '2', earned: '50.00' });
    expect(line(s, 'Zara', 'Clean in time')).toMatchObject({ value: null, reason: 'NO_LOGIN', reached: false, earned: '0.00' }); expect(person(s, 'New').lines).toHaveLength(1);              // the job matches whatever its capitals
    const passed = await rule({ name: 'Passed only', measure: 'CLEANING', pays: 'EACH', amount: '50', cleanMinutes: 40, cleanTypes: ['CHECKOUT_CLEAN'], passedOnly: true }); expect(line(await sheet(), 'Mai', 'Passed only').value).toBe('0');
    await clean('maid', '103', '2026-11-12', 15, { inspection: 'PASSED' }); expect(line(await sheet(), 'Mai', 'Passed only').value).toBe('1');
    await ok(call('POST', `${I}/rules/${passed}/end`, OM, { lastMonth: '2026-10' })); expect(line(await sheet(), 'Mai', 'Passed only')).toBeUndefined(); expect((await ok(call('GET', `${I}/rules`, ACC))).items.map((r: any) => r.name)).not.toContain('Passed only');
  });
  it('counts the branch’s guest score once enough guests answered, for who worked there all month', async () => {
    await rule({ name: 'Cleanliness score', measure: 'GUEST_SCORE', pays: 'FIXED', amount: '1000', target: '4.5', score: 'CLEANLINESS', minCount: 2, jobTitles: ['Housekeeper'] });
    await score(w, 3, 5, '2026-11-08'); await score(w, 3, null, '2026-11-09'); await score(w2, 1, 1, '2026-11-09'); expect(line(await sheet(), 'Mai', 'Cleanliness score')).toMatchObject({ value: '5', outOf: 1, reason: 'FEW_ANSWERS', earned: '0.00' });
    await score(w, 3, 4, '2026-11-20'); const s = await sheet(); expect(line(s, 'Mai', 'Cleanliness score')).toMatchObject({ value: '4.5', outOf: 2, reached: true, earned: '1000.00' });
    expect(line(s, 'Zara', 'Cleanliness score').earned).toBe('1000.00'); expect(line(s, 'New', 'Cleanliness score')).toMatchObject({ reason: 'PART_MONTH', earned: '0.00' });              // needs no login, but the whole month
  });
  it('counts the nights slept on the accounts a salesperson looks after', async () => {
    await rule({ name: 'Account sales', measure: 'SALES', pays: 'PERCENT', percent: '2', jobTitles: ['Sales'], cap: '300' });
    const co = (await ok(call('POST', '/v1/companies', k.O, { name: 'Engro' }), 201)).id; await adminDb.updateTable('company').set({ sales_owner_id: id.seller }).where('id', '=', co).execute();
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await adminDb.updateTable('reservation').set({ company_id: co } as never).where('id', '=', r.id).execute();
    expect(line(await sheet(), 'Omar', 'Account sales').value).toBe('0.00'); await checkIn(w, r, w.room['104']!); await setBd(w, '2026-11-06'); expect(line(await sheet(), 'Omar', 'Account sales')).toMatchObject({ value: '12000.00', outOf: 1, earned: '240.00' });
    await setBd(w, '2026-11-30'); expect(line(await sheet(), 'Omar', 'Account sales')).toMatchObject({ value: '24000.00', outOf: 2, earned: '300.00', cap: '300.00' });
  });
  it('counts the days missed, once every day of the month is marked', async () => {
    await rule({ name: 'Full attendance', measure: 'ATTENDANCE', pays: 'FIXED', amount: '2000', target: '0.5' }); await setBd(w, '2026-12-01');
    const mark = (names: string[], days: number, over: Record<string, string> = {}) => adminDb.insertInto('attendance_day').values(names.flatMap((n) => Array.from({ length: days }, (_, i) => { const d = `2026-11-${String(i + 1).padStart(2, '0')}`; return { tenant_id: k.T.tenantId, property_id: w.pid, employee_id: emp[n]!, work_date: d, status: over[d] ?? 'PRESENT', source: 'DESK', marked_by: id.desk }; })) as never).execute();
    await mark(['Hira'], 30, { '2026-11-07': 'OFF', '2026-11-08': 'HALF_DAY', '2026-11-09': 'PAID_LEAVE' }); await mark(['Mai'], 30, { '2026-11-07': 'ABSENT' }); await mark(['Zara'], 29);
    const s = await sheet(); expect(line(s, 'Hira', 'Full attendance')).toMatchObject({ value: '0.5', outOf: 30, earned: '2000.00' }); expect(line(s, 'Mai', 'Full attendance')).toMatchObject({ value: '1', reached: false, reason: null });
    expect(line(s, 'Zara', 'Full attendance')).toMatchObject({ value: '0', outOf: 29, reason: 'NOT_MARKED', earned: '0.00' }); expect(line(s, 'Omar', 'Full attendance')).toMatchObject({ value: null, reason: 'NOT_MARKED' }); expect(line(s, 'New', 'Full attendance').reason).toBe('PART_MONTH');
  });
});

describe('the statement', () => {
  let sid = '';
  it('is sent once the month is over, by whoever prepares payroll', async () => {
    const s = await sheet(); expect(s).toMatchObject({ monthOver: true, payMonth: N, statement: null, total: '4850.00' });              // Hira 250+200+2000, Mai 100+1000, Zara 1000, Omar 300
    await code(send(N, w, GM), 403, 'PERMISSION_DENIED'); await code(send(N, w2), 409, 'MONTH_NOT_OVER'); await code(send('2026-10'), 400, 'VALIDATION_FAILED'); await code(send('2027-02'), 400, 'VALIDATION_FAILED'); await code(send('2026-12', w, ACC, '2026-12'), 409, 'MONTH_NOT_OVER');
    await setBd(w2, '2026-12-01'); await code(send(N, w2), 409, 'INCENTIVE_NOTHING');
    sid = (await ok(send(), 201)).id; await code(send(), 409, 'INCENTIVE_EXISTS');
    expect((await sheet()).statement).toMatchObject({ status: 'SUBMITTED', mine: true, changed: false }); expect(await waits(OM, 'INCENTIVE_TO_APPROVE')).toMatchObject([{ title: expect.stringMatching(/^2026-11 · incent/) }]); expect(await waits(ACC, 'INCENTIVE_TO_APPROVE')).toEqual([]); expect(await waits(GM, 'INCENTIVE_TO_APPROVE')).toEqual([]);
  });
  it('is not approved once the figures behind it have changed; it goes back with the reason', async () => {
    await code(decide(sid, true, undefined, k.O), 403, 'MFA_REQUIRED'); await code(decide(sid, true, undefined, { ...ACC, ...MFA }), 403, 'PERMISSION_DENIED');
    await clean('maid', '104', '2026-11-14', 20); const s = await sheet(); expect(s.statement.changed).toBe(true); expect(line(s, 'Mai', 'Clean in time').earned).toBe('100.00');               // what was sent stays as it was
    await code(decide(sid, true), 409, 'INCENTIVE_CHANGED'); await code(decide(sid, false), 400, 'NOTE_REQUIRED'); await ok(decide(sid, false, 'One more room was added')); await code(decide(sid, true), 409, 'INCENTIVE_STATE');
    expect(await waits(ACC, 'INCENTIVE_RETURNED')).toMatchObject([{ title: expect.stringContaining('One more room was added') }]); expect((await sheet()).statement).toMatchObject({ status: 'RETURNED', note: 'One more room was added' });
    sid = (await ok(send(), 201)).id; expect(await waits(ACC, 'INCENTIVE_RETURNED')).toEqual([]); expect(line(await sheet(), 'Mai', 'Clean in time').earned).toBe('150.00');
  });
  it('is not approved by who sent it or earns from it', async () => {
    await ok(decide(sid, false, 'Testing who may approve')); const own = (await ok(send(N, w, OM), 201)).id; await code(decide(own, true), 403, 'INCENTIVE_SELF_APPROVAL');
    const o2 = (await adminDb.selectFrom('staff_user').select('id').where('email', '=', 'owner2@incent.test').executeTakeFirstOrThrow()).id; await ok(decide(own, false, 'Again', owner2));
    const form = { fullName: 'Hira', jobTitle: 'Front desk', branchId: w.pid, joinedOn: '2026-01-01', payMethod: 'CASH' };
    await ok(call('PUT', `${P}/employees/${emp.Hira}`, ACC, { ...form, userId: o2 })); sid = (await ok(send(), 201)).id; await code(decide(sid, true, undefined, owner2), 403, 'INCENTIVE_SELF_APPROVAL');
    await ok(decide(sid, false, 'Wrong login')); await ok(call('PUT', `${P}/employees/${emp.Hira}`, ACC, { ...form, userId: id.desk })); sid = (await ok(send(), 201)).id;
  });
  it('brings a pay run that is being prepared up to date, and its amounts become the sales bonus', async () => {
    const r = (await ok(call('POST', `${P}/runs`, ACC, { month: N, branchId: w.pid }), 201)).id; const get = () => ok(call('GET', `${P}/runs/${r}`, ACC)); const who = (d: any, n: string) => d.lines.find((l: any) => l.name === n);
    expect(who(await get(), 'Hira')).toMatchObject({ salesBonus: '0.00', incentives: '0.00' });
    const zara = who(await get(), 'Zara'); await ok(call('PUT', `${P}/runs/${r}/lines/${zara.id}`, ACC, { unpaidDays: 0, overtime: '0', bonus: '0', salesBonus: '400', advance: '0', tax: '0' }));
    await ok(decide(sid, true)); let d = await get(); expect(d.outOfDate).toBe(3); await code(call('POST', `${P}/runs/${r}/submit`, ACC), 409, 'PAYROLL_CHANGED');
    await ok(call('POST', `${P}/runs/${r}/refresh`, ACC)); d = await get(); expect(who(d, 'Hira')).toMatchObject({ salesBonus: '2450.00', incentives: '2450.00', net: '31950.00' }); expect(who(d, 'Mai').salesBonus).toBe('1150.00'); expect(who(d, 'Omar').salesBonus).toBe('300.00');
    expect(who(d, 'Zara')).toMatchObject({ salesBonus: '400.00', incentives: '1000.00', typedByHand: true });                            // what someone typed stays, beside what was approved
    await ok(call('POST', `${P}/runs/${r}/submit`, ACC)); await code(call('POST', `${I}/statements/${sid}/reverse`, OM, { reason: 'Wrong month' }), 409, 'INCENTIVE_PAY_CLOSED'); await ok(call('POST', `${P}/runs/${r}/decide`, OM, { approve: true }));
    await code(call('POST', `${I}/statements/${sid}/reverse`, OM, { reason: 'Wrong month' }), 409, 'INCENTIVE_PAY_CLOSED'); expect((await sheet()).payMonths.map((m: any) => !!m.closedBy)).toEqual([true, false, false]);
    await ok(call('POST', `${P}/runs/${r}/reverse`, OM, { reason: 'To test the statement' })); await ok(call('POST', `${I}/statements/${sid}/reverse`, OM, { reason: 'Paid with December' })); expect((await sheet()).statement).toMatchObject({ status: 'REVERSED', note: 'Paid with December' });
  });
  it('is paid with a later month when the month’s pay run is already sent', async () => {
    const r = (await ok(call('POST', `${P}/runs`, ACC, { month: N, branchId: w.pid }), 201)).id; await ok(call('POST', `${P}/runs/${r}/submit`, ACC)); const s = await sheet(); expect(s.payMonth).toBe('2026-12'); await code(send(), 409, 'INCENTIVE_PAY_CLOSED');
    sid = (await ok(send('2026-12'), 201)).id; await ok(decide(sid, true)); await ok(call('POST', `${P}/runs/${r}/decide`, OM, { approve: true })); expect((await ok(call('GET', `${P}/runs/${r}`, ACC))).lines.every((l: any) => l.salesBonus === '0.00')).toBe(true);
    const dec = (await ok(call('POST', `${P}/runs`, ACC, { month: '2026-12', branchId: w.pid }), 201)).id; expect((await ok(call('GET', `${P}/runs/${dec}`, ACC))).lines.map((l: any) => [l.name, l.salesBonus])).toEqual([['Hira', '2450.00'], ['Mai', '1150.00'], ['New', '0.00'], ['Omar', '300.00'], ['Zara', '1000.00']]);
    const eid = (await ok(call('POST', `${P}/runs`, ACC, { kind: 'BONUS', title: 'Winter bonus', date: '2026-12-25', branchId: w.pid, amount: '500' }), 201)).id; expect((await ok(call('GET', `${P}/runs/${eid}`, ACC))).lines.every((l: any) => l.salesBonus === '0.00' && l.incentives === null)).toBe(true);
  });
  it('pays a person once for a rule, even after they move to another branch', async () => {
    await ok(call('PUT', `${P}/employees/${emp.Zara}`, ACC, { fullName: 'Zara', jobTitle: 'Housekeeper', branchId: w2.pid, joinedOn: '2026-01-01', payMethod: 'CASH' })); const s = await sheet(w2); expect(person(s, 'Zara')).toBeUndefined(); expect(line(await sheet(), 'Zara', 'Cleanliness score').earned).toBe('1000.00');
  });
  it('keeps a rule it used: the rule ends after that month, and another takes its place', async () => {
    const all = (await ok(call('GET', `${I}/rules`, ACC))).items; const old = all.find((r: any) => r.name === 'Account sales'); expect(old.usedUpTo).toBe(N);
    const next = { name: 'Account sales', measure: 'SALES', pays: 'PERCENT', percent: '3', jobTitles: ['Sales'], replaces: old.id };
    await code(call('POST', `${I}/rules`, OM, { ...next, fromMonth: N }), 409, 'INCENTIVE_RULE_USED'); await rule({ ...next, fromMonth: '2026-12' });
    const now = (await ok(call('GET', `${I}/rules`, ACC))).items.filter((r: any) => r.name === 'Account sales'); expect(now.map((r: any) => [r.percent, r.fromMonth, r.toMonth])).toEqual([['3', '2026-12', null], ['2', N, N]]);
    expect(line(await sheet(), 'Omar', 'Account sales')).toMatchObject({ percent: '2', earned: '300.00' }); expect(line(await sheet(w, '2026-12'), 'Omar', 'Account sales').percent).toBe('3'); await code(call('POST', `${I}/rules/${old.id}/end`, OM, { lastMonth: '2026-12' }), 409, 'INCENTIVE_RULE_ENDED');
  });
  it('never changes in the database, and amounts stay out of the audit trail and the inbox', async () => {
    await expect(adminDb.updateTable('incentive_line').set({ amount_minor: '1' }).where('statement_id', '=', sid).execute()).rejects.toThrow(/never changes/); await expect(adminDb.updateTable('incentive_rule').set({ cap_minor: '999' }).where('tenant_id', '=', k.T.tenantId).execute()).rejects.toThrow(/not changed/);
    const log = await adminDb.selectFrom('audit_log').select(['action', 'after']).where('tenant_id', '=', k.T.tenantId).where('action', 'like', 'payroll.incentive.%').execute(); expect(new Set(log.map((l) => l.action))).toEqual(new Set(['payroll.incentive.rule_add', 'payroll.incentive.rule_end', 'payroll.incentive.send', 'payroll.incentive.approve', 'payroll.incentive.return', 'payroll.incentive.reverse']));
    expect(JSON.stringify(log)).not.toMatch(/amount|minor|percent|total/i);
  });
});

describe('who sees it', () => {
  it('a branch’s people are for those who see payroll there, and another business sees nothing', async () => {
    await code(call('GET', `${I}?month=${N}`, GM), 403, 'PERMISSION_DENIED'); const x = await addUser(k.T.tenantId, 'acc-b@incent.test'); await assignRole(k.T.tenantId, x, 'accountant', 'PROPERTY', w2.pid); const B = as(k.T.tenantId, x);
    expect((await ok(call('GET', `${I}?month=${N}`, B))).branches.map((b: any) => b.branchId)).toEqual([w2.pid]); await code(call('GET', `${I}?month=${N}&branchId=${w.pid}`, B), 404, 'NOT_FOUND'); await code(send(N, w, B), 403, 'BRANCH_NOT_ALLOWED');
    expect((await ok(call('GET', `${I}/rules`, B))).items.map((r: any) => r.name)).not.toContain('Each upsell');
    const kit2 = p1Kit('incent2'); await kit2.setup(); try { expect((await kit2.ok(kit2.call('GET', `${I}/rules`, kit2.k.O))).items).toEqual([]); await kit2.code(kit2.call('POST', `${I}/statements/${(await adminDb.selectFrom('incentive_statement').select('id').where('tenant_id', '=', k.T.tenantId).executeTakeFirstOrThrow()).id}/decide`, kit2.k.OM, { approve: true }), 404, 'NOT_FOUND'); } finally { await kit2.k.app.close(); }
  });
});
