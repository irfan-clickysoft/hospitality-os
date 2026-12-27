import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D3, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the guest checks in (22.06) and out (06.23, 22.10) on their booking
// page, where the branch offers it. Check-in waits for the desk to have checked the details and IDs the guest sent, for nothing left to pay and for a
// clean room; the desk gets a task to hand over (and later collect) the key.
const K = p1Kit('dself');
const { call, ok, code, key, at, hotel, u, setBd, staff, guest, book, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const MAIN = { fullName: 'Ali Raza', ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: '35202-1234567-1' };
const WIFE = { fullName: 'Sara Ali', ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: '3520276543212', relationship: 'Wife' };
const tokenOf = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/guest-link`), O()))).token as string;
const page = (t: string) => ok(call('GET', `/v1/guest/booking/${t}`, {}));
const self = async (t: string) => (await page(t)).selfService;
const offer = (w: W, on: { selfCheckIn?: boolean; selfCheckOut?: boolean }) => ok(call('PUT', u(w, 'guest-info'), O(), on));
const details = (t: string, guests: unknown[] = [MAIN, WIFE]) => ok(call('PUT', `/v1/guest/booking/${t}/pre-checkin`, {}, { guests, agree: true }));
const pay = async (w: W, id: string, amount: string) => {
  const till = await ok(call('GET', u(w, 'cashier/sessions/current'), O()));
  if (!till.session) await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '1000' }), 201);
  await ok(call('POST', u(w, `reservations/${id}/payments`), O(), { method: 'CASH', amount }, key()), 201);
};
const traces = (id: string) => adminDb.selectFrom('trace').select(['department', 'message', 'created_by']).where('reservation_id', '=', id).orderBy('created_at').execute();

describe('self check-in on the booking page', () => {
  it('opens on the arrival day once the details are checked, the stay is paid and the room is clean, and asks the desk to hand over the key', async () => {
    const w = await hotel();
    const b = await book(w, { guestId: await guest({ fullName: 'Ali Raza' }), arrival: '2026-11-05', departure: '2026-11-07' });
    const t = await tokenOf(w, b.id);
    await setBd(w, '2026-11-04'); at('2026-11-04', '12:00');
    expect(await self(t)).toBeNull();                                                          // the branch does not offer it
    await code(call('POST', `/v1/guest/booking/${t}/check-in`, {}), 409, 'SELF_SERVICE_OFF');
    await offer(w, { selfCheckIn: true, selfCheckOut: true });
    expect(await self(t)).toEqual({ checkIn: { ready: false, why: 'NOT_YET', on: '2026-11-05', from: '14:00' }, checkOut: null });
    await setBd(w, '2026-11-05'); at('2026-11-05', '11:00');
    expect((await self(t)).checkIn).toMatchObject({ ready: false, why: 'NOT_YET' });            // before the check-in time
    expect((await code(call('POST', `/v1/guest/booking/${t}/check-in`, {}), 409, 'NOT_READY')).why).toBe('NOT_YET');
    at('2026-11-05', '14:30');
    expect((await self(t)).checkIn).toEqual({ ready: false, why: 'DETAILS' });
    await details(t);
    expect((await self(t)).checkIn).toEqual({ ready: false, why: 'DETAILS_CHECK' });

    // the desk looks at what was sent and marks it checked; a housekeeper cannot
    const hk = await staff(w, 'housekeeper');
    await code(call('PUT', u(w, `reservations/${b.id}/pre-checkin/checked`), hk), 403, 'PERMISSION_DENIED');
    const view = await ok(call('PUT', u(w, `reservations/${b.id}/pre-checkin/checked`), O()));
    expect(view.checked).toMatchObject({ by: expect.any(String) });
    const owed = (await self(t)).checkIn;
    expect(owed).toMatchObject({ ready: false, why: 'PAY', owed: { currency: 'PKR' } });
    // new details from the guest are checked again
    await details(t, [MAIN, { ...WIFE, fullName: 'Sara Ali Raza' }]);
    expect((await ok(call('GET', u(w, `reservations/${b.id}/pre-checkin`), O()))).checked).toBeNull();
    expect((await self(t)).checkIn.why).toBe('DETAILS_CHECK');
    await ok(call('PUT', u(w, `reservations/${b.id}/pre-checkin/checked`), O()));
    await pay(w, b.id, owed.owed.amount);
    expect((await self(t)).checkIn).toEqual({ ready: false, why: 'ROOM' });                     // no room given yet
    await ok(call('PUT', u(w, `reservations/${b.id}/rooms/${b.lines[0].id}/assignment`), O(), { roomId: w.room['101'] }));
    await adminDb.updateTable('room').set({ hk_status: 'DIRTY' }).where('id', '=', w.room['101']!).execute();
    expect((await self(t)).checkIn.why).toBe('ROOM');
    await adminDb.updateTable('room').set({ hk_status: 'CLEAN' }).where('id', '=', w.room['101']!).execute();
    expect((await self(t)).checkIn).toEqual({ ready: true, why: null });

    expect(await ok(call('POST', `/v1/guest/booking/${t}/check-in`, {}))).toEqual({ room: '101' });
    const line = await adminDb.selectFrom('reservation_room').select('status').where('id', '=', b.lines[0].id).executeTakeFirstOrThrow();
    expect(line.status).toBe('CHECKED_IN');
    const card = await adminDb.selectFrom('stay_guest').select(['full_name', 'id_type', 'id_last4', 'nationality']).where('reservation_room_id', '=', b.lines[0].id).orderBy('is_primary', 'desc').execute();
    expect(card).toEqual([{ full_name: 'Ali Raza', id_type: 'CNIC', id_last4: '5671', nationality: 'PK' }, { full_name: 'Sara Ali Raza', id_type: 'CNIC', id_last4: '3212', nationality: 'PK' }]);
    expect(await traces(b.id)).toEqual([{ department: 'FRONT_DESK', message: 'Checked in on their booking page: hand over the key to room 101', created_by: null }]);
    const hist = await adminDb.selectFrom('reservation_history').select(['action', 'actor_id']).where('reservation_id', '=', b.id).where('action', '=', 'CHECK_IN').execute();
    expect(hist).toEqual([{ action: 'CHECK_IN', actor_id: null }]);
    expect((await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', b.id).where('action', '=', 'guest.self_check_in').execute())).toHaveLength(1);
    expect(await self(t)).toBeNull();                                                          // in the house, leaving in two days
    await code(call('POST', `/v1/guest/booking/${t}/check-in`, {}), 409, 'NOT_READY');
  });

  it('sends the guest to the desk where the desk must register them, and where the check-in itself refuses', async () => {
    const w = await hotel();
    await offer(w, { selfCheckIn: true });
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    // from abroad: the Foreigners Act record is made at the desk
    const f = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const tf = await tokenOf(w, f.id);
    await details(tf, [{ fullName: 'John Smith', ageGroup: 'ADULT', nationality: 'GB', idType: 'PASSPORT', idNumber: 'C01X00T47' }]);
    expect((await self(tf)).checkIn).toEqual({ ready: false, why: 'DESK' });
    // two rooms on the booking
    const two = await book(w, { arrival: '2026-11-05', departure: '2026-11-06', rooms: 2 });
    expect((await self(await tokenOf(w, two.id))).checkIn).toEqual({ ready: false, why: 'DESK' });
    // the check-in refuses (here: the guest is not to be given a room) — the page says to see the desk, and nothing changes
    const g = await guest({ fullName: 'Blocked Guest' });
    const x = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-06' });
    const tx = await tokenOf(w, x.id);
    await details(tx);
    await ok(call('PUT', u(w, `reservations/${x.id}/pre-checkin/checked`), O()));
    await pay(w, x.id, (await self(tx)).checkIn.owed.amount);
    await ok(call('PUT', u(w, `reservations/${x.id}/rooms/${x.lines[0].id}/assignment`), O(), { roomId: w.room['102'] }));
    expect((await self(tx)).checkIn.ready).toBe(true);
    await adminDb.updateTable('guest').set({ do_not_rent: true }).where('id', '=', g).execute();
    const no = await code(call('POST', `/v1/guest/booking/${tx}/check-in`, {}), 409, 'SEE_DESK');
    expect(no).toMatchObject({ why: 'DESK', reason: 'GUEST_BLOCKED' });
    expect((await adminDb.selectFrom('reservation_room').select('status').where('id', '=', x.lines[0].id).executeTakeFirstOrThrow()).status).toBe('CONFIRMED');
    expect(await traces(x.id)).toEqual([]);
  });
});

describe('self check-out on the booking page', () => {
  it('opens on the day the guest leaves once nothing is left to pay, frees the room for cleaning and asks the desk to collect the key', async () => {
    const w = await hotel();
    await offer(w, { selfCheckOut: true });
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const t = await tokenOf(w, b.id);
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    await checkIn(w, b, w.room['103']!);
    expect(await self(t)).toBeNull();
    await setBd(w, '2026-11-06'); at('2026-11-06', '20:00');
    expect(await self(t)).toEqual({ checkIn: null, checkOut: { ready: false, why: 'NOT_YET', on: '2026-11-07' } });
    at('2026-11-07', '09:00');                                                                 // the night audit has not run yet: still the 6th's business date
    const owed = (await self(t)).checkOut;
    expect(owed).toMatchObject({ ready: false, why: 'PAY', owed: { currency: 'PKR' } });
    expect((await code(call('POST', `/v1/guest/booking/${t}/check-out`, {}), 409, 'NOT_READY')).why).toBe('PAY');
    await pay(w, b.id, owed.owed.amount);
    expect((await self(t)).checkOut).toEqual({ ready: true, why: null });
    expect(await ok(call('POST', `/v1/guest/booking/${t}/check-out`, {}))).toEqual({ rooms: ['103'] });
    expect((await adminDb.selectFrom('reservation_room').select('status').where('id', '=', b.lines[0].id).executeTakeFirstOrThrow()).status).toBe('CHECKED_OUT');
    expect((await adminDb.selectFrom('room').select('hk_status').where('id', '=', w.room['103']!).executeTakeFirstOrThrow()).hk_status).toBe('DIRTY');
    expect((await adminDb.selectFrom('folio').select('status').where('reservation_id', '=', b.id).where('folio_type', '=', 'GUEST').executeTakeFirstOrThrow()).status).toBe('CLOSED');
    expect(await traces(b.id)).toEqual([{ department: 'FRONT_DESK', message: 'Checked out on their booking page: collect the key of room 103', created_by: null }]);
    expect(await self(t)).toBeNull();
  });

  it('sends the guest to the desk on a day other than the last, or with money to give back', async () => {
    const w = await hotel();
    await offer(w, { selfCheckOut: true });
    const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' });
    const t = await tokenOf(w, b.id);
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    await checkIn(w, b, w.room['104']!);
    at('2026-11-06', '09:00');
    await pay(w, b.id, '100000');                                                              // far more than the stay
    expect((await self(t)).checkOut).toEqual({ ready: false, why: 'DESK' });
    await code(call('POST', `/v1/guest/booking/${t}/check-out`, {}), 409, 'NOT_READY');
    expect((await adminDb.selectFrom('reservation_room').select('status').where('id', '=', b.lines[0].id).executeTakeFirstOrThrow()).status).toBe('CHECKED_IN');
  });
});
