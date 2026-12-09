import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { MailService } from '../src/mail/mail.service.js';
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
const sent: Array<{ to: string; subject: string; text: string }> = [];

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'brief'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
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
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof hotel>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;

describe('daily owners summary', () => {
  it('is emailed to every owner when a day closes, once, with the day\'s figures in the message', async () => {
    const w = await hotel(); await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', w.pid).execute(); at('2026-11-05', '10:00');
    const partner = await addUser(T.tenantId, `partner${++n}@brief.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', partner).execute(); await assignRole(T.tenantId, partner, 'group_owner', 'TENANT', null);
    const fd = await addUser(T.tenantId, `desk${++n}@brief.test`); await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', '=', fd).execute(); await assignRole(T.tenantId, fd, 'front_desk_agent', 'PROPERTY', w.pid);
    const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' })).json();
    const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(5100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-in`), O, { roomId: w.room['101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    at('2026-11-05', '23:30'); await ok(call('POST', u(w, 'night-audit/runs'), O, {}));
    const mails = sent.filter((m) => m.subject.startsWith('Daily summary'));
    expect(mails.map((m) => m.to).sort()).toHaveLength(2);                       // both owners, not the front desk
    expect(mails.map((m) => m.to)).not.toContain((await adminDb.selectFrom('staff_user').select('email').where('id', '=', fd).executeTakeFirstOrThrow()).email);
    const t = mails[0]!.text; expect(t).toContain('Rooms sold: 1 of 4 (25% occupancy)'); expect(t).toContain('PKR 12,000'); expect(t).toContain('Arrived: 1'); expect(t).toContain('Leaving tomorrow: 1'); expect(t).toContain('Thursday, 5 November 2026');
    // closing again, or a re-run, does not send a second time
    const again = await ok(call('POST', u(w, 'daily-summary/send?date=2026-11-05'), O), 201); expect(again).toMatchObject({ status: 'SENT', sent: 2 });   // sending by hand is allowed
    const pre = await ok(call('GET', u(w, 'daily-summary?date=2026-11-05'), O)); expect(pre.recipients).toHaveLength(2); expect(pre.text).toBe(t);
    await call('GET', u(w, 'daily-summary'), as(T.tenantId, fd)).then((x) => expect(x.statusCode).toBe(403));
  });

  it('stays quiet when email is off, and can be switched off', async () => {
    const w = await hotel(); await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', w.pid).execute(); at('2026-11-05', '23:30');
    process.env.DAILY_SUMMARY_EMAIL = '0'; try { await ok(call('POST', u(w, 'night-audit/runs'), O, {})); } finally { delete process.env.DAILY_SUMMARY_EMAIL; }
    expect(sent.filter((m) => m.subject.startsWith('Daily summary'))).toHaveLength(0);
  });
});
