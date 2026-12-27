import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D2, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): standing billing instructions per company (11.04). What the company
// pays for, applied by the bill routing of Phase 1 (A5) to each new booking for it, and to a booking made before at the desk's word.
const K = p1Kit('dbil');
const { call, ok, code, key, at, hotel, u, setBd, staff, checkIn, guest, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
let n = 0;
const company = async () => (await ok(call('POST', '/v1/companies', OM(), { name: `Lucky ${++n} ${Date.now()}`, creditLimit: '500000' }), 201)) as { id: string; name: string; version: number };
const instruct = (id: string, body: Record<string, unknown>, h = O()) => call('PUT', `/v1/companies/${id}/billing`, h, body);
/** A booking for the company (or none), made the way the desk makes a corporate booking: a quote for the company, then the booking. */
async function bookFor(w: W, companyId: string | null, arrival = '2026-11-05', departure = '2026-11-07') {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 1, channel: 'PHONE', ...(companyId ? { companyId } : {}) }));
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: companyId ? 'CORPORATE' : 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
}
const windows = (w: W, id: string, h = O()) => ok(call('GET', u(w, `reservations/${id}/windows`), h));
const charge = (w: W, fid: string, amount: string, txnCode: string) => ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode, amount, description: 'Item' }), 201);

describe('company billing instructions', () => {
  it('a company says what it pays for and leaves the desk a note; only those who manage companies change it; each change is recorded', async () => {
    const w = await hotel();
    const c = await company();
    expect(await ok(call('GET', `/v1/companies/${c.id}/billing`, O()))).toEqual({ pays: [], note: null, noReminders: false, version: c.version });
    const set = await ok(instruct(c.id, { pays: ['FNB', 'ROOM', 'ROOM'], note: 'Quote PO number on the invoice', version: c.version }));
    expect(set).toMatchObject({ pays: ['ROOM', 'FNB'], note: 'Quote PO number on the invoice' });         // in the routing's own order, each once
    await code(instruct(c.id, { pays: ['ROOM'], version: c.version }), 409, 'STALE');
    await code(instruct(c.id, { pays: ['SPA'], version: set.version }), 400, 'VALIDATION_FAILED');
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    await code(instruct(c.id, { pays: [], version: set.version }, desk), 403, 'PERMISSION_DENIED');
    const acc = await staff(w, 'accountant', 'TENANT');
    const again = await ok(instruct(c.id, { pays: ['ROOM', 'FNB', 'LAUNDRY'], note: '', version: set.version }, acc));
    expect(again).toMatchObject({ pays: ['ROOM', 'FNB', 'LAUNDRY'], note: null });
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'after']).where('resource_id', '=', c.id).where('action', '=', 'company.billing_instructions').orderBy('occurred_at').execute();
    expect(audit.map((a) => (a.after as any).pays)).toEqual([['ROOM', 'FNB'], ['ROOM', 'FNB', 'LAUNDRY']]);
  });

  it('a new booking for the company gets a window it pays, with its charges routed there as they are posted; other charges stay with the guest', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const c = await company();
    await ok(instruct(c.id, { pays: ['ROOM', 'FNB'], note: 'Quote PO number on the invoice', version: c.version }));
    const r = await bookFor(w, c.id);
    let v = await windows(w, r.id);
    expect(v.windows.map((x: any) => [x.no, x.payer.kind])).toEqual([[1, 'GUEST'], [2, 'COMPANY']]);
    expect(v.windows[1]).toMatchObject({ label: c.name, payer: { name: c.name, companyId: c.id } });
    expect(v.routes.map((x: any) => x.key).sort()).toEqual(['FNB', 'ROOM']);
    expect(v.routes.every((x: any) => x.folioId === v.windows[1].id)).toBe(true);
    expect(v.companyBilling).toEqual({ companyId: c.id, company: c.name, pays: ['ROOM', 'FNB'], note: 'Quote PO number on the invoice', applied: true });
    const hist = (await ok(call('GET', u(w, `reservations/${r.id}`), O()))).history.find((h: any) => h.action === 'COMPANY_BILLING');
    expect(hist?.details).toMatchObject({ company: c.name, window: 2, opened: true, routed: ['ROOM', 'FNB'] });

    await checkIn(w, r, w.room['101']!);
    const main = v.windows[0].id;
    await charge(w, main, '900', 'FNB');
    await charge(w, main, '400', 'LAUNDRY');
    at('2026-11-06', '01:00'); await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    v = await windows(w, r.id);
    expect(v.windows[1].charges.map((x: any) => x.txnCode).sort()).toEqual(['FNB', 'ROOM']);
    expect(v.windows[0].charges.map((x: any) => x.txnCode)).toEqual(['LAUNDRY']);
    expect(v.windows[0].balance.amount).toBe('400.00');
    // the company's window is billed to its account as any window is
    const billed = await ok(call('POST', u(w, `reservations/${r.id}/bill-to-company`), O(), { folioId: v.windows[1].id }, key()), 201);
    expect(billed.item).toMatchObject({ companyName: c.name, amount: { amount: '12900.00' } });
  });

  it('nothing changes for a booking without a company, or for a company with no instruction', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05');
    const none = await bookFor(w, null);
    expect((await windows(w, none.id)).windows).toHaveLength(1);
    expect((await windows(w, none.id)).companyBilling).toBeNull();
    const plain = await company();
    const r = await bookFor(w, plain.id);
    const v = await windows(w, r.id);
    expect(v.windows).toHaveLength(1); expect(v.routes).toEqual([]); expect(v.companyBilling).toBeNull();
    await code(call('POST', u(w, `reservations/${r.id}/company-billing`), O(), {}), 422, 'NO_INSTRUCTIONS');
    await code(call('POST', u(w, `reservations/${none.id}/company-billing`), O(), {}), 422, 'NO_COMPANY');
  });

  it('the desk gives a booking made before the instructions their company billing, keeping what it routed itself; twice changes nothing more', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const c = await company();
    const r = await bookFor(w, c.id);
    const other = await ok(call('POST', u(w, `reservations/${r.id}/windows`), O(), { payer: { kind: 'OTHER', name: 'Ali Raza (brother)' } }), 201);
    await ok(call('PUT', u(w, `reservations/${r.id}/routes`), O(), { routes: [{ key: 'LAUNDRY', folioId: other.id }] }));
    const set = await ok(instruct(c.id, { pays: ['ROOM', 'LAUNDRY'], note: 'Guest pays own minibar', version: c.version }));
    let v = await windows(w, r.id);
    expect(v.companyBilling).toMatchObject({ applied: false, note: 'Guest pays own minibar' });

    const desk = await staff(w, 'front_desk_agent');
    const done = await ok(call('POST', u(w, `reservations/${r.id}/company-billing`), desk, {}));
    expect(done).toMatchObject({ company: c.name, opened: true, routed: ['ROOM'], keptAsSet: ['LAUNDRY'], note: 'Guest pays own minibar' });
    expect(done.window.no).toBe(3);
    v = await windows(w, r.id);
    expect(v.routes.find((x: any) => x.key === 'LAUNDRY').folioId).toBe(other.id);
    expect(v.routes.find((x: any) => x.key === 'ROOM').folioId).toBe(done.window.id);
    expect(v.companyBilling.applied).toBe(true);
    const twice = await ok(call('POST', u(w, `reservations/${r.id}/company-billing`), desk, {}));
    expect(twice).toMatchObject({ opened: false, routed: [], window: { id: done.window.id } });
    expect((await windows(w, r.id)).windows).toHaveLength(3);

    // a company that stopped paying for laundry changes no booking already made; the next booking follows the new instruction
    await ok(instruct(c.id, { pays: ['ROOM'], version: set.version }));
    expect((await windows(w, r.id)).routes).toHaveLength(2);
    const next = await bookFor(w, c.id, '2026-11-06', '2026-11-07');
    expect((await windows(w, next.id)).routes.map((x: any) => x.key)).toEqual(['ROOM']);

    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `reservations/${r.id}/company-billing`), hk, {}), 403, 'PERMISSION_DENIED');
    await ok(call('POST', u(w, `reservations/${next.id}/cancel`), O(), { reason: 'Test booking', code: 'DUPLICATE' }));
    await code(call('POST', u(w, `reservations/${next.id}/company-billing`), O(), {}), 409, 'BOOKING_CANCELLED');
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', '=', 'folio.company_billing').execute();
    expect(audit).toHaveLength(2);
  });
});
