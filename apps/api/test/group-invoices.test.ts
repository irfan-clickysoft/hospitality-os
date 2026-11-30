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

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'ginv'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function hotel() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `GI${++n}`, name: `GroupInv ${n}` })).json().id as string;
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

describe('group invoicing', () => {
  it('issues a tax invoice for each finished guest made out to the group, skips the rest, and prints a statement', async () => {
    const w = await hotel(); await setBd(w, '2026-11-02'); at('2026-11-02', '10:00');
    const grp = await ok(call('POST', u(w, 'groups'), O, { name: 'Malik wedding', contactName: 'Asad Malik', contactPhone: '03001234567', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-12', departure: '2026-11-14', rooms: 3 }] }), 201);
    const member = async () => { const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-12', departure: '2026-11-14', adults: 2, channel: 'PHONE' })).json(); const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(7500000 + n).slice(-7)}`, nationality: 'PK' }), 201);
      const r = await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201); return { id: r.id as string, line: r.lines[0].id as string }; };
    const a = await member(), b = await member(), c = await member();
    await setBd(w, '2026-11-12'); at('2026-11-12', '12:00');
    const cashierId = await addUser(T.tenantId, `cashier${++n}@ginv.test`); await assignRole(T.tenantId, cashierId, 'cashier', 'PROPERTY', w.pid); const cashier = as(T.tenantId, cashierId); await ok(call('POST', u(w, 'cashier/sessions'), cashier, { openingFloat: '0' }), 201);
    const checkIn = (m: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${m.id}/rooms/${m.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
    await checkIn(a, '101'); await checkIn(b, '102'); await checkIn(c, '103');
    const charge = async (m: { id: string }, amt: string) => { await ok(call('POST', u(w, `reservations/${m.id}/payments`), cashier, { method: 'CASH', amount: '1' }, key()), 201); const fid = (await ok(call('GET', u(w, `reservations/${m.id}/folio`), O))).folio.id as string; await ok(call('POST', u(w, `folios/${fid}/charges`), O, { txnCode: 'MISC', amount: amt, description: 'Laundry and meals' }), 201); };
    await charge(a, '4001'); await charge(b, '2501'); await charge(c, '999');                            // each guest prepaid 1; A owes 4,000, B 2,500, C 998
    // A's bill is moved, taken back and moved again before invoicing; B moves too; C stays on their own bill and is still in the house
    const t1 = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id }), 201);
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers/${t1.id}/undo`), O, { reason: 'Moved by mistake' }), 201); await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: a.id }), 201);
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O, { reservationId: b.id }), 201);
    await setBd(w, '2026-11-14'); at('2026-11-14', '11:00');
    await ok(call('POST', u(w, `reservations/${a.id}/rooms/${a.line}/check-out`), OM, { balanceReason: 'the group settles the rooms' })); await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'the group settles the rooms' }));
    // the invoices: A and B are made out to the group; C is still in the house
    await code(call('POST', u(w, `groups/${grp.id}/bill/invoices`), cashier, {}), 403, 'PERMISSION_DENIED');
    const r = await ok(call('POST', u(w, `groups/${grp.id}/bill/invoices`), O, {}), 201);
    expect(r.issued.map((x: any) => x.total).sort()).toEqual(['26501.00', '28001.00']);                     // two nights at 12,000 plus the extras expect(r.skipped).toEqual([{ confirmationNo: expect.any(String), reason: 'STAY_NOT_FINISHED' }]);
    const list = await ok(call('GET', u(w, `groups/${grp.id}/bill/invoices`), O)); expect(list.items).toHaveLength(2); expect(list.invoicedTotal).toBe('54502.00');
    const one = await ok(call('GET', u(w, `invoices/${list.items[0].id}`), O)); expect(one.billTo.name).toBe('Asad Malik (Malik wedding)'); expect(one.lines.some((l: any) => /moved|taken back/i.test(l.description))).toBe(false);     // moves between bills are not invoice lines
    expect(one.lines.some((l: any) => l.description === 'Laundry and meals')).toBe(true);
    // doing it again finds nothing new
    expect((await ok(call('POST', u(w, `groups/${grp.id}/bill/invoices`), O, {}), 201)).issued).toHaveLength(0);
    // the statement
    const st = await call('GET', u(w, `groups/${grp.id}/bill/statement`), O); expect(st.statusCode).toBe(200); expect(st.headers['content-type']).toContain('text/html'); expect(st.headers['content-security-policy']).toContain("default-src 'none'");
    expect(st.body).toContain('GROUP STATEMENT'); expect(st.body).toContain('Malik wedding'); expect(st.body).toContain(list.items[0].number); expect(st.body).toContain('54,502.00'); expect(st.body).toContain('The group still owes'); expect(st.body).not.toContain('<script');
  });
});
