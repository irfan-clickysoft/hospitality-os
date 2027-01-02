import { expect } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

/** Shared set-up for the Phase 1 tests (docs/opera-gap-analysis/01-phase-1-plan.md): a live hotel with six Standard rooms and a BAR plan, and short helpers. */
export function p1Kit(prefix: string) {
  const k = {
    app: undefined as unknown as NestFastifyApplication,
    T: undefined as unknown as Awaited<ReturnType<typeof provision>>,
    O: {} as Record<string, string>, OM: {} as Record<string, string>, n: 0,
  };
  const OPEN = '2026-11-01';
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
    k.app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
  const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
  const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
  const key = () => ({ 'idempotency-key': `${prefix}-${++k.n}-${Date.now()}` });
  const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
  const setup = async () => { k.app = await createTestApp(); k.T = await provision(k.app, prefix); k.O = as(k.T.tenantId, k.T.ownerUserId); k.OM = as(k.T.tenantId, k.T.ownerUserId, { mfa: true }); };
  const teardown = async () => { await k.app.close(); testClock.reset(); };
  async function hotel(o: { rooms?: number; rate?: string } = {}) {
    const n = ++k.n;
    const pid = (await call('POST', '/v1/properties', k.O, { legalEntityId: k.T.legalEntityId, code: `${prefix.slice(0, 2).toUpperCase()}${n}`, name: `${prefix} ${n}` })).json().id as string;
    const rt = (await call('POST', `/v1/properties/${pid}/room-types`, k.O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
    await call('POST', `/v1/properties/${pid}/rooms/bulk`, k.O, { roomTypeId: rt, from: 101, to: 100 + (o.rooms ?? 6) });
    await call('POST', `/v1/properties/${pid}/go-live`, k.O, { openingBusinessDate: OPEN });
    const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, k.O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT' })).json().id as string;
    await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, k.O, { items: [{ roomTypeId: rt, amount: o.rate ?? '12000', extraAdult: '3000', extraChild: '1500' }] });
    const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, k.O)).json().items as Array<{ id: string; number: string }>;
    return { pid, rt, bar, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
  }
  type W = Awaited<ReturnType<typeof hotel>>;
  const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
  const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
  const staff = async (w: W, role: string, scope: 'PROPERTY' | 'TENANT' = 'PROPERTY') => { const id = await addUser(k.T.tenantId, `${role}${++k.n}@${prefix}.test`); await assignRole(k.T.tenantId, id, role, scope, scope === 'PROPERTY' ? w.pid : null as never); return as(k.T.tenantId, id); };
  const quote = async (w: W, o: { arrival?: string; departure?: string; channel?: string; adults?: number } = {}) =>
    (await ok(call('POST', u(w, 'quotes'), k.O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: o.adults ?? 2, channel: o.channel ?? 'PHONE' }))).options[0].quoteToken as string;
  const guest = async (o: { fullName?: string; phone?: string; email?: string; allowDuplicate?: boolean } = {}) => (await ok(call('POST', '/v1/guests', k.O, { fullName: o.fullName ?? `Guest ${++k.n}`, phone: o.phone ?? `0300${String(5200000 + ++k.n).slice(-7)}`, nationality: 'PK', ...(o.email ? { email: o.email } : {}), ...(o.allowDuplicate ? { allowDuplicate: true } : {}) }), 201)).id as string;
  async function book(w: W, o: { source?: string; arrival?: string; departure?: string; rooms?: number; guestId?: string; h?: Record<string, string>; extra?: Record<string, unknown> } = {}, status = 201) {
    const lines = []; for (let i = 0; i < (o.rooms ?? 1); i++) lines.push({ quoteToken: await quote(w, o) });
    const body: Record<string, unknown> = { guestId: o.guestId ?? await guest(), source: o.source ?? 'PHONE', lines, ...(o.extra ?? {}) };
    return call('POST', u(w, 'reservations'), o.h ?? k.O, body, key()).then((r) => { expect(r.statusCode, r.body).toBe(status); return r.json(); });
  }
  const detail = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}`), k.O));
  /** Check a booking's first room in (assigning the given room) on the business date. */
  const checkIn = (w: W, r: { id: string; lines: Array<{ id: string }> }, roomId: string, line = 0, h: Record<string, string> = k.O) =>
    ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[line]!.id}/check-in`), h, { roomId, occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: `35202${String(1000000 + ++k.n)}1`, nationality: 'PK' }] }));
  return { k, OPEN, call, ok, code, key, at, setup, teardown, hotel, u, setBd, staff, quote, guest, book, detail, checkIn, adminDb };
}
