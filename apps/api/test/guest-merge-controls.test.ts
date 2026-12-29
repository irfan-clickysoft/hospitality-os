import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Guest merges and the profile summary: approving a merge is a right of its own, held at every branch the merge touches; the asker can withdraw; the
// kept profile's residency follows the nationality it takes, the guest's latest consent answer wins, chains end at the profile finally kept and waiting-list
// entries move too; spending leaves out tax and money moved; a branch-scoped user sees only their branches' stays and spending.
const K = p1Kit('gmc');
const { call, ok, code, at, hotel, u, setBd, book, staff, guest, checkIn, key, quote, adminDb } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
const profile = (id: string, h: Record<string, string> = K.k.O) => ok(call('GET', `/v1/guests/${id}/profile`, h));
const twin = async (fullName: string, phone: string, extra: Record<string, unknown> = {}) => (await ok(call('POST', '/v1/guests', O(), { fullName, phone, nationality: 'PK', allowDuplicate: true, ...extra }), 201)).id as string;
const ask = (keepId: string, mergeId: string, h = K.k.O) => ok(call('POST', '/v1/guest-merges', h, { keepId, mergeId, reason: 'Same person' }), 201);
async function merge(w: Awaited<ReturnType<typeof hotel>>, keepId: string, mergeId: string) {
  const req = await ask(keepId, mergeId);
  return ok(call('POST', `/v1/guest-merges/${req.id}/approve`, await staff(w, 'general_manager', 'TENANT'), {}));
}

describe('approving a merge', () => {
  it('needs guest.merge at every branch where either profile has bookings or records', async () => {
    const wA = await hotel(); const wB = await hotel(); await setBd(wB, '2026-11-04');
    const g1 = await guest({ fullName: 'Branch Bilqees', phone: '03009980011' });
    const g2 = await twin('Branch Bilqees', '0300-9980011');
    const r1 = await book(wB, { guestId: g1 });
    const r2 = await book(wB, { guestId: g2, arrival: '2026-11-08', departure: '2026-11-09' });
    const desk1 = await staff(wA, 'front_desk_agent'); const desk2 = await staff(wA, 'front_desk_agent');
    const req = await ask(g1, g2, desk1);                                                           // asking stays open to those who look after profiles
    await code(call('POST', `/v1/guest-merges/${req.id}/approve`, desk2, {}), 403, 'PERMISSION_DENIED');
    const gmA = await staff(wA, 'general_manager');                                                  // may merge guests, but only at branch A
    const refused = await code(call('POST', `/v1/guest-merges/${req.id}/approve`, gmA, {}), 403, 'MERGE_NOT_ALLOWED_THERE');
    expect(refused.branches).toHaveLength(1);
    expect((await adminDb.selectFrom('reservation').select('guest_id').where('id', '=', r2.id).executeTakeFirstOrThrow()).guest_id).toBe(g2);
    const gmB = await staff(wB, 'general_manager');
    const done = await ok(call('POST', `/v1/guest-merges/${req.id}/approve`, gmB, {}));
    expect(done.status).toBe('DONE');
    expect((await adminDb.selectFrom('reservation').select('guest_id').where('id', '=', r2.id).executeTakeFirstOrThrow()).guest_id).toBe(g1);
    const audit = await adminDb.selectFrom('audit_log').select(['before', 'after']).where('action', '=', 'guest.merge').where('resource_id', '=', g1).executeTakeFirstOrThrow();
    expect((audit.before as any).merged).toMatchObject({ id: g2, fullName: 'Branch Bilqees', nationality: 'PK', residency: 'RESIDENT' });
    expect((audit.before as any).kept.id).toBe(g1);
    expect((audit.after as any).ids.reservation).toEqual([r2.id]);                                  // which rows moved, to put a mistake right by hand
    expect(r1.id).not.toBe(r2.id);
  });

  it('can be withdrawn by the person who asked, which frees the two profiles for another request', async () => {
    const a = await guest({ fullName: 'Withdraw Wali', phone: '03009980001' });
    const b = await twin('Withdraw Wali', '0300-9980001');
    const req = await ask(a, b);
    const w = await ok(call('POST', `/v1/guest-merges/${req.id}/reject`, O(), { note: 'Asked by mistake' }));
    expect(w.status).toBe('WITHDRAWN');
    const row = await adminDb.selectFrom('guest_merge').select(['status', 'decided_by', 'decided_at', 'decision_note']).where('id', '=', req.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'WITHDRAWN', decided_by: null, decision_note: 'Asked by mistake' });
    expect(row.decided_at).not.toBeNull();
    expect((await adminDb.selectFrom('audit_log').select('action').where('action', '=', 'guest.merge.withdraw').where('resource_id', '=', a).execute())).toHaveLength(1);
    await ask(a, b);                                                                                  // no longer blocked by a pending request
    expect((await ok(call('GET', '/v1/guest-merges?status=WITHDRAWN', O()))).items.map((m: any) => m.id)).toContain(req.id);
  });
});

describe('what the kept profile takes', () => {
  it('a foreign nationality comes with non-resident pricing', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const a = (await ok(call('POST', '/v1/guests', O(), { fullName: 'Resident Rehan', phone: '03009980021' }), 201)).id as string;
    const b = (await ok(call('POST', '/v1/guests', O(), { fullName: 'Resident Rehan', phone: '03009980022', nationality: 'GB', allowDuplicate: true }), 201)).id as string;
    expect((await ok(call('GET', `/v1/guests/${a}`, O()))).residency).toBe('RESIDENT');
    await merge(w, a, b);
    expect(await ok(call('GET', `/v1/guests/${a}`, O()))).toMatchObject({ nationality: 'GB', residency: 'NON_RESIDENT' });
    const keepsOwn = await guest({ fullName: 'Own Nationality', phone: '03009980023' });               // a kept profile with its own nationality keeps it, and its residency
    const other = await twin('Own Nationality', '0300-9980024', { nationality: 'GB' });
    await merge(w, keepsOwn, other);
    expect(await ok(call('GET', `/v1/guests/${keepsOwn}`, O()))).toMatchObject({ nationality: 'PK', residency: 'RESIDENT' });
  });

  it('a company and job title come with it, and the merge\'s record keeps both profiles\' own', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const co = await ok(call('POST', '/v1/companies', O(), { name: 'Merge Textiles' }), 201);
    const a = await twin('Company Kamran', '0300-9980091'); const b = await twin('Company Kamran', '0300-9980092');
    const vb = (await ok(call('GET', `/v1/guests/${b}`, O()))).version;
    await ok(call('PATCH', `/v1/guests/${b}`, O(), { companyId: co.id, designation: 'Finance Director', version: vb }));
    await merge(w, a, b);
    expect(await ok(call('GET', `/v1/guests/${a}`, O()))).toMatchObject({ companyId: co.id, designation: 'Finance Director' });
    const audit = await adminDb.selectFrom('audit_log').select('before').where('action', '=', 'guest.merge').where('resource_id', '=', a).executeTakeFirstOrThrow();
    expect((audit.before as any).merged).toMatchObject({ id: b, companyId: co.id, designation: 'Finance Director' });
    expect((audit.before as any).kept).toMatchObject({ id: a, companyId: null, designation: null });
  });

  it('the guest\'s latest consent answer, whichever profile it was given on', async () => {
    const w = await hotel();
    const a = await guest({ fullName: 'Consent Kiran', phone: '03009980031' });
    const b = await twin('Consent Kiran', '0300-9980031');
    at('2026-11-02', '10:00');
    await ok(call('PUT', `/v1/guests/${a}/consent`, O(), { channel: 'WHATSAPP', purpose: 'MARKETING', granted: true, source: 'ASKED_AT_DESK' }));
    await ok(call('PUT', `/v1/guests/${b}/consent`, O(), { channel: 'EMAIL', purpose: 'MARKETING', granted: false, source: 'ASKED_AT_DESK' }));
    at('2026-11-03', '10:00');
    await ok(call('PUT', `/v1/guests/${b}/consent`, O(), { channel: 'WHATSAPP', purpose: 'MARKETING', granted: false, source: 'GUEST_REQUEST' }));
    await ok(call('PUT', `/v1/guests/${a}/consent`, O(), { channel: 'EMAIL', purpose: 'MARKETING', granted: true, source: 'GUEST_FORM' }));
    at('2026-11-03', '11:00');
    await merge(w, a, b);
    const c = Object.fromEntries((await profile(a)).consent.map((x: any) => [`${x.channel}:${x.purpose}`, [x.granted, x.source]]));
    expect(c['WHATSAPP:MARKETING']).toEqual([false, 'GUEST_REQUEST']);      // the newer opt-out on the merged profile
    expect(c['EMAIL:MARKETING']).toEqual([true, 'GUEST_FORM']);             // the kept profile's own newer answer
  });

  it('chains end at the profile finally kept, and waiting-list entries move with a merge', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04');
    const A = await guest({ fullName: 'Chain Aamir', phone: '03009980041' });
    const B = await guest({ fullName: 'Chain Babar', phone: '03009980042' });
    const C = await guest({ fullName: 'Chain Chaudhry', phone: '03009980043' });
    const e = await ok(call('POST', u(w, 'waitlist'), O(), { guestId: B, arrival: '2026-11-10', departure: '2026-11-11' }), 201);
    await merge(w, A, B);
    expect((await adminDb.selectFrom('waitlist_entry').select('guest_id').where('id', '=', e.id).executeTakeFirstOrThrow()).guest_id).toBe(A);
    await merge(w, C, A);
    expect([(await ok(call('GET', `/v1/guests/${B}`, O()))).mergedInto, (await ok(call('GET', `/v1/guests/${A}`, O()))).mergedInto]).toEqual([C, C]);
    const late = await book(w, { guestId: B, arrival: '2026-11-08', departure: '2026-11-09' });
    expect((await K.detail(w, late.id)).guest.id).toBe(C);
    expect((await adminDb.selectFrom('waitlist_entry').select('guest_id').where('id', '=', e.id).executeTakeFirstOrThrow()).guest_id).toBe(C);
  });
});

describe('the spending on a profile', () => {
  it('leaves out tax: a taxed charge reversed counts nothing', async () => {
    const w = await hotel();
    const accId = await addUser(K.k.T.tenantId, 'accountant@gmc.test'); await assignRole(K.k.T.tenantId, accId, 'accountant', 'TENANT', null);
    const c = await ok(call('POST', '/v1/tax/codes', as(K.k.T.tenantId, accId, { mfa: true }), { code: 'GMC-FNB', name: 'FnB (test)', jurisdiction: 'GMC-R1', version: { rateBp: 500, appliesTo: ['FNB'], effectiveFrom: '2026-01-01' } }), 201);
    await ok(call('POST', `/v1/tax/versions/${c.version.id}/approve`, OM(), { advisorRef: 'TEST-ADVISOR-1', legalBasis: 'Test fixture, not law' }));
    await ok(call('PUT', u(w, 'tax-jurisdiction'), OM(), { jurisdiction: 'GMC-R1' }));
    await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const g = await guest();
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['101']!);
    const fid = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.id as string;
    const ch = await ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode: 'FNB', amount: '1000.00', description: 'Dinner' }), 201);
    expect((await profile(g)).summary.spend.total.amount).toBe('1000.00');
    await ok(call('POST', u(w, `folios/${fid}/postings/${ch.postingId}/reverse`), OM(), { reason: 'Wrong room' }));
    expect((await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).postings.map((p: any) => p.txnCode)).toContain('TAX');
    expect((await profile(g)).summary.spend.total.amount).toBe('0.00');
  });

  it('counts a charge once when its company billing is cancelled', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '15:00');
    const co = await ok(call('POST', '/v1/companies', OM(), { name: 'GMC Acme Ltd', ntn: '7654321-8', creditLimit: '100000', termsDays: 30 }), 201);
    const g = await guest();
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['101']!);
    const fid = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode: 'LAUNDRY', amount: '3000.00', description: 'Suits' }), 201);
    const item = (await ok(call('POST', u(w, `reservations/${r.id}/bill-to-company`), O(), { companyId: co.id }, key()), 201)).item;
    expect((await profile(g)).summary.spend.total.amount).toBe('3000.00');
    await ok(call('POST', u(w, `ar-items/${item.id}/void`), OM(), { reason: 'Billed in error' }));
    expect((await profile(g)).summary.spend.total.amount).toBe('3000.00');
  });

  it('counts a charge once when its move to the group bill is taken back', async () => {
    const w = await hotel(); await setBd(w, '2026-11-02'); at('2026-11-02', '10:00');
    const grp = await ok(call('POST', u(w, 'groups'), O(), { name: 'GMC party', contactName: 'Asad Malik', cutoffDate: '2026-11-10', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-12', departure: '2026-11-14', rooms: 2 }] }), 201);
    const g = await guest();
    const q = await quote(w, { arrival: '2026-11-12', departure: '2026-11-14' });
    const res = (await ok(call('POST', u(w, `groups/${grp.id}/reservations`), O(), { guestId: g, source: 'PHONE', lines: [{ quoteToken: q }] }, key()), 201)).id as string;
    const cashierId = await addUser(K.k.T.tenantId, 'cashier@gmc.test'); await assignRole(K.k.T.tenantId, cashierId, 'cashier', 'PROPERTY', w.pid); const cashier = as(K.k.T.tenantId, cashierId);
    await ok(call('POST', u(w, 'cashier/sessions'), cashier, { openingFloat: '0' }), 201);
    await ok(call('POST', u(w, `reservations/${res}/payments`), cashier, { method: 'CASH', amount: '1000' }, key()), 201);
    const fid = (await ok(call('GET', u(w, `reservations/${res}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode: 'MISC', amount: '4000.00', description: 'Extras' }), 201);
    const t = await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers`), O(), { reservationId: res }), 201);
    expect((await profile(g)).summary.spend.total.amount).toBe('4000.00');
    await ok(call('POST', u(w, `groups/${grp.id}/bill/transfers/${t.id}/undo`), O(), { reason: 'Guest pays himself' }), 201);
    expect((await profile(g)).summary.spend.total.amount).toBe('4000.00');
  });

  it('leaves out cash paid out for the guest', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05'); at('2026-11-05', '14:00');
    const g = await guest();
    const r = await book(w, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['101']!);
    const fid = (await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(w, `folios/${fid}/charges`), O(), { txnCode: 'LAUNDRY', amount: '800.00', description: 'Shirts' }), 201);
    await ok(call('POST', u(w, 'cashier/sessions'), O(), { openingFloat: '5000' }), 201);
    await ok(call('POST', u(w, `reservations/${r.id}/paid-outs`), O(), { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }, key()), 201);
    expect((await profile(g)).summary.spend.total.amount).toBe('800.00');
  });

  it('shows a branch-scoped user only the stays and spending at their branches', async () => {
    const wA = await hotel(); const wB = await hotel(); await setBd(wB, '2026-11-05'); at('2026-11-05', '15:00');
    const g = await guest();
    const r = await book(wB, { guestId: g, arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(wB, r, wB.room['101']!);
    const fid = (await ok(call('GET', u(wB, `reservations/${r.id}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(wB, `folios/${fid}/charges`), O(), { txnCode: 'LAUNDRY', amount: '2500.00', description: 'Suits' }), 201);
    const seenAtA = (await profile(g, await staff(wA, 'front_desk_agent'))).summary;
    expect(seenAtA).toMatchObject({ stays: 0, onlyBranches: true, spend: { total: { amount: '0.00' } } });
    const seenAtB = (await profile(g, await staff(wB, 'front_desk_agent'))).summary;
    expect(seenAtB).toMatchObject({ stays: 1, onlyBranches: true });
    expect(Number(seenAtB.spend.total.amount)).toBeGreaterThanOrEqual(2500);
    const owner = (await profile(g)).summary;                                                      // a business-wide user sees every branch
    expect(owner).toMatchObject({ stays: 1, onlyBranches: false, spend: { total: { amount: seenAtB.spend.total.amount } } });
  });
});
