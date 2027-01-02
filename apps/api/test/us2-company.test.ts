import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// US review, step 2 (docs/us-review/01-profiles-and-walk-in.md): the company at the desk.
const K = p1Kit('usco');
const { call, ok, code, key, at, hotel, u, setBd, staff, checkIn, guest, adminDb, detail } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O, OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
type H = Record<string, string>;
let n = 0;
const company = async (name = `Northwind ${++n} ${Date.now()}`) => (await ok(call('POST', '/v1/companies', OM(), { name, creditLimit: '500000' }), 201)) as { id: string; name: string; version: number };
const pays = (c: { id: string; version: number }, list: string[]) => ok(call('PUT', `/v1/companies/${c.id}/billing`, O(), { pays: list, version: c.version }));
/** A rate contracted with the companies, made as the demo hotel makes it: sold as Corporate only, 12% under the public rate of 12,000. */
const contract = async (w: W, companyIds: string[], o: Record<string, unknown> = {}) => (await ok(call('POST', u(w, 'rate-plans'), O(), { code: `C${++n}`, name: 'Corporate rate', audience: 'CORPORATE', channels: ['CORPORATE'], companyIds, sortOrder: 5, derive: { parentPlanId: w.bar, type: 'PERCENT', value: -1200 }, ...o }), 201)).id as string;
const quotes = (w: W, h: H, o: Record<string, unknown> = {}) => call('POST', u(w, 'quotes'), h, { arrival: '2026-11-05', departure: '2026-11-08', adults: 1, channel: 'PHONE', ...o });
const bookOn = async (w: W, o: { companyId?: string; plan?: string; h?: H; discountPct?: number } = {}) => {
  const q = await ok(quotes(w, o.h ?? O(), { ...(o.companyId ? { companyId: o.companyId } : {}), ...(o.discountPct ? { discountPct: o.discountPct } : {}) }));
  const opt = q.options.find((x: any) => x.plan.id === (o.plan ?? w.bar));
  return ok(call('POST', u(w, 'reservations'), o.h ?? O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }], ...(o.discountPct ? { discountReason: { code: 'LOYALTY', note: 'Stays often' } } : {}) }, key()), 201);
};
const change = (w: W, id: string, h: H, b: Record<string, unknown>) => call('PUT', u(w, `reservations/${id}/company`), h, { reason: 'Showed a company card', ...b });
const preview = (w: W, id: string, h: H, b: Record<string, unknown>) => call('POST', u(w, `reservations/${id}/company/preview`), h, { reason: 'preview', ...b });
const audit = (w: W) => ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
const day = async (w: W, d: string, time = '14:00') => { await setBd(w, d); at(d, time); };
const nights = (r: any) => r.lines[0].nightPrices.map((x: any) => [x.date, x.total]);
const walkIn = (w: W, h: H, o: Record<string, unknown> = {}) => call('POST', u(w, 'front-desk/walk-ins'), h, { guest: { fullName: 'Walk In', phone: `0300${5550000 + ++n}`, nationality: 'PK' }, roomTypeId: w.rt, nights: 2, adults: 1,
  occupants: [{ fullName: 'Walk In', isPrimary: true, ageGroup: 'ADULT', idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }], ...o }, key());

describe('a company picked by name at the desk (2.1)', () => {
  it('the desk and the reservation desk see names only, and link a guest; someone without the right sees no list; archived companies are left out', async () => {
    const w = await hotel(); const c = await company(); const old = await company();
    await ok(call('PUT', `/v1/companies/${old.id}/status`, OM(), { status: 'ARCHIVED', reason: 'Closed down' }));
    const desk = await staff(w, 'front_desk_agent'), agent = await staff(w, 'reservation_agent', 'TENANT'), night = await staff(w, 'night_auditor');
    for (const h of [desk, agent, O()]) {
      const items = (await ok(call('GET', '/v1/company-names', h))).items as Array<Record<string, unknown>>;
      expect(items.find((x) => x.id === c.id)).toEqual({ id: c.id, name: c.name });           // nothing else: no credit limit, no balance, no contact
      expect(items.some((x) => x.id === old.id)).toBe(false);
    }
    await code(call('GET', '/v1/company-names', night), 403, 'PERMISSION_DENIED');
    for (const url of ['/v1/companies', `/v1/companies/${c.id}`, `/v1/companies/${c.id}/statement?from=2026-11-01&to=2026-11-30`]) await code(call('GET', url, desk), 403, 'PERMISSION_DENIED');
    const id = await guest(); const g = await ok(call('GET', `/v1/guests/${id}`, desk));
    expect(await ok(call('PATCH', `/v1/guests/${id}`, desk, { companyId: c.id, version: g.version }))).toMatchObject({ companyId: c.id });
    expect((await ok(call('GET', `/v1/guests/search?q=${encodeURIComponent(g.fullName)}`, desk))).items.find((x: any) => x.id === id).companyId).toBe(c.id);
  });
});

describe('the company\'s rate on a booking and a walk-in (2.2, 2.3)', () => {
  it('a rate sold as Corporate only shows for its company\'s guest on the phone, marked as theirs, and for nobody else', async () => {
    const w = await hotel(); const c = await company(), other = await company(); const plan = await contract(w, [c.id]); const desk = await staff(w, 'front_desk_agent');
    const mine = (await ok(quotes(w, desk, { companyId: c.id }))).options;
    expect(mine.map((x: any) => [x.plan.id, x.plan.companyRate ?? false, x.totalExTax.amount])).toEqual([[plan, true, '31680.00'], [w.bar, false, '36000.00']]);
    for (const o of [{}, { companyId: other.id }, { companyId: c.id, channel: 'OTA' }]) expect((await ok(quotes(w, desk, o))).options.map((x: any) => x.plan.id)).toEqual([w.bar]);
    const r = await bookOn(w, { companyId: c.id, plan, h: desk });
    expect(await detail(w, r.id)).toMatchObject({ company: { id: c.id, name: c.name }, marketSegment: 'CORPORATE', totalExTax: { amount: '31680.00' } });
  });

  it('a walk-in for a company gets its rate without choosing a plan, and its billing; a company with no rate gets the public one', async () => {
    const w = await hotel(); await day(w, '2026-11-05'); const c = await company(), none = await company(); const plan = await contract(w, [c.id]); await pays(c, ['ROOM']);
    const desk = await staff(w, 'front_desk_agent');
    const a = await ok(walkIn(w, desk, { companyId: c.id }), 201);
    expect(a).toMatchObject({ company: { id: c.id }, status: 'CHECKED_IN', totalExTax: { amount: '21120.00' } }); expect(a.lines[0].ratePlan.id).toBe(plan);
    const win = await ok(call('GET', u(w, `reservations/${a.id}/windows`), O()));
    expect(win.windows.map((x: any) => x.payer.kind)).toEqual(['GUEST', 'COMPANY']); expect(win.routes.map((x: any) => x.key)).toEqual(['ROOM']);
    const b = await ok(walkIn(w, desk, { companyId: none.id }), 201); expect(b.lines[0].ratePlan.id).toBe(w.bar); expect(b.company.id).toBe(none.id);
    const d = await ok(walkIn(w, desk), 201); expect(d.lines[0].ratePlan.id).toBe(w.bar); expect(d.company).toBeNull();
    await code(walkIn(w, desk, { ratePlanId: plan }), 409, 'NOT_SELLABLE');                     // the contract's rate without the company
  });

  it('a contract that cannot be sold for these nights gives way to the public rate on a walk-in', async () => {
    const w = await hotel(); await day(w, '2026-11-05'); const c = await company(); await contract(w, [c.id], { minLos: 5 });
    expect((await ok(walkIn(w, await staff(w, 'front_desk_agent'), { companyId: c.id }), 201)).lines[0].ratePlan.id).toBe(w.bar);
  });
});

describe('the company of a booking already made (2.4)', () => {
  it('is added in the middle of a stay: the night on the bill keeps its price, the others get the contract\'s, and the company pays from then on', async () => {
    const w = await hotel(); await day(w, '2026-11-05'); const c = await company(); const plan = await contract(w, [c.id]); await pays(c, ['ROOM']); const desk = await staff(w, 'front_desk_agent');
    const r = await bookOn(w); await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w);                                                 // the night of the 5th is on the guest's bill
    at('2026-11-06', '10:00');
    const was = await detail(w, r.id);
    const p = await ok(preview(w, r.id, desk, { companyId: c.id, version: was.version }));
    expect(p).toMatchObject({ company: { name: c.name }, previousTotal: { amount: '36000.00' }, newTotal: { amount: '33120.00' }, difference: { amount: '-2880.00' }, noCompanyRate: false, leftOnOldBill: null, billing: { window: 2, pays: ['ROOM'] } });
    expect(p.rooms).toMatchObject([{ plan: { before: 'BAR', after: 'Corporate rate' }, nightsRepriced: 2, nightsCharged: 1, discountRemoved: null }]);
    expect(await detail(w, r.id)).toEqual(was);                                                // a preview leaves nothing behind
    expect((await ok(call('GET', u(w, `reservations/${r.id}/windows`), O()))).windows).toHaveLength(1);

    const out = await ok(change(w, r.id, desk, { companyId: c.id, version: was.version }));
    expect(out.change).toEqual(p);
    expect(nights(out.reservation)).toEqual([['2026-11-05', '12000.00'], ['2026-11-06', '10560.00'], ['2026-11-07', '10560.00']]);
    expect(out.reservation).toMatchObject({ company: { id: c.id, name: c.name }, marketSegment: 'CORPORATE' }); expect(out.reservation.lines[0].ratePlan.id).toBe(plan);
    await code(change(w, r.id, desk, { companyId: null, version: was.version }), 412, 'VERSION_CONFLICT');

    at('2026-11-07', '01:00'); await audit(w);
    const v = await ok(call('GET', u(w, `reservations/${r.id}/windows`), O()));
    expect(v.windows.map((x: any) => [x.payer.kind, x.charges.filter((y: any) => y.txnCode === 'ROOM').map((y: any) => y.amount.amount)])).toEqual([['GUEST', ['12000.00']], ['COMPANY', ['10560.00']]]);
    const h = out.reservation.history.find((x: any) => x.action === 'COMPANY_CHANGED');
    expect(h).toMatchObject({ reason: 'Showed a company card', details: { before: { company: null, total: '36000.00' }, after: { company: c.name, total: '33120.00' }, nights: 2 } });
    expect(await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', r.id).where('action', '=', 'reservation.company_change').execute()).toHaveLength(1);
  });

  it('can keep the price, so only the company and who pays change; otherwise a discount gives way to the contract', async () => {
    const w = await hotel(); const c = await company(); await contract(w, [c.id]); await pays(c, ['ROOM']);
    const r = await bookOn(w, { discountPct: 20 }); const ver = (await detail(w, r.id)).version;      // 28,800: already better than the contract
    expect(await ok(preview(w, r.id, O(), { companyId: c.id, version: ver }))).toMatchObject({ newTotal: { amount: '31680.00' }, difference: { amount: '2880.00' }, rooms: [{ discountRemoved: { amount: '7200.00' } }] });
    const out = await ok(change(w, r.id, O(), { companyId: c.id, reprice: false, version: ver }));
    expect(out.change).toMatchObject({ newTotal: { amount: '28800.00' }, difference: { amount: '0.00' }, billing: { pays: ['ROOM'] }, rooms: [{ nightsRepriced: 0 }] });
    expect(out.reservation.lines[0]).toMatchObject({ ratePlan: { id: w.bar }, discount: { pct: 20 } });
  });

  it('is changed to another: the old contract\'s rate and bill routing end, and what the old company\'s bill holds stays on it', async () => {
    const w = await hotel(); await day(w, '2026-11-05'); const a = await company(), b = await company(); const planA = await contract(w, [a.id]); await pays(a, ['ROOM', 'FNB']); await pays(b, ['ROOM']);
    const r = await bookOn(w, { companyId: a.id, plan: planA }); await checkIn(w, r, w.room['101']!);
    at('2026-11-06', '01:00'); await audit(w); at('2026-11-06', '10:00');
    const ver = (await detail(w, r.id)).version;
    await code(change(w, r.id, O(), { companyId: b.id, reprice: false, version: ver }), 409, 'RATE_NEEDS_COMPANY');       // a's own rate cannot stay on b's booking
    const out = await ok(change(w, r.id, O(), { companyId: b.id, version: ver }));
    expect(out.change).toMatchObject({ noCompanyRate: true, rooms: [{ plan: { before: 'Corporate rate', after: 'BAR' } }] }); expect(Number(out.change.leftOnOldBill.amount)).toBeGreaterThanOrEqual(10560);
    expect(nights(out.reservation)).toEqual([['2026-11-05', '10560.00'], ['2026-11-06', '12000.00'], ['2026-11-07', '12000.00']]);
    const v = await ok(call('GET', u(w, `reservations/${r.id}/windows`), O())); const no = (id: string) => v.windows.find((x: any) => x.payer.companyId === id).id;
    expect(v.routes).toEqual([expect.objectContaining({ key: 'ROOM', folioId: no(b.id) })]);      // food goes to the guest again
    // and taken off: nothing is billed to a company any more, and the public rate stays
    const off = await ok(change(w, r.id, O(), { companyId: null, version: out.reservation.version }));
    expect(off.reservation).toMatchObject({ company: null, marketSegment: 'LEISURE', totalExTax: { amount: '34560.00' } });
    expect((await ok(call('GET', u(w, `reservations/${r.id}/windows`), O()))).routes).toEqual([]);
  });

  it('leaves the price alone where the company has no rate, and a market segment someone chose', async () => {
    const w = await hotel(); const c = await company(); const r = await bookOn(w);
    let d = await detail(w, r.id); d = await ok(call('PATCH', u(w, `reservations/${r.id}`), O(), { marketSegment: 'GROUP', version: d.version }));
    const out = await ok(change(w, r.id, O(), { companyId: c.id, version: d.version }));
    expect(out.change).toMatchObject({ noCompanyRate: true, difference: { amount: '0.00' }, billing: null }); expect(out.reservation.marketSegment).toBe('GROUP');
  });

  it('a contract that began after the guest arrived prices the nights that are left', async () => {
    const w = await hotel(); await day(w, '2026-11-05'); const c = await company(); await contract(w, [c.id], { validFrom: '2026-11-06', minLos: 2 });
    const r = await bookOn(w); await checkIn(w, r, w.room['101']!); at('2026-11-06', '01:00'); await audit(w); at('2026-11-06', '10:00');
    const out = await ok(change(w, r.id, O(), { companyId: c.id, version: (await detail(w, r.id)).version }));
    expect(nights(out.reservation)).toEqual([['2026-11-05', '12000.00'], ['2026-11-06', '10560.00'], ['2026-11-07', '10560.00']]);
  });

  it('is refused for someone who may not choose a company, for the company it has, an archived one, a finished or cancelled booking and a group\'s', async () => {
    const w = await hotel(); const c = await company(), old = await company(); await ok(call('PUT', `/v1/companies/${old.id}/status`, OM(), { status: 'ARCHIVED', reason: 'Closed down' }));
    const r = await bookOn(w, { companyId: c.id }); const ver = (await detail(w, r.id)).version;
    await code(change(w, r.id, await staff(w, 'night_auditor'), { companyId: null, version: ver }), 403, 'PERMISSION_DENIED');
    await code(change(w, r.id, await staff(w, 'cashier'), { companyId: null, version: ver }), 403, 'PERMISSION_DENIED');
    await code(change(w, r.id, O(), { companyId: c.id, version: ver }), 422, 'NO_CHANGE');
    await code(change(w, r.id, O(), { companyId: old.id, version: ver }), 422, 'COMPANY_ARCHIVED');
    await ok(call('POST', u(w, `reservations/${r.id}/cancel`), OM(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    await code(change(w, r.id, O(), { companyId: null, version: (await detail(w, r.id)).version }), 409, 'BOOKING_CANCELLED');
  });
});
