import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// US review, step 3 (docs/us-review/01-profiles-and-walk-in.md): a guest without a booking is booked, checked in, signed for and paid in one step.
const K = p1Kit('uswi');
const { call, ok, code, key, at, hotel, u, setBd, staff, checkIn, guest, book, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O, OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
type H = Record<string, string>;
let n = 0;
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const day = async (w: W, d = '2026-11-05', time = '15:00') => { await setBd(w, d); at(d, time); };
const body = (w: W, name = 'Walk In', o: Record<string, unknown> = {}) => ({ guest: { fullName: name, phone: `0301${7000000 + ++n}`, nationality: 'PK' }, roomTypeId: w.rt, nights: 2, adults: 1,
  occupants: [{ fullName: name, isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }], ...o });
const walkIn = (w: W, h: H, b: Record<string, unknown>, k = key()) => call('POST', u(w, 'front-desk/walk-ins'), h, b, k);
const slip = { method: 'CARD_SLIP', amount: '24000', reference: 'RRN123456', approvalCode: 'A1B2', cardLast4: '4242' };
const bookings = async (w: W) => Number((await adminDb.selectFrom('reservation').select((e) => e.fn.countAll().as('n')).where('property_id', '=', w.pid).executeTakeFirstOrThrow()).n);

describe('a walk-in in one step', () => {
  it('books, checks in, keeps the address and the signature, and takes the payment; pressing twice does it once', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent');
    const address = { line: '12 Clifton Road', city: 'Karachi', region: null, postalCode: null, country: 'PK' };
    const b = body(w, 'Abigail Russell', { signature: { name: 'Abigail Russell', accepted: true, signature: PNG }, payment: slip });
    (b.guest as any).address = address; const k = key();
    const r = await ok(walkIn(w, desk, b, k), 201);
    expect(r).toMatchObject({ status: 'CHECKED_IN', signed: true, payment: { method: 'CARD_SLIP', status: 'CAPTURED', amount: { amount: '24000.00' } }, checkIn: { room: { number: '101' } } });
    expect(r.payment.receiptNo).toMatch(/^RCT-/);
    expect((await ok(call('GET', `/v1/guests/${r.guest.id}`, desk))).address).toMatchObject({ line: '12 Clifton Road', city: 'Karachi' });
    expect(await adminDb.selectFrom('reservation_room').select(['reg_signed_name', 'reg_signature']).where('reservation_id', '=', r.id).executeTakeFirstOrThrow()).toEqual({ reg_signed_name: 'Abigail Russell', reg_signature: PNG });
    const folio = await adminDb.selectFrom('folio').select(['status', 'balance_minor']).where('reservation_id', '=', r.id).executeTakeFirstOrThrow();
    expect(folio).toEqual({ status: 'OPEN', balance_minor: '-2400000' });                     // the nights are charged by the night audit, as for any stay
    expect((await ok(walkIn(w, desk, b, k))).id).toBe(r.id); expect(await bookings(w)).toBe(1);
    expect(await adminDb.selectFrom('payment').select('id').where('property_id', '=', w.pid).execute()).toHaveLength(1);
  });

  it('does nothing at all when the payment cannot be taken', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent');
    await code(walkIn(w, desk, body(w, 'No Drawer', { payment: { method: 'CASH', amount: '24000' } })), 409, 'NO_OPEN_SESSION');
    await code(walkIn(w, desk, body(w, 'No Code', { payment: { method: 'CARD_SLIP', amount: '24000', reference: 'RRN1' } })), 422, 'REFERENCE_REQUIRED');
    await code(walkIn(w, desk, body(w, 'Not Agreed', { signature: { name: 'Not Agreed', accepted: false, signature: PNG } })), 400, 'VALIDATION_FAILED');
    expect(await bookings(w)).toBe(0); expect(await adminDb.selectFrom('guest').select('id').where('full_name', 'in', ['No Drawer', 'No Code', 'Not Agreed']).execute()).toHaveLength(0);
  });

  it('a bank transfer waits for a second person, and the guest is in their room meanwhile', async () => {
    const w = await hotel(); await day(w);
    const r = await ok(walkIn(w, await staff(w, 'front_desk_agent'), body(w, 'Transfer', { payment: { method: 'BANK_TRANSFER', amount: '24000', reference: 'FT123', counterparty: 'HBL' } })), 201);
    expect(r).toMatchObject({ status: 'CHECKED_IN', payment: { status: 'PENDING_VERIFICATION' } });
  });

  it('updates the address of a guest on file, and leaves the profile alone when it is the same', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent'); const id = await guest(); const get = () => ok(call('GET', `/v1/guests/${id}`, desk));
    const guestAddress = { line: '1 Main St', city: 'Lahore' }; const was = await get();
    const b = { ...body(w, was.fullName, { guestId: id, guestAddress }), guest: undefined };
    await ok(walkIn(w, desk, b), 201); const now = await get(); expect(now).toMatchObject({ address: { line: '1 Main St', city: 'Lahore' } }); expect(now.version).toBe(was.version + 1);
    await ok(walkIn(w, desk, b), 201); expect((await get()).version).toBe(now.version);
    await code(walkIn(w, desk, body(w, 'New One', { guestAddress })), 400, 'VALIDATION_FAILED');
  });

  it('someone else with the same phone is told, and can be booked as a different person', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent');
    const a = body(w, 'Daniel Vasquez'); await ok(walkIn(w, desk, a), 201); const phone = (a.guest as any).phone;
    const b = body(w, 'Maria Vasquez', { guest: { fullName: 'Maria Vasquez', phone, nationality: 'PK' } });
    const r = await walkIn(w, desk, b); expect(r.statusCode).toBe(409); expect(r.json()).toMatchObject({ code: 'DUPLICATE_GUEST', candidates: [{ fullName: 'Daniel Vasquez' }] });
    expect((await ok(walkIn(w, desk, { ...b, guest: { ...(b.guest as any), allowDuplicate: true } }), 201)).guest.fullName).toBe('Maria Vasquez');
  });
});

describe('the rooms offered to a walk-in', () => {
  it('ready ones first; each of the others says why not, and until when', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent');
    const list = async (o = '') => (await ok(call('GET', u(w, `front-desk/walk-in/rooms?roomTypeId=${w.rt}&arrival=2026-11-05&nights=2${o}`), desk))).items as Array<Record<string, any>>;
    const all = (await list()).map((x) => x.number); expect(all.length).toBeGreaterThanOrEqual(5); expect((await list()).every((x) => x.reason === null)).toBe(true);
    const [a, b, c, d] = all as [string, string, string, string];
    const stay = await book(w, { arrival: '2026-11-05', departure: '2026-11-09' }); await checkIn(w, stay, w.room[a]!);
    await adminDb.updateTable('room').set({ hk_status: 'DIRTY' }).where('id', '=', w.room[b]!).execute();
    const next = await book(w, { arrival: '2026-11-06', departure: '2026-11-08' }); await ok(call('PUT', u(w, `reservations/${next.id}/rooms/${next.lines[0].id}/assignment`), O(), { roomId: w.room[c]! }));
    await ok(call('POST', u(w, 'room-blocks'), OM(), { roomId: w.room[d]!, type: 'OUT_OF_ORDER', startDate: '2026-11-05', endDate: '2026-11-10', reason: 'Broken shower' }), 201);
    const now = await list(); const of = (no: string) => { const x = now.find((y) => y.number === no)!; return [x.reason, x.date]; };
    expect(of(a)).toEqual(['OCCUPIED', '2026-11-09']); expect(of(b)).toEqual(['DIRTY', null]); expect(of(c)).toEqual(['BOOKED', '2026-11-06']); expect(of(d)).toEqual(['OUT_OF_ORDER', '2026-11-10']);
    expect(now.slice(-4).map((x) => x.number).sort()).toEqual([a, b, c, d].sort()); expect(now[0]!.reason).toBeNull();
    // one night only: the room booked from tomorrow can be given tonight
    expect((await ok(call('GET', u(w, `front-desk/walk-in/rooms?roomTypeId=${w.rt}&arrival=2026-11-05&nights=1`), desk))).items.find((x: any) => x.number === c).reason).toBeNull();
    // the server chooses a ready room when none was picked
    expect((await ok(walkIn(w, desk, body(w, 'Any Room')), 201)).checkIn.room.number).toBe(now.filter((x) => x.reason === null).map((x) => x.number).sort()[0]);
  });
});

describe('a guest who has a booking here today already', () => {
  it('is pointed out by profile, by phone, by email or by name; other days and cancelled bookings are not', async () => {
    const w = await hotel(); await day(w); const desk = await staff(w, 'front_desk_agent');
    const g = await ok(call('POST', '/v1/guests', O(), { fullName: 'Jessica Ann Lee', phone: '0333 9998877', email: 'Jessica@example.com', nationality: 'PK' }), 201);
    const make = async (arrival: string, departure: string) => { const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 1, channel: 'PHONE' })); return ok(call('POST', u(w, 'reservations'), O(), { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201); };
    const today = async (q: string, h = desk) => (await ok(call('GET', u(w, `front-desk/walk-in/today?${q}`), h))).items as Array<Record<string, any>>;
    await make('2026-11-20', '2026-11-22'); expect(await today(`guestId=${g.id}`)).toEqual([]);
    const r = await make('2026-11-05', '2026-11-07');
    expect(await today(`guestId=${g.id}`)).toEqual([expect.objectContaining({ id: r.id, confirmationNo: r.confirmationNo, match: 'GUEST', inHouse: false, arrival: '2026-11-05' })]);
    expect((await today(`name=Someone%20Else&phone=${encodeURIComponent('+92 333 9998877')}`)).map((x) => x.match)).toEqual(['CONTACT']);
    expect((await today('email=jessica@example.com')).map((x) => x.match)).toEqual(['CONTACT']);
    expect((await today('name=Lee,%20Jessica')).map((x) => x.match)).toEqual(['NAME']);
    expect(await today('name=Jessica%20Smith')).toEqual([]); expect(await today('')).toEqual([]); expect(await today(`guestId=${await guest()}`)).toEqual([]);
    await checkIn(w, r, w.room['101']!); expect(await today(`guestId=${g.id}`)).toEqual([expect.objectContaining({ inHouse: true, room: '101' })]);
    const other = await hotel(); await day(other); expect((await ok(call('GET', u(other, `front-desk/walk-in/today?guestId=${g.id}`), O()))).items).toEqual([]);      // another branch's booking is not this desk's
  });
});
