import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D4, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): beds as a choice from a list (03.08), free rooms ranked for a booking
// with the reasons (05.15), and a room move planned for a later night of the stay (06.26): the new room is held from that night, the move is on that
// day's list, and a change to the booking calls it off.
const K = p1Kit('dbed');
const { call, ok, code, key, at, hotel, u, setBd: setBdOnly, staff, guest, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const setBd = async (w: W, d: string) => { await setBdOnly(w, d); at(d, '10:00'); };
const book = async (w: W, arrival: string, departure: string, guestId?: string) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: guestId ?? await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201) as Promise<{ id: string; lines: Array<{ id: string }> }>;
};
const assign = (w: W, r: { id: string; lines: Array<{ id: string }> }, roomId: string) => ok(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/assignment`), O(), { roomId }));
const free = (w: W, q: string) => ok(call('GET', u(w, `available-rooms?roomTypeId=${w.rt}&${q}`), O()));
const roomsOf = async (w: W) => Object.fromEntries(((await ok(call('GET', u(w, 'rooms'), O()))).items as Array<{ id: string; number: string }>).map((r) => [r.number, r.id])) as Record<string, string>;
const audit = async (w: W) => (await ok(call('GET', u(w, 'night-audit/status'), O()))).exceptions.map((x: any) => x.kind) as string[];

describe('beds and suggested rooms', () => {
  it('keeps beds as a choice from a list for a room type and a room, and puts first the rooms with the beds a booking asks for', async () => {
    const w = await hotel({ rooms: 6 });
    // a room type's beds, and a room's own beds where they differ from its type's
    await code(call('PATCH', u(w, `room-types/${w.rt}`), O(), { bedType: 'BUNK', version: 1 }), 400, 'VALIDATION_FAILED');
    const rt = await ok(call('GET', u(w, 'room-types'), O()));
    const v = rt.items.find((x: any) => x.id === w.rt).version;
    expect(await ok(call('PATCH', u(w, `room-types/${w.rt}`), O(), { bedType: 'KING', bedConfig: '1 king bed', version: v }))).toMatchObject({ bedType: 'KING', bedConfig: '1 king bed' });
    for (const n of ['102', '104']) {
      const r = (await ok(call('GET', u(w, 'rooms'), O()))).items.find((x: any) => x.number === n);
      expect(await ok(call('PATCH', u(w, `rooms/${r.id}`), O(), { bedType: 'TWIN', bedConfig: 'Two single beds', version: r.version }))).toMatchObject({ bedType: 'TWIN' });
    }
    const hk = await staff(w, 'housekeeper');
    // a booking asks for two beds: the twin rooms come first, each saying it has them
    await setBd(w, '2026-11-01');
    const r = await book(w, '2026-11-05', '2026-11-07');
    await code(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/bed-wish`), O(), { bedWish: 'BUNK' }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/bed-wish`), hk, { bedWish: 'TWIN' }), 403, 'PERMISSION_DENIED');
    await ok(call('PUT', u(w, `reservations/${r.id}/rooms/${r.lines[0]!.id}/bed-wish`), O(), { bedWish: 'TWIN' }));
    expect((await ok(call('GET', u(w, `reservations/${r.id}`), O()))).lines[0].bedWish).toBe('TWIN');
    const twin = await free(w, 'arrival=2026-11-05&departure=2026-11-07&bedWish=TWIN');
    expect(twin.items.slice(0, 2).map((x: any) => [x.number, x.rank.bed])).toEqual([['102', true], ['104', true]]);
    expect(twin.items.slice(2).every((x: any) => x.rank.bed === false)).toBe(true);
    // one big bed: a king meets it, the twins do not
    const big = await free(w, 'arrival=2026-11-05&departure=2026-11-07&bedWish=DOUBLE');
    expect(big.items.slice(-2).map((x: any) => x.number)).toEqual(['102', '104']);
    expect(big.items[0].rank.bed).toBe(true);
    // the batch assignment of the day's arrivals gives the booking a twin room
    await setBd(w, '2026-11-05');
    const run = await ok(call('POST', u(w, 'rooms/auto-assign'), O(), { date: '2026-11-05' }));
    expect(run.assigned.find((x: any) => x.lineId === r.lines[0]!.id).room).toBe('102');
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', '=', 'reservation.bed_wish').execute();
    expect(audit).toHaveLength(1);
  });

  it('puts first a room that is ready today, then the room the stay fits between other bookings in without leaving a night or two empty', async () => {
    const w = await hotel({ rooms: 4 });
    const room = await roomsOf(w);
    await setBd(w, '2026-11-01');
    // 101 has a stay ending the 10th; 102 one ending the 9th (one night empty before ours); 103 has one starting the 12th; 104 is open
    const a = await book(w, '2026-11-08', '2026-11-10'); await assign(w, a, room['101']!);
    const b = await book(w, '2026-11-07', '2026-11-09'); await assign(w, b, room['102']!);
    const c = await book(w, '2026-11-12', '2026-11-14'); await assign(w, c, room['103']!);
    const x = await free(w, 'arrival=2026-11-10&departure=2026-11-12');
    expect(x.items.map((i: any) => i.number)).toEqual(['101', '103', '104', '102']);
    expect(x.items[0].rank).toMatchObject({ gapBefore: 0, ready: null, bed: null });
    expect(x.items[1].rank).toMatchObject({ gapAfter: 0 });
    expect(x.items[3].rank).toMatchObject({ gapBefore: 1 });
    // today: a dirty room goes after the clean ones
    await setBd(w, '2026-11-02');
    await ok(call('PUT', u(w, `housekeeping/rooms/${room['104']}/status`), O(), { status: 'DIRTY' }));
    const today = await free(w, 'arrival=2026-11-02&departure=2026-11-03');
    expect(today.items.at(-1)).toMatchObject({ number: '104', rank: { ready: false } });
    expect(today.items[0].rank.ready).toBe(true);
  });
});

describe('a room move planned for a later night', () => {
  it('holds the new room from that night, shows it on the day’s list and the rack, and moves the guest there on the day', async () => {
    const w = await hotel({ rooms: 4 });
    const room = await roomsOf(w);
    await setBd(w, '2026-11-01');
    const g = await book(w, '2026-11-01', '2026-11-05');
    await checkIn(w, g, room['101']!);
    const base = `reservations/${g.id}/rooms/${g.lines[0]!.id}/planned-moves`;
    const why = 'Air conditioning to be repaired';
    await code(call('POST', u(w, base), O(), { roomId: room['102'], date: '2026-11-01', reason: why }), 422, 'MOVE_DATE');      // today: use Move room
    await code(call('POST', u(w, base), O(), { roomId: room['102'], date: '2026-11-05', reason: why }), 422, 'MOVE_DATE');      // the day they leave
    await code(call('POST', u(w, base), O(), { roomId: room['101'], date: '2026-11-03', reason: why }), 422, 'SAME_ROOM');
    const other = await book(w, '2026-11-04', '2026-11-06'); await assign(w, other, room['103']!);
    await code(call('POST', u(w, base), O(), { roomId: room['103'], date: '2026-11-03', reason: why }), 409, 'ROOM_NOT_FREE');
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, base), hk, { roomId: room['102'], date: '2026-11-03', reason: why }), 403, 'PERMISSION_DENIED');
    const m = await ok(call('POST', u(w, base), O(), { roomId: room['102'], date: '2026-11-03', reason: why }), 201);
    expect(m).toMatchObject({ date: '2026-11-03', fromRoom: '101', toRoom: { number: '102' }, status: 'PLANNED', inHouse: true, reason: why });
    await code(call('POST', u(w, base), O(), { roomId: room['104'], date: '2026-11-04', reason: why }), 409, 'MOVE_ALREADY_PLANNED');
    // the room is held from the 3rd: free before, not after
    expect((await free(w, 'arrival=2026-11-01&departure=2026-11-03')).items.map((i: any) => i.number)).toContain('102');
    expect((await free(w, 'arrival=2026-11-02&departure=2026-11-04')).items.map((i: any) => i.number)).not.toContain('102');
    const late = await book(w, '2026-11-03', '2026-11-04');
    await code(call('PUT', u(w, `reservations/${late.id}/rooms/${late.lines[0]!.id}/assignment`), O(), { roomId: room['102'] }), 409, 'ROOM_NOT_FREE');
    // the rack shows it as a move in, and the night audit's check of rooms against bookings is content with it
    const rack = await ok(call('GET', u(w, 'rack?from=2026-11-01&days=7'), O()));
    expect(rack.rooms.find((r: any) => r.number === '102').stays).toMatchObject([{ status: 'MOVE_IN', from: '2026-11-03', to: '2026-11-05' }]);
    expect(await audit(w)).not.toContain('INVENTORY_INVARIANT');
    // on the booking and on the desk's list; not on the list before tomorrow is in it
    expect((await ok(call('GET', u(w, base), O()))).planned).toMatchObject({ id: m.id });
    expect((await ok(call('GET', u(w, 'planned-moves'), O()))).items).toHaveLength(0);                             // today and tomorrow: not yet
    expect((await ok(call('GET', u(w, 'planned-moves?to=2026-11-03'), O()))).items.map((x: any) => x.id)).toEqual([m.id]);
    // the day comes: it is on the desk's list, and the desk moves the guest into the held room
    await setBd(w, '2026-11-03');
    expect((await ok(call('GET', u(w, 'planned-moves'), O()))).items).toMatchObject([{ id: m.id, guest: expect.any(String), fromRoom: '101', toRoom: { number: '102' } }]);
    await code(call('POST', u(w, `planned-moves/${m.id}/do`), hk, {}), 403, 'PERMISSION_DENIED');
    const after = await ok(call('POST', u(w, `planned-moves/${m.id}/do`), O(), {}));
    expect(after.lines[0].assignedRoom.number).toBe('102');
    await code(call('POST', u(w, `planned-moves/${m.id}/do`), O(), {}), 409, 'MOVE_GONE');
    expect((await ok(call('GET', u(w, base), O()))).past).toMatchObject([{ id: m.id, status: 'DONE' }]);
    const hist = await adminDb.selectFrom('reservation_history').select(['action', 'reason']).where('reservation_id', '=', g.id).where('action', 'in', ['ROOM_MOVE_PLANNED', 'ROOM_MOVED']).orderBy('occurred_at').execute();
    expect(hist).toEqual([{ action: 'ROOM_MOVE_PLANNED', reason: why }, { action: 'ROOM_MOVED', reason: `Planned move: ${why}` }]);
    const holds = await adminDb.selectFrom('room_assignment').select(['status', 'end_reason']).where('assignment_ref', '=', m.id).execute();
    expect(holds).toEqual([{ status: 'ENDED', end_reason: 'MOVE_DONE' }]);
    expect(await audit(w)).not.toContain('INVENTORY_INVARIANT');
  });

  it('is called off, and the room let go, when the desk calls it off, the stay is extended or the booking’s room changes', async () => {
    const w = await hotel({ rooms: 4 });
    const room = await roomsOf(w);
    await setBd(w, '2026-11-01');
    // called off at the desk
    const g = await book(w, '2026-11-01', '2026-11-04');
    await checkIn(w, g, room['101']!);
    const base = `reservations/${g.id}/rooms/${g.lines[0]!.id}/planned-moves`;
    const m1 = await ok(call('POST', u(w, base), O(), { roomId: room['102'], date: '2026-11-02', reason: 'Quieter side' }), 201);
    expect(await ok(call('POST', u(w, `planned-moves/${m1.id}/cancel`), O(), { reason: 'Guest is happy where they are' }))).toMatchObject({ status: 'CANCELLED' });
    await code(call('POST', u(w, `planned-moves/${m1.id}/cancel`), O(), {}), 409, 'MOVE_GONE');
    expect((await free(w, 'arrival=2026-11-02&departure=2026-11-04')).items.map((i: any) => i.number)).toContain('102');
    // called off by an extension of the stay
    const m2 = await ok(call('POST', u(w, base), O(), { roomId: room['102'], date: '2026-11-03', reason: 'Quieter side' }), 201);
    await ok(call('POST', u(w, `reservations/${g.id}/rooms/${g.lines[0]!.id}/extend`), O(), { departure: '2026-11-05' }));
    const gone = await adminDb.selectFrom('room_move').select(['status', 'cancel_reason']).where('id', '=', m2.id).executeTakeFirstOrThrow();
    expect(gone).toEqual({ status: 'CANCELLED', cancel_reason: 'The stay was extended' });
    expect((await free(w, 'arrival=2026-11-03&departure=2026-11-05')).items.map((i: any) => i.number)).toContain('102');
    // a booking still to come: called off when its room is changed
    const f = await book(w, '2026-11-06', '2026-11-09'); await assign(w, f, room['103']!);
    const fm = await ok(call('POST', u(w, `reservations/${f.id}/rooms/${f.lines[0]!.id}/planned-moves`), O(), { roomId: room['104'], date: '2026-11-07', reason: 'Connecting room for family' }), 201);
    expect(fm.inHouse).toBe(false);
    await assign(w, f, room['102']!);
    expect((await adminDb.selectFrom('room_move').select(['status', 'cancel_reason']).where('id', '=', fm.id).executeTakeFirstOrThrow())).toEqual({ status: 'CANCELLED', cancel_reason: 'The room or dates of the booking changed' });
    expect((await free(w, 'arrival=2026-11-07&departure=2026-11-09')).items.map((i: any) => i.number)).toContain('104');
    // a booking with no room yet has nothing to move from
    const n = await book(w, '2026-11-10', '2026-11-12');
    await code(call('POST', u(w, `reservations/${n.id}/rooms/${n.lines[0]!.id}/planned-moves`), O(), { roomId: room['104'], date: '2026-11-11', reason: 'Quieter side' }), 422, 'NO_ROOM_YET');
    expect(await audit(w)).not.toContain('INVENTORY_INVARIANT');
  });
});
