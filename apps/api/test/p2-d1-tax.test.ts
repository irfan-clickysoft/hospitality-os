import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';
import { TenantDb } from '../src/db/tenant-db.js';
import { FolioService } from '../src/folio/folio.service.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';

// Phase 2, work package D1, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): tax calculation (15.25). A rate plan priced with tax included, and a
// guest's tax exemption certificate that stops the taxes it covers and is printed on the tax invoice.
const K = p1Kit('dtax');
const { call, ok, code, at, hotel, u, setBd, book, staff, checkIn, adminDb, guest } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;

let taxed = 0;
/** Room tax of 16% and food tax of 5% for the hotel, approved by a second person as in real life. */
async function taxes(w: W) {
  const n = ++taxed, jur = `DT${n}`;
  await adminDb.updateTable('property').set({ tax_jurisdiction: jur }).where('id', '=', w.pid).execute();
  const acc = await addUser(K.k.T.tenantId, `acc${n}@dtax.test`); await assignRole(K.k.T.tenantId, acc, 'accountant', 'TENANT', null);
  const A = as(K.k.T.tenantId, acc, { mfa: true });
  for (const [c, bp, on] of [[`ROOM${n}`, 1600, ['ROOM', 'ROOM_EXTRAS']], [`FOOD${n}`, 500, ['FNB']]] as const) {
    const made = await ok(call('POST', '/v1/tax/codes', A, { code: c, name: c, jurisdiction: jur, version: { rateBp: bp, appliesTo: on, effectiveFrom: '2026-01-01' } }), 201);
    await ok(call('POST', `/v1/tax/versions/${made.version.id}/approve`, OM(), { advisorRef: 'T-1', legalBasis: 'Test fixture, not law' }));
  }
  return { room: `ROOM${n}`, food: `FOOD${n}` };
}
const plan = (w: W, id: string) => ok(call('GET', u(w, `rate-plans/${id}`), O()));
const options = async (w: W, adults = 2) => (await ok(call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-07', adults, channel: 'PHONE' }))).options as any[];
const postings = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/folio`), O()))).postings as Array<{ type: string; txnCode: string; description: string; amount: { amount: string } }>;
/** What the booking owes, worked out as the payment messages and the guest's page work it out. */
const owed = (w: W, id: string) => runWithTenant({ tenantId: K.k.T.tenantId, actorId: K.k.T.ownerUserId }, () => K.k.app.get(TenantDb).tx((trx) => K.k.app.get(FolioService).bookingOwedIn(trx, w.pid, id, 'RESIDENT')));
const lines = async (w: W, id: string) => (await postings(w, id)).map((p) => [p.type, p.description, p.amount.amount]);

describe('a rate plan priced with tax included', () => {
  it('quotes the price as entered, posts it as its amount before tax with its tax, and the guest pays the price', async () => {
    const w = await hotel(); await taxes(w); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const before = await options(w);
    expect(before[0]).toMatchObject({ pricesIncludeTax: false, totalExTax: { amount: '24000.00' }, taxTotal: { amount: '3840.00' }, totalIncTax: { amount: '27840.00' } });

    // only someone who manages rates may change it; the change is a new version of the plan
    const bar = await plan(w, w.bar);
    await code(call('PATCH', u(w, `rate-plans/${w.bar}`), await staff(w, 'front_desk_agent'), { pricesIncludeTax: true, version: bar.version }), 403, 'PERMISSION_DENIED');
    const after = await ok(call('PATCH', u(w, `rate-plans/${w.bar}`), O(), { pricesIncludeTax: true, version: bar.version }));
    expect(after).toMatchObject({ pricesIncludeTax: true, version: bar.version + 1 });

    const [q] = await options(w);
    expect(q).toMatchObject({ pricesIncludeTax: true, totalExTax: { amount: '20689.66' }, taxTotal: { amount: '3310.34' }, totalIncTax: { amount: '24000.00' } });
    expect(q.taxNote).toMatch(/include tax/);
    expect(q.nights.map((n: any) => [n.room, n.total])).toEqual([['10344.83', '10344.83'], ['10344.83', '10344.83']]);
    // an extra adult (3,000 a night, tax included) is split the same way
    const [three] = await options(w, 3);
    expect(three.totalIncTax.amount).toBe('30000.00');
    expect(three.nights[0]).toMatchObject({ room: '10344.83', extras: '2586.21', total: '12931.04' });

    // booked, the nights post as their amount before tax with their tax: the bill comes to the price
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    await checkIn(w, r, w.room['101']!);
    await setBd(w, '2026-11-07'); at('2026-11-07', '10:00');
    const out = await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), OM(), { balanceReason: 'test' }); expect(out.statusCode, out.body).toBe(200);
    expect((await lines(w, r.id)).filter(([t]) => t !== 'PAYMENT').sort()).toEqual([
      ['CHARGE', 'Room 2026-11-05', '10344.83'], ['CHARGE', 'Room 2026-11-06', '10344.83'], ['TAX', expect.stringMatching(/^ROOM\d+ 16%$/), '1655.17'], ['TAX', expect.stringMatching(/^ROOM\d+ 16%$/), '1655.17']]);
    const folio = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
    expect(folio.folio.balance.amount).toBe('24000.00');

    // a plan derived from it follows it: it cannot say otherwise
    await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const d = await ok(call('POST', u(w, 'rate-plans'), O(), { code: 'NRF', name: 'Non-refundable', residency: 'RESIDENT', derive: { parentPlanId: w.bar, type: 'PERCENT', value: -1000 } }), 201);
    expect(d.pricesIncludeTax).toBe(true);
    await code(call('PATCH', u(w, `rate-plans/${d.id}`), O(), { pricesIncludeTax: false, version: d.version }), 422, 'PRICES_FOLLOW_BASE');
    await code(call('POST', u(w, 'rate-plans'), O(), { code: 'NRX', name: 'Xtra', residency: 'RESIDENT', pricesIncludeTax: false, derive: { parentPlanId: w.bar, type: 'PERCENT', value: -1000 } }), 422, 'PRICES_FOLLOW_BASE');
    const nrf = (await options(w)).find((o) => o.plan.id === d.id);
    // 10% off: 10,800 a night. No amount before tax comes back to 10,800.00 with 16% rounded to the paisa (9,310.34 makes 10,799.99, 9,310.35 makes
    // 10,800.01), so the guest pays the paisa less, never more
    expect(nrf).toMatchObject({ pricesIncludeTax: true, totalExTax: { amount: '18620.68' }, totalIncTax: { amount: '21599.98' } });
    // switched back, the base and its derived plans quote before tax again
    const now = await plan(w, w.bar);
    await ok(call('PATCH', u(w, `rate-plans/${w.bar}`), O(), { pricesIncludeTax: false, version: now.version }));
    expect((await plan(w, d.id)).pricesIncludeTax).toBe(false);
    expect((await options(w)).find((o) => o.plan.id === w.bar)).toMatchObject({ pricesIncludeTax: false, totalExTax: { amount: '24000.00' } });
  });

  it('leaves a plan alone where no tax is set up', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const bar = await plan(w, w.bar);
    await ok(call('PATCH', u(w, `rate-plans/${w.bar}`), O(), { pricesIncludeTax: true, version: bar.version }));
    expect((await options(w))[0]).toMatchObject({ pricesIncludeTax: false, totalExTax: { amount: '24000.00' }, totalIncTax: { amount: '24000.00' } });
  });
});

describe('a tax exemption certificate', () => {
  it('stops the tax it covers on the days it is valid, says what was charged already, and is printed on the tax invoice', async () => {
    const w = await hotel(); const t = await taxes(w); await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const path = u(w, `reservations/${r.id}/tax-exemptions`);
    const cert = { certificateNo: 'EX-2026-0042', issuedBy: 'Sindh Revenue Board', covers: [t.room], validFrom: '2026-11-05', validTo: '2026-11-05' };

    // the desk can see them but not record one: that changes what the guest is charged
    const deskId = await addUser(K.k.T.tenantId, `desk${++taxed}@dtax.test`); await assignRole(K.k.T.tenantId, deskId, 'front_desk_agent', 'PROPERTY', w.pid);
    const desk = as(K.k.T.tenantId, deskId, { mfa: true });                                         // even with a second factor, the desk may not
    expect(await ok(call('GET', path, desk))).toEqual({ codes: [t.food, t.room], stay: { from: '2026-11-05', to: '2026-11-07' }, items: [] });
    await code(call('POST', path, desk, cert), 403, 'PERMISSION_DENIED');
    await code(call('POST', path, OM(), { ...cert, covers: ['VAT'] }), 422, 'TAX_CODE_UNKNOWN');
    await code(call('POST', path, OM(), { ...cert, validTo: '2026-11-04' }), 422, 'VALIDATION_FAILED');

    // what the guest owes before the stay (payment messages, receipts, the guest's page) already leaves the covered tax off for that night
    expect(await owed(w, r.id)).toBe(2784000n);
    const made = await ok(call('POST', path, OM(), { ...cert, covers: [t.room.toLowerCase()] }), 201);
    expect(made).toMatchObject({ validFrom: '2026-11-05', validTo: '2026-11-05', covers: [t.room], alreadyCharged: { amount: '0.00' } });
    expect(await owed(w, r.id)).toBe(2784000n - 192000n);

    // a second certificate recorded by mistake is removed, with a reason; it then counts for nothing
    const wrong = await ok(call('POST', path, OM(), { certificateNo: 'WRONG-1', issuedBy: 'Nobody', covers: [] }), 201);
    expect(wrong).toMatchObject({ validFrom: '2026-11-05', validTo: '2026-11-06', covers: [] });                       // by default: every night of the stay, every tax
    await code(call('DELETE', `${path}/${wrong.id}`, desk, { reason: 'Recorded by mistake' }), 403, 'PERMISSION_DENIED');
    await ok(call('DELETE', `${path}/${wrong.id}`, OM(), { reason: 'Recorded by mistake' }));
    await code(call('DELETE', `${path}/${wrong.id}`, OM(), { reason: 'Recorded by mistake' }), 404, 'NOT_FOUND');
    const list = await ok(call('GET', path, desk));
    expect(list.items.map((e: any) => [e.certificateNo, e.covers, e.removedAt !== null])).toEqual([['EX-2026-0042', [t.room], false], ['WRONG-1', [], true]]);

    // the stay: no room tax on the 5th, room tax on the 6th; food tax is not covered
    await checkIn(w, r, w.room['101']!);
    const fid = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode: 'FNB', amount: '1000', description: 'Dinner' }), 201);
    await setBd(w, '2026-11-07'); at('2026-11-07', '10:00');
    const out = await call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), OM(), { balanceReason: 'test' }); expect(out.statusCode, out.body).toBe(200);
    expect((await lines(w, r.id)).filter(([ty]) => ty === 'TAX').map(([, d, a]) => [d, a]).sort()).toEqual([[`${t.food} 5%`, '50.00'], [`${t.room} 16%`, '1920.00']]);

    // a certificate recorded after tax was charged says how much was, so it can be put right on the bill
    const late = await ok(call('POST', path, OM(), { certificateNo: 'EX-LATE', issuedBy: 'Sindh Revenue Board', covers: [t.room], validFrom: '2026-11-06', validTo: '2026-11-06' }), 201);
    expect(late.alreadyCharged.amount).toBe('1920.00');
    await ok(call('DELETE', `${path}/${late.id}`, OM(), { reason: 'Test only' }));

    // the tax invoice carries the certificate the tax was left off for
    const inv = await ok(call('POST', u(w, `reservations/${r.id}/invoices`), O(), {}), 201);
    expect(inv.reference.taxExemptions).toEqual([{ certificateNo: 'EX-2026-0042', issuedBy: 'Sindh Revenue Board', covers: [t.room], from: '2026-11-05', to: '2026-11-05' }]);
    const html = (await call('GET', u(w, `invoices/${inv.id}/print`), O())).body;
    expect(html).toContain('certificate EX-2026-0042 issued by Sindh Revenue Board');

    // every step is in the audit trail
    const acts = (await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', 'like', 'tax.exemption%').execute()).map((a) => a.action);
    expect(acts.sort()).toEqual(['tax.exemption_record', 'tax.exemption_record', 'tax.exemption_record', 'tax.exemption_remove', 'tax.exemption_remove']);
    // a cancelled booking takes none
    const c = await book(w, { arrival: '2026-11-08', departure: '2026-11-09', guestId: await guest() });
    await adminDb.updateTable('reservation').set({ status: 'CANCELLED' }).where('id', '=', c.id).execute();
    await code(call('POST', u(w, `reservations/${c.id}/tax-exemptions`), OM(), cert), 409, 'BOOKING_CANCELLED');
  });
});
