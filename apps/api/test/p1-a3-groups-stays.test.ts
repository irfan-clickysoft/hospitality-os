import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A3: group check-in and check-out in one step (06.05, 06.24), undoing a check-out (06.25), giving tomorrow's arrivals
// rooms in one batch (06.10), the group's negotiated rate (08.09, 19.07) and rolling no-shows (17.18).
const K = p1Kit('grs');
const { call, ok, code, at, hotel, u, setBd, book, staff, guest, checkIn, key, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const occupant = (n: number) => ({ fullName: `Guest ${n}`, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: `35202${String(2000000 + n)}1`, nationality: 'PK' });
const pay = (w: { pid: string }, id: string, amount: string) => ok(call('POST', u(w, `reservations/${id}/payments`), K.k.O, { method: 'CASH', amount }, key()), 201);

describe('group rate, check-in and check-out', () => {
  it('prices the group\'s bookings at the negotiated rate, and checks its rooms in and out together, room by room', async () => {
    const w = await hotel(); await setBd(w, '2026-11-03'); at('2026-11-03', '10:00');
    const grp = await ok(call('POST', u(w, 'groups'), K.k.O, { name: 'Malik party', contactName: 'Asad Malik', cutoffDate: '2026-11-04', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-05', departure: '2026-11-06', rooms: 3 }] }), 201);
    const blockId = (await ok(call('GET', u(w, `groups/${grp.id}`), K.k.O))).blocks[0].id;
    // only someone who manages rates sets it
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('PUT', u(w, `groups/${grp.id}/blocks/${blockId}/rate`), desk, { amount: '9500' })).statusCode).toBe(403);
    expect((await ok(call('PUT', u(w, `groups/${grp.id}/blocks/${blockId}/rate`), K.k.O, { amount: '9500' }))).rate.amount).toBe('9500.00');
    expect((await ok(call('GET', u(w, `groups/${grp.id}`), K.k.O))).blocks[0].rate.amount).toBe('9500.00');
    const books = [];
    for (let n = 0; n < 3; n++) {
      const q = await ok(call('POST', u(w, 'quotes'), K.k.O, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }));
      books.push(await ok(call('POST', u(w, `groups/${grp.id}/reservations`), K.k.O, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201));
    }
    const d0 = await ok(call('GET', u(w, `reservations/${books[0].id}`), K.k.O));
    expect(d0.lines[0].total.amount).toBe('9500.00');

    await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const rooms = await ok(call('GET', u(w, `groups/${grp.id}/rooms`), K.k.O));
    expect(rooms.items).toHaveLength(3); expect(rooms.items.every((r: any) => r.status === 'CONFIRMED')).toBe(true);
    // two rooms asked for the same room: the second fails its own check, the first goes in
    const ci = await ok(call('POST', u(w, `groups/${grp.id}/check-in`), K.k.O, { rooms: [
      { reservationId: books[0].id, lineId: books[0].lines[0].id, roomId: w.room['101'], occupants: [occupant(1)] },
      { reservationId: books[1].id, lineId: books[1].lines[0].id, roomId: w.room['101'], occupants: [occupant(2)] },
      { reservationId: books[2].id, lineId: books[2].lines[0].id, roomId: w.room['103'], occupants: [occupant(3)] },
    ] }));
    expect(ci.done).toBe(2); expect(ci.failed).toBe(1);
    expect(ci.results[1].ok).toBe(false); expect(ci.results[1].code).toBeTruthy();
    // a booking of another group, or none, is refused
    const other = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    await code(call('POST', u(w, `groups/${grp.id}/check-in`), K.k.O, { rooms: [{ reservationId: other.id, lineId: other.lines[0].id, occupants: [occupant(4)] }] }), 422, 'NOT_IN_GROUP');
    await ok(call('POST', u(w, `groups/${grp.id}/check-in`), K.k.O, { rooms: [{ reservationId: books[1].id, lineId: books[1].lines[0].id, roomId: w.room['102'], occupants: [occupant(2)] }] }));

    // check-out the next day: the rooms that paid go, the one that did not is reported
    await setBd(w, '2026-11-06'); at('2026-11-06', '10:00');
    await ok(call('POST', u(w, 'cashier/sessions'), K.k.O, { openingFloat: '1000' }), 201);
    await pay(w, books[0].id, '9500'); await pay(w, books[2].id, '9500');
    const co = await ok(call('POST', u(w, `groups/${grp.id}/check-out`), K.k.O, {}));
    expect(co.done).toBe(2); expect(co.failed).toBe(1);
    expect(co.results.find((r: any) => r.lineId === books[1].lines[0].id).code).toBe('BALANCE_DUE');
    const after = await ok(call('GET', u(w, `groups/${grp.id}/rooms`), K.k.O));
    expect(after.items.filter((r: any) => r.status === 'CHECKED_OUT')).toHaveLength(2);
  });
});

describe('undo a check-out', () => {
  it('puts the guest back in house the same day, with the bill open and the room theirs again; only for managers', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    await checkIn(w, r, w.room['104']!);
    await setBd(w, '2026-11-06'); at('2026-11-06', '10:00');
    await ok(call('POST', u(w, 'cashier/sessions'), K.k.O, { openingFloat: '1000' }), 201);
    await pay(w, r.id, '12000');
    await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), K.k.O, {}));
    const fol = await ok(call('GET', u(w, `reservations/${r.id}/folio`), K.k.O));
    expect(fol.folio.status).toBe('CLOSED');
    const desk = await staff(w, 'front_desk_agent');
    expect((await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/undo-check-out`), desk, { reason: 'Checked out the wrong room' })).statusCode).toBe(403);
    expect([400, 422]).toContain((await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/undo-check-out`), K.k.O, {})).statusCode);   // a reason is needed
    const d = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/undo-check-out`), K.k.O, { reason: 'Checked out the wrong room' }));
    expect(d.lines[0].status).toBe('CHECKED_IN'); expect(d.lines[0].assignedRoom.number).toBe('104');
    expect((await ok(call('GET', u(w, `reservations/${r.id}/folio`), K.k.O))).folio.status).toBe('OPEN');
    const tasks = await adminDb.selectFrom('housekeeping_task').select(['status']).where('source_key', '=', `CHECKOUT_CLEAN:${w.room['104']}:${r.lines[0].id}`).execute();
    expect(tasks.map((t) => t.status)).toEqual(['CANCELLED']);
    expect(d.history.some((h: any) => h.action === 'REOPEN')).toBe(true);
    // the next day it is too late
    await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), K.k.O, {}));
    await adminDb.updateTable('property').set({ business_date: '2026-11-07' }).where('id', '=', w.pid).execute();
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/undo-check-out`), K.k.O, { reason: 'Too late now' }), 422, 'TOO_LATE');
  });
});

describe('batch room assignment', () => {
  it('gives every arrival of the day a room, VIPs and preferences first, and rooms of one booking together', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    await adminDb.updateTable('room').set({ accessible: true }).where('id', '=', w.room['106']!).execute();
    const g = await guest();
    const opts = await ok(call('GET', '/v1/guest-lists', K.k.O));
    await ok(call('PUT', `/v1/guests/${g}/preferences`, K.k.O, { items: [{ optionId: opts.preferences.find((p: any) => p.code === 'ACCESSIBLE').id }] }));
    const a = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' });
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06', rooms: 2 });
    const later = await book(w, { arrival: '2026-11-06', departure: '2026-11-07' });
    const dry = await ok(call('POST', u(w, 'rooms/auto-assign'), K.k.O, { date: '2026-11-05', dryRun: true }));
    expect(dry.assigned).toHaveLength(3);
    expect((await ok(call('GET', u(w, `reservations/${a.id}`), K.k.O))).lines[0].assignedRoom).toBeFalsy();
    const run = await ok(call('POST', u(w, 'rooms/auto-assign'), K.k.O, { date: '2026-11-05' }));
    expect(run.assigned).toHaveLength(3); expect(run.unassigned).toEqual([]);
    expect(run.assigned.find((x: any) => x.lineId === a.lines[0].id)).toMatchObject({ room: '106', fits: ['ACCESSIBLE'] });
    const bd = await ok(call('GET', u(w, `reservations/${b.id}`), K.k.O));
    expect(bd.lines.every((l: any) => l.assignedRoom)).toBe(true);
    expect((await ok(call('GET', u(w, `reservations/${later.id}`), K.k.O))).lines[0].assignedRoom).toBeFalsy();
    // running it again has nothing left to do
    expect((await ok(call('POST', u(w, 'rooms/auto-assign'), K.k.O, { date: '2026-11-05' }))).assigned).toEqual([]);
    await code(call('POST', u(w, 'rooms/auto-assign'), K.k.O, { date: '2026-11-01' }), 422, 'DATE_PAST');
  });
});

describe('rolling no-shows', () => {
  it('keeps a guaranteed booking\'s room, charges the night and moves the arrival on, up to the property\'s nights', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '20:00');
    expect((await ok(call('GET', u(w, 'rolling-no-shows'), K.k.O))).nights).toBe(0);
    await ok(call('PUT', u(w, 'rolling-no-shows'), K.k.O, { nights: 1 }));
    const g = await book(w, { arrival: '2026-11-05', departure: '2026-11-08' });
    await adminDb.updateTable('reservation').set({ guarantee_type: 'CARD', at_risk: false }).where('id', '=', g.id).execute();
    const plain = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    at('2026-11-06', '01:00');
    await ok(call('POST', u(w, 'night-audit/runs'), K.k.O, {}));
    const d = await ok(call('GET', u(w, `reservations/${g.id}`), K.k.O));
    expect(d.lines[0].status).toBe('CONFIRMED'); expect(d.lines[0].arrival).toBe('2026-11-06');
    expect(d.history.some((h: any) => h.action === 'ROLLED_ON')).toBe(true);
    const f = await ok(call('GET', u(w, `reservations/${g.id}/folio`), K.k.O));
    expect(Number(f.folio.balance.amount)).toBeGreaterThanOrEqual(12000);
    expect((await ok(call('GET', u(w, `reservations/${plain.id}`), K.k.O))).lines[0].status).toBe('NO_SHOW');
    // the second night it has used its one night: a no-show, with no fee on top of the night already charged
    at('2026-11-07', '01:00');
    await ok(call('POST', u(w, 'night-audit/runs'), K.k.O, {}));
    const d2 = await ok(call('GET', u(w, `reservations/${g.id}`), K.k.O));
    expect(d2.lines[0].status).toBe('NO_SHOW');
    const f2 = await ok(call('GET', u(w, `reservations/${g.id}/folio`), K.k.O));
    expect(f2.folio.balance.amount).toBe(f.folio.balance.amount);
  });
});
