import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D7 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): branch set-up shared across the group. A rate plan is made once and copied to chosen
// branches, matched by its code, with prices matched by room type code; a branch's room types, extras, packages and house policies are copied from another.
// Each copy is first shown as what would change at each branch and made only when asked; what is new to a branch starts switched off.
const K = p1Kit('d7bc');
const { call, ok, code, hotel, u, staff, adminDb } = K;
beforeAll(K.setup); afterAll(K.teardown);

describe('copying set-up between branches', () => {
  it('copies a rate plan to chosen branches and a branch’s settings from another, showing what would change first', async () => {
    const O = K.k.O;
    const w = await hotel(), w2 = await hotel(), w3 = await hotel();
    const plans = async (x: typeof w) => (await ok(call('GET', u(x, 'rate-plans'), O))).items as Array<{ id: string; code: string; name: string; status: string; mealPlan: string; minLos: number }>;
    const planAt = async (x: typeof w, c: string) => (await plans(x)).find((p) => p.code === c);
    // at the first branch: a deluxe type, a weekend plan with its terms, prices and a package, and a non-refundable rate derived from BAR
    const dlx = (await ok(call('POST', u(w, 'room-types'), O, { code: 'DLX', name: 'Deluxe', maxAdults: 2, maxChildren: 1, maxOccupancy: 3, baseOccupancy: 2, bedType: 'KING' }), 201)).id;
    const wk = await ok(call('POST', u(w, 'rate-plans'), O, { code: 'WKND', name: 'Weekend', mealPlan: 'BREAKFAST', minLos: 2, residency: 'RESIDENT', extraBed: '2500', commissionPct: 10,
      cancellationRule: { freeUntilHoursBefore: 48, feeType: 'NIGHTS', feeValue: 1 } }), 201);
    await ok(call('PUT', u(w, `rate-plans/${wk.id}/base-rates`), O, { items: [{ roomTypeId: w.rt, amount: '15000', extraAdult: '3000', extraChild: '1500' }, { roomTypeId: dlx, amount: '20000', extraAdult: '3000', extraChild: '1500' }] }));
    const honey = await ok(call('POST', u(w, 'packages'), O, { code: 'HONEY', name: 'Honeymoon', parts: [{ name: 'Flowers', txnCode: 'MISC', price: '2000', rhythm: 'ARRIVAL_NIGHT' }] }), 201);
    await ok(call('PUT', u(w, `rate-plans/${wk.id}/packages`), O, { packageIds: [honey.id] }));
    const nrf = await ok(call('POST', u(w, 'rate-plans'), O, { code: 'NRF', name: 'Non-refundable', residency: 'RESIDENT', derive: { parentPlanId: w.bar, type: 'PERCENT', value: -10, roundTo: '100' } }), 201);

    // the branches a person may copy to and from
    const br = await ok(call('GET', u(w, 'copy-branches'), O));
    const ids = br.rates.map((b: { id: string }) => b.id);
    expect(ids).toEqual(expect.arrayContaining([w2.pid, w3.pid])); expect(ids).not.toContain(w.pid);
    expect(br.settingsFrom.map((b: { id: string }) => b.id)).toEqual(expect.arrayContaining([w2.pid, w3.pid]));

    // 1. the preview says what would happen at each branch, and changes nothing
    await code(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w.pid] }), 422, 'COPY_TO_ITSELF');
    await code(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [] }), 400, 'VALIDATION_FAILED');
    const pre = await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid, w3.pid] }));
    expect(pre).toMatchObject({ plan: { code: 'WKND' }, prices: true, applied: false });
    expect(pre.branches[0]).toMatchObject({ propertyId: w2.pid, action: 'CREATE', startsOff: true, prices: [{ roomType: 'STD', from: null, to: '15000.00' }], missingRoomTypes: ['DLX'], packages: { add: [], missing: ['HONEY'] } });
    expect(await planAt(w2, 'WKND')).toBeUndefined();

    // 2. the copy: the plan arrives switched off, with its terms and the prices of the room types the branch has
    const done = await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid, w3.pid], apply: true }));
    expect(done.applied).toBe(true);
    const c2 = await planAt(w2, 'WKND');
    expect(c2).toMatchObject({ name: 'Weekend', status: 'INACTIVE', mealPlan: 'BREAKFAST', minLos: 2 });
    const full2 = await ok(call('GET', u(w2, `rate-plans/${c2!.id}`), O));
    expect(full2).toMatchObject({ commissionPct: 10, extraBed: { amount: '2500.00' }, cancellationRule: { freeUntilHoursBefore: 48, feeType: 'NIGHTS', feeValue: 1 }, baseRates: [{ roomTypeId: w2.rt, amount: { amount: '15000.00' } }] });
    const audit = await adminDb.selectFrom('audit_log').select(['action']).where('property_id', '=', w2.pid).where('action', '=', 'rate_plan.copy').execute();
    expect(audit.length).toBe(1);

    // 3. changed at the first branch and copied again: the preview names each change; the branch keeps whether its plan is on
    await ok(call('PATCH', u(w2, `rate-plans/${c2!.id}`), O, { status: 'ACTIVE', version: full2.version }));
    const wkNow = await ok(call('GET', u(w, `rate-plans/${wk.id}`), O));
    await ok(call('PATCH', u(w, `rate-plans/${wk.id}`), O, { name: 'Weekend break', version: wkNow.version }));
    await ok(call('PUT', u(w, `rate-plans/${wk.id}/base-rates`), O, { items: [{ roomTypeId: w.rt, amount: '16000', extraAdult: '3000', extraChild: '1500' }] }));
    const pre2 = await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid] }));
    expect(pre2.branches[0]).toMatchObject({ action: 'UPDATE', changes: [{ field: 'name', from: 'Weekend', to: 'Weekend break' }], prices: [{ roomType: 'STD', from: '15000.00', to: '16000.00' }] });
    await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid], apply: true }));
    expect(await planAt(w2, 'WKND')).toMatchObject({ name: 'Weekend break', status: 'ACTIVE' });
    expect((await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid] }))).branches[0].action).toBe('NOTHING');
    // without prices, only the terms
    expect((await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w3.pid], prices: false }))).branches[0]).toMatchObject({ action: 'UPDATE', prices: [] });

    // 4. a derived rate needs its parent at the branch; a branch where the code is a base plan cannot take it
    const nrf2 = (await ok(call('POST', u(w, `rate-plans/${nrf.id}/copy`), O, { to: [w2.pid], apply: true }))).branches[0];
    expect(nrf2).toMatchObject({ action: 'CREATE', planId: expect.any(String) });
    expect(await ok(call('GET', u(w2, `rate-plans/${nrf2.planId}`), O))).toMatchObject({ kind: 'DERIVED', parentPlanId: w2.bar, status: 'INACTIVE', derive: { type: 'PERCENT', value: -10 } });
    const wkr = await ok(call('POST', u(w, 'rate-plans'), O, { code: 'WKNR', name: 'Weekend non-refundable', residency: 'RESIDENT', derive: { parentPlanId: wk.id, type: 'PERCENT', value: -5, roundTo: '100' } }), 201);
    const w4 = await hotel();
    expect((await ok(call('POST', u(w, `rate-plans/${wkr.id}/copy`), O, { to: [w4.pid] }))).branches[0]).toMatchObject({ action: 'CANNOT', reason: 'PARENT_MISSING', parentCode: 'WKND' });
    await ok(call('POST', u(w3, 'rate-plans'), O, { code: 'NRF', name: 'Own NRF', residency: 'RESIDENT' }), 201);
    expect((await ok(call('POST', u(w, `rate-plans/${nrf.id}/copy`), O, { to: [w3.pid] }))).branches[0]).toMatchObject({ action: 'CANNOT', reason: 'KIND_DIFFERS' });

    // 5. rights: rates are copied only to branches where the person manages rates
    const pa = await staff(w, 'property_admin');
    await code(call('POST', u(w, `rate-plans/${wk.id}/copy`), pa, { to: [w2.pid] }), 403, 'BRANCH_NOT_ALLOWED');
    expect((await ok(call('GET', u(w, 'copy-branches'), pa))).rates).toEqual([]);
    const acc = await staff(w, 'accountant');
    expect((await call('POST', u(w, `rate-plans/${wk.id}/copy`), acc, { to: [w2.pid] })).statusCode).toBe(403);

    // 6. settings: the first branch's room types, extras, packages and house policies, previewed then copied to the second
    await ok(call('POST', u(w, 'addons'), O, { code: 'AIRPORT', name: 'Airport pick-up', kind: 'TRANSFER', txnCode: 'MISC', price: '3000' }), 201);
    await adminDb.updateTable('room_type').set({ description: 'Garden view' }).where('id', '=', w.rt).execute();
    await adminDb.updateTable('property').set({ check_in_time: '13:00', rolling_no_show_nights: 2, short_stay_rule: JSON.stringify({ tiers: [{ upToHours: 6, percent: 50 }] }), hk_turndown: 'VIP' } as never).where('id', '=', w.pid).execute();
    const types2 = async () => (await ok(call('GET', u(w2, 'room-types'), O))).items as Array<{ code: string; description: string | null; status: string }>;
    const before = await types2();
    const all = ['roomTypes', 'extras', 'packages', 'policies'];
    await code(call('POST', u(w2, 'copy-settings'), O, { from: w2.pid, parts: all }), 422, 'COPY_TO_ITSELF');
    const sp = await ok(call('POST', u(w2, 'copy-settings'), O, { from: w.pid, parts: all }));
    expect(sp).toMatchObject({ from: { id: w.pid }, applied: false });
    expect(sp.roomTypes.items).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DLX', action: 'CREATE' }), expect.objectContaining({ code: 'STD', action: 'UPDATE', changes: [{ field: 'description', from: null, to: 'Garden view' }] })]));
    expect(sp.extras.items).toEqual([expect.objectContaining({ code: 'AIRPORT', action: 'CREATE', startsOff: true })]);
    expect(sp.packages.items).toEqual([expect.objectContaining({ code: 'HONEY', action: 'CREATE', startsOff: true })]);
    expect(sp.policies.changes).toEqual(expect.arrayContaining([{ field: 'checkInTime', from: '14:00', to: '13:00' }, { field: 'rollingNoShowNights', from: expect.anything(), to: 2 }, { field: 'shortStays' }, { field: 'turndown', from: expect.any(String), to: 'VIP' }]));
    expect(await types2()).toEqual(before);
    // only a manager of the branch's set-up copies into it, and only from a branch they can see
    await code(call('POST', u(w2, 'copy-settings'), await staff(w2, 'property_admin'), { from: w.pid, parts: all }), 403, 'PERMISSION_DENIED');
    const gm2 = await staff(w2, 'general_manager');
    await code(call('POST', u(w2, 'copy-settings'), gm2, { from: w.pid, parts: all }), 403, 'BRANCH_NOT_ALLOWED');
    const applied = await ok(call('POST', u(w2, 'copy-settings'), O, { from: w.pid, parts: all, apply: true }));
    expect(applied.applied).toBe(true);
    expect(await types2()).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'DLX', status: 'ACTIVE' }), expect.objectContaining({ code: 'STD', description: 'Garden view' })]));
    const addon = await adminDb.selectFrom('addon').select(['status', 'price_minor']).where('property_id', '=', w2.pid).where('code', '=', 'AIRPORT').executeTakeFirstOrThrow();
    expect(addon).toEqual({ status: 'INACTIVE', price_minor: '300000' });
    const pkg = await adminDb.selectFrom('package').select(['id', 'status']).where('property_id', '=', w2.pid).where('code', '=', 'HONEY').executeTakeFirstOrThrow();
    expect(pkg.status).toBe('INACTIVE');
    expect((await adminDb.selectFrom('package_part').select('name').where('package_id', '=', pkg.id).execute()).map((x) => x.name)).toEqual(['Flowers']);
    const p2 = await adminDb.selectFrom('property').select(['check_in_time', 'rolling_no_show_nights', 'short_stay_rule', 'hk_turndown', 'name']).where('id', '=', w2.pid).executeTakeFirstOrThrow();
    expect(p2).toMatchObject({ rolling_no_show_nights: 2, short_stay_rule: { tiers: [{ upToHours: 6, percent: 50 }] }, hk_turndown: 'VIP', name: 'd7bc 2' });
    expect(String(p2.check_in_time).slice(0, 5)).toBe('13:00');
    // copied again: nothing left to change; a package already there is left as it is
    const again = await ok(call('POST', u(w2, 'copy-settings'), O, { from: w.pid, parts: all }));
    expect(again.roomTypes.items).toEqual([]); expect(again.extras.items).toEqual([]); expect(again.policies.changes).toEqual([]);
    expect(again.packages.items).toEqual([expect.objectContaining({ code: 'HONEY', action: 'SKIP', reason: 'EXISTS_HERE' })]);
    // the branch still prices its stays with the new deluxe type in place
    expect((await ok(call('POST', u(w2, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }))).options.length).toBeGreaterThan(0);

    // 7. now that the branch has the deluxe type and the package, the plan copy brings their prices and the package too
    expect((await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w2.pid] }))).branches[0]).toMatchObject({ action: 'UPDATE', prices: [{ roomType: 'DLX', from: null, to: '20000.00' }], missingRoomTypes: [], packages: { add: ['HONEY'], missing: [] } });

    // 8. a branch in another currency takes no prices
    await adminDb.updateTable('property').set({ currency: 'AED' }).where('id', '=', w4.pid).execute();
    expect((await ok(call('POST', u(w, `rate-plans/${wk.id}/copy`), O, { to: [w4.pid] }))).branches[0]).toMatchObject({ action: 'CANNOT', reason: 'CURRENCY_DIFFERS' });
    expect((await ok(call('POST', u(w4, 'copy-settings'), O, { from: w.pid, parts: ['extras', 'roomTypes'] }))).extras).toEqual({ cannot: 'CURRENCY_DIFFERS', items: [] });
  });
});
