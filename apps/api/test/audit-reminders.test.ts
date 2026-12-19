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
const key = () => ({ 'idempotency-key': `rm-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'remind'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RM${++n}`, name: `Remind ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@remind.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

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
const audits = async (w: W, h: Record<string, string>) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((i: any) => i.kind.startsWith('AUDIT_')).map((i: any) => [i.kind, i.level, i.title, i.count ?? null]);
const closing = async (w: W, h = O) => (await ok(call('GET', u(w, 'today'), h))).closing;

describe('reminders to close the day', () => {
  it('tonight’s audit is due from 23:00; a missed night is urgent for whoever runs the audit or manages the branch; closing clears it', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const auditor = await staff(w, 'night_auditor'), accountant = await staff(w, 'accountant'), desk = await staff(w, 'front_desk_agent'), hk = await staff(w, 'housekeeper');

    at('2026-11-05', '21:00');                                                                        // the audit may run, but it is not late yet
    expect(await audits(w, auditor.h)).toEqual([]);
    expect(await closing(w)).toMatchObject({ localDate: '2026-11-05', daysBehind: 0, due: false, stopped: false });

    at('2026-11-05', '23:30');
    expect(await audits(w, auditor.h)).toEqual([['AUDIT_DUE', 'ACTION', '2026-11-05', null]]);
    expect(await audits(w, accountant.h)).toEqual([]);                                                // only those who run it are reminded on the night
    expect(await audits(w, hk.h)).toEqual([]);
    expect(await closing(w, desk.h)).toMatchObject({ due: true, daysBehind: 0 });

    at('2026-11-07', '09:00');                                                                        // two nights missed
    expect(await audits(w, auditor.h)).toEqual([['AUDIT_MISSED', 'BLOCKER', '2026-11-05', 2]]);
    expect(await audits(w, accountant.h)).toEqual([['AUDIT_MISSED', 'BLOCKER', '2026-11-05', 2]]);    // managers of the branch see it too
    expect(await audits(w, desk.h)).toEqual([]);
    expect(await closing(w, desk.h)).toMatchObject({ localDate: '2026-11-07', daysBehind: 2, due: false });   // the front desk sees it on Today

    await ok(audit(w));                                                                               // closes the 5th: still a day behind
    expect(await audits(w, auditor.h)).toEqual([['AUDIT_MISSED', 'BLOCKER', '2026-11-06', 1]]);
    await ok(audit(w));
    expect(await bdOf(w)).toBe('2026-11-07');
    expect(await audits(w, auditor.h)).toEqual([]);
    expect(await audits(w, accountant.h)).toEqual([]);
  });

  it('an audit that stopped is reported to whoever can start it again; one still running is left alone', async () => {
    const w = await sunset(); await setBd(w, '2026-11-05');
    const auditor = await staff(w, 'night_auditor'), accountant = await staff(w, 'accountant');
    at('2026-11-06', '01:00');
    const [run] = await adminDb.insertInto('night_audit_run').values({ tenant_id: T.tenantId, property_id: w.pid, business_date: '2026-11-05', status: 'RUNNING', started_by: T.ownerUserId, updated_at: new Date(Date.now()) } as never).returning('id').execute();
    expect(await audits(w, auditor.h)).toEqual([]);                                                   // running right now: nothing to say
    expect(await closing(w)).toMatchObject({ running: true, stopped: false, daysBehind: 1 });
    await adminDb.updateTable('night_audit_run').set({ status: 'FAILED', error: 'ROOM_CHARGES: test' }).where('id', '=', run!.id).execute();
    expect(await audits(w, auditor.h)).toEqual([['AUDIT_STOPPED', 'BLOCKER', '2026-11-05', null]]);
    expect(await audits(w, accountant.h)).toEqual([['AUDIT_MISSED', 'BLOCKER', '2026-11-05', 1]]);    // cannot restart it, but the day is still open
    expect(await closing(w)).toMatchObject({ stopped: true, running: false });
  });

  it('a property that is not live yet is never nagged', async () => {
    const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `RM${++n}`, name: `Remind ${n}` })).json().id as string;
    at('2026-12-01', '23:30');
    const items = (await ok(call('GET', `/v1/properties/${pid}/inbox`, O))).items.filter((i: any) => i.kind.startsWith('AUDIT_'));
    expect(items).toEqual([]);
  });
});
