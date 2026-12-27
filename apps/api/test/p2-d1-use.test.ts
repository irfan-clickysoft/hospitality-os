import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D1, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): package consumption (09.13). The kitchen or the desk marks a part as
// used (a breakfast served, a transfer made); a report shows used and unused parts by day. Counting is off until the owner turns it on.
const K = p1Kit('puse');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const BB = { code: 'BB', name: 'Bed and breakfast', parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT', usedOn: 'NEXT_DAY' },
  { name: 'Airport transfer', txnCode: 'TRANSPORT_OWNED', price: '2500', rhythm: 'ARRIVAL_NIGHT' }, { name: 'Wi-Fi', txnCode: 'MISC', price: '0' }] };
type Item = { key: string; lineId: string; name: string; group: string | null; due: number; used: number; room: string | null; guest: string | null; markedBy: string | null };
const day = async (w: W, h: Record<string, string>, date?: string) => (await ok(call('GET', u(w, `package-use${date ? `?date=${date}` : ''}`), h))) as { on: boolean; date: string; items: Item[] };
const mark = (w: W, h: Record<string, string>, b: Record<string, unknown>) => call('POST', u(w, 'package-use'), h, b);

describe('counting package use', () => {
  it('is off until the owner turns it on; then the kitchen marks the day\'s transfers and breakfasts, and the report shows what was not used', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    expect(pk.parts.map((p: any) => [p.name, p.usedOn])).toEqual([['Breakfast', 'NEXT_DAY'], ['Airport transfer', 'SAME_DAY'], ['Wi-Fi', 'NOT_COUNTED']]);
    await ok(call('PUT', u(w, `rate-plans/${w.bar}/packages`), O(), { packageIds: [pk.id] }));
    const stayed = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const never = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    await checkIn(w, stayed, w.room['101']!);
    const cook = await staff(w, 'kitchen_cook'), desk = await staff(w, 'front_desk_agent'), maid = await staff(w, 'housekeeper');

    expect(await day(w, cook)).toEqual({ on: false, date: '2026-11-05', businessDate: '2026-11-05', items: [] });
    await code(mark(w, cook, { lineId: stayed.lines[0].id, key: 'x:none', date: '2026-11-05', used: 1 }), 409, 'USE_OFF');
    expect((await call('PUT', u(w, 'package-use/setting'), desk, { on: true })).statusCode).toBe(403);
    expect(await ok(call('PUT', u(w, 'package-use/setting'), O(), { on: true }))).toEqual({ on: true });
    expect((await call('GET', u(w, 'package-use'), maid)).statusCode).toBe(403);

    // today: each arriving room is due its transfer (the free Wi-Fi is not counted, and breakfast comes tomorrow morning)
    const today = await day(w, cook);
    expect(today.items.map((i) => [i.name, i.group, i.due, i.used, i.room])).toEqual([['Airport transfer', 'Bed and breakfast', 1, 0, '101'], ['Airport transfer', 'Bed and breakfast', 1, 0, null]]);
    const t = today.items.find((i) => i.lineId === stayed.lines[0].id)!;
    expect(await ok(mark(w, desk, { lineId: t.lineId, key: t.key, date: '2026-11-05', used: 1 }))).toMatchObject({ name: 'Airport transfer', due: 1, used: 1 });
    await code(mark(w, cook, { lineId: t.lineId, key: t.key, date: '2026-11-05', used: 2 }), 422, 'VALIDATION_FAILED');
    await code(mark(w, cook, { lineId: t.lineId, key: t.key, date: '2026-11-06', used: 1 }), 422, 'DATE_FUTURE');
    await code(mark(w, cook, { lineId: t.lineId, key: 'p:nothing:2026-11-05', date: '2026-11-05', used: 1 }), 422, 'NOT_DUE_THAT_DAY');
    expect((await day(w, cook)).items.find((i) => i.lineId === t.lineId)).toMatchObject({ used: 1, markedBy: expect.any(String) });

    // the next morning: breakfast for the two adults who stayed; the booking that never arrived is due nothing
    at('2026-11-06', '01:00'); await audit(w);
    const morning = await day(w, cook);
    expect(morning.items.map((i) => [i.name, i.due, i.room])).toEqual([['Breakfast', 2, '101']]);
    await ok(mark(w, cook, { lineId: morning.items[0]!.lineId, key: morning.items[0]!.key, date: '2026-11-06', used: 1 }));
    expect((await day(w, cook, '2026-11-07')).items.map((i) => [i.name, i.due])).toEqual([['Breakfast', 2]]);   // tomorrow, the morning they leave

    expect((await call('GET', u(w, 'package-use/report'), cook)).statusCode).toBe(403);
    const rep = await ok(call('GET', u(w, 'package-use/report?from=2026-11-05&to=2026-11-06'), O()));
    expect(rep).toEqual({ on: true, from: '2026-11-05', to: '2026-11-06',
      days: [{ date: '2026-11-05', items: [{ name: 'Airport transfer', due: 1, used: 1, unused: 0 }] }, { date: '2026-11-06', items: [{ name: 'Breakfast', due: 2, used: 1, unused: 1 }] }],
      totals: [{ name: 'Airport transfer', due: 1, used: 1, unused: 0 }, { name: 'Breakfast', due: 2, used: 1, unused: 1 }] });
    await code(call('GET', u(w, 'package-use/report?from=2026-11-01&to=2026-12-15'), O()), 422, 'VALIDATION_FAILED');
  });

  it('counts the parts of a package added to one booking and the extras booked for the day, until they are cancelled', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    await ok(call('PUT', u(w, 'package-use/setting'), O(), { on: true }));
    const pk = await ok(call('POST', u(w, 'packages'), O(), BB), 201);
    const cake = await ok(call('POST', u(w, 'addons'), O(), { code: 'CAKE', name: 'Birthday cake', txnCode: 'FNB', price: '2000' }), 201);
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    await checkIn(w, r, w.room['102']!);
    const added = await ok(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, packageId: pk.id }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/extras`), O(), { lineId: r.lines[0].id, addonId: cake.id, serviceDate: '2026-11-06', quantity: 1 }), 201);
    expect((await day(w, O())).items.map((i) => [i.name, i.group, i.due])).toEqual([['Airport transfer', 'Bed and breakfast', 1]]);
    at('2026-11-06', '01:00'); await audit(w);
    const d6 = await day(w, O());
    expect(d6.items.map((i) => [i.name, i.group, i.due])).toEqual([['Birthday cake', null, 1], ['Breakfast', 'Bed and breakfast', 2]]);
    await ok(mark(w, O(), { lineId: r.lines[0].id, key: d6.items[0]!.key, date: '2026-11-06', used: 1 }));
    // cancelled today, the package's nights still to come are no longer due; this morning's breakfast (last night's) stays
    await ok(call('POST', u(w, `reservations/${r.id}/extras/${added.id}/cancel`), O(), {}));
    expect((await day(w, O())).items.map((i) => i.name)).toEqual(['Birthday cake', 'Breakfast']);
    expect((await day(w, O(), '2026-11-07')).items).toEqual([]);
  });
});
