import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { MailService } from '../src/mail/mail.service.js';
import { AutomaticNightRunScheduler } from '../src/night-audit/automatic.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const sent: Array<{ to: string; subject: string; text: string }> = [];
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `nr-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
const round = () => app.get(AutomaticNightRunScheduler).round();

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'nightrun'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  process.env.MAIL_FROM = 'night@hotel.test'; process.env.PUBLIC_BASE_URL = 'https://app.hotel.test';
  app.get(MailService).transport = { send: async (m) => { sent.push(m); return { id: `night-${sent.length}` }; } };
});
afterAll(async () => { await app.close(); testClock.reset(); delete process.env.MAIL_FROM; delete process.env.PUBLIC_BASE_URL; });
beforeEach(async () => { testClock.reset(); sent.length = 0; await adminDb.updateTable('night_run_schedule').set({ active: false }).where('tenant_id', '=', T.tenantId).execute(); });

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `NR${++n}`, name: `Night ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, name: `Night ${n}`, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => {
  const email = `${role}${++n}@nightrun.test`; const id = await addUser(T.tenantId, email); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', id).execute();
  await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, email, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) };
};
/** Switched on during the day of the 5th, unless told otherwise: the first run is due at 05:00 on the 6th. */
async function switchedOn(o: { hour?: number; missingGuests?: 'NO_SHOW' | 'WAIT' } = {}) {
  const w = await hotel(); at('2026-11-05', '12:00'); await setBd(w, '2026-11-05');
  await ok(call('PUT', u(w, 'night-audit/automatic'), OM, { active: true, ...o }));
  return w;
}
async function book(w: W, o: { arrival?: string; departure?: string; rooms?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: Array.from({ length: o.rooms ?? 1 }, () => ({ quoteToken: q.options[0].quoteToken })) }, key()), 201);
  return { id: r.id as string, conf: r.confirmationNo as string, guest: g.fullName as string, line: r.lines[0].id as string, lines: r.lines.map((l: any) => l.id) as string[] };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] });
const openDrawer = async (w: W, h = O) => (await ok(call('POST', u(w, 'cashier/sessions'), h, { openingFloat: '0' }), 201)).id as string;
const closeDrawer = (w: W, id: string, h = O) => ok(call('POST', u(w, `cashier/sessions/${id}/close`), h, { counted: '0' }));
const attempt = (w: W) => adminDb.selectFrom('night_run_attempt').selectAll().where('property_id', '=', w.pid).orderBy('business_date', 'desc').executeTakeFirst();
const runs = (w: W) => adminDb.selectFrom('night_audit_run').selectAll().where('property_id', '=', w.pid).orderBy('started_at').execute();
const status = (w: W, h = O) => ok(call('GET', u(w, 'night-audit/status'), h));
const resv = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}`), O));
const inbox = async (w: W, h: Record<string, string>) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((i: any) => i.kind.startsWith('AUDIT_') || i.kind === 'DRAWER_BEFORE_AUDIT').map((i: any) => [i.kind, i.level, i.title]);

describe('switching it on', () => {
  it('is off until a manager of the branch switches it on, with a second factor; others may look', async () => {
    const w = await hotel(); at('2026-11-05', '12:00'); await setBd(w, '2026-11-05');
    const auditor = await staff(w, 'night_auditor'), desk = await staff(w, 'front_desk_agent'), gm = await staff(w, 'general_manager');
    expect((await status(w, auditor.h)).automatic).toMatchObject({ active: false, hour: 5, time: '05:00', until: '08:00', missingGuests: 'NO_SHOW', phase: null, setBy: null, attempt: null, emailOn: true });
    const body = { active: true, hour: 4, missingGuests: 'WAIT' };
    await code(call('PUT', u(w, 'night-audit/automatic'), auditor.hm, body), 403, 'PERMISSION_DENIED');
    await code(call('PUT', u(w, 'night-audit/automatic'), desk.hm, body), 403, 'PERMISSION_DENIED');
    await code(call('PUT', u(w, 'night-audit/automatic'), gm.h, body), 403, 'MFA_REQUIRED');
    for (const bad of [{ active: true, hour: 9 }, { active: true, hour: -1 }, { active: true, hour: 4.5 }, { active: true, missingGuests: 'CANCEL' }, { hour: 5 }]) await code(call('PUT', u(w, 'night-audit/automatic'), gm.hm, bad), 400, 'VALIDATION_FAILED');
    expect(await ok(call('PUT', u(w, 'night-audit/automatic'), gm.hm, body))).toMatchObject({ active: true, hour: 4, time: '04:00', until: '07:00', missingGuests: 'WAIT', phase: 'BEFORE' });
    const log = await adminDb.selectFrom('audit_log').select(['actor_id', 'action', 'after']).where('property_id', '=', w.pid).where('action', '=', 'night_audit.automatic').execute();
    expect(log).toEqual([expect.objectContaining({ actor_id: gm.id, after: { active: true, hour: 4, missingGuests: 'WAIT' } })]);
  });

  it('a branch where it is off is never closed by itself', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-06', '05:05');
    expect(await round()).toMatchObject({ closed: 0, waiting: 0 });
    expect(await bdOf(w)).toBe('2026-11-05'); expect(await attempt(w)).toBeUndefined();
  });

  it('switched on after its hour has struck, it begins the next night', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-06', '05:40');
    expect(await ok(call('PUT', u(w, 'night-audit/automatic'), OM, { active: true }))).toMatchObject({ phase: 'OVER' });
    at('2026-11-06', '05:45'); await round();
    expect(await bdOf(w)).toBe('2026-11-05');
    await ok(call('POST', u(w, 'night-audit/runs'), O, {}));
    at('2026-11-07', '05:00'); expect(await round()).toMatchObject({ closed: 1 });
    expect(await bdOf(w)).toBe('2026-11-07');
  });
});

describe('the run', () => {
  it('closes yesterday from its hour on, once, as the system and not as a person, and writes to nobody when all is well', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager');
    const b = await book(w); await ok(checkIn(w, b, '101'));
    at('2026-11-06', '04:59'); await round(); expect(await bdOf(w)).toBe('2026-11-05');
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 1, waiting: 0, failed: 0, emailed: 0 });
    expect(await bdOf(w)).toBe('2026-11-06');
    expect(await runs(w)).toEqual([expect.objectContaining({ status: 'COMPLETED', mode: 'AUTO', started_by: T.ownerUserId, business_date: '2026-11-05' })]);
    const log = await adminDb.selectFrom('audit_log').select(['actor_type', 'actor_id']).where('property_id', '=', w.pid).where('action', 'like', 'night_audit.%').where('action', '<>', 'night_audit.automatic').execute();
    expect(log.length).toBeGreaterThan(0); expect(log.every((l) => l.actor_type === 'SYSTEM' && l.actor_id === null)).toBe(true);
    expect(await adminDb.selectFrom('folio_posting').select('id').where('property_id', '=', w.pid).where('txn_code', '=', 'ROOM').execute()).toHaveLength(1);
    expect(sent.filter((m) => m.to === gm.email)).toEqual([]);
    expect(await attempt(w)).toMatchObject({ status: 'DONE', reasons: [] });
    expect(await status(w)).toMatchObject({ lastCompleted: { businessDate: '2026-11-05', automatic: true } });
    expect(await ok(call('GET', u(w, 'night-audit/reopen'), O))).toMatchObject({ run: { automatic: true } });
    at('2026-11-06', '05:05'); expect(await round()).toMatchObject({ closed: 0 }); expect(await runs(w)).toHaveLength(1);
    at('2026-11-07', '05:03'); expect(await round()).toMatchObject({ closed: 1 }); expect(await bdOf(w)).toBe('2026-11-07');       // and again the next night
  });

  it('two servers at the same moment close the day once', async () => {
    const w = await switchedOn(); at('2026-11-06', '05:00');
    await Promise.all([round(), round(), round()]);
    expect(await bdOf(w)).toBe('2026-11-06'); expect((await runs(w)).filter((r) => r.status === 'COMPLETED')).toHaveLength(1);
  });

  it('waits for an open drawer, tells those who may run it once, and closes the day after the cashier has closed it', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'), auditor = await staff(w, 'night_auditor'), desk = await staff(w, 'front_desk_agent');
    const gone = await staff(w, 'general_manager'); await adminDb.updateTable('staff_user').set({ status: 'DISABLED' as never }).where('id', '=', gone.id).execute();
    const s = await openDrawer(w, desk.h);
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });
    expect(await bdOf(w)).toBe('2026-11-05'); expect(await runs(w)).toEqual([]);
    const to = (e: string) => sent.filter((m) => m.to === e);
    expect(to(gm.email)).toHaveLength(1); expect(to(auditor.email)).toHaveLength(1); expect(to(desk.email)).toEqual([]); expect(to(gone.email)).toEqual([]);
    const m = to(gm.email)[0]!;
    expect(m.subject).toBe(`${w.name}: 5 November could not close by itself`);
    expect(m.text).toContain('A cashier drawer is still open'); expect(m.text).toContain('before 8 AM'); expect(m.text).toContain('https://app.hotel.test/#/reports?tab=nightaudit');
    at('2026-11-06', '05:05'); await round(); expect(to(gm.email)).toHaveLength(1);                     // once a night, however often it tries
    expect(await status(w, gm.h)).toMatchObject({ automatic: { phase: 'TRYING', attempt: { status: 'WAITING', reasons: [{ kind: 'OPEN_CASHIER_SESSION', count: 1 }] } } });
    await closeDrawer(w, s, desk.h);
    at('2026-11-06', '05:10'); expect(await round()).toMatchObject({ closed: 1 }); expect(await bdOf(w)).toBe('2026-11-06');
  });

  it('stops trying after three hours and leaves the day to a person; the next night it tells them again', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'); const s = await openDrawer(w);
    at('2026-11-06', '07:59'); expect(await round()).toMatchObject({ waiting: 1 });
    await closeDrawer(w, s);
    at('2026-11-06', '08:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 0 }); expect(await bdOf(w)).toBe('2026-11-05');
    expect((await status(w)).automatic).toMatchObject({ phase: 'OVER' });
    at('2026-11-07', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });           // the 5th still open: the 6th cannot be closed, and the 5th is not closed two days late with nobody looking
    const mails = sent.filter((m) => m.to === gm.email); expect(mails).toHaveLength(2);
    expect(mails[1]!.subject).toContain('5 November is still not closed'); expect(mails[1]!.text).toContain('2 days behind');
    expect(await runs(w)).toEqual([]);
    at('2026-11-20', '05:00'); sent.length = 0; expect(await round()).toMatchObject({ waiting: 0, emailed: 0 }); expect(sent).toEqual([]);     // a branch nobody closes days at is not written to for ever
  });

  it('a guest who should have left is never pushed past', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'); await setBd(w, '2026-11-04'); at('2026-11-04', '15:00');
    const b = await book(w, { arrival: '2026-11-04', departure: '2026-11-05' }); await ok(checkIn(w, b, '102')); await setBd(w, '2026-11-05');
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ waiting: 1 });
    expect(await attempt(w)).toMatchObject({ status: 'WAITING', reasons: [{ kind: 'DEPARTURE_OVERDUE', count: 1 }] });
    expect(sent.find((m) => m.to === gm.email)!.text).toContain(`Room 102, ${b.conf}, due to leave 5 November`);
  });

  it('runs in the name of the manager who switched it on only while they may: not once they have left, or lost the role; the others are told (D-104)', async () => {
    const w = await hotel(); at('2026-11-05', '12:00'); await setBd(w, '2026-11-05');
    const gm = await staff(w, 'general_manager'), other = await staff(w, 'general_manager');
    await ok(call('PUT', u(w, 'night-audit/automatic'), gm.hm, { active: true }));
    // the manager leaves: the account is switched off and the role taken away
    await adminDb.updateTable('staff_user').set({ status: 'DISABLED' as never }).where('id', '=', gm.id).execute();
    await adminDb.deleteFrom('role_assignment').where('user_id', '=', gm.id).execute();
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });
    expect(await bdOf(w)).toBe('2026-11-05'); expect(await runs(w)).toEqual([]);
    expect(await attempt(w)).toMatchObject({ status: 'WAITING', reasons: [{ kind: 'SETTER_GONE', count: 1 }] });
    const m = sent.find((x) => x.to === other.email)!; expect(m.subject).toBe(`${w.name}: 5 November could not close by itself`);
    expect(m.text).toContain('can no longer manage the night audit here'); expect(sent.filter((x) => x.to === gm.email)).toEqual([]);
    // another manager switches it on again: it runs the next round, in their name
    await ok(call('PUT', u(w, 'night-audit/automatic'), other.hm, { active: true }));
    at('2026-11-06', '05:10'); expect(await round()).toMatchObject({ closed: 1 });
    expect(await runs(w)).toEqual([expect.objectContaining({ status: 'COMPLETED', mode: 'AUTO', started_by: other.id, business_date: '2026-11-05' })]);
    // still active, but no longer a manager here: the next night waits too
    await adminDb.deleteFrom('role_assignment').where('user_id', '=', other.id).execute();
    at('2026-11-07', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });
    expect(await bdOf(w)).toBe('2026-11-06');
  });

  it('leaves alone a day a manager reopened', async () => {
    const w = await switchedOn(); at('2026-11-06', '01:00'); const r = await ok(call('POST', u(w, 'night-audit/runs'), O, {}));
    await ok(call('POST', u(w, 'night-audit/reopen'), OM, { runId: r.id, reason: 'A charge for the wrong day' }));
    expect((await status(w)).automatic).toMatchObject({ phase: 'OVER' });
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });
    expect(await bdOf(w)).toBe('2026-11-05'); expect(await attempt(w)).toMatchObject({ reasons: [{ kind: 'REOPENED', count: 1 }] });
  });

  it('a run that stops is tried three times, told once, and then left to a person, whose run it becomes', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'); const b = await book(w); await ok(checkIn(w, b, '101'));
    const fid = (await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio.id as string; const folio = (x: 'OPEN' | 'CLOSED') => adminDb.updateTable('folio').set({ status: x }).where('id', '=', fid).execute();
    await folio('CLOSED');                                                                              // something is wrong with a guest's bill: the room charges cannot be posted
    for (const [k, t] of ['05:00', '05:05', '05:10', '05:15'].entries()) { at('2026-11-06', t); expect(await round()).toMatchObject({ closed: 0, failed: k < 3 ? 1 : 0 }); }
    expect(await attempt(w)).toMatchObject({ status: 'FAILED', failures: 3 });
    expect(sent.filter((m) => m.to === gm.email)).toHaveLength(1);
    expect(sent.find((m) => m.to === gm.email)!.subject).toContain('the night audit for 5 November stopped');
    expect((await status(w)).automatic).toMatchObject({ phase: 'OVER' });
    await folio('OPEN'); const done = await ok(call('POST', u(w, 'night-audit/runs'), gm.h, {})); expect(done).toMatchObject({ status: 'COMPLETED', automatic: false, startedBy: gm.id });
    expect(await runs(w)).toEqual([expect.objectContaining({ mode: 'MANUAL', started_by: gm.id })]);
  });
});

describe('guests who have not come', () => {
  it('are marked as no-shows, and the managers hear who, how much, and how to bring one back', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'), desk = await staff(w, 'front_desk_agent');
    const b = await book(w), one = await book(w, { departure: '2026-11-06' });
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 1 });
    expect((await resv(w, b)).status).toBe('NO_SHOW');
    const m = sent.filter((x) => x.to === gm.email); expect(m).toHaveLength(1);
    expect(m[0]!.subject).toBe(`${w.name}: 5 November is closed, 2 guests did not arrive`);
    expect(m[0]!.text).toContain(`- ${b.guest}, ${b.conf}, Standard: no-show fee PKR 12000.00`); expect(m[0]!.text).toContain('The guest came after all'); expect(m[0]!.text).toContain('that one night only');
    expect(sent.filter((x) => x.to === desk.email)).toEqual([]);

    // the guest was asleep in the lobby: the desk brings the booking back, the fee goes, and they are checked in today
    at('2026-11-06', '09:00'); await openDrawer(w, desk.h);                                             // the new day has begun: the day can no longer be reopened
    await ok(call('POST', u(w, `reservations/${b.id}/reinstate`), desk.h, { reason: 'The guest came after all', lineIds: [b.line] }));
    const r = await resv(w, b); expect(r.status).toBe('CONFIRMED'); expect(r.penalty.amount.amount).toBe('0.00');
    const f = await ok(call('GET', u(w, `reservations/${b.id}/folio`), O)); expect(f.folio.balance.amount).toBe('0.00');
    await ok(checkIn(w, b, '103')); expect((await resv(w, b)).status).toBe('CHECKED_IN');
    expect((await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).projection).toMatchObject({ unpostedNights: 2, unpostedRemainingStay: { amount: '24000.00' } });      // every booked night is charged, the one they slept in the lobby too
    await code(checkIn(w, one, '104'), 409, 'INVALID_STATE_TRANSITION');
  });

  it('who arrived only today pay from today, when the desk moves the arrival before the check-in', async () => {
    const w = await switchedOn(); const desk = await staff(w, 'front_desk_agent'); const b = await book(w);
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 1 });
    await ok(call('POST', u(w, `reservations/${b.id}/reinstate`), desk.h, { reason: 'The guest came after all', lineIds: [b.line] }));
    await ok(call('PATCH', u(w, `reservations/${b.id}/rooms/${b.line}`), desk.h, { arrival: '2026-11-06', reason: 'Arrived today', version: (await resv(w, b)).lines[0].version }));
    await ok(checkIn(w, b, '103'));
    expect((await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).projection).toMatchObject({ unpostedNights: 1, unpostedRemainingStay: { amount: '12000.00' } });
  });

  it('or wait for a person, where the branch chose that', async () => {
    const w = await switchedOn({ missingGuests: 'WAIT' }); const gm = await staff(w, 'general_manager'); const b = await book(w);
    at('2026-11-06', '05:00'); expect(await round()).toMatchObject({ closed: 0, waiting: 1 });
    expect((await resv(w, b)).status).toBe('CONFIRMED');
    expect(await attempt(w)).toMatchObject({ reasons: [{ kind: 'ARRIVAL_PENDING', count: 1 }] });
    const m = sent.find((x) => x.to === gm.email)!; expect(m.text).toContain(`${b.guest}, ${b.conf}`); expect(m.text).toContain('close the day yourself');
    await ok(checkIn(w, b, '101')); at('2026-11-06', '05:05'); expect(await round()).toMatchObject({ closed: 1 });
  });

  it('one room of several comes back: the no-show fee goes when nobody is a no-show any more, a cancellation fee stays', async () => {
    const w = await switchedOn(); const b = await book(w, { rooms: 3 });
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O, { reason: 'One room fewer', code: 'PLANS_CHANGED', initiator: 'GUEST', lineIds: [b.lines[2]] }));
    const fee = async () => (await resv(w, b)).penalty.amount.amount; expect(await fee()).toBe('12000.00');
    at('2026-11-06', '05:00'); await round(); expect(await fee()).toBe('36000.00');
    const back = (l: string) => ok(call('POST', u(w, `reservations/${b.id}/reinstate`), O, { reason: 'They came after all', lineIds: [l] }));
    await back(b.lines[0]!); expect(await fee()).toBe('36000.00');                                       // one room is still a no-show: a manager can waive, or the last one brings the fee off
    const r = await back(b.lines[1]!); expect(r.penalty.amount.amount).toBe('12000.00');
    expect(r.lines.map((l: any) => l.status).sort()).toEqual(['CANCELLED', 'CONFIRMED', 'CONFIRMED']);
    const f = await ok(call('GET', u(w, `reservations/${b.id}/folio`), O)); expect(f.folio.balance.amount).toBe('12000.00');
  });

  it('a cancellation fee that was waived stays waived, in full, once the no-shows come back', async () => {
    const w = await switchedOn(); const b = await book(w, { rooms: 3 });
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), OM, { reason: 'One room fewer', code: 'PLANS_CHANGED', initiator: 'GUEST', lineIds: [b.lines[2]], waiveFee: true }));
    at('2026-11-06', '05:00'); await round();
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '36000.00' }, waived: false, waivedAmount: { amount: '12000.00' } });
    for (const l of [b.lines[0]!, b.lines[1]!]) await ok(call('POST', u(w, `reservations/${b.id}/reinstate`), O, { reason: 'They came after all', lineIds: [l] }));
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '12000.00' }, waived: true, waivedAmount: { amount: '12000.00' } });
    const f = await ok(call('GET', u(w, `reservations/${b.id}/folio`), O)); expect(f.folio.balance.amount).toBe('0.00');
  });

  it('no-show fees already waived come off with the no-shows, and what is left is the cancellation fee, waived; none counts twice (D-105)', async () => {
    const w = await switchedOn(); const b = await book(w, { rooms: 3 });
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O, { reason: 'One room fewer', code: 'PLANS_CHANGED', initiator: 'GUEST', lineIds: [b.lines[2]] }));
    at('2026-11-06', '05:00'); await round();
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '36000.00' }, reason: 'NO_SHOW' });
    await ok(call('POST', u(w, `reservations/${b.id}/waive-fee`), OM, { reason: 'A regular guest, flights cancelled' }));
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '36000.00' }, waived: true, waivedAmount: { amount: '36000.00' } });
    const back = (l: string) => ok(call('POST', u(w, `reservations/${b.id}/reinstate`), O, { reason: 'They came after all', lineIds: [l] }));
    await back(b.lines[0]!); expect((await resv(w, b)).penalty.amount.amount).toBe('36000.00');            // one room is still a no-show
    await back(b.lines[1]!);
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '12000.00' }, reason: 'LATE_CANCELLATION', waived: true, waivedAmount: { amount: '12000.00' } });
    expect((await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio.balance.amount).toBe('0.00');
    const off = await adminDb.selectFrom('reservation_history').select(['reservation_room_id', 'details']).where('reservation_id', '=', b.id).where('action', '=', 'NO_SHOW_FEE_OFF').execute();
    expect(off.map((h) => h.reservation_room_id).sort()).toEqual([b.lines[0], b.lines[1]].sort());
    expect(off.map((h) => h.details)).toEqual([{ fee: '1200000', waived: true }, { fee: '1200000', waived: true }]);

    // one of them does not turn up after all: its fee is charged again, the earlier one is not counted again, and it goes when they come
    await ok(call('POST', u(w, `reservations/${b.id}/no-show`), O, { reason: 'Left without staying', lineIds: [b.lines[0]] }));
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '24000.00' }, reason: 'NO_SHOW', waived: false, waivedAmount: { amount: '12000.00' } });
    await back(b.lines[0]!);
    expect((await resv(w, b)).penalty).toMatchObject({ amount: { amount: '12000.00' }, reason: 'LATE_CANCELLATION', waived: true, waivedAmount: { amount: '12000.00' } });
    expect((await ok(call('GET', u(w, `reservations/${b.id}/folio`), O))).folio.balance.amount).toBe('0.00');
  });
});

describe('the reminders where it runs by itself', () => {
  it('nobody is asked to run it; the cashier with an open drawer is, to close it; and once it waits, everyone sees why', async () => {
    const w = await switchedOn(); const gm = await staff(w, 'general_manager'), desk = await staff(w, 'front_desk_agent'), other = await staff(w, 'front_desk_agent');
    const closing = async (h = desk.h) => (await ok(call('GET', u(w, 'today'), h))).closing;
    await openDrawer(w, desk.h);
    at('2026-11-05', '18:00'); expect((await closing()).automatic).toBeNull(); expect(await inbox(w, desk.h)).toEqual([]);
    for (const [d, t] of [['2026-11-05', '23:10'], ['2026-11-06', '02:00']] as const) {
      at(d, t); expect((await closing()).automatic).toEqual({ time: '05:00', until: '08:00', trying: false, waitingFor: [] });
      expect(await inbox(w, gm.h)).toEqual([]); expect(await inbox(w, other.h)).toEqual([]);
      expect(await inbox(w, desk.h)).toEqual([['DRAWER_BEFORE_AUDIT', 'ACTION', '05:00']]);
    }
    at('2026-11-06', '05:00'); await round();
    expect((await closing()).automatic).toMatchObject({ trying: true, waitingFor: ['OPEN_CASHIER_SESSION'] });
    expect(await inbox(w, gm.h)).toEqual([['AUDIT_WAITING', 'BLOCKER', '2026-11-05']]);
    expect(await inbox(w, desk.h)).toEqual([['DRAWER_BEFORE_AUDIT', 'BLOCKER', '08:00']]);
    at('2026-11-06', '08:10');                                                                          // its time is over: the reminders are as on any other branch
    expect((await closing()).automatic).toBeNull(); expect(await inbox(w, gm.h)).toEqual([['AUDIT_MISSED', 'BLOCKER', '2026-11-05']]); expect(await inbox(w, desk.h)).toEqual([]);
  });
});
