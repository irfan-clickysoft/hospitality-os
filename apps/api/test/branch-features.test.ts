import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { addUser, as, assignRole, createTestApp, provision } from './harness.js';

process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'hos-branch-media-'));

// Two branches of one business that differ, as Sunset's do: Creek has a study corner and a library, Boulevard a meeting room for ten. What is written or uploaded for one never shows on the other.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, X: Awaited<ReturnType<typeof provision>>, O: Record<string, string>;
let n = 0;
const OPEN = '2026-11-01';
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) => app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return status === 204 ? null : x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const JPEG = (k: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, k)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64, 3)]);
const upload = (url: string, data: Buffer, headers = O) => {
  const b = '----hosboundary'; const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};

async function branch(name: string) {
  const pid = (await ok(call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `BR${++n}`, name }), 201)).id as string;
  const rt = (await ok(call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'EXE', name: 'Executive', maxAdults: 2, maxOccupancy: 3, baseOccupancy: 2, bedConfig: '1 king', sizeSqm: 28 }), 201)).id as string;
  await ok(call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 103 }), 201);
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await ok(call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules }), 201)).id as string;
  await ok(call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] }));
  const rooms = (await ok(call('GET', `/v1/properties/${pid}/rooms`, O))).items as Array<{ id: string; number: string; version: number }>;
  return { pid, rt, u: `/v1/properties/${pid}`, room: (no: string) => rooms.find((r) => r.number === no)! };
}
type B = Awaited<ReturnType<typeof branch>>;
async function book(b: B) {
  const q = await ok(call('POST', `${b.u}/quotes`, O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' }));
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7000000 + n)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', `${b.u}/reservations`, O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, { 'idempotency-key': `bf-${++n}-${Date.now()}` }), 201);
  const token = (await ok(call('GET', `${b.u}/reservations/${r.id}/guest-link`, O))).token as string;
  return { id: r.id as string, line: r.lines[0].id as string, page: () => ok(call('GET', `/v1/guest/booking/${token}`, {})) };
}

let blvd: B, creek: B;
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'brfeat'); X = await provision(app, 'brfeat2'); O = as(T.tenantId, T.ownerUserId); blvd = await branch('Boulevard'); creek = await branch('Creek'); });
afterAll(async () => { await app.close(); });

describe('what each branch has', () => {
  it('is its own list: added, changed, ordered and taken off without touching the other branch', async () => {
    const meeting = await ok(call('POST', `${blvd.u}/features`, O, { name: 'Meeting room', capacity: 10, hours: '9 AM to 9 PM' }), 201);
    const study = await ok(call('POST', `${creek.u}/features`, O, { name: 'Study corner', description: 'Desks, lamps and quiet.' }), 201);
    const library = await ok(call('POST', `${creek.u}/features`, O, { name: 'Library', nameUr: 'لائبریری' }), 201);
    const names = async (b: B) => (await ok(call('GET', `${b.u}/features`, O))).items.map((f: { name: string }) => f.name);
    expect(await names(blvd)).toEqual(['Meeting room']); expect(await names(creek)).toEqual(['Study corner', 'Library']);
    expect((await ok(call('PUT', `${creek.u}/features/order`, O, { ids: [library.id] }))).items.map((f: { name: string }) => f.name)).toEqual(['Library', 'Study corner']);
    const wider = await ok(call('PATCH', `${blvd.u}/features/${meeting.id}`, O, { capacity: 12, version: meeting.version })); expect(wider).toMatchObject({ name: 'Meeting room', capacity: 12, hours: '9 AM to 9 PM', shown: true });
    await code(call('PATCH', `${blvd.u}/features/${meeting.id}`, O, { capacity: 8, version: meeting.version }), 412, 'VERSION_CONFLICT');
    await code(call('POST', `${creek.u}/features`, O, { name: ' study CORNER ' }), 409, 'DUPLICATE');
    await ok(call('POST', `${blvd.u}/features`, O, { name: 'Study corner' }), 201);                                       // another branch may have one too
    await code(call('PATCH', `${blvd.u}/features/${study.id}`, O, { name: 'Taken over', version: 1 }), 404, 'NOT_FOUND');   // but not through the wrong branch
    await code(call('DELETE', `${blvd.u}/features/${study.id}`, O), 404, 'NOT_FOUND');
    await ok(call('PATCH', `${blvd.u}/features/${meeting.id}`, O, { capacity: 10, version: wider.version }));
  });

  it('is run by those who manage the property; others may read it; another hotel sees nothing', async () => {
    const id = await addUser(T.tenantId, 'desk@brfeat.test'); await assignRole(T.tenantId, id, 'front_desk_agent', 'PROPERTY', creek.pid); const desk = as(T.tenantId, id);
    expect((await ok(call('GET', `${creek.u}/features`, desk))).items).toHaveLength(2);
    await code(call('POST', `${creek.u}/features`, desk, { name: 'Pool' }), 403, 'PERMISSION_DENIED');
    expect((await upload(`${creek.u}/media/branch/${creek.pid}`, JPEG(1), desk)).statusCode).toBe(403);
    expect((await call('GET', `${creek.u}/features`, as(X.tenantId, X.ownerUserId))).statusCode).toBeGreaterThanOrEqual(403);
  });

  it('has its own pictures: of the branch, of a common area and of one room, never through another branch', async () => {
    const [study] = (await ok(call('GET', `${creek.u}/features`, O))).items.filter((f: { name: string }) => f.name === 'Study corner');
    const front = (await upload(`${creek.u}/media/branch/${creek.pid}`, JPEG(1))).json(); expect(front).toMatchObject({ kind: 'IMAGE', sortOrder: 0 });
    const a = (await upload(`${creek.u}/media/feature/${study.id}`, JPEG(2))).json(), b = (await upload(`${creek.u}/media/feature/${study.id}`, MP4)).json(); expect(b.kind).toBe('VIDEO');
    await ok(call('PATCH', `${creek.u}/media/feature/${study.id}/${b.id}`, O, { makeFirst: true, caption: ' A walk through ' }));
    expect((await ok(call('GET', `${creek.u}/media/feature/${study.id}`, O))).items.map((m: { id: string; caption: string | null }) => [m.id, m.caption])).toEqual([[b.id, 'A walk through'], [a.id, null]]);
    expect((await ok(call('GET', `${creek.u}/media/branch/${creek.pid}`, O))).items).toHaveLength(1);
    expect((await ok(call('GET', `${blvd.u}/media/branch/${blvd.pid}`, O))).items).toHaveLength(0);
    for (const [of, id] of [['feature', study.id], ['room', creek.room('101').id], ['branch', creek.pid]]) await code(upload(`${blvd.u}/media/${of}/${id}`, JPEG(3)), 404, 'NOT_FOUND');
    await code(call('DELETE', `${creek.u}/media/branch/${creek.pid}/${a.id}`, O), 404, 'NOT_FOUND');                       // a picture belongs to the thing it is of
    await code(upload(`${creek.u}/media/branch/${creek.pid}`, Buffer.from('not a picture at all')), 400, 'MEDIA_TYPE_UNSUPPORTED');
    expect((await call('GET', `${creek.u}/media/kitchen/${creek.pid}`, O)).statusCode).toBe(400);
    for (let k = 0; k < 11; k++) await ok(upload(`${creek.u}/media/branch/${creek.pid}`, JPEG(k + 10)), 201);
    await code(upload(`${creek.u}/media/branch/${creek.pid}`, JPEG(99)), 409, 'MEDIA_LIMIT');
  });

  it('goes from the list with its pictures, files and all', async () => {
    const f = await ok(call('POST', `${creek.u}/features`, O, { name: 'Old lounge' }), 201); const m = (await upload(`${creek.u}/media/feature/${f.id}`, JPEG(50))).json();
    const files = () => readdirSync(join(process.env.MEDIA_DIR!, T.tenantId)).length; const before = files();
    expect((await call('GET', m.url, {})).statusCode).toBe(200);
    await ok(call('DELETE', `${creek.u}/features/${f.id}`, O), 204);
    expect((await call('GET', m.url, {})).statusCode).toBe(404); expect(files()).toBe(before - 1);
  });

  it('shows on that branch’s guest pages only, and what is hidden stays hidden', async () => {
    await ok(call('POST', `${creek.u}/features`, O, { name: 'Staff pantry', shown: false }), 201);
    const c = await (await book(creek)).page(), b = await (await book(blvd)).page();
    expect(c.features.map((f: { name: string }) => f.name)).toEqual(['Library', 'Study corner']); expect(c.features[0].nameUr).toBe('لائبریری');
    expect(c.features[1].media.map((m: { kind: string }) => m.kind)).toEqual(['VIDEO', 'IMAGE']); expect(c.property.photos).toHaveLength(12);
    expect(b.features.map((f: { name: string; capacity: number | null }) => [f.name, f.capacity])).toEqual([['Meeting room', 10], ['Study corner', null]]); expect(b.property.photos).toHaveLength(0);
  });
});

describe('a room that differs from others of its type', () => {
  it('has its own size, beds, words and pictures; the guest sees them once that room is theirs', async () => {
    const typePic = (await upload(`${creek.u}/room-types/${creek.rt}/media`, JPEG(60))).json(); const r = creek.room('102');
    const saved = await ok(call('PATCH', `${creek.u}/rooms/${r.id}`, O, { sizeSqm: 34.5, bedConfig: '2 single', description: 'Corner room with a balcony over the garden.', version: r.version }));
    expect(saved).toMatchObject({ sizeSqm: 34.5, bedConfig: '2 single', description: 'Corner room with a balcony over the garden.' });
    const own = (await upload(`${creek.u}/media/room/${r.id}`, JPEG(61))).json();
    const list = (await ok(call('GET', `${creek.u}/rooms`, O))).items as Array<{ number: string; pictures: number; sizeSqm: number | null }>;
    expect(list.map((x) => [x.number, x.pictures, x.sizeSqm])).toEqual([['101', 0, null], ['102', 1, 34.5], ['103', 0, null]]);
    const b = await book(creek); const before = (await b.page()).rooms[0];
    expect(before.media.map((m: { url: string }) => m.url)).toEqual([typePic.url]); expect(before).toMatchObject({ about: null, roomType: { bedConfig: '1 king' } }); expect(Number(before.roomType.sizeSqm)).toBe(28);
    await ok(call('PUT', `${creek.u}/reservations/${b.id}/rooms/${b.line}/assignment`, O, { roomId: r.id }));
    const after = (await b.page()).rooms[0];
    expect(after.media.map((m: { url: string }) => m.url)).toEqual([own.url]); expect(after).toMatchObject({ roomNumber: '102', about: 'Corner room with a balcony over the garden.', roomType: { bedConfig: '2 single' } }); expect(Number(after.roomType.sizeSqm)).toBe(34.5);
    await ok(call('PUT', `${creek.u}/reservations/${b.id}/rooms/${b.line}/assignment`, O, { roomId: creek.room('101').id }));        // an ordinary room of the type: as its type again
    const plain = (await b.page()).rooms[0]; expect(plain.media.map((m: { url: string }) => m.url)).toEqual([typePic.url]); expect(plain.about).toBeNull();
  });
});
