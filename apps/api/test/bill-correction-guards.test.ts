import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// What a bill correction may not do: leave half a night on the bill, take back money a company or the group pays, change an invoiced line,
// lose a race with a move of the same line, or be left waiting when the guest checks out.
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>; let OM: Record<string, string>; let ACCM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `bcg-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(what: string, f: () => Promise<boolean>) { for (let i = 0; i < 200; i++) { if (await f()) return; await sleep(25); } throw new Error(`timed out waiting for ${what}`); }
const waiting = async (types: string[]) => (await sql<{ n: number }>`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype = ANY(${types}::text[])`.execute(adminDb)).rows[0]!.n;

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'billguard'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true });
  const acc = await addUser(T.tenantId, `acc${Date.now()}@billguard.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); ACCM = as(T.tenantId, acc, { mfa: true });
});
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function branch() {
  const pcode = `BG${++n}`;
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: pcode, name: `Guards ${pcode}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 106 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'Best Available', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@billguard.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
  return { pid, rt, bar, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>,
    desk: await person('front_desk_agent'), bfm: await person('branch_finance_manager'), gm: await person('general_manager'), cashier: await person('cashier') };
}
type B = Awaited<ReturnType<typeof branch>>;
const u = (b: B, tail: string) => `/v1/properties/${b.pid}/${tail}`;
/** A guest in the house for one night from the 1st, with a discount on the night if asked. */
async function guest(b: B, o: { room?: string; discount?: string } = {}) {
  const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-01', departure: '2026-11-02', adults: 2, ...(o.discount ? { discountAmount: o.discount } : {}) })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6100000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options.find((x: any) => x.plan.code === 'BAR').quoteToken }],
    ...(o.discount ? { discountReason: { code: 'MANAGER_DISCRETION' } } : {}) }, key()), 201);
  await ok(call('POST', u(b, `reservations/${r.id}/rooms/${r.lines[0].id}/check-in`), O, { roomId: b.room[o.room ?? '101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: `35202123456${String(n % 90).padStart(2, '0')}`, nationality: 'PK' }] }));
  const f = await ok(call('GET', u(b, `reservations/${r.id}/folio`), O));
  return { id: r.id as string, line: r.lines[0].id as string, fid: f.folio.id as string };
}
type G = Awaited<ReturnType<typeof guest>>;
const bill = (b: B, g: G) => ok(call('GET', u(b, `reservations/${g.id}/folio`), O));
const laundry = (b: B, g: G, amount: string) => call('POST', u(b, `folios/${g.fid}/charges`), b.desk.h, { txnCode: 'LAUNDRY', amount, description: 'Laundry, 2 shirts' });
const ask = (b: B, g: G, postingId: string, body: Record<string, unknown>) => call('POST', u(b, `folios/${g.fid}/postings/${postingId}/corrections`), b.desk.h, body);
const approve = (b: B, id: string) => call('POST', `/v1/bill-corrections/${id}/approve`, b.bfm.hm, {});
const live = (f: any) => f.postings.filter((p: any) => !p.reversed && p.type !== 'REVERSAL' && p.type !== 'PAYMENT').map((p: any) => [p.txnCode, p.amount.amount]);
const roomLine = (f: any) => f.postings.find((p: any) => p.sourceType === 'ROOM_NIGHT' && p.type === 'CHARGE' && p.txnCode === 'ROOM' && !p.reversed);

describe('a room night comes off the bill whole (D-80)', () => {
  it('the night’s discount goes with the room line, through a correction', async () => {
    const b = await branch(); const g = await guest(b, { discount: '2000' });
    await ok(call('POST', u(b, 'night-audit/runs'), OM, {}));
    const before = await bill(b, g);
    expect(live(before)).toEqual([['ROOM', '12000.00'], ['ROOM_DISCOUNT', '-2000.00']]);
    const r = await ok(ask(b, g, roomLine(before).id, { reason: 'Owner’s guest, no room charge' }), 201);
    await ok(approve(b, r.id));
    const after = await bill(b, g);
    expect(live(after)).toEqual([]);
    expect(after.folio.balance.amount).toBe('0.00');                                     // no discount left behind as a credit
  });

  it('a package night: a manager’s reversal of the room line takes the breakfast too, and breakfast alone can still come off', async () => {
    const b = await branch();
    const pk = await ok(call('POST', u(b, 'packages'), O, { code: 'BB', name: 'Bed and breakfast', exclusions: [], parts: [{ name: 'Breakfast', txnCode: 'FNB', price: '1500', basis: 'PER_ADULT' }] }), 201);
    await ok(call('PUT', u(b, `rate-plans/${b.bar}/packages`), O, { packageIds: [pk.id] }));
    const g = await guest(b); const g2 = await guest(b, { room: '102' });
    await ok(call('POST', u(b, 'night-audit/runs'), OM, {}));
    const before = await bill(b, g);
    expect(live(before)).toEqual([['ROOM', '9000.00'], ['FNB', '3000.00']]);
    await ok(call('POST', u(b, `folios/${g.fid}/postings/${roomLine(before).id}/reverse`), b.gm.hm, { reason: 'Complimentary night' }));
    const after = await bill(b, g);
    expect(live(after)).toEqual([]);
    expect(after.folio.balance.amount).toBe('0.00');
    // the breakfast part on its own: only it comes off
    const other = await bill(b, g2);
    const fnb = other.postings.find((p: any) => p.txnCode === 'FNB' && !p.reversed);
    await ok(call('POST', u(b, `folios/${g2.fid}/postings/${fnb.id}/reverse`), b.gm.hm, { reason: 'Skipped breakfast' }));
    expect(live(await bill(b, g2))).toEqual([['ROOM', '9000.00']]);
  });
});

describe('money someone else pays stays theirs (D-83)', () => {
  it('a charge billed to a company: the correction is refused, also by a manager; a guest’s own payment can still come back as credit', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    const co = await ok(call('POST', '/v1/companies', OM, { name: `Guard Co ${++n} ${Date.now()}`, ntn: '1234567-8', creditLimit: '100000', termsDays: 30 }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/bill-to-company`), O, { companyId: co.id, amount: '5000' }, key()), 201);
    await code(ask(b, g, c.postingId, { reason: 'Another room’s laundry' }), 409, 'BILLED_ELSEWHERE');
    await code(call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/reverse`), b.gm.hm, { reason: 'Another room’s laundry' }), 409, 'BILLED_ELSEWHERE');
    expect((await bill(b, g)).folio.balance.amount).toBe('0.00');
    // the guest pays for a second charge in cash: that one may come off, and the guest has the cash as credit
    const c2 = await ok(laundry(b, g, '700'), 201);
    await ok(call('POST', u(b, 'cashier/sessions'), b.cashier.h, { openingFloat: '0' }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.cashier.h, { method: 'CASH', amount: '700' }, key()), 201);
    const r = await ok(ask(b, g, c2.postingId, { reason: 'Not this guest’s' }), 201);
    await ok(approve(b, r.id));
    expect((await bill(b, g)).folio.balance.amount).toBe('-700.00');
  });

  it('a charge moved onto the group bill is taken back there first', async () => {
    const b = await branch();
    await ok(call('POST', u(b, 'cashier/sessions'), b.cashier.h, { openingFloat: '0' }), 201);
    const grp = await ok(call('POST', u(b, 'groups'), O, { name: 'Malik party', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: b.rt, arrival: '2026-11-12', departure: '2026-11-14', rooms: 2 }] }), 201);
    const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-12', departure: '2026-11-14', adults: 2, channel: 'PHONE' })).json();
    const gg = await ok(call('POST', '/v1/guests', O, { fullName: `Member ${++n}`, phone: `0300${String(6200000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const res = (await ok(call('POST', u(b, `groups/${grp.id}/reservations`), O, { guestId: gg.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201)).id as string;
    await ok(call('POST', u(b, `reservations/${res}/payments`), b.cashier.h, { method: 'CASH', amount: '1000' }, key()), 201);     // the bill opens with its first entry
    const fid = (await ok(call('GET', u(b, `reservations/${res}/folio`), O))).folio.id as string;
    const c = await ok(call('POST', u(b, `folios/${fid}/charges`), b.desk.h, { txnCode: 'LAUNDRY', amount: '5000', description: 'Laundry' }), 201);
    await ok(call('POST', u(b, `groups/${grp.id}/bill/transfers`), O, { reservationId: res, postingIds: [c.postingId] }), 201);
    await code(call('POST', u(b, `folios/${fid}/postings/${c.postingId}/corrections`), b.desk.h, { reason: 'Another room’s laundry' }), 422, 'USE_GROUP_BILL');
  });
});

describe('an invoiced line (D-84)', () => {
  it('is corrected only once its invoice is credited', async () => {
    const b = await branch();
    const jur = `BG-${Date.now()}-${++n}`;
    const tc = await ok(call('POST', '/v1/tax/codes', ACCM, { code: `BG${n}${Date.now() % 100000}`, name: 'Laundry tax (test)', jurisdiction: jur, version: { rateBp: 1600, appliesTo: ['LAUNDRY'], effectiveFrom: '2026-01-01' } }), 201);
    await ok(call('POST', `/v1/tax/versions/${tc.version.id}/approve`, OM, { advisorRef: 'TEST-ADV', legalBasis: 'Test fixture, not law' }));
    await ok(call('PUT', u(b, 'tax-jurisdiction'), OM, { jurisdiction: jur }));
    at('2026-11-01', '10:00');
    const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    await adminDb.updateTable('property').set({ business_date: '2026-11-02' }).where('id', '=', b.pid).execute(); at('2026-11-02', '10:00');
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), OM, { balanceReason: 'test: settled later' }));     // a tax invoice is for a finished stay
    const inv = await ok(call('POST', u(b, `reservations/${g.id}/invoices`), O, {}), 201);
    const refused = await code(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 409, 'LINE_INVOICED');
    expect(refused.invoice).toBe(inv.number);
    await code(call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/reverse`), b.gm.hm, { reason: 'Typed 5000 for 500', rightAmount: '500' }), 409, 'LINE_INVOICED');
    await ok(call('POST', u(b, `invoices/${inv.id}/credit`), OM, { reason: 'Laundry amount wrong' }));
    const r = await ok(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 201);
    await ok(approve(b, r.id));
    expect(live(await bill(b, g))).toEqual(expect.arrayContaining([['LAUNDRY', '500.00']]));
  });
});

describe('a correction and a move of the same charge at the same moment (D-82)', () => {
  it('one of them is refused, and no request is closed with the wrong amount still billed', async () => {
    const b = await branch(); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    const w2 = await ok(call('POST', u(b, `reservations/${g.id}/windows`), b.gm.h, { label: 'Office', payer: { kind: 'OTHER', name: 'Visiting office' } }), 201);
    // the desk's request has the bill and waits on the next request number; the manager's move comes in then
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let held = false;
    const holder = adminDb.transaction().execute(async (t) => { await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bill_correction:${T.tenantId}`}, 0))`.execute(t); held = true; await gate; });
    await waitFor('number held', async () => held);
    const pAsk = call('POST', u(b, `folios/${g.fid}/postings/${c.postingId}/corrections`), b.desk.h, { rightAmount: '500', reason: 'Typed 5000 for 500' }).then((x) => x);
    await waitFor('request waiting on the number', async () => (await waiting(['advisory'])) >= 1);
    const pMove = call('POST', u(b, `reservations/${g.id}/postings/${c.postingId}/move`), b.gm.hm, { toFolioId: w2.id, reason: 'The office pays laundry' }).then((x) => x);
    await waitFor('move waiting', async () => (await waiting(['transactionid', 'tuple'])) >= 1);
    release(); await holder;
    const [a, m] = await Promise.all([pAsk, pMove]);
    expect([a.statusCode, m.statusCode].filter((s) => s < 300)).toHaveLength(1);
    expect(a.statusCode).toBe(201); expect(m.json().code).toBe('CORRECTION_WAITING');      // the request was first to the bill
    const rows = await adminDb.selectFrom('bill_correction').select('status').where('posting_id', '=', c.postingId).execute();
    expect(rows.map((x) => x.status)).toEqual(['REQUESTED']);
    const ws = await ok(call('GET', u(b, `reservations/${g.id}/windows`), O));
    expect(ws.windows.map((w: any) => w.balance.amount)).toEqual(['5000.00', '0.00']);   // the charge stayed where the request found it
  });
});

describe('check-out with a correction waiting (D-85)', () => {
  it('waits for the decision; withdrawn or decided, the guest can go', async () => {
    const b = await branch(); at('2026-11-01', '10:00'); const g = await guest(b);
    const c = await ok(laundry(b, g, '5000'), 201);
    const r = await ok(ask(b, g, c.postingId, { rightAmount: '500', reason: 'Typed 5000 for 500' }), 201);
    at('2026-11-01', '23:30'); await ok(call('POST', u(b, 'night-audit/runs'), OM, {}));
    at('2026-11-02', '10:00');
    const out = await code(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}), 409, 'CORRECTION_WAITING');
    expect(out.corrections).toEqual([r.no]);
    // approved while the guest waits; the bill is right, and the guest pays it and leaves
    await ok(approve(b, r.id));
    const due = (await bill(b, g)).folio.balance.amount;
    expect(due).toBe('12500.00');
    await ok(call('POST', u(b, 'cashier/sessions'), b.desk.h, { openingFloat: '0' }), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk.h, { method: 'CASH', amount: due }, key()), 201);
    await ok(call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), b.desk.h, {}));
    expect((await bill(b, g)).folio.status).toBe('CLOSED');
  });

  it('a room of a party leaving waits only for corrections of its own lines', async () => {
    const b = await branch(); at('2026-11-01', '10:00');
    const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-01', departure: '2026-11-02', adults: 2 })).json();
    const tok = q.options.find((x: any) => x.plan.code === 'BAR').quoteToken;
    const gg = await ok(call('POST', '/v1/guests', O, { fullName: `Party ${++n}`, phone: `0300${String(6300000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const res = await ok(call('POST', u(b, 'reservations'), O, { guestId: gg.id, source: 'PHONE', lines: [{ quoteToken: tok }, { quoteToken: tok }] }, key()), 201);
    for (const [k, l] of res.lines.entries())
      await ok(call('POST', u(b, `reservations/${res.id}/rooms/${l.id}/check-in`), O, { roomId: b.room[k ? '102' : '101'], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: `352021234${String(60 + k)}${String(n % 90).padStart(2, '0')}`, nationality: 'PK' }] }));
    at('2026-11-01', '23:30'); await ok(call('POST', u(b, 'night-audit/runs'), OM, {}));
    at('2026-11-02', '10:00');
    const f = await ok(call('GET', u(b, `reservations/${res.id}/folio`), O));
    const night2 = f.postings.find((p: any) => p.sourceType === 'ROOM_NIGHT' && p.txnCode === 'ROOM' && p.lineId === res.lines[1].id);
    await ok(call('POST', u(b, `folios/${f.folio.id}/postings/${night2.id}/corrections`), b.desk.h, { reason: 'Room 102 was out of order' }), 201);
    await code(call('POST', u(b, `reservations/${res.id}/rooms/${res.lines[1].id}/check-out`), b.desk.h, {}), 409, 'CORRECTION_WAITING');
    const first = await call('POST', u(b, `reservations/${res.id}/rooms/${res.lines[0].id}/check-out`), b.desk.h, {});
    expect(first.json().code).not.toBe('CORRECTION_WAITING');                         // the other room's correction is not this room's to wait for
  });
});
