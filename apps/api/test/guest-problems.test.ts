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
const key = () => ({ 'idempotency-key': `gp-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gproblem'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GP${++n}`, name: `Problems ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@gproblem.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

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
const tokenOf = async (w: W, b: { id: string }) => (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token as string;
const page = async (t: string) => ok(call('GET', `/v1/guest/booking/${t}`, {}));
const send = (t: string, body: unknown) => call('POST', `/v1/guest/booking/${t}/problems`, {}, body);
const inbox = async (w: W) => (await ok(call('GET', u(w, 'inbox'), O))).items as Array<Record<string, any>>;
const caseOf = (w: W, id: string) => ok(call('GET', u(w, `cases/${id}`), O));
async function guestIn(w: W, room = '101') {
  at('2026-11-05', '13:00'); await setBd(w, '2026-11-05');
  const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); const t = await tokenOf(w, b);
  return { b, t, checkIn: () => checkIn(w, b, room) };
}
const idOf = async (w: W, ref: string) => (await ok(call('GET', u(w, `cases?q=${ref}`), O))).items[0].id as string;

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
function upload(url: string, data: Buffer, headers: Record<string, string> = {}) {
  const b = '----hosboundary';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="leak.png"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
}
describe('a guest reports a problem from their booking link', () => {
  it('while checked in the guest reports it; staff find it in the inbox and the complaints register, write back, resolve it; the guest says it is still not right', async () => {
    const w = await sunset(); const g = await guestIn(w);
    expect((await page(g.t)).problems).toBeNull();                                               // nothing before the stay
    await code(send(g.t, { kind: 'AC', description: 'The AC blows warm air' }), 409, 'NOT_IN_HOUSE');
    await g.checkIn();
    expect((await page(g.t)).problems).toEqual({ canReport: true, rooms: [{ id: g.b.line, roomNumber: '101' }], items: [] });
    await code(send(g.t, { kind: 'FIRE', description: 'x' }), 400, 'VALIDATION_FAILED');
    await code(send(g.t, { kind: 'AC', description: 'no' }), 400, 'VALIDATION_FAILED');

    const r = await ok(send(g.t, { kind: 'AC', description: 'The AC blows warm air' }), 201);
    expect(r.ref).toMatch(/^CASE-/);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ ref: r.ref, kind: 'AC', room: '101', status: 'OPEN', urgent: false, message: null, canSayStillWrong: false });
    const id = await idOf(w, r.ref);
    const c = await caseOf(w, id);
    expect(c).toMatchObject({ channel: 'GUEST_LINK', type: 'SERVICE_FAILURE', category: 'AC / heating', severity: 'HIGH', status: 'OPEN', room: '101', reportedBy: null, guestMessage: null });
    expect(c.reporterName).toBe(c.guest);
    expect(c.events[0]).toMatchObject({ action: 'REPORTED', note: 'The AC blows warm air', by: c.guest });
    const list = (await ok(call('GET', u(w, 'cases'), O))).items;
    expect(list.find((x: any) => x.id === id)).toMatchObject({ fromGuest: true });
    expect((await inbox(w)).find((x) => x.id === `GUEST_PROBLEM:${id}`)).toMatchObject({ kind: 'GUEST_PROBLEM', level: 'ACTION', roomNumber: '101', title: 'AC / heating' });

    // staff write to the guest: the case is now being handled and leaves the inbox
    await ok(call('PATCH', u(w, `cases/${id}`), O, { guestMessage: 'A technician is on the way to your room.' }));
    expect((await caseOf(w, id))).toMatchObject({ status: 'IN_PROGRESS', guestMessage: 'A technician is on the way to your room.' });
    expect((await caseOf(w, id)).events.map((e: any) => e.action)).toContain('GUEST_MESSAGE');
    expect((await inbox(w)).some((x) => x.id === `GUEST_PROBLEM:${id}`)).toBe(false);
    expect((await page(g.t)).problems.items[0]).toMatchObject({ status: 'IN_PROGRESS', message: 'A technician is on the way to your room.' });

    // resolved; the guest says it is still not right, and it opens again with what they said
    await code(call('POST', `/v1/guest/booking/${g.t}/problems/${id}/still-wrong`, {}, { note: 'Still warm' }), 409, 'NOT_RESOLVED');
    await ok(call('POST', u(w, `cases/${id}/resolve`), O, { note: 'Gas refilled' }));
    expect((await page(g.t)).problems.items[0]).toMatchObject({ status: 'RESOLVED', canSayStillWrong: true });
    const again = await ok(call('POST', `/v1/guest/booking/${g.t}/problems/${id}/still-wrong`, {}, { note: 'It is still blowing warm air' }));
    expect(again.items[0]).toMatchObject({ status: 'IN_PROGRESS', canSayStillWrong: false });
    const after = await caseOf(w, id);
    expect(after.events.at(-1)).toMatchObject({ action: 'REOPENED', note: 'It is still blowing warm air', by: c.guest });

    // another booking's link cannot touch it
    const other = await guestIn(w, '102'); await other.checkIn();
    await ok(call('POST', u(w, `cases/${id}/resolve`), O, { note: 'Fixed now' }));
    await code(call('POST', `/v1/guest/booking/${other.t}/problems/${id}/still-wrong`, {}, { note: 'Not mine' }), 404, 'NOT_FOUND');
    expect((await page(other.t)).problems.items).toEqual([]);
    expect(JSON.stringify(await page(g.t))).not.toMatch(/phone/i);
  });

  it('an urgent report is due in four hours and heads the inbox; what staff log about the guest stays with staff; a message only goes on a guest’s own report', async () => {
    const w = await sunset(); const g = await guestIn(w); await g.checkIn();
    const r = await ok(send(g.t, { kind: 'WATER', description: 'Water is leaking from the ceiling', urgent: true }), 201);
    const id = await idOf(w, r.ref);
    const c = await caseOf(w, id);
    expect(c).toMatchObject({ severity: 'CRITICAL', category: 'Hot water / plumbing' });
    const hours = (new Date(c.slaDueAt).getTime() - new Date(c.reportedAt).getTime()) / 3_600_000;
    expect(Math.round(hours)).toBe(4);
    expect(r.items[0].urgent).toBe(true);
    const box = await inbox(w);
    expect(box.find((x) => x.id === `GUEST_PROBLEM:${id}`)).toMatchObject({ kind: 'GUEST_PROBLEM_URGENT', level: 'BLOCKER' });

    const staffCase = await ok(call('POST', u(w, 'cases'), O, { type: 'GUEST_COMPLAINT', severity: 'LOW', reservationId: g.b.id, channel: 'PHONE', description: 'Guest was rude to the night porter' }), 201);
    expect((await page(g.t)).problems.items.map((x: any) => x.ref)).toEqual([r.ref]);
    await code(call('PATCH', u(w, `cases/${staffCase.id}`), O, { guestMessage: 'Hello' }), 422, 'NOT_FROM_GUEST');
  });

  it('a booking with two rooms in the house says which room; at most five reports wait at once; after check-out the reports stay but no new ones', async () => {
    const w = await sunset();
    at('2026-11-05', '13:00'); await setBd(w, '2026-11-05');
    const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, rooms: 2, channel: 'PHONE' })).json();
    const gst = await ok(call('POST', '/v1/guests', O, { fullName: `Family ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const res = await ok(call('POST', u(w, 'reservations'), O, { guestId: gst.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }, { quoteToken: q.options[0].quoteToken }] }, key()), 201);
    const [l1, l2] = res.lines.map((l: any) => l.id as string);
    await checkIn(w, { id: res.id, line: l1 }, '101'); await checkIn(w, { id: res.id, line: l2 }, '102');
    const t = await tokenOf(w, { id: res.id });
    expect((await page(t)).problems.rooms.map((x: any) => x.roomNumber)).toEqual(['101', '102']);
    await code(send(t, { kind: 'NOISE', description: 'Loud music next door' }), 422, 'ROOM_REQUIRED');
    const two = await ok(send(t, { kind: 'NOISE', description: 'Loud music next door', reservationRoomId: l2 }), 201);
    expect(two.items[0]).toMatchObject({ room: '102', kind: 'NOISE' });
    expect((await caseOf(w, await idOf(w, two.ref)))).toMatchObject({ type: 'GUEST_COMPLAINT', category: 'Noise' });
    for (let k = 0; k < 4; k++) await ok(send(t, { kind: 'SUPPLIES', description: `More towels please ${k}`, reservationRoomId: l1 }), 201);
    await code(send(t, { kind: 'OTHER', description: 'One more thing', reservationRoomId: l1 }), 409, 'TOO_MANY_OPEN');

    for (const line of [l1, l2]) await ok(call('POST', u(w, `reservations/${res.id}/rooms/${line}/check-out`), OM, { balanceReason: 'test: settled elsewhere', reason: 'Plans changed' }));
    const p = (await page(t)).problems;
    expect(p.canReport).toBe(false); expect(p.items).toHaveLength(5);
    await code(send(t, { kind: 'OTHER', description: 'After leaving' }), 409, 'NOT_IN_HOUSE');
  });

  it('the guest adds pictures to their report, sees them, and staff see them with the complaint; three at most, only their own, only while staying', async () => {
    const w = await sunset(); const g = await guestIn(w); await g.checkIn();
    const r = await ok(send(g.t, { kind: 'WATER', description: 'Water dripping from the ceiling' }), 201);
    const id = await idOf(w, r.ref);
    expect(r.items[0]).toMatchObject({ photos: [], canAddPhoto: true });
    const P = (t: string, c = id) => `/v1/guest/booking/${t}/problems/${c}/photos`;
    await code(upload(P(g.t), Buffer.from('not a picture at all, just text')), 400, 'MEDIA_TYPE_UNSUPPORTED');
    const one = await ok(upload(P(g.t), PNG), 201);
    expect(one.items[0].photos).toHaveLength(1);
    const pid = one.items[0].photos[0].id as string;
    const pic = await call('GET', `${P(g.t)}/${pid}`, {});
    expect(pic.statusCode).toBe(200); expect(pic.headers['content-type']).toBe('image/png'); expect(pic.rawPayload.equals(PNG)).toBe(true);
    const c = await caseOf(w, id);
    expect(c.photos).toEqual([{ id: pid, byGuest: true }]);
    expect(c.events.find((e: any) => e.action === 'PHOTO_ADDED')).toMatchObject({ by: c.guest });
    expect((await call('GET', u(w, `cases/${id}/photos/${pid}`), O)).statusCode).toBe(200);              // staff open it like any evidence picture

    // staff pictures stay with staff; another booking's link sees nothing
    const staffPic = await ok(upload(u(w, `cases/${id}/photos`), PNG, O), 201);
    await code(call('GET', `${P(g.t)}/${staffPic.id}`, {}), 404, 'NOT_FOUND');
    expect((await page(g.t)).problems.items[0].photos.map((x: any) => x.id)).toEqual([pid]);
    const other = await guestIn(w, '102'); await other.checkIn();
    await code(upload(P(other.t), PNG), 404, 'NOT_FOUND');
    await code(call('GET', `${P(other.t)}/${pid}`, {}), 404, 'NOT_FOUND');

    await ok(upload(P(g.t), PNG), 201);
    const three = await ok(upload(P(g.t), PNG), 201);
    expect(three.items[0]).toMatchObject({ canAddPhoto: false });
    expect(three.items[0].photos).toHaveLength(3);
    await code(upload(P(g.t), PNG), 409, 'PHOTO_LIMIT');

    await ok(call('POST', u(w, `reservations/${g.b.id}/rooms/${g.b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere', reason: 'Plans changed' }));
    const r2 = await ok(call('GET', `/v1/guest/booking/${g.t}/problems`, {}));
    expect(r2.items[0].canAddPhoto).toBe(false);
    expect((await call('GET', `${P(g.t)}/${pid}`, {})).statusCode).toBe(200);                          // their pictures stay visible after the stay
    await code(upload(P(g.t), PNG), 409, 'NOT_IN_HOUSE');
  });
});
