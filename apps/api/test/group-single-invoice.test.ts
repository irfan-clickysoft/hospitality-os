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
const key = () => ({ 'idempotency-key': `gs-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'gsinv'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GS${++n}`, name: `GroupOne ${n}` })).json().id as string;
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
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();

describe('one invoice for the whole group', () => {
  it('moves chosen charges onto the group bill and invoices exactly those, itemised by guest, once the guests have left', async () => {
    const w = await hotel(); await setBd(w, '2026-11-02'); at('2026-11-02', '10:00');
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Malik wedding', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-12', departure: '2026-11-14', rooms: 2 }] }), 201);
    const member = async () => { const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-12', departure: '2026-11-14', adults: 2, channel: 'PHONE' })).json(); const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7600000 + n).slice(-7)}`, nationality: 'PK' }), 201);
      const r = await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201); return { id: r.id as string, line: r.lines[0].id as string }; };
    const a = await member(), b = await member();
    await setBd(w, '2026-11-12'); at('2026-11-12', '12:00');
    const cashierId = await addUser(T.tenantId, `cashier${++n}@gsinv.test`); await assignRole(T.tenantId, cashierId, 'cashier', 'PROPERTY', w.pid); const cashier = as(T.tenantId, cashierId); await ok(call('POST', u(w, 'cashier/sessions'), cashier, { openingFloat: '0' }), 201);
    for (const [m, room] of [[a, '101'], [b, '102']] as const) await ok(call('POST', u(w, `reservations/${m.id}/rooms/${m.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    const charges = async (m: { id: string }, list: Array<[string, string]>) => { await ok(call('POST', u(w, `reservations/${m.id}/payments`), cashier, { method: 'CASH', amount: '1' }, key()), 201); const fid = (await ok(call('GET', u(w, `reservations/${m.id}/folio`), O))).folio.id as string; for (const [d, amt] of list) await ok(call('POST', u(w, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: amt, description: d }), 201); };
    await charges(a, [['Laundry', '1000'], ['Minibar', '500']]); await charges(b, [['Banquet meal', '3000'], ['Hall decoration', '2000']]);
    const itemsOf = async (m: { id: string }) => (await ok(call('GET', u(w, `groups/${grp.id}/bill/items?reservationId=${m.id}`), O))).items as Array<{ id: string; description: string; total: string; status: string }>;
    const ia = await itemsOf(a), ib = await itemsOf(b); expect(ia.map((x) => [x.description, x.total, x.status])).toEqual([['Laundry', '1000.00', 'FREE'], ['Minibar', '500.00', 'FREE']]);
    // choosing charges: exactly their total moves; the same charge cannot move twice; taking back frees it
    const laundry = ia.find((x) => x.description === 'Laundry')!;
    const mv = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id, postingIds: [laundry.id] }), 201); expect(mv.groupBalance).toBe('1000.00');
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id, postingIds: [laundry.id] }), 409, 'MOVE_LINE_TAKEN');
    await code(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id, postingIds: [laundry.id], amount: '5' }), 400, 'VALIDATION_FAILED');
    expect((await itemsOf(a)).find((x) => x.description === 'Laundry')!.status).toBe('MOVED');
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers/${mv.id}/undo`), O, { reason: 'Moved by mistake' }), 201); expect((await itemsOf(a)).find((x) => x.description === 'Laundry')!.status).toBe('FREE');
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id, postingIds: [laundry.id] }), 201);
    const mb = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: b.id, postingIds: ib.map((x) => x.id) }), 201); expect(mb.groupBalance).toBe('6000.00');
    // nothing to invoice while guests are still in the house
    await code(call('POST', u(w, `groups/${grp.id}/bill/invoice`), O, {}), 409, 'STAY_NOT_FINISHED');
    // B leaves first: the invoice has B's lines only and says A is still waiting
    await setBd(w, '2026-11-14'); at('2026-11-14', '11:00'); await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'the group pays the rooms' }));
    await code(call('POST', u(w, `groups/${grp.id}/bill/invoice`), cashier, {}), 403, 'PERMISSION_DENIED');
    const one = await ok(call('POST', u(w, `groups/${grp.id}/bill/invoice`), O, {}), 201); expect(one).toMatchObject({ total: '5000.00', guests: 1 }); expect(one.waiting).toHaveLength(1);
    const inv = (await ok(call('GET', u(w, `groups/${grp.id}/bill/invoices`), O))).items.find((x: any) => x.guest === 'Whole group'); expect(inv.total).toBe('5000.00');
    const view = await ok(call('GET', u(w, `invoices/${inv.id}`), O)); expect(view.reservationId).toBeNull(); expect(view.billTo.name).toBe('Asad Malik (Malik wedding)'); expect(view.reference).toMatchObject({ groupName: 'Malik wedding', guests: 1 });
    expect(view.lines.map((l: any) => l.description).sort()).toEqual([expect.stringContaining('Banquet meal'), expect.stringContaining('Hall decoration')]); expect(view.lines[0].description).toContain('Guest');
    // A leaves: a second invoice with only A's moved charge; A's own invoice does not repeat it
    await ok(call('POST', u(w, `reservations/${a.id}/rooms/${a.line}/check-out`), OM, { balanceReason: 'the group pays the rooms' }));
    const two = await ok(call('POST', u(w, `groups/${grp.id}/bill/invoice`), O, {}), 201); expect(two).toMatchObject({ total: '1000.00', guests: 1 }); expect(two.waiting).toHaveLength(0);
    await code(call('POST', u(w, `groups/${grp.id}/bill/invoice`), O, {}), 422, 'NOTHING_TO_INVOICE');
    const own = await ok(call('POST', u(w, `reservations/${a.id}/invoices`), O, {}), 201); expect(own.lines.some((l: any) => /Laundry/.test(l.description))).toBe(false); expect(own.lines.some((l: any) => /Minibar/.test(l.description))).toBe(true);
    // the printed invoice names the group
    const html = await call('GET', u(w, `invoices/${inv.id}/print`), O); expect(html.body).toContain('Malik wedding'); expect(html.body).toContain('TAX INVOICE');
    // a move whose charges are on a tax invoice cannot be taken back (credit the invoice first)
    const ledger = (await ok(call('GET', u(w, `groups/${grp.id}/bill`), O))).transfers.find((t: any) => t.guest && !t.reversed); await code(call('POST', u(w, `groups/${grp.id}/bill/transfers/${ledger.id}/undo`), O, { reason: 'Too late' }), 409, 'TRANSFER_INVOICED');
    // a charge that was invoiced cannot be moved or taken back onto another bill
    expect((await itemsOf(a)).find((x) => x.description === 'Laundry')!.status).toBe('INVOICED');
  });
});
