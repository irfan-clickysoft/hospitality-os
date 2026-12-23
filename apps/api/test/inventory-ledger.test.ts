import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { adminDb, addUser, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>;
beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'ledger'); });
afterAll(async () => { testClock.reset(); await app.close(); });
beforeEach(() => testClock.reset());

const moves = (h: Hotel, type: string, d: string) => adminDb.selectFrom('inventory_movement').selectAll().where('property_id', '=', h.pid).where('room_type_id', '=', h.rt[type]!).where('business_date', '=', d).orderBy('day_version').execute();
const count = async (h: Hotel) => Number((await adminDb.selectFrom('inventory_movement').select((e) => e.fn.countAll<string>().as('n')).where('property_id', '=', h.pid).executeTakeFirstOrThrow()).n);
const events = async (h: Hotel) => (await adminDb.selectFrom('outbox_event').select(['aggregate_id', 'event_version', 'payload']).where('property_id', '=', h.pid).where('event_type', '=', 'InventoryChanged').orderBy('seq').execute())
  .map((e) => ({ type: Object.keys(h.rt).find((k) => h.rt[k] === e.aggregate_id), v: e.event_version, ...(e.payload as { roomTypeId: string; from: string; to: string; reason: string }) }));
/** Adds every movement up from an empty hotel and compares with the counters: nothing is missing and nothing is counted twice. */
const addsUp = async (h: Hotel) => {
  const r = await sql<{ n: number }>`SELECT count(*)::int AS n FROM inventory_day i JOIN (SELECT room_type_id, business_date, sum(delta_reserved) AS r, sum(delta_held) AS h, sum(delta_blocked) AS b, sum(delta_ooo) AS o, sum(delta_oos) AS s, count(*) AS c
      FROM inventory_movement WHERE property_id = ${h.pid} GROUP BY 1, 2) m USING (room_type_id, business_date)
    WHERE i.property_id = ${h.pid} AND (i.reserved, i.held, i.blocked, i.out_of_order, i.out_of_service, i.version) IS DISTINCT FROM (m.r::int, m.h::int, m.b::int, m.o::int, m.s::int, (m.c + 1)::int)`.execute(adminDb);
  expect(r.rows[0]!.n, 'nights whose movements do not add up to the counters').toBe(0);
  expect(await h.check()).toEqual({ issues: [], ledger: [] });
};

describe('every change to the room counts is written down', () => {
  it('a booking leaves one movement per night (what, why, for which booking, by whom) and one event with its dates', async () => {
    const h = await hotel(app, T); const before = (await events(h)).length;
    const b = await h.book();                                                                        // 5 and 6 November
    for (const d of ['2026-11-05', '2026-11-06']) expect(await moves(h, 'STD', d)).toMatchObject([{ cause: 'RESERVE', delta_reserved: 1, delta_held: 0, after_available: 2, ref_type: 'reservation', ref_id: b.id, actor_id: T.ownerUserId, day_version: (await h.day('STD', d)).version }]);
    expect(await moves(h, 'STD', '2026-11-07')).toEqual([]);
    expect((await events(h)).slice(before)).toEqual([{ type: 'STD', v: 2, roomTypeId: h.rt.STD, from: '2026-11-05', to: '2026-11-07', reason: 'RESERVE' }]);
    const seen = await h.ok(h.call('GET', h.u(`inventory-movements?roomTypeId=${h.rt.STD}&date=2026-11-05`)));
    expect(seen.items).toMatchObject([{ cause: 'RESERVE', change: { reserved: 1, held: 0 }, available: 2, ref: { type: 'reservation', id: b.id, confirmationNo: b.no } }]);
    const desk = await addUser(T.tenantId, 'desk@ledger.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', h.pid);
    await h.refused(h.call('GET', h.u(`inventory-movements?roomTypeId=${h.rt.STD}&date=2026-11-05`), undefined, as(T.tenantId, desk)), 403, 'PERMISSION_DENIED');
  });

  it('through a month of changes the movements add up to the counters exactly', async () => {
    testClock.set(Date.parse('2026-11-01T06:00:00Z')); const h = await hotel(app, T, { std: 4, dlx: 3 });
    const a = await h.book(), b = await h.book({ type: 'DLX' }), opt = await h.book({ holdMinutes: 60 });
    await h.ok(h.call('POST', h.u(`reservations/${opt.id}/confirm`), {}));
    const v = (await h.ok(h.call('GET', h.u(`reservations/${a.id}`)))).lines[0].version;
    await h.ok(h.call('PATCH', h.u(`reservations/${a.id}/rooms/${a.line}`), { arrival: '2026-11-06', departure: '2026-11-09', roomTypeId: h.rt.DLX, reason: 'Guest asked', version: v }));
    await h.ok(h.call('POST', h.u(`reservations/${b.id}/cancel`), { reason: 'Plans changed' }));
    await h.ok(h.call('POST', h.u(`reservations/${b.id}/reinstate`), { reason: 'They are coming after all' }));
    const block = await h.ok(h.call('POST', h.u('room-blocks'), { roomId: h.room['104'], type: 'OUT_OF_ORDER', startDate: '2026-11-04', endDate: '2026-11-10', reason: 'Water damage' }));
    await h.ok(h.call('POST', h.u(`room-blocks/${block.id}/end`), { endDate: '2026-11-06' }));
    const g = await h.ok(h.call('POST', h.u('groups'), { name: 'Wedding', contactName: 'Mr Khan', contactPhone: '03001234567', cutoffDate: '2026-11-03', blocks: [{ roomTypeId: h.rt.STD, arrival: '2026-11-10', departure: '2026-11-13', rooms: 3 }] }));
    await h.ok(h.call('POST', h.u(`groups/${g.id}/release`), {}));
    await h.ok(h.call('PUT', h.u(`room-types/${h.rt.STD}/overbook`), { from: '2026-11-20', to: '2026-11-22', limit: 1 }, h.OM));
    await addsUp(h);
    expect((await moves(h, 'STD', '2026-11-05')).map((m) => m.cause)).toEqual(['RESERVE', 'HOLD', 'RELEASE_HOLD', 'RESERVE', 'RELEASE', 'OOO']);
    expect((await moves(h, 'STD', '2026-11-11')).map((m) => [m.cause, m.delta_blocked, m.ref_type, m.ref_id === g.id])).toEqual([['BLOCK', 3, 'group', true], ['UNBLOCK', -3, 'group', true]]);
    expect((await moves(h, 'STD', '2026-11-08'))).toMatchObject([{ cause: 'OOO', delta_ooo: 1, ref_type: 'room_block', ref_id: block.id }, { cause: 'OOO', delta_ooo: -1, after_available: 4 }]);
    expect((await moves(h, 'STD', '2026-11-20'))).toMatchObject([{ cause: 'OVERBOOK', delta_overbook: 1, after_available: 5 }]);
  });

  it('a new room is one movement per night, and an edit that changes no count writes nothing', async () => {
    const h = await hotel(app, T); const added = await h.ok(h.call('POST', h.u('rooms'), { roomTypeId: h.rt.STD, number: '110' }));
    expect(await moves(h, 'STD', '2026-12-01')).toMatchObject([{ cause: 'PHYSICAL', delta_physical: 1, after_available: 4 }]);
    const n = await count(h), e = (await events(h)).length, version = (await h.day('STD', '2026-12-01')).version;
    await h.ok(h.call('PATCH', h.u(`rooms/${added.id}`), { notes: 'New curtains', version: added.version }));
    expect(await count(h)).toBe(n); expect((await events(h)).length).toBe(e); expect((await h.day('STD', '2026-12-01')).version).toBe(version);
  });

  it('checking in, or undoing it, keeps the room the booking has: no movement, and it works on a night that is oversold on purpose', async () => {
    const h = await hotel(app, T, { std: 1 }); const b = await h.book();
    // the only standard room is closed although it is sold; the guest gets a room after all when the closure ends early
    const block = await h.ok(h.call('POST', h.u('room-blocks'), { roomId: h.room['101'], type: 'OUT_OF_ORDER', startDate: '2026-11-06', endDate: '2026-11-07', reason: 'AC broken', acknowledgeOversell: true }));
    expect(block.oversoldDates).toEqual(['2026-11-06']);
    await h.businessDate('2026-11-05'); const n = await count(h), e = (await events(h)).length;
    await h.ok(h.call('POST', h.u(`room-blocks/${block.id}/end`), { endDate: '2026-11-06' }));
    const n2 = await count(h); expect(n2).toBe(n + 1);
    await h.ok(h.checkIn(b, '101')); await h.ok(h.call('POST', h.u(`reservations/${b.id}/rooms/${b.line}/undo-check-in`), { reason: 'Wrong guest' }));
    expect(await count(h)).toBe(n2); expect((await events(h)).length).toBe(e + 1);
    await addsUp(h);
  });

  it('a guest who moves to another room type in the middle of the stay: past and coming nights follow, all written down', async () => {
    const h = await hotel(app, T); const b = await h.book({ departure: '2026-11-08' });
    await h.businessDate('2026-11-05'); await h.ok(h.checkIn(b, '101')); await h.businessDate('2026-11-06');
    await h.ok(h.call('POST', h.u(`reservations/${b.id}/rooms/${b.line}/move`), { roomId: h.room['201'], reason: 'AC stopped working', changeRoomType: true }, h.OM));
    for (const d of ['2026-11-05', '2026-11-06', '2026-11-07']) {
      expect((await moves(h, 'STD', d)).map((m) => [m.cause, m.delta_reserved]), d).toEqual([['RESERVE', 1], ['RELEASE', -1]]);
      expect((await moves(h, 'DLX', d)), d).toMatchObject([{ cause: 'RESERVE', delta_reserved: 1, ref_id: b.id }]);
    }
    await addsUp(h);
  });

  it('twelve guests want the last three rooms at the same moment: three get them, and the movements are in order', async () => {
    const h = await hotel(app, T); const token = await h.quote(); const guests = await Promise.all(Array.from({ length: 12 }, () => h.guest()));
    const r = await Promise.all(guests.map((guestId) => h.tryBook({ token, guestId })));
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 201, 201, ...Array(9).fill(409)]);
    expect((await moves(h, 'STD', '2026-11-05')).map((m) => m.after_available)).toEqual([2, 1, 0]);
    await addsUp(h);
  });

  it('two rooms added to one type at the same moment are both counted', async () => {
    const h = await hotel(app, T);
    await Promise.all(['111', '112', '113', '114'].map((number) => h.ok(h.call('POST', h.u('rooms'), { roomTypeId: h.rt.STD, number }))));
    expect((await h.day('STD', '2026-11-05')).physical).toBe(7);
    await addsUp(h);
  });

  it('a change made around the service is found, but does not stop the night audit; the movements cannot be altered', async () => {
    const h = await hotel(app, T); await h.book();
    await adminDb.updateTable('inventory_day').set({ overbook_limit: 1 }).where('property_id', '=', h.pid).where('room_type_id', '=', h.rt.STD!).where('business_date', '=', '2026-11-05').execute();
    const c = await h.check(); expect(c.issues).toEqual([]); expect(c.ledger).toMatchObject([{ date: '2026-11-05', roomTypeId: h.rt.STD }]);
    const st = await h.ok(h.call('GET', h.u('night-audit/status'))); expect(st.exceptions.map((x: any) => x.kind)).not.toContain('INVENTORY_INVARIANT');
    await expect(adminDb.updateTable('inventory_movement').set({ delta_reserved: 9 }).where('property_id', '=', h.pid).execute()).rejects.toThrow(/append-only/);
    await expect(adminDb.deleteFrom('inventory_movement').where('property_id', '=', h.pid).execute()).rejects.toThrow(/append-only/);
  });

  it('no other code writes the counters', () => {
    const src = join(import.meta.dirname, '../src'); const files = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []; });
    const writers = files(src).filter((f) => /(UPDATE|INSERT INTO|DELETE FROM)\s+inventory_(day|movement)|(updateTable|insertInto|deleteFrom)\('inventory_(day|movement)/i.test(readFileSync(f, 'utf8'))).map((f) => f.slice(src.length + 1));
    expect(writers).toEqual(['inventory/inventory.service.ts']);
  });
});
