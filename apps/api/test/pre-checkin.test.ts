import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `pc-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'precheck'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `PC${++n}`, name: `Pre check ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof sunset>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@precheck.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W, body: Record<string, unknown> = {}, h = O) => call('POST', u(w, 'night-audit/runs'), h, body);
const folioOf = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
function upload(url: string, data: Buffer, fields: Record<string, string> = {}, headers: Record<string, string> = {}) {
  const b = '----hosboundary';
  const text = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  const payload = Buffer.concat([Buffer.from(`${text}--${b}\r\nContent-Disposition: form-data; name="file"; filename="id.png"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
}
const tokenOf = async (w: W, b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token as string;
const page = async (t: string) => ok(call('GET', `/v1/guest/booking/${t}`, {}));
const send = (t: string, body: unknown) => call('PUT', `/v1/guest/booking/${t}/pre-checkin`, {}, body);
const MAIN = { fullName: 'Ali Raza', ageGroup: 'ADULT', nationality: 'pk', idType: 'CNIC', idNumber: '35202-1234567-1' };
const WIFE = { fullName: 'Sara Ali', ageGroup: 'ADULT', nationality: 'PK', idType: 'CNIC', idNumber: '3520276543212', relationship: 'Wife' };

describe('pre-check-in from the guest’s booking page', () => {
  it('the guest sends who is coming; the page shows it back with ID numbers masked; the desk sees it and checks in without typing the IDs', async () => {
    const w = await sunset(); const desk = await staff(w, 'front_desk_agent'), hk = await staff(w, 'housekeeper');
    at('2026-11-05', '10:00');
    const b = await book(w); const t = await tokenOf(w, b);
    expect((await page(t)).preCheckin).toMatchObject({ canSend: true, checkedIn: false, maxGuests: 2, sent: null, files: [] });

    await code(send(t, { guests: [MAIN, WIFE] }), 400, 'VALIDATION_FAILED');                                   // must confirm and accept the rules
    await code(send(t, { guests: [{ ...MAIN, ageGroup: 'CHILD' }], agree: true }), 422, 'MAIN_GUEST_ADULT');
    await code(send(t, { guests: [MAIN, WIFE, { fullName: 'Third Adult', ageGroup: 'ADULT' }], agree: true }), 422, 'TOO_MANY_GUESTS');   // booked for 2 adults
    await code(send(t, { guests: [{ ...MAIN, idNumber: '12345' }], agree: true }), 422, 'ID_INVALID');
    await code(send(t, { guests: [{ ...MAIN, idNumber: null, idType: null }], agree: true }), 422, 'ID_REQUIRED');
    await code(send(t, { guests: [MAIN, { ...WIFE, idNumber: MAIN.idNumber }], agree: true }), 422, 'ID_INVALID');   // the same card twice

    const sent = await ok(send(t, { guests: [MAIN, WIFE], arrivalTime: '15:30', purposeOfVisit: 'Wedding', agree: true }));
    expect(sent.sent).toMatchObject({ arrivalTime: '15:30', purposeOfVisit: 'Wedding', guests: [
      { fullName: 'Ali Raza', nationality: 'PK', idType: 'CNIC', idMasked: '*****-*******-1', relationship: null }, { fullName: 'Sara Ali', idMasked: '*****-*******-2', relationship: 'Wife' }] });
    const p1 = await page(t);
    expect(JSON.stringify(p1)).not.toMatch(/1234567|7654321/);                                                    // never the full number on the guest's link
    expect((await adminDb.selectFrom('reservation').select('expected_arrival').where('id', '=', b.id).executeTakeFirstOrThrow()).expected_arrival).toBe('15:30:00');
    const stored = JSON.stringify((await adminDb.selectFrom('pre_checkin').select('guests').where('reservation_id', '=', b.id).executeTakeFirstOrThrow()).guests);
    expect(stored).not.toMatch(/1234567|7654321/);                                                                 // sealed at rest

    // a change keeps the IDs already sent without typing them again
    const again = await ok(send(t, { guests: [{ ...MAIN, idNumber: null, keepId: true }, { ...WIFE, fullName: 'Sara Ali Raza', idNumber: null, keepId: true }], arrivalTime: '16:00', agree: true }));
    expect(again.sent.guests.map((g: any) => [g.fullName, g.idMasked])).toEqual([['Ali Raza', '*****-*******-1'], ['Sara Ali Raza', '*****-*******-2']]);

    // ID photos: after the details, never served back on the link
    const files = `/v1/guest/booking/${t}/pre-checkin/files`;
    expect((await upload(files, Buffer.from('not a picture at all, just words'), { guestIndex: '0', side: 'FRONT' })).statusCode).toBe(400);
    const f1 = await upload(files, PNG, { guestIndex: '0', side: 'FRONT' }); expect(f1.statusCode, f1.body).toBe(201);
    const f2 = await upload(files, PNG, { guestIndex: '1', side: 'FRONT' }); expect(f2.statusCode, f2.body).toBe(201);
    expect(f2.json().files.map((f: any) => [f.guestIndex, f.side, f.kind])).toEqual([[0, 'FRONT', 'IMAGE'], [1, 'FRONT', 'IMAGE']]);
    expect((await upload(files, PNG, { guestIndex: '5' })).statusCode).toBe(422);                               // nobody in that place
    const gone = await ok(call('DELETE', `${files}/${f2.json().files[1].id}`, {}));
    expect(gone.files).toHaveLength(1);

    // the desk
    const view = await ok(call('GET', u(w, `reservations/${b.id}/pre-checkin`), desk.h));
    expect(view).toMatchObject({ sent: true, arrivalTime: '16:00', purposeOfVisit: null, usedAt: null, guests: [{ index: 0, fullName: 'Ali Raza', idMasked: '*****-*******-1', hasId: true }, { index: 1, fullName: 'Sara Ali Raza', hasId: true }] });
    expect(JSON.stringify(view)).not.toMatch(/1234567|7654321/);
    const pic = await call('GET', u(w, `reservations/${b.id}/pre-checkin/files/${view.files[0].id}`), desk.h);
    expect(pic.statusCode).toBe(200); expect(pic.headers['content-type']).toBe('image/png'); expect(pic.rawPayload.equals(PNG)).toBe(true);
    await code(call('GET', u(w, `reservations/${b.id}/pre-checkin/files/${view.files[0].id}`), hk.h), 403, 'PERMISSION_DENIED');
    expect(await adminDb.selectFrom('audit_log').select('action').where('tenant_id', '=', T.tenantId).where('resource_id', '=', b.id).where('action', '=', 'pre_checkin.view_id_copy').execute()).toHaveLength(1);
    await setBd(w, '2026-11-05');
    const arr = (await ok(call('GET', u(w, 'today'), desk.h))).arrivals.find((a: any) => a.reservationId === b.id);
    expect(arr.preCheckin).toBe(true); expect(arr.blockers.map((x: any) => x.code)).toContain('PRE_CHECKED_IN');

    // check-in from the guest's details: the desk never handles the full numbers
    const ci = await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room['101'], purposeOfVisit: 'Wedding', occupants: [
      { fullName: 'Ali Raza', isPrimary: true, fromPreCheckin: 0 }, { fullName: 'Sara Ali Raza', fromPreCheckin: 1, relationship: 'Wife' }] }));
    expect(ci.status).toBe('CHECKED_IN');
    const card = await adminDb.selectFrom('stay_guest').select(['full_name', 'id_type', 'id_last4', 'nationality']).where('reservation_room_id', '=', b.line).orderBy('is_primary', 'desc').execute();
    expect(card).toEqual([{ full_name: 'Ali Raza', id_type: 'CNIC', id_last4: '5671', nationality: 'PK' }, { full_name: 'Sara Ali Raza', id_type: 'CNIC', id_last4: '3212', nationality: 'PK' }]);
    expect((await ok(call('GET', u(w, `reservations/${b.id}/pre-checkin`), desk.h))).usedAt).not.toBeNull();

    // once checked in, the guest can no longer change it
    expect((await page(t)).preCheckin).toMatchObject({ canSend: false, checkedIn: true });
    await code(send(t, { guests: [MAIN], agree: true }), 409, 'PRE_CHECKIN_CLOSED');
    expect((await upload(files, PNG, { guestIndex: '0' })).statusCode).toBe(409);
  });

  it('the desk cannot use details that were not sent, and a booking for guests from abroad needs a passport', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const b = await book(w); await setBd(w, '2026-11-05');
    await code(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room['101'], occupants: [{ fullName: 'Ali Raza', isPrimary: true, fromPreCheckin: 0 }] }), 422, 'PRE_CHECKIN_NOT_FOUND');
    const t = await tokenOf(w, b);
    await code(upload(`/v1/guest/booking/${t}/pre-checkin/files`, PNG, { guestIndex: '0' }), 409, 'PRE_CHECKIN_FIRST');
    const kid = await ok(send(t, { guests: [MAIN, { fullName: 'Little One', ageGroup: 'CHILD' }], agree: true }));                      // a child needs no ID of their own
    expect(kid.sent.guests[1]).toMatchObject({ fullName: 'Little One', ageGroup: 'CHILD', idType: null, idMasked: null });
    await adminDb.updateTable('reservation').set({ residency: 'NON_RESIDENT' }).where('id', '=', b.id).execute();
    await code(send(t, { guests: [MAIN], agree: true }), 422, 'PASSPORT_REQUIRED');
    await ok(send(t, { guests: [{ fullName: 'John Smith', ageGroup: 'ADULT', nationality: 'GB', idType: 'PASSPORT', idNumber: 'k1234567' }], agree: true }));
    await code(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room['101'], occupants: [{ fullName: 'John Smith', isPrimary: true, fromPreCheckin: 3 }] }), 422, 'PRE_CHECKIN_NO_ID');
  });
});
