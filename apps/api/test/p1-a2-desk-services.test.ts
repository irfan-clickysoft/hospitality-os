import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A2: guest messages (06.21, 14.03), wake-up calls (06.22, 14.05), traces (14.02, 14.13) and files kept with a booking (04.30).
const K = p1Kit('dsk');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const upload = (url: string, headers: Record<string, string>, data: Buffer, name: string) => {
  const b = '----hosboundary';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return K.k.app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const pdf = () => Buffer.from('%PDF-1.4\n% letter\n%%EOF\n');

describe('guest messages', () => {
  it('shows a message on the room until someone delivers it, with who and how', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const r = await book(w); await checkIn(w, r, w.room['103']!);
    const m = await ok(call('POST', u(w, `reservations/${r.id}/messages`), K.k.O, { fromName: 'Mr Siddiqui', fromContact: '0300 1234567', message: 'Please call back about the dinner' }), 201);
    expect(m.room).toBe('103'); expect(m.delivered).toBeNull(); expect(m.takenBy).toBeTruthy();
    expect((await ok(call('GET', u(w, 'guest-messages'), K.k.O))).items.map((x: any) => x.id)).toEqual([m.id]);
    const d = await ok(call('POST', u(w, `reservations/${r.id}/messages/${m.id}/deliver`), K.k.O, { how: 'PHONE' }));
    expect(d.delivered.how).toBe('PHONE'); expect(d.delivered.by).toBeTruthy();
    expect((await ok(call('GET', u(w, 'guest-messages'), K.k.O))).items).toEqual([]);
    await code(call('POST', u(w, `reservations/${r.id}/messages/${m.id}/deliver`), K.k.O, { how: 'IN_PERSON' }), 409, 'MESSAGE_DELIVERED');
    const hk = await staff(w, 'housekeeper');
    expect((await call('POST', u(w, `reservations/${r.id}/messages`), hk, { fromName: 'X', message: 'Hello there' })).statusCode).toBe(403);
  });
});

describe('wake-up calls', () => {
  it('lists calls by time, marks one due when its time comes, and records the call', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '20:00');
    const r = await book(w); await checkIn(w, r, w.room['101']!);
    const line = r.lines[0].id;
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${line}/wake-up-calls`), K.k.O, { date: '2026-11-05', time: '06:00' }), 422, 'WAKE_UP_IN_PAST');
    await code(call('POST', u(w, `reservations/${r.id}/rooms/${line}/wake-up-calls`), K.k.O, { date: '2026-11-09', time: '06:00' }), 422, 'WAKE_UP_OUTSIDE_STAY');
    const late = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/wake-up-calls`), K.k.O, { date: '2026-11-06', time: '07:30' }), 201);
    const early = await ok(call('POST', u(w, `reservations/${r.id}/rooms/${line}/wake-up-calls`), K.k.O, { date: '2026-11-06', time: '05:45', note: 'Flight at 9' }), 201);
    let list = (await ok(call('GET', u(w, 'wake-up-calls'), K.k.O))).items;
    expect(list.map((c: any) => c.id)).toEqual([early.id, late.id]);
    expect(list.every((c: any) => !c.due)).toBe(true);
    at('2026-11-06', '05:46');
    list = (await ok(call('GET', u(w, 'wake-up-calls'), K.k.O))).items;
    expect(list.find((c: any) => c.id === early.id).due).toBe(true); expect(list.find((c: any) => c.id === late.id).due).toBe(false);
    const done = await ok(call('POST', u(w, `wake-up-calls/${early.id}/record`), K.k.O, { outcome: 'ANSWERED' }));
    expect(done.closed.outcome).toBe('ANSWERED'); expect(done.due).toBe(false);
    await code(call('POST', u(w, `wake-up-calls/${early.id}/record`), K.k.O, { outcome: 'NO_ANSWER' }), 409, 'WAKE_UP_CLOSED');
  });
});

describe('traces', () => {
  it('puts a dated instruction in one department\'s list on its day, and records who did it', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const t = await ok(call('POST', u(w, 'traces'), K.k.O, { department: 'HOUSEKEEPING', dueDate: '2026-11-05', message: 'Extra pillows and a cot', reservationId: r.id }), 201);
    await ok(call('POST', u(w, 'traces'), K.k.O, { department: 'KITCHEN', dueDate: '2026-11-06', message: 'Birthday cake at 8', reservationId: r.id }), 201);
    await code(call('POST', u(w, 'traces'), K.k.O, { department: 'KITCHEN', dueDate: '2026-11-03', message: 'Too late' }), 422, 'TRACE_IN_PAST');
    const hk = await staff(w, 'housekeeper'); const cook = await staff(w, 'kitchen_cook');
    expect((await ok(call('GET', u(w, 'traces/housekeeping'), hk))).items).toEqual([]);                     // not today yet
    let day = await ok(call('GET', u(w, 'traces/housekeeping?date=2026-11-05'), hk));
    expect(day.items.map((x: any) => x.message)).toEqual(['Extra pillows and a cot']); expect(day.items[0].confirmationNo).toBe(r.confirmationNo);
    expect((await call('GET', u(w, 'traces/housekeeping'), cook)).statusCode).toBe(403);                  // each department sees its own list
    await code(call('POST', u(w, `traces/kitchen/${t.id}/done`), cook, {}), 404, 'NOT_FOUND');
    await setBd(w, '2026-11-06');
    day = await ok(call('GET', u(w, 'traces/housekeeping'), hk));                                       // still waiting a day later: it stays on the list
    expect(day.items.map((x: any) => x.id)).toEqual([t.id]);
    const done = await ok(call('POST', u(w, `traces/housekeeping/${t.id}/done`), hk, { note: 'Cot from store' }));
    expect(done.done.note).toBe('Cot from store');
    expect((await ok(call('GET', u(w, 'traces/housekeeping'), hk))).items).toEqual([]);
    const k = await ok(call('GET', u(w, 'traces/kitchen'), cook)); expect(k.items.map((x: any) => x.message)).toEqual(['Birthday cake at 8']);
    const own = await ok(call('POST', u(w, 'traces/kitchen'), cook, { dueDate: '2026-11-06', message: 'Order gas cylinder' }), 201);   // a reminder of the department's own
    expect(own.reservationId).toBeNull();
    expect((await ok(call('GET', u(w, `reservations/${r.id}/traces`), K.k.O))).items).toHaveLength(2);
  });
});

describe('files kept with a booking', () => {
  it('keeps who added a file and when, opens an ID copy only for those who may see IDs, and takes one off', async () => {
    const w = await hotel(); await setBd(w, '2026-11-01');
    const r = await book(w);
    const letter = await ok(upload(u(w, `reservations/${r.id}/files?kind=COMPANY_LETTER`), K.k.O, pdf(), 'letter.pdf'), 201);
    expect(letter.kind).toBe('COMPANY_LETTER'); expect(letter.addedBy).toBeTruthy();
    const id = await ok(upload(u(w, `reservations/${r.id}/files?kind=ID_COPY`), K.k.O, pdf(), 'cnic.pdf'), 201);
    await code(upload(u(w, `reservations/${r.id}/files?kind=MENU`), K.k.O, pdf(), 'x.pdf'), 400, 'VALIDATION_FAILED');
    const ro = await staff(w, 'read_only');
    expect((await ok(call('GET', u(w, `reservations/${r.id}/files`), ro))).items).toHaveLength(2);
    expect((await call('GET', u(w, `reservations/${r.id}/files/${letter.id}`), ro)).statusCode).toBe(200);
    const blocked = await call('GET', u(w, `reservations/${r.id}/files/${id.id}`), ro);
    expect([403]).toContain(blocked.statusCode);
    const opened = await call('GET', u(w, `reservations/${r.id}/files/${id.id}`), K.k.O);
    expect(opened.statusCode).toBe(200); expect(opened.headers['content-type']).toBe('application/pdf');
    expect((await upload(u(w, `reservations/${r.id}/files?kind=OTHER`), ro, pdf(), 'x.pdf')).statusCode).toBe(403);
    await ok(call('POST', u(w, `reservations/${r.id}/files/${letter.id}/remove`), K.k.O, {}));
    expect((await ok(call('GET', u(w, `reservations/${r.id}/files`), K.k.O))).items.map((f: any) => f.id)).toEqual([id.id]);
    const trail = await K.adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).execute();
    expect(trail.map((x) => x.action)).toEqual(expect.arrayContaining(['reservation.file.add', 'reservation.file.open', 'reservation.file.remove']));
  });
});
