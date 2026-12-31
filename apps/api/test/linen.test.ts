import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, appDb, as, assignRole, createTestApp, provision } from './harness.js';
import { parOf } from '../src/housekeeping/linen.js';

// Branch A lets ten rooms (an eleventh is retired); branch B has none. Linen goes by the branch's own date, read from the list.
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string; let today: string;
let GM: Record<string, string>; let SUP: Record<string, string>; let HK: Record<string, string>; let ACC: Record<string, string>; let GMB: Record<string, string>; const item: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const user = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@linen.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const L = (branch = A) => `properties/${branch}/linen`;
const stock = async (h = SUP) => ok(call('GET', L(), h));
const of = (s: any, name: string) => { const i = s.items.find((x: any) => x.name === name); return [i.inStore, i.onFloors, i.atLaundry]; };
const add = async (name: string, body: object) => { item[name] = (await ok(call('POST', `${L()}/items`, GM, { name, ...body }), 201)).id; };
const move = (kind: string, lines: Record<string, number>, extra: object = {}, h = SUP) => call('POST', `${L()}/moves`, h, { kind, lines: Object.entries(lines).map(([n, qty]) => ({ itemId: item[n], qty })), ...extra });
const pieces = (lines: Record<string, number>) => Object.entries(lines).map(([n, qty]) => ({ itemId: item[n], qty }));
const batches = async () => (await ok(call('GET', `${L()}/batches`, SUP))).items;
const day = (d: string, add: number) => new Date(Date.parse(`${d}T00:00:00Z`) + add * 86_400_000).toISOString().slice(0, 10);

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'linen'); [A, B] = T.propertyIds as [string, string];
  const rt = await adminDb.insertInto('room_type').values({ tenant_id: T.tenantId, property_id: A, code: 'STD', name: 'Standard', max_adults: 2, max_occupancy: 3 }).returning('id').executeTakeFirstOrThrow();
  for (let i = 0; i < 11; i++) await adminDb.insertInto('room').values({ tenant_id: T.tenantId, property_id: A, room_type_id: rt.id, number: String(101 + i), status: i === 10 ? 'INACTIVE' : 'ACTIVE' }).execute();
  GM = await user('gm', 'general_manager', A); SUP = await user('sup', 'housekeeping_supervisor', A); HK = await user('hk', 'housekeeper', A); ACC = await user('acc', 'accountant'); GMB = await user('gmb', 'general_manager', B);
});
afterAll(async () => { await app.close(); });

describe('linen: par and who may keep it', () => {
  it('works out par as pieces a room × rooms × sets, rounded up to a whole piece', () => {
    expect([parOf(2, 10, 3), parOf(1, 7, '2.5'), parOf(0, 10, 3), parOf(3, 0, 3)]).toEqual([60, 18, 0, 0]);
  });
  it('lets a manager set the items; the supervisor records but does not set, the accountant only looks, a room attendant and another branch see nothing', async () => {
    await code(call('POST', `${L()}/items`, SUP, { name: 'Bed sheet', perRoom: 2, parSets: 3 }), 403, 'PERMISSION_DENIED');
    await add('Bed sheet', { perRoom: 2, parSets: 3, cost: '1500', washPrice: '40' }); await add('Bath towel', { perRoom: 2, parSets: 2.5, cost: '900', washPrice: '25' }); await add('Pool towel', { perRoom: 0, parSets: 1 });
    await code(call('POST', `${L()}/items`, GM, { name: ' bed SHEET ', perRoom: 1, parSets: 1 }), 409, 'LINEN_ITEM_EXISTS');
    await code(call('POST', `${L()}/items`, GM, { name: 'Pillow cover', perRoom: 2, parSets: 3.2 }), 400, 'VALIDATION_FAILED');             // sets go in halves
    await code(call('GET', L(), HK), 403, 'PERMISSION_DENIED'); await code(call('GET', L(), GMB), 403, 'PERMISSION_DENIED');
    await stock(ACC); await code(move('RECEIVE', { 'Bed sheet': 5 }, {}, ACC), 403, 'PERMISSION_DENIED');
    expect((await ok(call('GET', L(B), GMB))).items).toEqual([]);
  });
  it('shows stock against par, counting only the rooms the branch lets', async () => {
    const s = await stock(); today = s.today; expect(s.rooms).toBe(10);
    expect(s.items.map((i: any) => [i.name, i.par, i.total, i.short])).toEqual([['Bath towel', 50, 0, 50], ['Bed sheet', 60, 0, 60], ['Pool towel', 0, 0, 0]]);
    expect(s.items[1]).toMatchObject({ perRoom: 2, parSets: 3, cost: '1500.00', washPrice: '40.00', active: true });
  });
});

describe('linen: movements between the store and the floors', () => {
  it('receives new linen into the store, issues it to the floors and takes clean linen back', async () => {
    await ok(move('RECEIVE', { 'Bed sheet': 60, 'Bath towel': 40, 'Pool towel': 5 })); await ok(move('ISSUE', { 'Bed sheet': 20, 'Bath towel': 20 })); await ok(move('BACK', { 'Bed sheet': 2 }));
    const s = await stock(); expect([of(s, 'Bed sheet'), of(s, 'Bath towel'), of(s, 'Pool towel')]).toEqual([[42, 18, 0], [20, 20, 0], [5, 0, 0]]);
    expect(s.items.find((i: any) => i.name === 'Bath towel')).toMatchObject({ total: 40, par: 50, short: 10 });
  });
  it('refuses to move what the record says is not there, an item listed twice and another branch’s item', async () => {
    expect(await code(move('ISSUE', { 'Bed sheet': 43 }), 409, 'LINEN_NOT_THERE')).toMatchObject({ item: 'Bed sheet', place: 'STORE', there: 42 });
    await code(call('POST', `${L()}/moves`, SUP, { kind: 'ISSUE', lines: [{ itemId: item['Bed sheet'], qty: 1 }, { itemId: item['Bed sheet'], qty: 1 }] }), 400, 'LINEN_ITEM_TWICE');
    await code(call('POST', `${L(B)}/moves`, GMB, { kind: 'RECEIVE', lines: [{ itemId: item['Bed sheet'], qty: 1 }] }), 404, 'NOT_FOUND');
    expect(of(await stock(), 'Bed sheet')).toEqual([42, 18, 0]);                                                            // a refused entry moves nothing
  });
  it('writes linen off with where it was and why, and wants a note when the reason is not on the list', async () => {
    await code(move('WRITE_OFF', { 'Bed sheet': 1 }), 400, 'LINEN_REASON_NEEDED'); await code(move('WRITE_OFF', { 'Bed sheet': 1 }, { place: 'FLOOR', reason: 'OTHER' }), 400, 'NOTE_REQUIRED');
    await code(move('ISSUE', { 'Bed sheet': 1 }, { place: 'STORE', reason: 'TORN' }), 400, 'VALIDATION_FAILED');
    await ok(move('WRITE_OFF', { 'Bed sheet': 1 }, { place: 'FLOOR', reason: 'TORN', note: 'Room 104' })); await ok(move('WRITE_OFF', { 'Pool towel': 1 }, { place: 'STORE', reason: 'LOST' }));
    const s = await stock(); expect([of(s, 'Bed sheet'), of(s, 'Pool towel')]).toEqual([[42, 17, 0], [4, 0, 0]]);
  });
  it('sets a place right at a count: what was short is kept as a loss, what was over as found', async () => {
    const r = await ok(call('POST', `${L()}/count`, SUP, { place: 'STORE', lines: [{ itemId: item['Bed sheet'], counted: 40 }, { itemId: item['Bath towel'], counted: 21 }, { itemId: item['Pool towel'], counted: 4 }], note: 'Month end' }));
    expect(r.items.map((i: any) => [i.item, i.was, i.counted, i.difference])).toEqual([['Bed sheet', 42, 40, -2], ['Bath towel', 20, 21, 1], ['Pool towel', 4, 4, 0]]);
    const s = await stock(); expect([of(s, 'Bed sheet'), of(s, 'Bath towel')]).toEqual([[40, 17, 0], [21, 20, 0]]);
    await code(call('POST', `${L()}/count`, SUP, { place: 'LAUNDRY', lines: [{ itemId: item['Bed sheet'], counted: 0 }] }), 400, 'VALIDATION_FAILED');   // what is at the laundry is counted by its batches
  });
});

describe('linen: laundry batches', () => {
  let id: string;
  it('sends linen to the laundry in a numbered batch and takes it off the floors', async () => {
    await code(call('POST', `${L()}/batches`, SUP, { laundry: 'Clean & Bright', lines: pieces({ 'Bed sheet': 18 }) }), 409, 'LINEN_NOT_THERE');
    await code(call('POST', `${L()}/batches`, SUP, { laundry: 'Clean & Bright', dueOn: day(today, -1), lines: pieces({ 'Bed sheet': 1 }) }), 400, 'LINEN_DUE_PAST');
    const b = await ok(call('POST', `${L()}/batches`, SUP, { laundry: 'Clean & Bright', dueOn: day(today, 2), lines: pieces({ 'Bed sheet': 10, 'Bath towel': 8 }), note: 'Two bags' }), 201);
    id = b.id; expect(b.number).toBe('LB-0001');
    const s = await stock(); expect([of(s, 'Bed sheet'), of(s, 'Bath towel')]).toEqual([[40, 7, 10], [21, 12, 8]]); expect([s.openBatches, s.lateBatches, s.laundries]).toEqual([1, 0, ['Clean & Bright']]);
  });
  it('takes linen back in parts, into the store, and never more than is still out', async () => {
    await ok(call('POST', `${L()}/batches/${id}/return`, SUP, { lines: pieces({ 'Bed sheet': 6 }) }));
    expect(await code(call('POST', `${L()}/batches/${id}/return`, SUP, { lines: pieces({ 'Bed sheet': 5 }) }), 409, 'LINEN_MORE_THAN_SENT')).toMatchObject({ outstanding: 4 });
    await code(call('POST', `${L()}/batches/${id}/return`, SUP, { lines: pieces({ 'Pool towel': 1 }) }), 400, 'LINEN_NOT_IN_BATCH');
    await ok(call('POST', `${L()}/batches/${id}/return`, SUP, { lines: pieces({ 'Bed sheet': 3, 'Bath towel': 8 }) }));
    const s = await stock(); expect([of(s, 'Bed sheet'), of(s, 'Bath towel')]).toEqual([[49, 7, 1], [29, 12, 0]]);
    const [b] = await batches(); expect(b).toMatchObject({ number: 'LB-0001', laundry: 'Clean & Bright', status: 'OPEN', late: false, sent: 18, returned: 17, outstanding: 1, missing: 0 });
    expect(b.lines.map((l: any) => [l.name, l.sent, l.returned, l.outstanding])).toEqual([['Bath towel', 8, 8, 0], ['Bed sheet', 10, 9, 1]]);
  });
  it('checks the laundry’s bill against what came back, at the price on the day the linen went', async () => {
    await ok(call('PUT', `${L()}/items/${item['Bed sheet']}`, GM, { name: 'Bed sheet', perRoom: 2, parSets: 3, cost: '1500', washPrice: '50' }));           // the laundry puts its price up afterwards
    const bill = async (amount: string | null, ref?: string) => { await ok(call('PUT', `${L()}/batches/${id}/bill`, SUP, { amount, ref })); return (await batches())[0]; };
    expect((await batches())[0]).toMatchObject({ expected: '560.00', bill: null, difference: null, unpriced: false });                 // 9 sheets at 40 and 8 towels at 25
    expect(await bill('600', 'INV-88')).toMatchObject({ bill: '600.00', billRef: 'INV-88', difference: '40.00' });
    expect(await bill('500.50')).toMatchObject({ difference: '-59.50' }); expect(await bill('560')).toMatchObject({ difference: '0.00' });
    expect(await bill(null)).toMatchObject({ bill: null, billRef: null, difference: null });
    await code(call('PUT', `${L()}/batches/${id}/bill`, ACC, { amount: '560' }), 403, 'PERMISSION_DENIED');
  });
  it('closes a batch only with the number still out in view; what did not come back is a loss at the laundry', async () => {
    expect(await code(call('POST', `${L()}/batches/${id}/close`, SUP, { missing: 0 }), 409, 'LINEN_OUTSTANDING_CHANGED')).toMatchObject({ outstanding: 1 });
    expect(await ok(call('POST', `${L()}/batches/${id}/close`, SUP, { missing: 1, note: 'Laundry cannot find it' }))).toMatchObject({ number: 'LB-0001', missing: 1 });
    const [b] = await batches(); expect(b).toMatchObject({ status: 'CLOSED', missing: 1, outstanding: 0, closedOn: today, closeNote: 'Laundry cannot find it', expected: '560.00' });
    expect(of(await stock(), 'Bed sheet')).toEqual([49, 7, 0]);
    await code(call('POST', `${L()}/batches/${id}/return`, SUP, { lines: pieces({ 'Bed sheet': 1 }) }), 409, 'LINEN_BATCH_CLOSED'); await code(call('POST', `${L()}/batches/${id}/close`, SUP, { missing: 0 }), 409, 'LINEN_BATCH_CLOSED');
    await ok(call('PUT', `${L()}/batches/${id}/bill`, SUP, { amount: '560', ref: 'INV-88' }));                              // the bill often comes after the batch is closed
  });
  it('marks a batch late once its day has passed, and lists the open ones first', async () => {
    const b = await ok(call('POST', `${L()}/batches`, SUP, { laundry: 'In-house', from: 'STORE', lines: pieces({ 'Pool towel': 2 }) }), 201); expect(b.number).toBe('LB-0002');
    await sql`UPDATE linen_batch SET sent_on = ${day(today, -5)}::date, due_on = ${day(today, -3)}::date WHERE id = ${b.id}`.execute(adminDb);
    const list = await batches(); expect(list.map((x: any) => [x.number, x.status, x.late])).toEqual([['LB-0002', 'OPEN', true], ['LB-0001', 'CLOSED', false]]);
    expect(list[0]).toMatchObject({ expected: '0.00', unpriced: false });
    const s = await stock(); expect([s.openBatches, s.lateBatches, s.laundries]).toEqual([1, 1, ['In-house', 'Clean & Bright']]);
    const inbox = async (h: Record<string, string>) => ((await ok(call('GET', `properties/${A}/inbox`, h))).items as any[]).filter((i) => i.kind === 'LINEN_BATCH_LATE').map((i) => i.title);
    expect(await inbox(SUP)).toEqual([expect.stringMatching(/^LB-0002 · In-house · 2 out · due /)]); expect(await inbox(ACC)).toEqual([]);              // whoever keeps the linen is told, not whoever only looks
    await ok(call('POST', `${L()}/batches/${b.id}/return`, SUP, { lines: pieces({ 'Pool towel': 2 }) })); expect((await batches())[0]).toMatchObject({ unpriced: true });   // it came back, and the item has no laundry price
    await ok(call('POST', `${L()}/batches/${b.id}/close`, SUP, { missing: 0 }));
  });
});

describe('linen: the record', () => {
  it('reports the year’s losses by month, item and reason, valued at what a piece cost on the day', async () => {
    const y = Number(today.slice(0, 4)); const r = await ok(call('GET', `${L()}/losses?year=${y}`, ACC));
    expect(r).toMatchObject({ year: y, lost: 5, value: '6000.00', unpriced: true });                                         // four sheets at 1,500; the pool towel has no cost
    expect(r.months.find((m: any) => m.month === today.slice(0, 7))).toEqual({ month: today.slice(0, 7), lost: 5, value: '6000.00', found: 1 });
    expect(r.months).toHaveLength(12); expect(r.months.filter((m: any) => m.lost > 0)).toHaveLength(1);
    expect(r.items).toEqual([{ itemId: item['Bed sheet'], name: 'Bed sheet', lost: 4, value: '6000.00' }, { itemId: item['Pool towel'], name: 'Pool towel', lost: 1, value: '0.00' }]);
    expect(r.reasons.map((x: any) => [x.reason, x.lost])).toEqual([['COUNT', 2], ['LAUNDRY', 1], ['LOST', 1], ['TORN', 1]]);
    expect((await ok(call('GET', `${L()}/losses?year=${y - 1}`, ACC))).lost).toBe(0);
  });
  it('keeps every movement in a ledger that explains each place’s stock and cannot be changed', async () => {
    const m = await ok(call('GET', `${L()}/moves?month=${today.slice(0, 7)}`, ACC));
    expect([...new Set(m.items.map((x: any) => x.kind))].sort()).toEqual(['BACK', 'COUNT', 'ISSUE', 'RECEIVE', 'RETURN', 'SEND', 'WRITE_OFF']);
    expect(m.items.find((x: any) => x.kind === 'WRITE_OFF' && x.reason === 'LAUNDRY')).toMatchObject({ item: 'Bed sheet', qty: 1, from: 'LAUNDRY', to: null, batch: 'LB-0001', note: 'Laundry cannot find it' });
    expect(m.items.find((x: any) => x.kind === 'WRITE_OFF' && x.reason === 'TORN')).toMatchObject({ from: 'FLOOR', note: 'Room 104', batch: null });
    const place = (p: string) => sql`coalesce(sum(CASE WHEN m.to_place = ${p} THEN m.qty WHEN m.from_place = ${p} THEN -m.qty ELSE 0 END), 0)::int`;
    const drift = await sql<{ n: number }>`SELECT count(*)::int AS n FROM linen_item i JOIN (SELECT m.item_id, ${place('STORE')} AS s, ${place('FLOOR')} AS f, ${place('LAUNDRY')} AS l FROM linen_move m WHERE m.tenant_id = ${T.tenantId} GROUP BY m.item_id) x ON x.item_id = i.id
      WHERE i.tenant_id = ${T.tenantId} AND (i.in_store <> x.s OR i.on_floors <> x.f OR i.at_laundry <> x.l)`.execute(adminDb);
    expect((await sql<{ n: number }>`SELECT count(DISTINCT item_id)::int AS n FROM linen_move WHERE tenant_id = ${T.tenantId}`.execute(adminDb)).rows[0]!.n).toBe(3);
    expect(drift.rows[0]!.n).toBe(0);
    await expect(sql`UPDATE linen_move SET qty = 1`.execute(appDb)).rejects.toThrow(/permission denied/); await expect(sql`DELETE FROM linen_move`.execute(appDb)).rejects.toThrow(/permission denied/);
    await code(call('GET', `${L()}/moves?month=2026-13`, ACC), 400, 'VALIDATION_FAILED');
  });
  it('puts an item away only when none of it is left, and then takes no more of it', async () => {
    const put = (name: string, body: object) => call('PUT', `${L()}/items/${item[name]}`, GM, { name, perRoom: 0, parSets: 1, ...body });
    await code(put('Pool towel', { active: false }), 409, 'LINEN_ITEM_IN_USE');
    await ok(call('POST', `${L()}/count`, SUP, { place: 'STORE', lines: [{ itemId: item['Pool towel'], counted: 0 }] })); await ok(put('Pool towel', { active: false }));
    await code(move('RECEIVE', { 'Pool towel': 3 }), 409, 'LINEN_ITEM_OFF');
    expect((await stock()).items.map((i: any) => [i.name, i.active])).toEqual([['Bath towel', true], ['Bed sheet', true], ['Pool towel', false]]);
  });
  it('takes the first count of a place as its opening stock, not as linen that was found', async () => {
    await add('Hand towel', { perRoom: 1, parSets: 2 }); const count = (place: string, counted: number) => ok(call('POST', `${L()}/count`, SUP, { place, lines: [{ itemId: item['Hand towel'], counted }] }));
    expect((await count('STORE', 30)).items[0]).toMatchObject({ was: 0, counted: 30, difference: 30, opening: true }); expect((await count('FLOOR', 12)).items[0]).toMatchObject({ difference: 12, opening: true });
    expect((await count('STORE', 31)).items[0]).toMatchObject({ was: 30, difference: 1, opening: false });                    // the place has a record now, so one more is one found
    const m = (await ok(call('GET', `${L()}/moves?month=${today.slice(0, 7)}`, ACC))).items.filter((x: any) => x.item === 'Hand towel');
    expect(m.map((x: any) => [x.kind, x.to, x.qty])).toEqual([['COUNT', 'STORE', 1], ['OPENING', 'FLOOR', 12], ['OPENING', 'STORE', 30]]);
    const r = await ok(call('GET', `${L()}/losses?year=${today.slice(0, 4)}`, ACC)); expect(r.months.find((x: any) => x.month === today.slice(0, 7)).found).toBe(2);
    expect((await stock()).items.find((i: any) => i.name === 'Hand towel')).toMatchObject({ inStore: 31, onFloors: 12, total: 43, par: 20, short: 0 });
  });
  it('writes each step to the audit log, and keeps one business’s linen from another', async () => {
    const n = await sql<{ action: string }>`SELECT action FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'linen.%' GROUP BY action ORDER BY action`.execute(adminDb);
    expect(n.rows.map((r) => r.action)).toEqual(['linen.back', 'linen.batch.bill', 'linen.batch.close', 'linen.batch.return', 'linen.batch.send', 'linen.count', 'linen.issue', 'linen.item', 'linen.receive', 'linen.write_off']);
    const O = await provision(app, 'linen-other'); const other = as(O.tenantId, O.ownerUserId, { mfa: true });
    expect((await ok(call('GET', `properties/${O.propertyIds[0]}/linen`, other))).items).toEqual([]);
    expect((await call('GET', L(), other)).statusCode).toBeGreaterThanOrEqual(403);
    expect((await ok(call('POST', `properties/${O.propertyIds[0]}/linen/items`, other, { name: 'Bed sheet', perRoom: 1, parSets: 2 }), 201)).id).toBeTruthy();   // the same name in another business is its own item
  });
});
