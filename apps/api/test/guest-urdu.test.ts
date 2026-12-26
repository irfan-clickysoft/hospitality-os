import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { linesOf } from '../src/guest-portal/hotel-texts.js';
import { readyUrdu } from '../src/guest-portal/phrases.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `gu-${++n}-${Date.now()}` });

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gurdu'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GU${++n}`, name: `Guest urdu ${n}` })).json().id as string;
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
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@gurdu.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const RULES = [{ sign: null, no: true, title: 'No smoking', text: 'Smoking costs PKR 5,000 for cleaning.' }];
const INFO = { wifi: [{ label: 'Rooms and lounge', network: 'Sunset-Guest', password: 'sunset2026' }], whatsapp: null, mealTimes: 'Breakfast: 7:30 AM to 10:30 AM\nTea is always on us', parking: null, rules: RULES, goodToKnow: null };
interface Line { code: string; part: string; text: string; urdu: string | null; ready: string | null }
const list = async (w: W, h = O): Promise<Line[]> => (await ok(call('GET', u(w, 'guest-urdu'), h))).items;
const save = (w: W, items: Array<{ text: string; urdu: string | null }>, h = O) => call('PUT', u(w, 'guest-urdu'), h, { items });
const words = async (w: W, b: { id: string }) => { const token = (await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O))).token as string; return (await ok(call('GET', `/v1/guest/booking/${token}/urdu`, {}))).words as Record<string, string>; };

describe('the guest page in Urdu', () => {
  it('lists what the branch wrote in English, line by line and each once, with ready-made Urdu for common hotel words', async () => {
    const w = await sunset(); await adminDb.updateTable('property').set({ terms_text: '1. BOOKING AND PAYMENT\n- Half is paid in advance.\n- Half is paid in advance.\n\nیہ پہلے سے اردو میں ہے' }).where('id', '=', w.pid).execute();
    await ok(call('PUT', u(w, 'guest-info'), O, INFO));
    const all = await list(w); const of = (text: string) => all.find((x) => x.text === text);
    expect(of('Half is paid in advance.')).toMatchObject({ part: 'terms', urdu: null, ready: null }); expect(all.filter((x) => x.text === 'Half is paid in advance.')).toHaveLength(1);
    expect(of('BOOKING AND PAYMENT')).toMatchObject({ part: 'terms', ready: 'بکنگ اور ادائیگی' }); expect(of('No smoking')).toMatchObject({ part: 'rules', ready: 'سگریٹ نوشی منع ہے' });
    expect(of('Breakfast: 7:30 AM to 10:30 AM')).toMatchObject({ part: 'stay', ready: 'ناشتہ: صبح 7:30 سے 10:30 بجے تک' }); expect(of('Rooms and lounge')).toMatchObject({ part: 'stay', ready: null });
    expect(all.some((x) => /[\u0600-\u06ff]/.test(x.text) || x.text.includes('sunset2026') || x.text === 'Sunset-Guest')).toBe(false);          // what is in Urdu already is not asked for, and Wi-Fi details are never texts
    expect(new Set(all.map((x) => x.code)).size).toBe(all.length);
  });

  it("gives the guest the hotel's own Urdu before the ready-made, for every branch that uses the line; a changed English line is in English again", async () => {
    const a = await sunset(), b = await sunset(); for (const w of [a, b]) await ok(call('PUT', u(w, 'guest-info'), O, INFO));
    const mine = await book(a), other = await book(b);
    expect((await words(a, mine))['No smoking']).toBe('سگریٹ نوشی منع ہے'); expect(await words(a, mine)).not.toHaveProperty('Tea is always on us');
    const r = await ok(save(a, [{ text: 'Tea is always on us', urdu: ' چائے ہمیشہ ہماری طرف سے ' }, { text: 'No smoking', urdu: 'یہاں سگریٹ نہ پئیں' }, { text: 'Not on this page', urdu: 'کچھ' }]));
    expect(r).toMatchObject({ changed: 2, gone: 1 });
    for (const [w, bk] of [[a, mine], [b, other]] as const) expect(await words(w, bk)).toMatchObject({ 'Tea is always on us': 'چائے ہمیشہ ہماری طرف سے', 'No smoking': 'یہاں سگریٹ نہ پئیں' });
    await ok(save(a, [{ text: 'No smoking', urdu: '' }])); expect((await words(a, mine))['No smoking']).toBe('سگریٹ نوشی منع ہے');                            // cleared: the ready-made one is back
    await ok(call('PUT', u(a, 'guest-info'), O, { ...INFO, mealTimes: 'Tea is on us until 6 PM' })); const now = await words(a, mine);
    expect(now).not.toHaveProperty('Tea is always on us'); expect(now).not.toHaveProperty('Tea is on us until 6 PM');
    const log = await adminDb.selectFrom('audit_log').select(['action', 'resource_id']).where('action', '=', 'property.guest_urdu').where('resource_id', '=', a.pid).execute(); expect(log).toHaveLength(2);
  });

  it('is written by those who write the guest information, and never seen by another business', async () => {
    const w = await sunset(); await ok(call('PUT', u(w, 'guest-info'), O, INFO));
    const admin = await staff(w, 'property_admin'), desk = await staff(w, 'front_desk_agent');
    await ok(save(w, [{ text: 'Tea is always on us', urdu: 'چائے ہماری طرف سے' }], admin.h));
    await code(save(w, [{ text: 'Tea is always on us', urdu: 'کچھ اور' }], desk.h), 403, 'PERMISSION_DENIED'); await code(call('GET', u(w, 'guest-urdu'), desk.h), 403, 'PERMISSION_DENIED');
    await code(save(w, []), 400, 'VALIDATION_FAILED'); await code(call('GET', `/v1/guest/booking/${'x'.repeat(43)}/urdu`, {}), 404, 'NOT_FOUND');
    const X = await provision(app, 'gurdux'); const XO = as(X.tenantId, X.ownerUserId); expect((await call('GET', u(w, 'guest-urdu'), XO)).statusCode).not.toBe(200);
    expect((await adminDb.selectFrom('guest_text_urdu').select('tenant_id').where('english', '=', 'Tea is always on us').execute()).every((x) => x.tenant_id === T.tenantId)).toBe(true);
  });
});

describe('the ready-made Urdu', () => {
  it.each([
    ['1 King Size Bed or 2 Single Beds', '1 کنگ سائز بیڈ یا 2 سنگل بیڈ'], ['Executive Double Room', 'ایگزیکٹو ڈبل روم'], ['Floor 1', 'پہلی منزل'], ['2nd Floor', 'دوسری منزل'], ['Open 24 hours', '24 گھنٹے'],
    ['5:00 PM to 11:00 PM', 'شام 5 بجے سے رات 11 بجے تک'], ['Lunch: 1 pm - 3:30 pm', 'دوپہر کا کھانا: دوپہر 1 سے 3:30 بجے تک'], ['Check-out: 12:00 noon', 'چیک آؤٹ: دوپہر 12 بجے'], ['No pets.', 'پالتو جانوروں کی اجازت نہیں۔'],
    ['Islamabad sales tax on services 15%', 'اسلام آباد: خدمات پر سیلز ٹیکس 15%'], ['Best Available Rate (local)', 'بہترین دستیاب ریٹ (مقامی)'],
  ])('%s', (en, ur) => { expect(readyUrdu(en)).toBe(ur); });
  it.each(['A lovely room', 'Breakfast: ask at the desk', 'Breakfast: 7 AM to 10 AM (except Friday)', 'Mars sales tax 5%', '25:00 PM to 1 PM', 'constructor', '', '12'])('says nothing rather than half of it: %s', (en) => { expect(readyUrdu(en)).toBeNull(); });
  it('cuts a text the way the guest page does: without numbers and dashes, single spaces, no Urdu lines', () => {
    expect(linesOf(' 1.  BOOKING\n- First  point\n2.1) Second\na) Third\n\nA quiet room\n10% extra\nاردو\n12')).toEqual(['BOOKING', 'First point', 'Second', 'Third', 'A quiet room', '10% extra']);
  });
});
