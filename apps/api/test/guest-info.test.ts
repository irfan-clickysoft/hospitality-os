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
const key = () => ({ 'idempotency-key': `gi-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'ginfo'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GI${++n}`, name: `Guest info ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@ginfo.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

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
const INFO = { wifi: [{ label: 'Rooms', network: 'Sunset-Guest', password: 'sunset2026' }, { label: 'Rooftop', network: 'Sunset-Roof', password: '' }], whatsapp: '0300 1112223',
  mealTimes: 'Breakfast 7:30–10:30 in the dining hall', parking: 'Free parking in front of the gate', houseRules: 'No smoking in rooms.\nVisitors until 10 pm.', goodToKnow: null };
const page = async (w: W, b: { id: string }) => {
  const token = (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token as string;
  return ok(call('GET', `/v1/guest/booking/${token}`, {}));
};
const compose = async (w: W, b: { id: string }, event: string) => (await ok(call('POST', u(w, 'messages/compose'), O, { reservationId: b.id, event, channel: 'WHATSAPP', origin: 'https://pms.example' }))).text as string;

describe('what a branch tells its guests', () => {
  it('is kept per branch by the people who run it; the front desk can read it; Wi-Fi passwords never reach the audit trail', async () => {
    const w = await sunset();
    const admin = await staff(w, 'property_admin'), desk = await staff(w, 'front_desk_agent'), hk = await staff(w, 'housekeeper');
    const empty = await ok(call('GET', u(w, 'guest-info'), O));
    expect(empty).toMatchObject({ wifi: [], whatsapp: null, mealTimes: null, alsoShown: { checkInTime: '14:00', checkOutTime: '12:00' } });
    const saved = await ok(call('PUT', u(w, 'guest-info'), admin.h, INFO));                          // a property admin keeps it up to date
    expect(saved).toMatchObject({ wifi: [{ label: 'Rooms', network: 'Sunset-Guest', password: 'sunset2026' }, { label: 'Rooftop', network: 'Sunset-Roof', password: '' }], whatsapp: '0300 1112223', goodToKnow: null });
    expect((await ok(call('GET', u(w, 'guest-info'), desk.h))).wifi[0].password).toBe('sunset2026');   // the front desk is asked for it all day
    await code(call('PUT', u(w, 'guest-info'), desk.h, INFO), 403, 'PERMISSION_DENIED');
    await code(call('GET', u(w, 'guest-info'), hk.h), 403, 'PERMISSION_DENIED');
    await code(call('PUT', u(w, 'guest-info'), O, { ...INFO, wifi: [{ label: '', network: '', password: 'x' }] }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', u(w, 'guest-info'), O, { ...INFO, wifi: Array.from({ length: 6 }, (_, k) => ({ network: `N${k}` })) }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', u(w, 'guest-info'), O, { ...INFO, whatsapp: 'call reception' }), 400, 'VALIDATION_FAILED');
    const log = await adminDb.selectFrom('audit_log').select(['before', 'after', 'note']).where('tenant_id', '=', T.tenantId).where('action', '=', 'property.guest_info').where('resource_id', '=', w.pid).execute();
    expect(log).toHaveLength(1); expect(log[0]!.note).toBe('Wi-Fi changed');
    expect(JSON.stringify(log)).not.toContain('sunset2026');
    expect(JSON.stringify(log[0]!.after)).toContain('Sunset-Guest');
    // another branch has its own
    const w2 = await sunset();
    expect((await ok(call('GET', u(w2, 'guest-info'), O))).wifi).toEqual([]);
  });

  it('house rules as a list: fifteen long ones, their signs, the rules typed before, and a tab opened before the list', async () => {
    const w = await sunset(); at('2026-11-05', '10:00'); const b = await book(w);
    // what was typed in the one box before stays, and is what guests see until the list is saved
    await adminDb.updateTable('property').set({ guest_info: JSON.stringify({ ...INFO, wifi: [] }) } as never).where('id', '=', w.pid).execute();
    expect(await ok(call('GET', u(w, 'guest-info'), O))).toMatchObject({ rules: [], houseRules: INFO.houseRules, terms: null });
    expect((await page(w, b)).rules).toEqual({ list: [], text: INFO.houseRules, file: null });
    const long = 'Guests are asked to follow this at all times. '.repeat(20).trim(); expect(long.length).toBeGreaterThan(900);
    const rules = Array.from({ length: 15 }, (_, k) => ({ sign: k === 0 ? 'smoke' : null, no: k === 0 ? true : null, title: `Rule ${k + 1}`, text: long }));
    const { houseRules: _old, ...rest } = INFO; const saved = await ok(call('PUT', u(w, 'guest-info'), O, { ...rest, rules }));
    expect(saved.rules).toEqual(rules); expect(saved.houseRules.split('\n')).toHaveLength(15); expect(saved.houseRules).toContain(`Rule 15: ${long}`);
    const shown = await page(w, b); expect(shown.rules.list).toEqual(rules); expect(shown.rules.file).toBeNull();
    // a screen left open from before sends one text: the same text leaves the list alone, another takes its place
    const stale = await ok(call('PUT', u(w, 'guest-info'), O, { ...rest, houseRules: saved.houseRules, parking: 'In the basement' })); expect(stale.rules).toEqual(rules); expect(stale.parking).toBe('In the basement');
    expect(await ok(call('PUT', u(w, 'guest-info'), O, { ...rest, houseRules: 'Only this' }))).toMatchObject({ rules: [], houseRules: 'Only this' });
    expect((await page(w, b)).rules).toEqual({ list: [], text: 'Only this', file: null });
    expect(await ok(call('PUT', u(w, 'guest-info'), O, { ...rest, rules: [] }))).toMatchObject({ rules: [], houseRules: null });
    for (const bad of [[{ title: '', text: '  ' }], [{ title: 'x'.repeat(121) }], [{ title: 'A', text: 'x'.repeat(1201) }], [{ title: 'A', sign: '<svg>' }], Array.from({ length: 61 }, () => ({ title: 'A' }))]) await code(call('PUT', u(w, 'guest-info'), O, { ...rest, rules: bad }), 400, 'VALIDATION_FAILED');
    // full terms fit, and the screen is told what the guest page still lacks
    const g = await ok(call('GET', u(w, 'guest-info'), O)); expect(g.page).toMatchObject({ photos: false, areas: false }); expect(g.page.roomTypesWithoutPhotos.length).toBeGreaterThan(0);
    const terms = '1. Payment\nThe balance is due at check-in.\n'.repeat(400).trim(); expect(terms.length).toBeGreaterThan(15000);
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { terms, version: g.version })); expect((await page(w, b)).property.terms).toBe(terms); expect((await ok(call('GET', u(w, 'guest-info'), O))).terms).toBe(terms);
  });

  it('the guest’s booking page shows it, with the Wi-Fi only while they are checked in; the check-in message carries the Wi-Fi', async () => {
    const w = await sunset();
    await adminDb.updateTable('property').set({ phone: '021 3456 7890' }).where('id', '=', w.pid).execute();
    await ok(call('PUT', u(w, 'guest-info'), O, INFO));
    at('2026-11-05', '10:00');
    const b = await book(w); await setBd(w, '2026-11-05');

    const before = await page(w, b);
    expect(before.stay).toMatchObject({ callNumber: '021 3456 7890', whatsapp: '0300 1112223', mealTimes: INFO.mealTimes, parking: INFO.parking, goodToKnow: null, wifi: null, wifiAtCheckIn: true });
    expect(before.rules).toEqual({ list: [], text: INFO.houseRules, file: null });                                              // beside the terms, with the document when the branch uploads one
    expect(JSON.stringify(before)).not.toContain('sunset2026');
    expect(await compose(w, b, 'CHECK_IN')).not.toContain('Wi-Fi');                                   // not in the house yet
    expect(await compose(w, b, 'RESERVATION_CONFIRMED')).not.toContain('sunset2026');

    await checkIn(w, b, '101');
    const during = await page(w, b);
    expect(during.stay).toMatchObject({ wifiAtCheckIn: false, wifi: [{ label: 'Rooms', network: 'Sunset-Guest', password: 'sunset2026' }, { label: 'Rooftop', network: 'Sunset-Roof', password: null }] });
    expect(await compose(w, b, 'CHECK_IN')).toContain('Wi-Fi: Rooms: Sunset-Guest (password: sunset2026); Rooftop: Sunset-Roof (no password)');

    await setBd(w, '2026-11-07'); await checkOut(w, b);
    const after = await page(w, b);
    expect(after.stay).toMatchObject({ wifi: null, wifiAtCheckIn: false });
    expect(JSON.stringify(after)).not.toContain('sunset2026');
  });

  it('a branch with nothing filled in shows nothing new, and a cancelled booking never shows the Wi-Fi', async () => {
    const w = await sunset();
    at('2026-11-05', '10:00');
    const b = await book(w);
    expect((await page(w, b)).stay).toMatchObject({ wifi: null, wifiAtCheckIn: false, whatsapp: null, mealTimes: null });
    await ok(call('PUT', u(w, 'guest-info'), O, INFO));
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O, { reason: 'Guest changed plans' }));
    expect((await page(w, b)).stay).toMatchObject({ wifi: null, wifiAtCheckIn: false });
  });
});
