import { expect } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { adminDb, as, type provision } from './harness.js';

export const OPEN = '2026-11-01';
let n = 0;

/** A small live hotel for a test: standard rooms 101…, deluxe rooms 201…, one public rate, and short calls for what the desk does. */
export async function hotel(app: NestFastifyApplication, T: Awaited<ReturnType<typeof provision>>, o: { std?: number; dlx?: number; depositNights?: number } = {}) {
  const O = as(T.tenantId, T.ownerUserId), OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, body?: unknown, h: Record<string, string> = O) => app.inject({ method, url, headers: h, payload: body as object | undefined });
  const ok = async (r: ReturnType<typeof call>, status?: number) => { const x = await r; expect(status ? x.statusCode === status : x.statusCode < 300, `${x.statusCode} ${x.body}`).toBe(true); return x.json(); };
  const refused = async (r: ReturnType<typeof call>, status: number, code: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(code); return x.json(); };
  const code = `HT${++n}-${Date.now() % 1000}`;      // the dash keeps hotel 2 with 121 apart from hotel 21 with 21
  const pid = (await ok(call('POST', '/v1/properties', { legalEntityId: T.legalEntityId, code, name: `Hotel ${code}` }))).id as string;
  const u = (tail: string) => `/v1/properties/${pid}/${tail}`;
  const rt: Record<string, string> = {};
  for (const [c, from, count] of [['STD', 101, o.std ?? 3], ['DLX', 201, o.dlx ?? 2]] as const) {
    rt[c] = (await ok(call('POST', u('room-types'), { code: c, name: c, maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 }))).id;
    await ok(call('POST', u('rooms/bulk'), { roomTypeId: rt[c], from, to: from + count - 1 }));
  }
  await ok(call('POST', u('go-live'), { openingBusinessDate: OPEN }));
  const plan = (await ok(call('POST', u('rate-plans'), { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...(o.depositNights ? { depositRule: { type: 'NIGHTS', value: o.depositNights, dueWithinHours: 24 } } : {}) }))).id as string;
  await ok(call('PUT', u(`rate-plans/${plan}/base-rates`), { items: ['STD', 'DLX'].map((c) => ({ roomTypeId: rt[c], amount: '10000', extraAdult: '3000', extraChild: '1500' })) }));
  const rooms = (await ok(call('GET', u('rooms')))).items as Array<{ id: string; number: string }>;
  const room = Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>;

  const quote = async (type = 'STD', arrival = '2026-11-05', departure = '2026-11-07') => ((await ok(call('POST', u('quotes'), { arrival, departure, adults: 2 }))).options as any[]).find((x) => x.roomType.code === type)?.quoteToken as string;
  const guest = async () => (await ok(call('POST', '/v1/guests', { fullName: `Guest ${++n}`, phone: `0300${String(1000000 + n).slice(-7)}`, nationality: 'PK' }))).id as string;
  /** The raw answer, for bookings that should be refused. */
  const tryBook = async (b: { type?: string; arrival?: string; departure?: string; holdMinutes?: number; body?: Record<string, unknown>; token?: string; guestId?: string } = {}) => {
    const token = b.token ?? await quote(b.type, b.arrival, b.departure); const guestId = b.guestId ?? await guest();
    return app.inject({ method: 'POST', url: u('reservations'), headers: { ...O, 'idempotency-key': `hotel-${++n}-${Date.now()}` }, payload: { guestId, source: 'PHONE', lines: [{ quoteToken: token }], ...(b.holdMinutes ? { hold: { minutes: b.holdMinutes } } : {}), ...b.body } });
  };
  const book = async (b: Parameters<typeof tryBook>[0] = {}) => { const r = await tryBook(b); expect(r.statusCode, r.body).toBe(201); const j = r.json(); return { id: j.id as string, line: j.lines[0].id as string, no: j.confirmationNo as string }; };
  return {
    pid, rt, room, O, OM, u, call, ok, refused, quote, guest, tryBook, book,
    status: async (id: string) => (await ok(call('GET', u(`reservations/${id}`)))).status as string,
    day: (type: string, d: string) => adminDb.selectFrom('inventory_day').selectAll().where('property_id', '=', pid).where('room_type_id', '=', rt[type]!).where('business_date', '=', d).executeTakeFirstOrThrow(),
    check: async () => (await ok(call('GET', u('inventory-check')))) as { issues: Array<{ kind: string }>; ledger: Array<{ date: string }> },
    businessDate: (d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', pid).execute(),
    checkIn: (b: { id: string; line: string }, no: string) => call('POST', u(`reservations/${b.id}/rooms/${b.line}/check-in`), { roomId: room[no], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }),
    openCash: async () => ok(call('POST', u('cashier/sessions'), { openingFloat: '0' })),
  };
}
export type Hotel = Awaited<ReturnType<typeof hotel>>;
