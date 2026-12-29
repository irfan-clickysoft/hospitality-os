import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';
import { testClock } from './harness.js';

// A shared room's night (D4) is split: the booking's own part, and each sharer's part on their own bill. Where a night is taken as a whole, the
// sharers' parts are part of it: a room night that comes off the bill takes them along (as it takes the night's discount and packages), and the
// nights the audit kept the room for a late arrival count in full towards the fee if the booking is then cancelled or marked a no-show.
const K = p1Kit('shn');
const { call, ok, at, hotel, u, setBd, book, guest, checkIn, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
const windows = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}/windows`), O()));
const roomCharges = (win: any) => win.charges.filter((c: any) => !c.reversed && c.txnCode === 'ROOM').map((c: any) => [c.businessDate, c.amount.amount]);
const share = (w: W, r: { id: string; lines: Array<{ id: string }> }, guestId: string, percent: number) =>
  ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/shares`), O(), { guestId, percent }), 201);

describe('a shared room’s night is taken whole', () => {
  it('a room night that comes off the booking’s bill takes the sharer’s part of that night too', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    await share(w, r, await guest(), 50);
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    let v = await windows(w, r.id);
    expect([roomCharges(v.windows[0]), roomCharges(v.windows[1])]).toEqual([[['2026-11-05', '6000.00']], [['2026-11-05', '6000.00']]]);
    at('2026-11-06', '10:00');
    const room = v.windows[0].charges.find((c: any) => !c.reversed && c.txnCode === 'ROOM');
    await ok(call('POST', u(w, `folios/${v.windows[0].id}/postings/${room.id}/reverse`), OM(), { reason: 'Complimentary night' }));
    v = await windows(w, r.id);
    expect([roomCharges(v.windows[0]), roomCharges(v.windows[1])]).toEqual([[], []]);
    expect(v.windows[1].balance.amount).toBe('0.00');                                  // the sharer is not left paying for a night that came off
  });

  it('a booking kept for a late arrival and then cancelled counts every part of the kept night towards its fee', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '20:00');
    await adminDb.updateTable('rate_plan').set({ cancellation_rule: JSON.stringify({ freeUntilHoursBefore: 24, feeType: 'NIGHTS', feeValue: 1 }) } as never).where('id', '=', w.bar).execute();
    await ok(call('PUT', u(w, 'rolling-no-shows'), O(), { nights: 1 }));
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    await adminDb.updateTable('reservation').set({ guarantee_type: 'CARD', at_risk: false }).where('id', '=', r.id).execute();
    await share(w, r, await guest(), 50);                                               // set before the guests came
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    let v = await windows(w, r.id);
    expect([roomCharges(v.windows[0]), roomCharges(v.windows[1])]).toEqual([[['2026-11-05', '6000.00']], [['2026-11-05', '6000.00']]]);
    at('2026-11-06', '10:00');
    const c = await ok(call('POST', u(w, `reservations/${r.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    expect(c.penalty.amount).toBe('0.00');                                              // the one-night fee is the night already charged, in its two parts
    const audit = await adminDb.selectFrom('audit_log').select('after').where('resource_id', '=', r.id).where('action', '=', 'reservation.cancel').executeTakeFirstOrThrow();
    expect((audit.after as any).fees[0]).toMatchObject({ fee: '0', keptNightsCharged: '1200000', feeBeforeThem: '1200000' });
    v = await windows(w, r.id);
    expect([roomCharges(v.windows[0]), roomCharges(v.windows[1])]).toEqual([[['2026-11-05', '6000.00']], [['2026-11-05', '6000.00']]]);
  });
});
