import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { MailService } from '../src/mail/mail.service.js';
import { OwnerDigestService } from '../src/insights/owner-digest.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const key = () => ({ 'idempotency-key': `db-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
const sent: Array<{ to: string; subject: string; text: string; html?: string }> = [];

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'digest'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  process.env.MAIL_FROM = 'summary@hotel.test'; process.env.PUBLIC_BASE_URL = 'https://app.hotel.test';
  app.get(MailService).transport = { send: async (m) => { sent.push(m); return { id: `brief-${sent.length}` }; } };
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', T.ownerUserId).execute();
});
afterAll(async () => { await app.close(); testClock.reset(); delete process.env.MAIL_FROM; });
beforeEach(() => { testClock.reset(); sent.length = 0; });

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `DB${++n}`, name: `Summary ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, name: `Summary ${n}`, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;

describe('one daily email for the owners, covering every branch', () => {
  it('is sent once, when the last branch closes its night, with every branch, who closed and when, what is undone, tomorrow, the week ahead and the charts', async () => {
    const a = await hotel(), b = await hotel(); for (const w of [a, b]) await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', w.pid).execute();
    const partner = await addUser(T.tenantId, `partner${++n}@digest.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', partner).execute(); await assignRole(T.tenantId, partner, 'group_owner', 'TENANT', null);
    const fd = await addUser(T.tenantId, `desk${++n}@digest.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', fd).execute(); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', a.pid);
    at('2026-11-05', '10:00');
    const book = async (w: W, arrival: string, departure: string) => { const q = (await call('POST', u(w, 'quotes'), O, { arrival, departure, adults: 2, channel: 'PHONE' })).json(); const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(5100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
      return ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201); };
    const r = await book(a, '2026-11-05', '2026-11-07'); await book(a, '2026-11-08', '2026-11-10'); await book(b, '2026-11-06', '2026-11-07');            // one in house tonight, bookings ahead at both
    await ok(call('POST', u(a, `reservations/${r.id}/rooms/${r.lines[0].id}/check-in`), O, { roomId: a.room['101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    at('2026-11-05', '23:30'); await ok(call('POST', u(a, 'night-audit/runs'), O, {}));
    expect(sent.filter((m) => m.subject.includes('daily summary'))).toHaveLength(0);                   // the other branch has not closed yet: nothing is sent
    at('2026-11-05', '23:50'); await ok(call('POST', u(b, 'night-audit/runs'), O, {}));
    const mails = sent.filter((m) => m.subject.includes('daily summary'));
    expect(mails).toHaveLength(2);                                                                      // one email each for the two owners, not one per branch, and not the front desk
    expect(mails.map((m) => m.to)).not.toContain((await adminDb.selectFrom('staff_user').select('email').where('id', '=', fd).executeTakeFirstOrThrow()).email);
    const m = mails[0]!; const html = m.html ?? '';
    expect(m.subject).toContain('2026-11-05'); expect(m.subject).not.toContain('night not closed');
    for (const x of [a.name, b.name, 'Night closed', 'closed at', 'Not done yet', 'owed by guests still staying', 'Automatic posting to the finance books is OFF', 'Tomorrow', 'The week ahead', 'Booked room revenue: the next 7 days', 'Room revenue: the last 7 days', 'Thursday, 5 November 2026']) expect(html + m.text, x).toContain(x);
    expect(html).toContain('<table'); expect(m.text).toContain('THE WEEK AHEAD'); expect(m.text).toContain('ROOM REVENUE, LAST 7 DAYS');
    // once only: a re-run of the same day sends nothing more, but a manager can send it again by hand
    const again = await ok(call('GET', '/v1/daily-summary?date=2026-11-05', O)); expect(again.recipients).toHaveLength(2); expect(again.html).toContain(a.name);
    await ok(call('POST', '/v1/daily-summary/send?date=2026-11-05', O), 200);
    expect(sent.filter((x) => x.subject.includes('daily summary'))).toHaveLength(4);
    expect((await call('GET', '/v1/daily-summary', as(T.tenantId, fd))).statusCode).toBe(403);
  });

  it('tells the owners in the morning which branch has not closed its night, and what else is undone; once; not before 8 am', async () => {
    const a = await hotel(), b = await hotel(); for (const w of [a, b]) await adminDb.updateTable('property').set({ business_date: '2026-11-12' }).where('id', '=', w.pid).execute();
    at('2026-11-12', '10:00'); await ok(call('POST', '/v1/finance/pms/disable', OM)).catch(() => undefined);
    at('2026-11-12', '23:30'); await ok(call('POST', u(a, 'night-audit/runs'), O, {}));                 // only one branch closes
    sent.length = 0; const svc = app.get(OwnerDigestService); const run = (iso: number) => runWithTenant({ tenantId: T.tenantId, actorId: T.ownerUserId, requestId: 'test' }, () => svc.sendDue(iso, T.ownerUserId));
    expect(await run(zonedToUtcMs('2026-11-13', '07:30', 'Asia/Karachi'))).toBeNull();                 // too early
    expect(sent).toHaveLength(0);
    expect(await run(zonedToUtcMs('2026-11-13', '08:30', 'Asia/Karachi'))).toMatchObject({ status: 'SENT' });
    const mails = sent.filter((x) => x.subject.includes('daily summary')); expect(mails.length).toBeGreaterThan(0);
    const m = mails[0]!;
    expect(m.subject).toContain('night not closed at'); expect(m.subject).toContain(b.name.replace(/^Sunset BnB\s*/i, ''));
    expect(m.html).toContain('Night NOT closed yet'); expect(m.text).toContain('NOT CLOSED YET'); expect(m.text).toContain('Not done yet'.toUpperCase());
    expect(await run(zonedToUtcMs('2026-11-13', '09:30', 'Asia/Karachi'))).toMatchObject({ status: 'ALREADY' });
    const rows = await adminDb.selectFrom('owner_digest').select(['for_date', 'complete']).where('tenant_id', '=', T.tenantId).execute(); expect(rows.some((r) => r.complete === false)).toBe(true);
  });

  it('names the branch whose room counts do not agree with its bookings', async () => {
    const good = await hotel(), bad = await hotel();
    const set = (reserved: number) => adminDb.updateTable('inventory_day').set({ reserved }).where('property_id', '=', bad.pid).where('business_date', 'in', ['2026-11-05', '2026-11-06']).execute();
    const about = async (w: W) => (await runWithTenant({ tenantId: T.tenantId }, () => app.get(OwnerDigestService).gather(OPEN))).branches.find((b) => b.id === w.pid)!.open.filter((x) => x.includes('room count'));
    expect(await about(bad)).toEqual([]); await set(1);
    try { expect(await about(bad)).toEqual([expect.stringMatching(/^2 night\(s\) where the room count does not agree with the bookings/)]); expect(await about(good)).toEqual([]); } finally { await set(0); }
  });

  it('stays quiet when email is off, and can be switched off', async () => {
    const a = await hotel(); await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', a.pid).execute(); at('2026-11-05', '23:30'); sent.length = 0;
    process.env.DAILY_SUMMARY_EMAIL = '0'; try { await ok(call('POST', u(a, 'night-audit/runs'), O, {})); } finally { delete process.env.DAILY_SUMMARY_EMAIL; }
    expect(sent.filter((m) => m.subject.includes('daily summary'))).toHaveLength(0);
  });
});
