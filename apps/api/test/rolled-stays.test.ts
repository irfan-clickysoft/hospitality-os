import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { p1Kit } from './p1-kit.js';
import { testClock } from './harness.js';
import { ReservationsService } from '../src/reservations/reservations.service.js';

// Stays that change shape: a booking the night audit rolls on keeps its room for the nights to come only, and pays one night in all if it is then
// cancelled or marked a no-show; a group room's check-out cannot be undone once the guest stayed on in that room on a booking of their own; and the
// batch room assignment keeps a room the desk gave while it ran.
const K = p1Kit('rst');
const { call, ok, code, at, hotel, u, setBd, book, guest, key, detail, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const occupant = (n: number) => ({ fullName: `Guest ${n}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: `35202${String(4000000 + n)}1`, nationality: 'PK' });
const guaranteed = (id: string) => adminDb.updateTable('reservation').set({ guarantee_type: 'CARD', at_risk: false }).where('id', '=', id).execute();
/** What stands charged on a booking's guest bill, in rupees: charges less their reversals. */
const charged = async (resId: string) => {
  const f = await adminDb.selectFrom('folio').select('id').where('reservation_id', '=', resId).where('folio_type', '=', 'GUEST').executeTakeFirst();
  if (!f) return 0;
  const rows = await adminDb.selectFrom('folio_posting').select(['id', 'posting_type', 'amount_minor', 'reverses_posting_id']).where('folio_id', '=', f.id).execute();
  const reversed = new Set(rows.map((r) => r.reverses_posting_id).filter(Boolean));
  return rows.filter((r) => r.posting_type === 'CHARGE' && !reversed.has(r.id)).reduce((a, r) => a + Number(r.amount_minor), 0) / 100;
};

describe('a booking the night audit rolls on', () => {
  it('keeps its room for the nights still to come, and the next audit runs', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '20:00');
    await ok(call('PUT', u(w, 'rolling-no-shows'), O(), { nights: 2 }));
    const g = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    await guaranteed(g.id);
    await ok(call('PUT', u(w, `reservations/${g.id}/rooms/${g.lines[0].id}/assignment`), O(), { roomId: w.room['101'] }));
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    const d = await detail(w, g.id);
    expect(d.lines[0]).toMatchObject({ status: 'CONFIRMED', arrival: '2026-11-06' });
    expect(d.lines[0].assignedRoom?.number).toBe('101');
    const kept = await adminDb.selectFrom('room_assignment').select(['stay_range', 'status']).where('assignment_ref', '=', g.lines[0].id).execute();
    expect(kept.filter((a) => a.status === 'ASSIGNED').map((a) => a.stay_range)).toEqual(['[2026-11-06,2026-11-08)']);
    expect((await ok(call('GET', u(w, 'inventory-check'), O()))).issues).toEqual([]);
    at('2026-11-06', '12:00');
    expect((await ok(call('GET', u(w, 'night-audit/status'), O()))).exceptions.find((e: any) => e.kind === 'INVENTORY_INVARIANT')).toBeUndefined();
    at('2026-11-07', '01:00');
    await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));              // rolls again (2 nights allowed), without an override
    expect((await detail(w, g.id)).lines[0].arrival).toBe('2026-11-07');
  });

  it('pays one night in all when it is then cancelled late or marked a no-show; a fee beyond that night still adds the rest', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '20:00');
    await adminDb.updateTable('rate_plan').set({ cancellation_rule: JSON.stringify({ freeUntilHoursBefore: 24, feeType: 'NIGHTS', feeValue: 1 }), no_show_rule: JSON.stringify({ feeType: 'NIGHTS', feeValue: 2 }) } as never).where('id', '=', w.bar).execute();
    await ok(call('PUT', u(w, 'rolling-no-shows'), O(), { nights: 1 }));
    const a = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    for (const r of [a, b]) await guaranteed(r.id);
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    expect([await charged(a.id), await charged(b.id)]).toEqual([12000, 12000]);              // the night the room was kept
    at('2026-11-06', '10:00');
    const c = await ok(call('POST', u(w, `reservations/${a.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    expect(c.penalty.amount).toBe('0.00');                                                  // the one-night fee is the night already paid
    expect(await charged(a.id)).toBe(12000);
    const ns = await ok(call('POST', u(w, `reservations/${b.id}/no-show`), O(), { reason: 'Guest did not come' }));
    expect(ns.penalty.amount).toBe('12000.00');                                             // two nights' fee: the kept night and one more
    expect(await charged(b.id)).toBe(24000);
    const audit = await adminDb.selectFrom('audit_log').select('after').where('resource_id', '=', a.id).where('action', '=', 'reservation.cancel').executeTakeFirstOrThrow();
    expect((audit.after as any).fees[0]).toMatchObject({ fee: '0', keptNightsCharged: '1200000', feeBeforeThem: '1200000' });
  });
});

describe('undoing a group room\'s check-out after a stay-on changeover', () => {
  it('is refused: the guest is in that room on their own booking', async () => {
    const w = await hotel(); await setBd(w, '2026-11-10'); at('2026-11-10', '10:00');
    const g = await ok(call('POST', u(w, 'groups'), O(), { name: 'Stay-on party', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-10', departure: '2026-11-12', rooms: 2 }] }), 201);
    const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-10', departure: '2026-11-12', adults: 2, channel: 'PHONE', roomTypeId: w.rt, groupId: g.id }));
    const b = await ok(call('POST', u(w, `groups/${g.id}/reservations`), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
    const line = (tail: string) => u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/${tail}`);
    await adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('id', '=', w.room['101']!).execute();
    await ok(call('POST', line('check-in'), O(), { roomId: w.room['101'], occupants: [occupant(81)] }));
    const own = (await ok(call('POST', line('stay-on'), O(), { departure: '2026-11-14' }), 201)).reservation;
    for (const day of ['2026-11-10', '2026-11-11']) { at(day, '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {})); }
    at('2026-11-12', '10:00');
    const folio = (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O()))).folio;
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `folios/${folio.id}/payments`), O(), { method: 'CASH', amount: folio.balance.amount }, key()), 201);
    await ok(call('POST', line('changeover'), O(), {}));
    await code(call('POST', line('undo-check-out'), O(), { reason: 'Checked out by mistake' }), 409, 'STAYED_ON');
    expect((await detail(w, b.id)).lines[0].status).toBe('CHECKED_OUT');
    const od = await detail(w, own.id);
    expect(od.lines[0].status).toBe('CHECKED_IN');
    expect(od.lines[0].assignedRoom?.number).toBe('101');
  });
});

describe('the batch room assignment', () => {
  it('keeps a room the desk gave while it ran, and says so', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const svc = K.k.app.get(ReservationsService);
    const orig = svc.availableRooms.bind(svc);
    let given = false;
    const spy = vi.spyOn(svc, 'availableRooms').mockImplementation(async (...args: Parameters<typeof orig>) => {
      if (!given) { given = true; await ok(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/assignment`), O(), { roomId: w.room['106'] })); }      // after the batch read its plan
      return orig(...args);
    });
    let run: any;
    try { run = await ok(call('POST', u(w, 'rooms/auto-assign'), O(), { date: '2026-11-05' })); } finally { spy.mockRestore(); }
    expect(run.assigned).toEqual([]);
    expect(run.unassigned).toEqual([expect.objectContaining({ lineId: r.lines[0].id, code: 'ROOM_GIVEN_MEANWHILE' })]);
    expect((await detail(w, r.id)).lines[0].assignedRoom?.number).toBe('106');
    const live = await adminDb.selectFrom('room_assignment').select('status').where('assignment_ref', '=', r.lines[0].id).execute();
    expect(live.map((x) => x.status)).toEqual(['ASSIGNED']);
  });
});
