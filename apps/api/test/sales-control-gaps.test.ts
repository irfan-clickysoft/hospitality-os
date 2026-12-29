import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { p1Kit } from './p1-kit.js';
import { testClock } from './harness.js';
import { JobRunner } from '../src/jobs/job-runner.js';
import { ReservationsService } from '../src/reservations/reservations.service.js';

// Sales controls: a sell limit counts every room of one booking, and never a room against itself; a promotion's plan and discount are only for its code
// and its nights; hold expiry carries on past one hold it cannot let go; and one person can hold only as many rooms as one booking has, with each hold audited.
const K = p1Kit('scg');
const { call, ok, code, at, hotel, u, setBd, book, staff, guest, checkIn, key, detail, quote, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const occupant = (n: number) => ({ fullName: `Guest ${n}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: `35202${String(5000000 + n)}1`, nationality: 'PK' });

describe('a sell limit', () => {
  it('counts every room of one booking: two rooms are refused when the limit allows one', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    await ok(call('POST', u(w, `rate-plans/${w.bar}/sell-limits`), O(), { from: '2026-11-10', to: '2026-11-10', maxRooms: 1 }), 201);
    const lines = [{ quoteToken: await quote(w, { arrival: '2026-11-10', departure: '2026-11-11' }) }, { quoteToken: await quote(w, { arrival: '2026-11-10', departure: '2026-11-11' }) }];
    const r = await code(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines }, key()), 409, 'NOT_SELLABLE');
    expect(r.reasons.map((x: any) => x.code)).toContain('SELL_LIMIT_REACHED');
    expect(await adminDb.selectFrom('reservation_room').select('id').where('property_id', '=', w.pid).execute()).toEqual([]);
    await ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines: [lines[0]] }, key()), 201);      // one room: allowed
  });

  it('does not count a room against itself: the booking holding the last room can change its guests and dates, and be extended in the house', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    await ok(call('POST', u(w, `rate-plans/${w.bar}/sell-limits`), O(), { from: '2026-11-10', to: '2026-11-10', maxRooms: 1 }), 201);
    const r = await book(w, { arrival: '2026-11-10', departure: '2026-11-11' });
    let line = (await detail(w, r.id)).lines[0];
    await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${line.id}`), O(), { adults: 1, reason: 'One guest only', version: line.version }));
    line = (await detail(w, r.id)).lines[0];
    await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${line.id}`), O(), { departure: '2026-11-12', reason: 'One more night', version: line.version }));
    expect((await detail(w, r.id)).lines[0].departure).toBe('2026-11-12');
    const other = await book(w, { arrival: '2026-11-09', departure: '2026-11-10' });        // another booking still cannot take the limited night
    const ol = (await detail(w, other.id)).lines[0];
    const moved = await code(call('PATCH', u(w, `reservations/${other.id}/rooms/${ol.id}`), O(), { departure: '2026-11-11', reason: 'Longer stay', version: ol.version }), 409, 'NOT_SELLABLE');
    expect(moved.reasons.map((x: any) => x.code)).toContain('SELL_LIMIT_REACHED');

    const h = await hotel({ rate: '10000' }); await setBd(h, '2026-11-05'); at('2026-11-05', '14:00');
    await ok(call('POST', u(h, `rate-plans/${h.bar}/sell-limits`), O(), { from: '2026-11-05', to: '2026-11-05', maxRooms: 1 }), 201);
    const g = await book(h, { arrival: '2026-11-05', departure: '2026-11-06' });
    await checkIn(h, g, h.room['101']!);
    await ok(call('POST', u(h, `reservations/${g.id}/rooms/${g.lines[0].id}/extend`), O(), { departure: '2026-11-07' }));
    expect((await detail(h, g.id)).lines[0].departure).toBe('2026-11-07');
  });
});

describe('a promotion', () => {
  it('opens its plan only with its code: a walk-in cannot be sold it, and it is never the walk-in rate', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const promo = (await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'AAPROMO', name: 'Promo only', residency: 'RESIDENT', promoOnly: true, derive: { parentPlanId: w.bar, type: 'PERCENT', value: -2000 } }), 201)).id;
    const desk = await staff(w, 'front_desk_agent');
    const body = (n: number, extra: Record<string, unknown>) => ({ guest: { fullName: `Walker ${n}`, phone: `0311${String(6200000 + n).slice(-7)}`, nationality: 'PK' }, roomTypeId: w.rt, nights: 1, adults: 2, occupants: [occupant(n)], allowNotReady: true, ...extra });
    await code(call('POST', u(w, 'front-desk/walk-ins'), desk, body(1, { ratePlanId: promo, roomId: w.room['101'] }), key()), 422, 'PROMO_CODE_NEEDED');
    const r2 = await ok(call('POST', u(w, 'front-desk/walk-ins'), desk, body(2, { roomId: w.room['102'] }), key()), 201);
    const l2 = await adminDb.selectFrom('reservation_room').select(['rate_plan_id', 'total_minor']).where('reservation_id', '=', r2.id).executeTakeFirstOrThrow();
    expect(l2).toMatchObject({ rate_plan_id: w.bar, total_minor: '1000000' });          // "AAPROMO" sorts first, but only a code opens it
  });

  it('discounts only its own nights: nights moved or added outside them are at the full price', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const spring = (await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'SPRING', name: 'Spring offer', residency: 'RESIDENT', promoOnly: true, derive: { parentPlanId: w.bar, type: 'PERCENT', value: 0 } }), 201)).id;
    await ok(call('POST', u(w, 'promo-codes'), O(), { code: 'NARROW', name: 'Two nights only', discountPct: 15, planIds: [spring], stayFrom: '2026-11-15', stayTo: '2026-11-16' }), 201);
    const desk = await staff(w, 'front_desk_agent');
    const bookIt = async (arrival: string, departure: string) => {
      const q = await ok(call('POST', u(w, 'quotes'), desk, { arrival, departure, adults: 2, channel: 'PHONE', promoCode: 'NARROW' }));
      return ok(call('POST', u(w, 'reservations'), desk, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.options.find((o: any) => o.plan.code === 'SPRING').quoteToken }] }, key()), 201);
    };
    const r = await bookIt('2026-11-15', '2026-11-16');
    let line = (await detail(w, r.id)).lines[0];
    expect(line.total.amount).toBe('8500.00');
    await ok(call('PATCH', u(w, `reservations/${r.id}/rooms/${line.id}`), desk, { arrival: '2026-11-20', departure: '2026-11-21', reason: 'Guest moved the dates', version: line.version }));
    line = (await detail(w, r.id)).lines[0];
    expect([line.total.amount, line.discount.amount.amount]).toEqual(['10000.00', '0.00']);
    // moved within the promotion's nights, it keeps the discount; one more night outside them is at the full price
    const s = await bookIt('2026-11-15', '2026-11-16');
    let sl = (await detail(w, s.id)).lines[0];
    await ok(call('PATCH', u(w, `reservations/${s.id}/rooms/${sl.id}`), desk, { arrival: '2026-11-16', departure: '2026-11-18', reason: 'One night later, one more', version: sl.version }));
    sl = (await detail(w, s.id)).lines[0];
    expect(sl.nightPrices.map((n: any) => [n.date, n.discount])).toEqual([['2026-11-16', '1500.00'], ['2026-11-17', '0.00']]);
    expect(sl.total.amount).toBe('18500.00');
  });

  it('an in-house extension past the promotion\'s nights is at the full price', async () => {
    const w = await hotel({ rate: '10000' }); await setBd(w, '2026-11-15'); at('2026-11-15', '14:00');
    const spring = (await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'SPRING', name: 'Spring offer', residency: 'RESIDENT', promoOnly: true, derive: { parentPlanId: w.bar, type: 'PERCENT', value: 0 } }), 201)).id;
    await ok(call('POST', u(w, 'promo-codes'), O(), { code: 'ONENIGHT', name: 'One night', discountPct: 20, planIds: [spring], stayFrom: '2026-11-15', stayTo: '2026-11-15' }), 201);
    const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-15', departure: '2026-11-16', adults: 2, channel: 'PHONE', promoCode: 'ONENIGHT' }));
    const r = await ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.options.find((o: any) => o.plan.code === 'SPRING').quoteToken }] }, key()), 201);
    await checkIn(w, r, w.room['101']!);
    await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/extend`), O(), { departure: '2026-11-17' }));
    const nights = await adminDb.selectFrom('stay_night').select(['business_date', 'discount_minor']).where('reservation_room_id', '=', r.lines[0].id).orderBy('business_date').execute();
    expect(nights.map((n) => [n.business_date, n.discount_minor])).toEqual([['2026-11-15', '200000'], ['2026-11-16', '0']]);
  });
});

describe('the hold job', () => {
  it('lets rooms held during a booking go back on sale even when an option cannot be expired', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const h = await ok(call('POST', u(w, 'holds'), O(), { roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12' }), 201);
    at('2026-11-05', '10:45');
    const svc = K.k.app.get(ReservationsService);
    const spy = vi.spyOn(svc, 'expireOptions').mockRejectedValue(new Error('an option that cannot expire'));
    const opt = await book(w, { arrival: '2026-11-20', departure: '2026-11-21', extra: { hold: { minutes: 30 } } });
    await adminDb.updateTable('reservation').set({ option_expires_at: new Date(testClock.now() - 60_000) }).where('id', '=', opt.id).execute();
    const job = K.k.app.get(JobRunner).list().find((j) => j.name === 'expire-holds')!;
    try { await expect(job.run()).rejects.toThrow('an option that cannot expire'); } finally { spy.mockRestore(); }
    const row = await adminDb.selectFrom('inventory_session_hold').select(['released_at', 'release_reason']).where('id', '=', h.id).executeTakeFirstOrThrow();
    expect(row.release_reason).toBe('LAPSED');
    await job.run();                                                    // the next run, with nothing in the way, expires the option
    expect((await adminDb.selectFrom('reservation').select('status').where('id', '=', opt.id).executeTakeFirstOrThrow()).status).not.toBe('OPTION');
  });
});

describe('holding rooms', () => {
  it('is capped at one booking\'s rooms per person at a time, and every hold is audited', async () => {
    const w = await hotel({ rooms: 14 }); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const desk = await staff(w, 'front_desk_agent');
    const hold = (rooms: number, arrival = '2026-11-10', departure = '2026-11-12') => call('POST', u(w, 'holds'), desk, { roomTypeId: w.rt, arrival, departure, rooms });
    for (let n = 0; n < 4; n++) await ok(hold(2), 201);
    const r = await code(hold(3), 409, 'HOLD_LIMIT');
    expect(r).toMatchObject({ held: 8, limit: 10 });
    const last = await ok(hold(2), 201);                          // up to 10
    await code(hold(1, '2026-11-11'), 409, 'HOLD_LIMIT');           // on any dates
    await ok(call('POST', u(w, 'holds'), O(), { roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12', rooms: 2 }), 201);      // someone else may still hold
    await ok(call('DELETE', u(w, `holds/${last.id}`), desk), 200);
    await ok(hold(2, '2026-11-11'), 201);                           // let go of two, may hold two again
    at('2026-11-05', '10:11');                                      // lapsed holds no longer count, before the job has run
    await ok(hold(10, '2026-11-13', '2026-11-14'), 201);
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'after']).where('property_id', '=', w.pid).where('action', '=', 'inventory.session_hold').execute();
    expect(audit).toHaveLength(8);
    expect(audit.map((a) => (a.after as any).rooms).sort()).toEqual([10, 2, 2, 2, 2, 2, 2, 2].sort());
  });
});
