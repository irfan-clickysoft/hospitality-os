import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TenantDb } from '../src/db/tenant-db.js';
import { InventoryService } from '../src/inventory/inventory.service.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A7: sell limits per rate plan and night (05.10), promotion codes (08.07), rooms held while a booking is made (05.18) and the
// waiting list (04.13).
const K = p1Kit('slc');
const { call, ok, code, at, hotel, u, setBd, staff, guest, key, detail } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const quoteAll = (w: W, body: Record<string, unknown>, h = O()) => ok(call('POST', u(w, 'quotes'), h, { adults: 2, channel: 'PHONE', ...body }));
const bookWith = (w: W, token: string, extra: Record<string, unknown> = {}, h = O()) => guest().then((g) => call('POST', u(w, 'reservations'), h, { guestId: g, source: 'PHONE', lines: [{ quoteToken: token }], ...extra }, key()));
const problems = (w: W) => runWithTenant({ tenantId: K.k.T.tenantId, requestId: 'test' }, () => K.k.app.get(TenantDb).tx((trx) => K.k.app.get(InventoryService).checkInvariants(trx, w.pid)));

describe('sell limits and promotion codes', () => {
  it('stops selling a rate once its limit for a night is reached, on every channel or one, also for a quote made before', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    await ok(call('POST', u(w, `rate-plans/${w.bar}/sell-limits`), O(), { from: '2026-11-10', to: '2026-11-11', maxRooms: 1 }), 201);
    const early = (await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options[0].quoteToken;
    const first = (await quoteAll(w, { arrival: '2026-11-11', departure: '2026-11-12' })).options[0].quoteToken;
    await ok(bookWith(w, first), 201);
    // the limit is reached on the 11th: the plan is no longer offered for a stay over that night, and the earlier quote cannot be booked
    expect((await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options).toEqual([]);
    const why = await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12', includeUnavailable: true });
    expect(why.options[0].reasons.map((r: any) => r.code)).toContain('SELL_LIMIT_REACHED');
    await code(bookWith(w, early), 409, 'NOT_SELLABLE');
    expect((await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-11' })).options[0].bookable).toBe(true);     // the 10th still has room under the limit
    expect((await quoteAll(w, { arrival: '2026-11-12', departure: '2026-11-13' })).options[0].bookable).toBe(true);     // outside the limit
    // a limit on one channel: none to OTAs on the 20th, the phone still sells
    await ok(call('POST', u(w, `rate-plans/${w.bar}/sell-limits`), O(), { from: '2026-11-20', to: '2026-11-20', maxRooms: 0, channel: 'OTA' }), 201);
    expect((await quoteAll(w, { arrival: '2026-11-20', departure: '2026-11-21', channel: 'OTA' })).options).toEqual([]);
    expect((await quoteAll(w, { arrival: '2026-11-20', departure: '2026-11-21', channel: 'PHONE' })).options.length).toBe(1);
    const limits = (await ok(call('GET', u(w, `rate-plans/${w.bar}/sell-limits`), O()))).items;
    expect(limits.map((l: any) => [l.from, l.channel, l.maxRooms, l.mostSold])).toEqual([['2026-11-10', null, 1, 1], ['2026-11-20', 'OTA', 0, 0]]);
    await ok(call('DELETE', u(w, `rate-plans/${w.bar}/sell-limits/${limits[0].id}`), O()));
    expect((await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options[0].bookable).toBe(true);
    const desk = await staff(w, 'front_desk_agent');
    await code(call('POST', u(w, `rate-plans/${w.bar}/sell-limits`), desk, { from: '2026-11-10', to: '2026-11-11', maxRooms: 1 }), 403, 'PERMISSION_DENIED');
  });

  it('a promotion code opens its plans at its discount, for its dates, as many times as it may be used', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const spring = (await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'SPRING', name: 'Spring offer', residency: 'RESIDENT', promoOnly: true, derive: { parentPlanId: w.bar, type: 'PERCENT', value: 0 } }), 201)).id;
    const p = await ok(call('POST', u(w, 'promo-codes'), O(), { code: 'spring15', name: 'Spring 15%', discountPct: 15, planIds: [spring], stayFrom: '2026-11-01', stayTo: '2026-11-30', maxUses: 1 }), 201);
    expect(p).toMatchObject({ code: 'SPRING15', discountPct: 15, used: 0, plans: [{ id: spring, name: 'Spring offer' }] });
    await code(call('POST', u(w, 'promo-codes'), O(), { code: 'SPRING15', name: 'Again', planIds: [spring], stayFrom: '2026-11-01', stayTo: '2026-11-30' }), 409, 'PROMO_CODE_TAKEN');
    // without the code the promotion plan is not offered; with it, it is, 15% off, and the public rate stays as it is
    const plain = await quoteAll(w, { arrival: '2026-11-15', departure: '2026-11-16' });
    expect(plain.options.map((o: any) => o.plan.code)).toEqual(['BAR']);
    const q = await quoteAll(w, { arrival: '2026-11-15', departure: '2026-11-16', promoCode: 'spring15' });
    expect(q.promo).toMatchObject({ code: 'SPRING15', discountPct: 15 });
    const offer = q.options.find((o: any) => o.plan.code === 'SPRING');
    expect(offer).toMatchObject({ bookable: true, totalExTax: { amount: '8500.00' }, promo: { code: 'SPRING15' }, discount: { pct: 15, status: 'APPLIED' } });
    expect(q.options.find((o: any) => o.plan.code === 'BAR').totalExTax.amount).toBe('10000.00');
    // it cannot be stacked on another discount, and a desk agent may book it without giving a reason of their own
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-15', departure: '2026-11-16', adults: 2, promoCode: 'SPRING15', discountPct: 5 }), 422, 'PROMO_WITH_DISCOUNT');
    const desk = await staff(w, 'front_desk_agent');
    const dq = await quoteAll(w, { arrival: '2026-11-15', departure: '2026-11-16', promoCode: 'SPRING15' }, desk);
    const r = await ok(bookWith(w, dq.options.find((o: any) => o.plan.code === 'SPRING').quoteToken, {}, desk), 201);
    const line = (await detail(w, r.id)).lines[0];
    expect(line.total?.amount ?? line.totalExTax?.amount ?? r.totalExTax.amount).toBe('8500.00');
    // used once: the code is used up
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-15', departure: '2026-11-16', adults: 2, promoCode: 'SPRING15' }), 422, 'PROMO_USED_UP');
    await code(bookWith(w, offer.quoteToken), 409, 'PROMO_USED_UP');                                             // a quote made before it was used up
    expect((await ok(call('GET', u(w, 'promo-codes'), O()))).items[0]).toMatchObject({ code: 'SPRING15', used: 1, maxUses: 1 });
    // its dates, its booking window, unknown and paused codes
    await ok(call('POST', u(w, 'promo-codes'), O(), { code: 'LATE', name: 'Late autumn', planIds: [spring], stayFrom: '2026-11-01', stayTo: '2026-11-30', bookUntil: '2026-11-06' }), 201);
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-30', departure: '2026-12-02', adults: 2, promoCode: 'LATE' }), 422, 'PROMO_DATES');
    expect((await quoteAll(w, { arrival: '2026-11-29', departure: '2026-12-01', promoCode: 'late' })).options.some((o: any) => o.plan.code === 'SPRING')).toBe(true);
    await setBd(w, '2026-11-07');
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-20', departure: '2026-11-21', adults: 2, promoCode: 'LATE' }), 422, 'PROMO_ENDED');
    await code(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-20', departure: '2026-11-21', adults: 2, promoCode: 'NOPE' }), 422, 'PROMO_UNKNOWN');
    await code(call('POST', u(w, 'promo-codes'), desk, { code: 'DESK', name: 'Desk', planIds: [spring], stayFrom: '2026-11-01', stayTo: '2026-11-30' }), 403, 'PERMISSION_DENIED');
  });
});

describe('rooms held while a booking is made, and the waiting list', () => {
  it('holds the last room for the person making the booking, gives it back when they book, give up or take too long', async () => {
    const w = await hotel({ rate: '10000', rooms: 1 }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const other = await staff(w, 'front_desk_agent');
    const token = (await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options[0].quoteToken;
    const h = await ok(call('POST', u(w, 'holds'), O(), { roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12' }), 201);
    expect(h.minutes).toBe(10);
    // the other desk cannot have it meanwhile, and the counts still agree
    expect((await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' }, other)).options).toEqual([]);
    await code(call('POST', u(w, 'holds'), other, { roomTypeId: w.rt, arrival: '2026-11-11', departure: '2026-11-12' }), 409, 'AVAILABILITY_CHANGED');
    await code(call('DELETE', u(w, `holds/${h.id}`), other), 404, 'NOT_FOUND');                                  // only the person holding gives it up
    expect(await problems(w)).toEqual([]);
    // booking with the hold: the room passes from the hold to the booking
    await ok(bookWith(w, token, { holdIds: [h.id] }), 201);
    expect(await problems(w)).toEqual([]);
    // given up: back on sale at once; giving up twice is harmless
    const h2 = await ok(call('POST', u(w, 'holds'), O(), { roomTypeId: w.rt, arrival: '2026-11-13', departure: '2026-11-14' }), 201);
    expect(await ok(call('DELETE', u(w, `holds/${h2.id}`), O()))).toEqual({ released: true });
    expect(await ok(call('DELETE', u(w, `holds/${h2.id}`), O()))).toEqual({ released: false });
    // renewed a few times at most
    const h3 = await ok(call('POST', u(w, 'holds'), other, { roomTypeId: w.rt, arrival: '2026-11-13', departure: '2026-11-14' }), 201);
    for (let k = 0; k < 3; k++) await ok(call('POST', u(w, `holds/${h3.id}/renew`), other));
    await code(call('POST', u(w, `holds/${h3.id}/renew`), other), 409, 'HOLD_RENEW_LIMIT');
    // nobody books: ten minutes later the hold job gives the room back
    at('2026-11-05', '10:09'); expect((await K.k.app.get(PlatformJobs).expireSessionHolds()).released).toBe(0);
    at('2026-11-05', '10:11'); expect((await K.k.app.get(PlatformJobs).expireSessionHolds()).released).toBeGreaterThanOrEqual(1);
    await code(call('POST', u(w, `holds/${h3.id}/renew`), other), 409, 'HOLD_LAPSED');
    expect((await quoteAll(w, { arrival: '2026-11-13', departure: '2026-11-14' })).options[0].bookable).toBe(true);
    expect(await problems(w)).toEqual([]);
  });

  it('keeps guests waiting for full dates, says when a room frees up, and books it for them', async () => {
    const w = await hotel({ rate: '10000', rooms: 1 }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const taken = await ok(bookWith(w, (await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options[0].quoteToken), 201);
    const relative = await guest({ fullName: 'Known Guest', phone: '03001112233', allowDuplicate: true });      // someone else on the same phone
    const known = await guest({ fullName: 'Waiting M. Guest', phone: '03001112233', allowDuplicate: true });      // the hotel already has this person's profile
    const e = await ok(call('POST', u(w, 'waitlist'), O(), { guestName: 'Waiting Guest', phone: '0300 1112233', roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12', note: 'Any floor' }), 201);
    const e2 = await ok(call('POST', u(w, 'waitlist'), O(), { guestId: await guest({ fullName: 'Second Waiter' }), arrival: '2026-11-10', departure: '2026-11-11' }), 201);
    let list = (await ok(call('GET', u(w, 'waitlist'), O()))).items;
    expect(list.map((x: any) => [x.guestName, x.status, x.roomFree])).toEqual([['Waiting Guest', 'WAITING', false], ['Second Waiter', 'WAITING', false]]);
    // the booking is cancelled: the waiting guests are told a room is free
    await ok(call('POST', u(w, `reservations/${taken.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    list = (await ok(call('GET', u(w, 'waitlist'), O()))).items;
    expect(list[0]).toMatchObject({ roomFree: true, freeTypes: [{ roomTypeId: w.rt, rooms: 1 }] });
    expect((await ok(call('GET', u(w, 'waitlist/due'), O()))).items.map((x: any) => x.id)).toEqual([e.id, e2.id]);
    await ok(call('POST', u(w, `waitlist/${e.id}/offer`), O(), { note: 'Called, will confirm by noon' }));
    // the room offered must be for what the guest is waiting for
    const wrong = (await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-11' })).options[0].quoteToken;
    await code(call('POST', u(w, `waitlist/${e.id}/book`), O(), { quoteToken: wrong }, key()), 422, 'WAITLIST_MISMATCH');
    const right = (await quoteAll(w, { arrival: '2026-11-10', departure: '2026-11-12' })).options[0].quoteToken;
    const b = await ok(call('POST', u(w, `waitlist/${e.id}/book`), O(), { quoteToken: right, source: 'PHONE' }, key()), 201);
    expect(b).toMatchObject({ status: 'BOOKED', reservation: { confirmationNo: expect.any(String) } });
    const d = await detail(w, b.reservation.id);
    expect(d.guest.id).toBe(known); expect(d.guest.id).not.toBe(relative);                                                          // booked under their own profile: not a second one, nor the relative's
    expect(d.history.some((x: any) => x.action === 'FROM_WAITLIST')).toBe(true);
    // the other guest's dates are full again; their entry is closed with a reason, and a closed entry cannot be offered
    expect((await ok(call('GET', u(w, 'waitlist'), O()))).items.map((x: any) => [x.id, x.roomFree])).toEqual([[e2.id, false]]);
    await ok(call('POST', u(w, `waitlist/${e2.id}/close`), O(), { reason: 'Booked elsewhere' }));
    await code(call('POST', u(w, `waitlist/${e2.id}/offer`), O(), {}), 409, 'WAITLIST_CLOSED');
    const all = (await ok(call('GET', u(w, 'waitlist?status=all'), O()))).items;
    expect(all.map((x: any) => x.status).sort()).toEqual(['BOOKED', 'CLOSED']);
  });
});
