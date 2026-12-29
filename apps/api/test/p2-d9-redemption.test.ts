import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D9 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#d9): members spend points on rewards (23.07) and on their bill (23.06),
// rates sold to members only (23.08, 08.08), and the loyalty reports (23.15).

const K = p1Kit('d9redeem');
const { call, ok, code, key, at, hotel, setBd, staff, guest, book, checkIn, u, adminDb } = K;
const O = () => K.k.O, OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W, creek: W;
const programme = () => ok(call('GET', '/v1/loyalty', O()));
const save = async (o: Record<string, unknown>) => {
  const p = (await programme()).programme;
  return ok(call('PUT', '/v1/loyalty', O(), { name: 'Sunset Rewards', active: true, numberPrefix: 'SR', guestPageJoin: false, ...(p ? { version: p.version } : {}), ...o }));
};
const join = async (guestId: string) => (await ok(call('POST', u(w, 'loyalty/members'), O(), { guestId }), 201)) as { id: string; memberNo: string; version: number };
const give = (id: string, points: number) => ok(call('POST', `/v1/loyalty/members/${id}/points`, OM(), { points, note: 'test: opening balance' }), 201);
const history = (id: string) => ok(call('GET', `/v1/loyalty/members/${id}`, O()));
const pay = (x: W, resId: string, points: number, k = key(), h = O()) => call('POST', u(x, `reservations/${resId}/points`), h, { points }, k);
const report = (x: W, id: string, q = '') => ok(call('GET', u(x, `insights/${id}?from=2026-11-01&to=2027-06-30${q}`), O()));
const ids: Record<string, string> = {};
let G: { id: string; memberNo: string; version: number };

beforeAll(async () => {
  await K.setup();
  w = await hotel(); creek = await hotel();
  await setBd(w, '2026-11-05'); await setBd(creek, '2026-11-05'); at('2026-11-05', '09:00');
  await ok(call('POST', '/v1/finance/accounts/starter', OM()));
  await ok(call('POST', '/v1/finance/pms/enable', OM(), { from: '2026-11-01' }));
});
afterAll(() => K.teardown());

describe('the value of a point', () => {
  it('is set on the programme; without one, points do not pay bills', async () => {
    const p = await save({});
    expect(p.programme.pointValue).toBeNull();
    await code(call('PUT', '/v1/loyalty', O(), { name: 'Sunset Rewards', active: true, numberPrefix: 'SR', guestPageJoin: false, version: p.programme.version, pointValue: '0.001' }), 400, 'VALIDATION_FAILED');
    const g = await guest({ fullName: 'Ghazala Points' }); ids.G = g; G = await join(g);
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); ids.res = r.id;
    await checkIn(w, r, w.room['101']!);
    const f = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O())); ids.folio = f.folio.id;
    await ok(call('POST', u(w, `folios/${f.folio.id}/charges`), O(), { txnCode: 'LAUNDRY', amount: '800.00', description: 'Shirts' }), 201);
    expect((await ok(call('GET', u(w, `reservations/${r.id}/points`), O()))).reason).toBe('NO_POINT_VALUE');
    await code(pay(w, r.id, 10), 409, 'NO_POINT_VALUE');
    const v = await save({ pointValue: '0.50' });
    expect(v.programme.pointValue).toEqual({ amount: '0.50', currency: 'PKR' });
    expect((await save({})).programme.pointValue).toEqual({ amount: '0.50', currency: 'PKR' });   // left out: kept
  });
});

describe('paying a bill with points', () => {
  it('takes what the points are worth off the bill, once for each key, and books it as what the programme costs', async () => {
    await give(G.id, 2000);
    const card = await ok(call('GET', `/v1/guests/${ids.G}/loyalty`, O()));
    expect(card.member).toMatchObject({ points: 2000, worth: { amount: '1000.00', currency: 'PKR' } });
    const before = await ok(call('GET', u(w, `reservations/${ids.res}/points`), O()));
    expect(before).toMatchObject({ reason: null, member: { memberNo: G.memberNo }, points: 2000, pointValue: { amount: '0.50' }, owed: { amount: '800.00' }, most: 1600, mostWorth: { amount: '800.00' }, used: [] });

    const cashier = await staff(w, 'cashier');
    expect((await call('POST', u(w, `reservations/${ids.res}/points`), cashier, { points: 10 })).statusCode).toBe(400);   // no key
    await code(pay(w, ids.res, 1700, key(), cashier), 409, 'POINTS_EXCEED_OWED');
    await code(pay(w, ids.res, 2500, key(), cashier), 409, 'POINTS_SHORT');
    await code(pay(w, ids.res, 0, key(), cashier), 400, 'VALIDATION_FAILED');
    const k = key();
    const paid = await ok(pay(w, ids.res, 1000, k, cashier), 201);
    expect(paid).toMatchObject({ replayed: false, points: 1000, balance: { amount: '300.00' } });
    const again = await ok(pay(w, ids.res, 1000, k, cashier), 200);                   // the same request again: nothing spent twice
    expect(again).toMatchObject({ replayed: true, lineId: paid.lineId, points: 1000 });
    await code(pay(w, ids.res, 900, k, cashier), 422, 'IDEMPOTENCY_KEY_REUSED');
    ids.paidLine = paid.lineId;

    const lines = await adminDb.selectFrom('folio_posting').select(['posting_type', 'txn_code', 'amount_minor', 'description']).where('folio_id', '=', ids.folio).where('txn_code', '=', 'PAY_POINTS').execute();
    expect(lines).toEqual([{ posting_type: 'PAYMENT', txn_code: 'PAY_POINTS', amount_minor: '-50000', description: `Paid with 1000 loyalty points (${G.memberNo})` }]);
    const books = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', 'a.id', 'e.account_id').select(['a.code', 'a.name', 'e.debit_minor', 'e.credit_minor'])
      .where('e.tenant_id', '=', K.k.T.tenantId).where('a.code', '=', '5230').execute();
    expect(books).toEqual([{ code: '5230', name: 'Loyalty Points Redeemed', debit_minor: '50000', credit_minor: '0' }]);

    const h = await history(G.id);
    expect(h.points[0]).toMatchObject({ kind: 'REDEEM', points: -1000, bill: { folioNo: expect.any(String), amount: { amount: '500.00' } }, givenBack: false, branchId: w.pid });
    const after = await ok(call('GET', u(w, `folios/${ids.folio}/points`), cashier));
    expect(after).toMatchObject({ points: 1000, owed: { amount: '300.00' }, most: 600, used: [{ points: 1000, amount: { amount: '500.00' }, memberNo: G.memberNo, givenBack: false }] });
  });

  it('gives the points back only with the right to cancel payments, with a reason, once: the bill owes it again', async () => {
    const cashier = await staff(w, 'cashier');
    expect((await call('POST', u(w, `loyalty/points/${ids.paidLine}/give-back`), cashier, { reason: 'Guest changed their mind' })).statusCode).toBe(403);
    await code(call('POST', u(w, `loyalty/points/${ids.paidLine}/give-back`), OM(), {}), 400, 'VALIDATION_FAILED');
    await code(call('POST', u(creek, `loyalty/points/${ids.paidLine}/give-back`), OM(), { reason: 'Guest changed their mind' }), 404, 'NOT_FOUND');
    expect(await ok(call('POST', u(w, `loyalty/points/${ids.paidLine}/give-back`), OM(), { reason: 'Guest changed their mind' }))).toEqual({ points: 2000 });
    await code(call('POST', u(w, `loyalty/points/${ids.paidLine}/give-back`), OM(), { reason: 'Twice' }), 409, 'ALREADY_GIVEN_BACK');
    const lines = await adminDb.selectFrom('folio_posting').select(['posting_type', 'amount_minor', 'reason_code']).where('folio_id', '=', ids.folio).where('txn_code', '=', 'PAY_POINTS').orderBy('posted_at').execute();
    expect(lines).toEqual([{ posting_type: 'PAYMENT', amount_minor: '-50000', reason_code: null }, { posting_type: 'REFUND', amount_minor: '50000', reason_code: 'POINTS_BACK' }]);
    const f = await ok(call('GET', u(w, `folios/${ids.folio}/points`), O()));
    expect(f).toMatchObject({ owed: { amount: '800.00' }, used: [{ givenBack: true }] });
    const books = await adminDb.selectFrom('gl_entry as e').innerJoin('gl_account as a', 'a.id', 'e.account_id').select(['e.debit_minor', 'e.credit_minor'])
      .where('e.tenant_id', '=', K.k.T.tenantId).where('a.code', '=', '5230').execute();
    expect(books.reduce((s, x) => s + BigInt(x.debit_minor) - BigInt(x.credit_minor), 0n)).toBe(0n);     // the cost goes away with the points
    const h = await history(G.id);
    expect(h.points[0]).toMatchObject({ kind: 'REVERSAL', points: 1000, note: 'Guest changed their mind', givesBack: ids.paidLine });
    expect(h.points[1]).toMatchObject({ kind: 'REDEEM', givenBack: true });
    // a guest who is not a member: nothing to pay with
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    expect((await ok(call('GET', u(w, `reservations/${r.id}/points`), O()))).reason).toBe('NOT_A_MEMBER');
    await code(pay(w, r.id, 10), 422, 'NOT_A_MEMBER');
  });

  it('counts in the day’s figures as money taken, never as revenue or as what the guest spent', async () => {
    await ok(pay(w, ids.res, 400), 201);                                                // 200.00 of the 800.00
    at('2026-11-05', '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    const day = await adminDb.selectFrom('daily_property_stats').select(['payments', 'other_revenue_minor']).where('property_id', '=', w.pid).where('business_date', '=', '2026-11-05').executeTakeFirstOrThrow();
    expect((typeof day.payments === 'string' ? JSON.parse(day.payments) : day.payments).PAY_POINTS).toBe('20000');   // paid 500.00, given back 500.00, paid 200.00
    expect(day.other_revenue_minor).toBe('80000');                                     // the laundry only
    const spend = (await ok(call('GET', `/v1/guests/${ids.G}/profile`, O()))).summary.spend;
    expect(spend.byType.find((x: any) => x.type === 'LAUNDRY' || x.key === 'LAUNDRY')).toBeTruthy();
    expect(JSON.stringify(spend)).not.toContain('PAY_POINTS');
    at('2026-11-06', '09:00');
  });
});

describe('rewards', () => {
  it('are a catalogue the managers keep, for every branch or one', async () => {
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('POST', '/v1/loyalty/rewards', desk, { name: 'Free dinner', points: 500 })).statusCode).toBe(403);
    await code(call('POST', '/v1/loyalty/rewards', O(), { name: 'X', points: 500 }), 400, 'VALIDATION_FAILED');
    const dinner = await ok(call('POST', '/v1/loyalty/rewards', O(), { name: 'Free dinner for two', nameUr: 'دو افراد کا مفت کھانا', description: 'At the restaurant, any evening', points: 500 }), 201);
    const spa = await ok(call('POST', '/v1/loyalty/rewards', O(), { name: 'Creek spa hour', points: 300, propertyId: creek.pid }), 201);
    Object.assign(ids, { dinner: dinner.id, spa: spa.id });
    expect(dinner).toMatchObject({ points: 500, propertyId: null, active: true, version: 1 });
    await code(call('PATCH', `/v1/loyalty/rewards/${dinner.id}`, O(), { points: 600, version: 9 }), 409, 'VERSION_CONFLICT');
    const list = await ok(call('GET', '/v1/loyalty/rewards', desk));
    expect(list.items.map((x: any) => [x.name, x.points, x.branch ?? null])).toEqual([['Creek spa hour', 300, expect.stringContaining('d9redeem')], ['Free dinner for two', 500, null]]);
  });

  it('are handed over at the desk for points; one for another branch is not, nor one switched off', async () => {
    const cashier = await staff(w, 'front_desk_agent');
    const s = await guest({ fullName: 'Shazia Short' }); const S = await join(s);
    await code(call('POST', u(w, `loyalty/members/${S.id}/rewards`), cashier, { rewardId: ids.dinner }), 409, 'POINTS_SHORT');
    await code(call('POST', u(w, `loyalty/members/${G.id}/rewards`), cashier, { rewardId: ids.spa }), 422, 'REWARD_OTHER_BRANCH');
    const got = await ok(call('POST', u(w, `loyalty/members/${G.id}/rewards`), cashier, { rewardId: ids.dinner, note: 'Anniversary' }), 201);
    expect(got).toMatchObject({ reward: { name: 'Free dinner for two' }, points: 1100 });            // 2000 back, 400 on the bill, 500 on dinner
    const h = await history(G.id);
    expect(h.points[0]).toMatchObject({ kind: 'REDEEM', points: -500, reward: { name: 'Free dinner for two', nameUr: 'دو افراد کا مفت کھانا' }, bill: null, givenBack: false });
    const back = await ok(call('POST', u(w, `loyalty/points/${got.lineId}/give-back`), OM(), { reason: 'Restaurant closed that night' }));
    expect(back).toEqual({ points: 1600 });
    const off = await ok(call('PATCH', `/v1/loyalty/rewards/${ids.dinner}`, O(), { active: false, version: 1 }));
    expect(off.active).toBe(false);
    await code(call('POST', u(w, `loyalty/members/${G.id}/rewards`), cashier, { rewardId: ids.dinner }), 422, 'REWARD_NOT_OFFERED');
    await ok(call('PATCH', `/v1/loyalty/rewards/${ids.dinner}`, O(), { active: true, version: 2 }));
    await ok(call('POST', u(w, `loyalty/members/${G.id}/rewards`), cashier, { rewardId: ids.dinner }), 201);
  });

  it('show on the member’s booking page, with those of that branch only', async () => {
    const tk = (await ok(call('GET', u(w, `reservations/${ids.res}/guest-link`), O()))).token as string;
    const page = await ok(call('GET', `/v1/guest/booking/${tk}`, {}));
    expect(page.loyalty.rewards.map((x: any) => [x.name, x.points])).toEqual([['Free dinner for two', 500]]);
  });
});

describe('rates for members only', () => {
  it('open to a member number and are booked for that member; never for another guest', async () => {
    await code(call('POST', u(w, 'rate-plans'), O(), { code: 'MEMX', name: 'Members', residency: 'RESIDENT', audience: 'MEMBER', companyIds: [w.pid] }), 400, 'VALIDATION_FAILED');
    const mem = (await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'MEM', name: 'Members rate', residency: 'RESIDENT', audience: 'MEMBER' }), 201)).id as string;
    ids.mem = mem;
    await ok(call('PUT', u(w, `rate-plans/${mem}/base-rates`), O(), { items: [{ roomTypeId: w.rt, amount: '10000', extraAdult: '2500', extraChild: '1000' }] }));
    const quote = (extra: Record<string, unknown>) => call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-08', departure: '2026-11-10', adults: 2, channel: 'PHONE', ...extra });
    const sold = (q: any) => q.options.find((o: any) => o.plan.code === 'MEM');
    const plain = await ok(quote({}));
    expect(sold(plain)?.quoteToken ?? null).toBeNull();
    expect(plain.member).toBeNull();
    await code(quote({ memberNo: 'SR9999999' }), 422, 'MEMBER_NOT_FOUND');
    await code(quote({ memberNo: 'nonsense' }), 400, 'VALIDATION_FAILED');
    const q = await ok(quote({ memberNo: G.memberNo.toLowerCase() }));
    expect(q.member).toMatchObject({ id: G.id, memberNo: G.memberNo, guestId: ids.G, name: 'Ghazala Points' });
    const opt = sold(q);
    expect(opt.quoteToken).toBeTruthy();
    expect(opt.totalExTax.amount).toBe('20000.00');
    const other = await guest({ fullName: 'Not A Member' });
    const no = await call('POST', u(w, 'reservations'), O(), { guestId: other, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key());
    expect(no.statusCode).toBe(409); expect(no.json()).toMatchObject({ code: 'NOT_SELLABLE', reasons: expect.arrayContaining([expect.objectContaining({ code: 'MEMBERS_ONLY' })]) });
    const r = await ok(call('POST', u(w, 'reservations'), O(), { guestId: ids.G, source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201);
    ids.memRes = r.id;
    // changing the dates re-prices the stay for the same member
    const d = await ok(call('GET', u(w, `reservations/${r.id}`), O()));
    const moved = await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${d.lines[0].id}`), O(), { arrival: '2026-11-09', departure: '2026-11-11', reason: 'The member asked', version: d.version }));
    expect(moved).toBeTruthy();
  });

  it('do not lock the travel agent of a booking, as a contracted rate does', async () => {
    const sky = await ok(call('POST', '/v1/booking-agents', O(), { name: 'Sky Travels', terms: { kind: 'PERCENT', pct: 10 } }), 201);
    const d = await ok(call('GET', u(w, `reservations/${ids.memRes}`), O()));
    const r = await ok(call('PATCH', u(w, `reservations/${ids.memRes}`), O(), { agentId: sky.id, version: d.version }));
    expect(r.agentId ?? r.agent?.id).toBe(sky.id);
  });

  it('close once the membership is closed', async () => {
    const s = await guest({ fullName: 'Closing Member' }); const M = await join(s);
    const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-12', departure: '2026-11-13', adults: 2, channel: 'PHONE', memberNo: M.memberNo }));
    const tokenOf = q.options.find((o: any) => o.plan.code === 'MEM').quoteToken;
    await ok(call('PATCH', `/v1/loyalty/members/${M.id}`, O(), { status: 'CLOSED', reason: 'Asked to leave', version: M.version }));
    const no = await call('POST', u(w, 'reservations'), O(), { guestId: s, source: 'PHONE', lines: [{ quoteToken: tokenOf }] }, key());
    expect(no.statusCode).toBe(409);
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-12', departure: '2026-11-13', adults: 2, channel: 'PHONE', memberNo: M.memberNo }), 422, 'MEMBER_NOT_FOUND');
  });
});

describe('loyalty reports', () => {
  it('count members by tier and branch, the points moved, and the points still owed', async () => {
    const list = await ok(call('GET', u(w, 'insights'), O()));
    const found = (list.items ?? list.reports ?? list).filter((x: any) => String(x.id).startsWith('loyalty-')).map((x: any) => x.id).sort();
    expect(found).toEqual(['loyalty-activity', 'loyalty-liability', 'loyalty-members']);

    const m = await report(w, 'loyalty-members');
    expect(m.kpis.find((x: any) => x.key === 'open').value).toBe(2);                 // Ghazala and Shazia; the third member closed
    expect(m.kpis.find((x: any) => x.key === 'joined').value).toBe(3);
    expect(m.kpis.find((x: any) => x.key === 'closed').value).toBe(1);
    expect(m.totals).toMatchObject({ open: 2, joined: 3, closed: 1, points: 1100 });
    const byBranch = await report(w, 'loyalty-members', '&group=branch');
    expect(byBranch.rows.map((x: any) => x.what)).toEqual([expect.stringContaining('d9redeem')]);
    const each = await report(w, 'loyalty-members', '&group=list');
    expect(each.rows.map((x: any) => [x.guest, x.status]).sort()).toEqual([['Closing Member', 'Closed'], ['Ghazala Points', 'Open'], ['Shazia Short', 'Open']]);

    const a = await report(w, 'loyalty-activity');
    const kind = (what: string) => a.rows.find((x: any) => x.what === what);
    expect(kind('Used to pay bills')).toMatchObject({ lines: 2, points: -1400, paid: '70000' });
    expect(kind('Given back from bills')).toMatchObject({ lines: 1, points: 1000, paid: '50000' });
    expect(kind('Spent on rewards')).toMatchObject({ lines: 2, points: -1000 });
    expect(kind('Given back from rewards')).toMatchObject({ lines: 1, points: 500 });
    expect(kind('Added or taken away by hand')).toBeUndefined();                     // by hand belongs to no branch
    expect(a.kpis.find((x: any) => x.key === 'bills').value).toBe(400);
    expect(a.kpis.find((x: any) => x.key === 'paid').value).toBe('200.00');
    const all = await report(w, 'loyalty-activity', '&view=all');
    expect(all.rows.find((x: any) => x.what === 'Added or taken away by hand')).toMatchObject({ points: 2000 });
    const lines = await report(w, 'loyalty-activity', '&group=list');
    expect(lines.rows.length).toBe(6);
    expect((await report(creek, 'loyalty-activity')).rows).toEqual([]);

    const l = await report(w, 'loyalty-liability');
    expect(l.kpis.find((x: any) => x.key === 'held').value).toBe(1100);               // 2000 by hand, 400 on the bill, 500 on dinner
    expect(l.kpis.find((x: any) => x.key === 'worth').value).toBe('550.00');
    expect(l.totals).toMatchObject({ points: 1100, worth: '55000' });
  });
});
