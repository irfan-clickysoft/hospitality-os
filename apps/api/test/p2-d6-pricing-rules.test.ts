import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D6 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): pricing rules that move a rate with the hotel's occupancy and with the length of the
// stay. Of the rules of one kind that are reached, the highest threshold applies; occupancy first, then length of stay; on the room charge. A rule is a
// draft until a different person approves it; a live rule is never edited, only switched off. The rate check shows the rules and the booking applies them.
const K = p1Kit('d6pr');
const { call, ok, code, key, hotel, u, guest, staff, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);

describe('pricing rules', () => {
  it('move a night with occupancy and a stay with its length, once approved by someone else, and the booking keeps the price it was shown', async () => {
    const w = await hotel(), w2 = await hotel();                 // six Standard rooms at 12,000 on BAR
    const O = K.k.O;
    const gm = await staff(w, 'general_manager'), desk = await staff(w, 'front_desk_agent');
    const acme = await ok(call('POST', '/v1/companies', O, { name: 'Acme Ltd' }), 201);
    const corp = (await ok(call('POST', u(w, 'rate-plans'), O, { code: 'CORP', name: 'Acme rate', residency: 'RESIDENT', audience: 'CORPORATE', companyIds: [acme.id] }), 201)).id;
    await ok(call('PUT', u(w, `rate-plans/${corp}/base-rates`), O, { items: [{ roomTypeId: w.rt, amount: '11000', extraAdult: '3000', extraChild: '1500' }] }));
    const otherPlan = (await ok(call('GET', u(w2, 'rate-plans'), O))).items[0].id;

    // 1. writing rules: checked, and drafts change nothing
    const rule = (b: Record<string, unknown>, h = O) => call('POST', u(w, 'pricing-rules'), h, b);
    await code(rule({ name: 'Too short', kind: 'LENGTH_OF_STAY', threshold: 1, adjustPct: -10 }), 400, 'VALIDATION_FAILED');
    await code(rule({ name: 'Both', kind: 'OCCUPANCY', threshold: 50, adjustPct: 10, adjustAmount: '500' }), 400, 'VALIDATION_FAILED');
    await code(rule({ name: 'Neither', kind: 'OCCUPANCY', threshold: 50 }), 400, 'VALIDATION_FAILED');
    await code(rule({ name: 'Wild', kind: 'OCCUPANCY', threshold: 50, adjustPct: 500 }), 400, 'VALIDATION_FAILED');
    await code(rule({ name: 'Elsewhere', kind: 'OCCUPANCY', threshold: 50, adjustPct: 10, planIds: [otherPlan] }), 422, 'NOT_FOUND');
    await code(rule({ name: 'Desk', kind: 'OCCUPANCY', threshold: 50, adjustPct: 10 }, desk), 403, 'PERMISSION_DENIED');
    const quiet = await ok(rule({ name: 'Quiet nights', kind: 'OCCUPANCY', threshold: 0, adjustPct: -10 }), 201);
    const busy = await ok(rule({ name: 'Busy nights', kind: 'OCCUPANCY', threshold: 50, adjustPct: 15 }), 201);
    const week = await ok(rule({ name: 'A week or more', kind: 'LENGTH_OF_STAY', threshold: 7, adjustAmount: '-1000' }), 201);
    expect(busy).toMatchObject({ status: 'DRAFT', kind: 'OCCUPANCY', threshold: 50, adjustPct: 15, adjustAmount: null, plans: [], approvedBy: null });
    expect(week).toMatchObject({ adjustPct: null, adjustAmount: '-1000.00', currency: 'PKR' });
    const bar = (q: any) => q.options.find((o: any) => o.plan.code === 'BAR');
    const quote = (arrival: string, departure: string, extra: Record<string, unknown> = {}) => ok(call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE', ...extra }));
    expect(bar(await quote('2026-11-10', '2026-11-11')).nights[0]).toMatchObject({ room: '12000.00', source: 'BASE' });
    // a draft can be corrected; the person who wrote it cannot approve it, nor can the desk
    const fixed = await ok(call('PATCH', u(w, `pricing-rules/${busy.id}`), O, { name: 'Busy nights', kind: 'OCCUPANCY', threshold: 50, adjustPct: 20, version: busy.version }));
    await code(call('PATCH', u(w, `pricing-rules/${busy.id}`), O, { name: 'Busy nights', kind: 'OCCUPANCY', threshold: 50, adjustPct: 25, version: busy.version }), 409, 'STALE');
    await code(call('POST', u(w, `pricing-rules/${busy.id}/approve`), O), 403, 'SELF_APPROVAL');
    await code(call('POST', u(w, `pricing-rules/${busy.id}/approve`), desk), 403, 'PERMISSION_DENIED');
    for (const r of [quiet, fixed, week]) expect((await ok(call('POST', u(w, `pricing-rules/${r.id}/approve`), gm))).status).toBe('ACTIVE');
    await code(call('POST', u(w, `pricing-rules/${busy.id}/approve`), gm), 409, 'RULE_NOT_DRAFT');
    await code(call('PATCH', u(w, `pricing-rules/${busy.id}`), O, { name: 'Busy nights', kind: 'OCCUPANCY', threshold: 50, adjustPct: 30, version: fixed.version + 1 }), 409, 'RULE_LIVE');
    const listed = (await ok(call('GET', u(w, 'pricing-rules'), desk))).items;
    expect(listed.map((r: any) => [r.name, r.status])).toEqual([['Quiet nights', 'ACTIVE'], ['Busy nights', 'ACTIVE'], ['A week or more', 'ACTIVE']]);
    expect(listed[1]).toMatchObject({ adjustPct: 20, approvedBy: { id: expect.any(String) }, createdBy: { id: K.k.T.ownerUserId } });

    // 2. an empty hotel: every public rate is 10% down; the rate agreed with a company is not moved
    let q = await quote('2026-11-10', '2026-11-12');
    expect(bar(q).nights.map((n: any) => [n.room, n.rules])).toEqual([['10800.00', [{ name: 'Quiet nights', kind: 'OCCUPANCY', change: '-1200.00', occupancyPct: 0 }]], ['10800.00', [{ name: 'Quiet nights', kind: 'OCCUPANCY', change: '-1200.00', occupancyPct: 0 }]]]);
    expect(bar(q).subtotal.amount).toBe('21600.00');
    expect(bar(q).nights[0].source).toBe('BASE + RULE:Quiet nights');
    const c = (await quote('2026-11-10', '2026-11-12', { companyId: acme.id, channel: 'CORPORATE' })).options.find((o: any) => o.plan.code === 'CORP');
    expect(c.nights.map((n: any) => [n.room, n.rules])).toEqual([['11000.00', undefined], ['11000.00', undefined]]);

    // 3. three of six rooms sold on the 10th (50%): from then the 10th is a busy night; the 11th stays quiet
    const book = async (arrival: string, departure: string, rooms = 1) => {
      const options = bar(await quote(arrival, departure));
      return ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: Array.from({ length: rooms }, () => ({ quoteToken: options.quoteToken })) }, key()), 201);
    };
    await book('2026-11-10', '2026-11-11', 2);
    const third = await book('2026-11-10', '2026-11-11');                                              // quoted at 2 of 6 (33%): a quiet night
    const nights = async (lineId: string) => (await adminDb.selectFrom('stay_night').select(['business_date', 'room_minor', 'source']).where('reservation_room_id', '=', lineId).orderBy('business_date').execute()).map((n) => [n.business_date, n.room_minor, n.source]);
    expect(await nights(third.lines[0].id)).toEqual([['2026-11-10', '1080000', 'BASE + RULE:Quiet nights']]);
    q = await quote('2026-11-10', '2026-11-12');
    expect(bar(q).nights.map((n: any) => [n.room, n.rules[0].name, n.rules[0].occupancyPct])).toEqual([['14400.00', 'Busy nights', 50], ['10800.00', 'Quiet nights', 0]]);
    // the booking that tipped it, changed later (one guest instead of two), is not priced against itself: it keeps its quiet night
    const line = (await K.detail(w, third.id)).lines[0];
    await ok(call('PATCH', u(w, `reservations/${third.id}/rooms/${line.id}`), O, { adults: 1, reason: 'One guest only', version: line.version }));
    expect(await nights(third.lines[0].id)).toEqual([['2026-11-10', '1080000', 'BASE + RULE:Quiet nights']]);

    // 4. a quote shown before the hotel filled up is not booked at the old price
    const early = bar(await quote('2026-11-12', '2026-11-13'));                                         // quiet: 10,800
    await book('2026-11-12', '2026-11-13', 3);                                                          // now 50% on the 12th
    await code(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: early.quoteToken }] }, key()), 409, 'PRICE_CHANGED');

    // 5. a week's stay: occupancy first, then 1,000 a night off for the length
    q = await quote('2026-11-10', '2026-11-17');
    expect(bar(q).nights.map((n: any) => n.room)).toEqual(['13400.00', '9800.00', '13400.00', '9800.00', '9800.00', '9800.00', '9800.00']);       // 14,400 − 1,000 on the busy nights
    expect(bar(q).nights[0].rules.map((r: any) => [r.name, r.change])).toEqual([['Busy nights', '2400.00'], ['A week or more', '-1000.00']]);
    const long = await ok(call('POST', u(w, 'reservations'), O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: bar(q).quoteToken }] }, key()), 201);
    expect((await nights(long.lines[0].id)).map((n) => n[1])).toEqual(['1340000', '980000', '1340000', '980000', '980000', '980000', '980000']);

    // 6. switched off: prices go back; the bookings already made keep theirs. A rule can be for chosen plans, the company's included
    await code(call('POST', u(w, `pricing-rules/${quiet.id}/switch-off`), O, { reason: 'no' }), 400, 'VALIDATION_FAILED');
    for (const r of [quiet, fixed, week]) expect((await ok(call('POST', u(w, `pricing-rules/${r.id}/switch-off`), O, { reason: 'Season over' }))).status).toBe('OFF');
    await code(call('POST', u(w, `pricing-rules/${quiet.id}/switch-off`), O, { reason: 'Season over' }), 409, 'RULE_NOT_DRAFT');
    expect(bar(await quote('2026-11-20', '2026-11-22')).nights.map((n: any) => n.room)).toEqual(['12000.00', '12000.00']);
    expect((await nights(long.lines[0].id))[0]![1]).toBe('1340000');
    const corpRule = await ok(rule({ name: 'Acme peak', kind: 'OCCUPANCY', threshold: 0, adjustAmount: '500', planIds: [corp], validFrom: '2026-11-21', validTo: '2026-11-21' }), 201);
    await ok(call('POST', u(w, `pricing-rules/${corpRule.id}/approve`), gm));
    q = await quote('2026-11-20', '2026-11-23', { companyId: acme.id, channel: 'CORPORATE' });
    expect(q.options.find((o: any) => o.plan.code === 'CORP').nights.map((n: any) => n.room)).toEqual(['11000.00', '11500.00', '11000.00']);
    expect(bar(q).nights.map((n: any) => n.room)).toEqual(['12000.00', '12000.00', '12000.00']);
    expect((await ok(call('GET', u(w, 'pricing-rules'), O))).items.find((r: any) => r.id === corpRule.id)).toMatchObject({ plans: [{ id: corp, name: 'Acme rate' }], validFrom: '2026-11-21', validTo: '2026-11-21' });
    // the other branch has rules of its own: none
    expect((await ok(call('GET', u(w2, 'pricing-rules'), O))).items).toEqual([]);
  });
});
