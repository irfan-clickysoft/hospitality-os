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
const key = () => ({ 'idempotency-key': `cr-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'caserepair'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `CR${++n}`, name: `Repairs ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@caserepair.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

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
const wo = (w: W, tail = '') => u(w, `work-orders${tail}`);
const inbox = async (w: W, h = O) => (await ok(call('GET', u(w, 'inbox'), h))).items as Array<Record<string, any>>;
const caseOf = (w: W, id: string) => ok(call('GET', u(w, `cases/${id}`), O));
async function complaint(w: W, o: Record<string, unknown> = {}) {
  at('2026-11-05', '13:00'); await setBd(w, '2026-11-05');
  const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, b, '101');
  const c = await ok(call('POST', u(w, 'cases'), O, { type: 'SERVICE_FAILURE', category: 'AC / heating', severity: 'HIGH', reservationId: b.id, channel: 'PHONE', description: 'Guest says the AC blows warm air', ...o }), 201);
  return { b, id: c.id as string, ref: c.ref as string };
}

describe('a repair job raised from a complaint', () => {
  it('the desk raises it from the complaint; the room comes with it; every step shows on the complaint; when it is done the inbox says to close the loop with the guest', async () => {
    const w = await sunset(); const desk = await staff(w, 'front_desk_agent'), gm = await staff(w, 'general_manager'), tech = await staff(w, 'maintenance_technician');
    const c = await complaint(w);
    const job = await ok(call('POST', wo(w), desk.h, { title: 'AC blows warm air', category: 'AC', priority: 2, caseId: c.id }), 201);
    expect(job).toMatchObject({ status: 'REQUESTED', room: '101', caseId: c.id, caseRef: c.ref, category: 'AC', priority: 2 });     // the desk asks; a manager approves
    expect((await caseOf(w, c.id))).toMatchObject({ status: 'IN_PROGRESS', repairs: [{ id: job.id, number: job.number, status: 'REQUESTED' }] });
    await code(call('POST', wo(w), desk.h, { title: 'Again', category: 'AC', caseId: c.id }), 409, 'CASE_HAS_JOB');                 // one job under way at a time

    await ok(call('POST', wo(w, `/${job.id}/approve`), gm.h, { assignedTo: tech.id }));
    await ok(call('POST', wo(w, `/${job.id}/start`), tech.h, {}));
    expect((await inbox(w)).some((x) => x.id === `CASE_WORK_DONE:${c.id}`)).toBe(false);                                          // not yet
    await ok(call('POST', wo(w, `/${job.id}/done`), tech.h, { note: 'Gas refilled, cooling at 18°C' }));
    const after = await caseOf(w, c.id);
    expect(after.repairs[0]).toMatchObject({ status: 'DONE', assignee: expect.any(String) });
    const steps = after.events.filter((e: any) => e.action.startsWith('WORK_'));
    expect(steps.map((e: any) => e.action)).toEqual(['WORK_CREATE', 'WORK_APPROVE', 'WORK_START', 'WORK_DONE']);
    expect(steps[0].details).toMatchObject({ workOrderId: job.id, number: job.number });
    expect(steps.at(-1).note).toBe('Gas refilled, cooling at 18°C');
    expect((await inbox(w)).find((x) => x.id === `CASE_WORK_DONE:${c.id}`)).toMatchObject({ kind: 'CASE_WORK_DONE', level: 'ACTION', roomNumber: '101', title: `${c.ref} · AC / heating` });
    expect((await inbox(w, tech.h)).some((x) => x.kind === 'CASE_WORK_DONE')).toBe(false);                                     // for whoever handles complaints

    // still not right: another job can be raised now that the first is done, and while it is under way the inbox waits
    const again = await ok(call('POST', wo(w), gm.h, { title: 'AC warm again', category: 'AC', priority: 1, caseId: c.id }), 201);
    expect(again.status).toBe('OPEN');
    expect((await inbox(w)).some((x) => x.id === `CASE_WORK_DONE:${c.id}`)).toBe(false);
    await ok(call('POST', wo(w, `/${again.id}/cancel`), gm.h, { reason: 'Same fault, first job covers it' }));
    expect((await inbox(w)).some((x) => x.id === `CASE_WORK_DONE:${c.id}`)).toBe(true);
    await ok(call('POST', wo(w, `/${job.id}/verify`), gm.h, {}));
    expect((await caseOf(w, c.id)).events.map((e: any) => e.action)).toEqual(expect.arrayContaining(['WORK_CANCEL', 'WORK_VERIFY']));

    await ok(call('POST', u(w, `cases/${c.id}/resolve`), O, { note: 'Guest confirmed the room is cool' }));
    expect((await inbox(w)).some((x) => x.id === `CASE_WORK_DONE:${c.id}`)).toBe(false);
    await code(call('POST', wo(w), gm.h, { title: 'Too late', category: 'AC', caseId: c.id }), 409, 'CASE_NOT_OPEN');
  });

  it('a restricted complaint is not found by someone who may not see it, and a job given its own room keeps it', async () => {
    const w = await sunset(); const desk = await staff(w, 'front_desk_agent');
    const c = await complaint(w, { type: 'SECURITY', category: 'Door / lock', description: 'Side door lock broken' });
    await code(call('POST', wo(w), desk.h, { title: 'Fix side door lock', category: 'FURNITURE', caseId: c.id }), 404, 'NOT_FOUND');
    const own = await ok(call('POST', wo(w), O, { title: 'Fix side door lock', category: 'FURNITURE', caseId: c.id, roomId: w.room['102'] }), 201);
    expect(own).toMatchObject({ room: '102', caseRef: c.ref });
    const ev = (await caseOf(w, c.id)).events.find((e: any) => e.action === 'WORK_CREATE');
    expect(ev.note).toBeNull();                                                                                                 // a restricted complaint keeps notes out of its history
  });
});
