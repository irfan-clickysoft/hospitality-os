import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { RevenueProtectScheduler } from '../src/revenue-protect/followup.service.js';
import { OTA_MAY_NOT_ASK } from '../src/revenue-protect/terms.service.js';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

const MIN = 60_000, HOUR = 60 * MIN;
/** 10:00 in Karachi on the hotel's first business day: arrivals on 5 November are four days away. */
const T0 = Date.parse('2026-11-01T05:00:00Z');
let app: NestFastifyApplication, T: Awaited<ReturnType<typeof provision>>, B: Awaited<ReturnType<typeof provision>>, h: Hotel, n = 0;
let GM: Record<string, string>, GMM: Record<string, string>, DESK: Record<string, string>, CASHIER: Record<string, string>;

const rp = (tail: string) => h.u(`revenue-protect/${tail}`);
const view = (id: string, who = h.O) => h.ok(h.call('GET', rp(`bookings/${id}`), undefined, who));
const pay = (id: string, amount: string) => h.call('POST', h.u(`reservations/${id}/payments`), { kind: 'DEPOSIT', method: 'CASH', amount }, { ...h.O, 'idempotency-key': `rp-${++n}-${Date.now()}` });
const ota = (ref: string, o: { arrival?: string; departure?: string } = {}) => h.book({ ...o, body: { source: 'OTA_BOOKING_COM', externalRef: ref } });
const profile = (body: Record<string, unknown>) => h.call('PUT', rp('channels/OTA_BOOKING_COM'), { collection: 'PROPERTY_COLLECTS', offPlatformRequests: 'UNCONFIRMED', cardReplacementHours: 24, noShowReportHours: 48, ...body }, h.OM);
const FULL = { key: 'full-prepay', name: 'Full prepayment', conditions: { sources: ['PHONE'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 12 } } };
const followUp = (o: Record<string, unknown> = {}) => h.call('PUT', rp('settings'), { followUp: { active: true, autoEmail: false, minGapMinutes: 60, highValueMinor: '10000000', extendedStayNights: 7, peak: [], workflows: {}, ...o } }, h.OM);
const round = async (at: number) => { testClock.set(at); return app.get(RevenueProtectScheduler).round(); };
const tasks = async (id: string) => ((await view(id)).tasks as Array<{ stepKey: string; action: string; status: string; skipReason: string | null }>).map((t) => `${t.stepKey}:${t.status}${t.skipReason ? `:${t.skipReason}` : ''}`);

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'rvp'); B = await provision(app, 'rvp-other');
  testClock.set(T0);
  h = await hotel(app, T, { std: 30, depositNights: 1 });
  await h.openCash();
  const gm = await addUser(T.tenantId, 'gm@rvp.test'); await assignRole(T.tenantId, gm, 'general_manager', 'PROPERTY', h.pid);
  GM = as(T.tenantId, gm); GMM = as(T.tenantId, gm, { mfa: true });
  const desk = await addUser(T.tenantId, 'desk@rvp.test'); await assignRole(T.tenantId, desk, 'front_desk_agent', 'PROPERTY', h.pid); DESK = as(T.tenantId, desk, { mfa: true });
  const cashier = await addUser(T.tenantId, 'cash@rvp.test'); await assignRole(T.tenantId, cashier, 'cashier', 'PROPERTY', h.pid); CASHIER = as(T.tenantId, cashier, { mfa: true });
});
beforeEach(() => { testClock.set(T0); });
afterAll(async () => { testClock.reset(); await app.close(); });

describe('payment terms kept with each booking', () => {
  it('without a policy or an OTA profile the terms are the rate plan’s own deposit rule, exactly as before', async () => {
    const b = await h.book();
    const v = await view(b.id);
    expect(v.required).toEqual({ amount: '10000.00', currency: 'PKR' });                       // one night of two, as the rate plan says
    expect(v.terms).toHaveLength(1);
    expect(v.terms[0]).toMatchObject({ version: 1, reason: 'BOOKED', basis: 'RATE_PLAN', responsibility: 'GUEST_PAYS_PROPERTY', required: { amount: '10000.00' } });
    expect(new Date(v.deadline).getTime()).toBe(T0 + 24 * HOUR);
    expect(v.assurance.status).toBe('DEPOSIT_PENDING');
    expect(v.assurance.reasons.length).toBeGreaterThan(0);
    expect(v.risk.factors.map((f: { factor: string }) => f.factor)).not.toContain('PRIOR_NO_SHOW');
  });

  it('a policy is drafted by one person and published by another; it applies to new bookings only, and is never changed once published', async () => {
    const before = await h.book();
    const d = await h.ok(h.call('POST', rp('policies'), FULL, GM));
    await h.refused(h.call('POST', rp(`policies/${d.id}/publish`), undefined, GMM), 403, 'SAME_PERSON');
    await h.refused(h.call('POST', rp(`policies/${d.id}/publish`), undefined, h.O), 403, 'MFA_REQUIRED');           // publishing needs a fresh second factor
    await h.refused(h.call('POST', rp(`policies/${d.id}/publish`), undefined, DESK), 403, 'PERMISSION_DENIED');
    await h.ok(h.call('POST', rp(`policies/${d.id}/publish`), undefined, h.OM));
    await h.refused(h.call('PUT', rp(`policies/${d.id}`), { ...FULL, key: undefined, name: 'Changed' }, GM), 409, 'NOT_A_DRAFT');
    await h.refused(h.call('DELETE', rp(`policies/${d.id}`), undefined, GM), 409, 'NOT_A_DRAFT');

    const after = await h.book();
    const v = await view(after.id);
    expect(v.terms[0]).toMatchObject({ basis: 'POLICY', required: { amount: '20000.00' } });                     // the whole stay
    expect(v.terms[0].detail.policy).toMatchObject({ key: 'full-prepay', version: 1 });
    expect(new Date(v.deadline).getTime()).toBe(T0 + 12 * HOUR);
    expect((await view(before.id)).terms).toEqual([expect.objectContaining({ version: 1, basis: 'RATE_PLAN', required: { amount: '10000.00', currency: 'PKR' } })]);

    // a walk-in-like booking from another source is not caught by it
    expect((await view((await h.book({ body: { source: 'WHATSAPP' } })).id)).terms[0].basis).toBe('RATE_PLAN');

    // version 2 replaces version 1 once published; bookings made under version 1 keep it
    const d2 = await h.ok(h.call('POST', rp('policies'), { ...FULL, requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 12 } } }, GM));
    expect(d2.version).toBe(2);
    await h.refused(h.call('POST', rp('policies'), FULL, GM), 409, 'DRAFT_EXISTS');
    await h.ok(h.call('POST', rp(`policies/${d2.id}/publish`), undefined, h.OM));
    const list = (await h.ok(h.call('GET', rp('policies')))).items as Array<{ key: string; version: number; status: string; bookings: number }>;
    expect(list.filter((p) => p.key === 'full-prepay').map((p) => [p.version, p.status])).toEqual([[2, 'PUBLISHED'], [1, 'RETIRED']]);
    expect(list.find((p) => p.version === 1)!.bookings).toBe(1);
    expect((await view((await h.book()).id)).required.amount).toBe('10000.00');
    expect((await view(after.id)).terms[0].detail.policy.version).toBe(1);

    const p2 = list.find((p) => p.version === 2)! as unknown as { id: string };
    await h.ok(h.call('POST', rp(`policies/${p2.id}/retire`), undefined, h.OM));
    expect((await view((await h.book()).id)).terms[0].basis).toBe('RATE_PLAN');
  });

  it('whoever changes a draft is one of its makers: a second manager cannot rewrite a colleague’s draft and publish it alone', async () => {
    const agentRule = { key: 'agent-rule', name: 'Agents pay in full', conditions: { sources: ['TRAVEL_AGENT'] }, requirement: { method: 'FULL', due: { at: 'BOOKING', withinHours: 12 } } };
    const d = await h.ok(h.call('POST', rp('policies'), agentRule, GM));
    // the owner rewrites the general manager's draft completely, then tries to put it in force
    await h.ok(h.call('PUT', rp(`policies/${d.id}`), { name: 'Agents pay the first night', priority: 50, conditions: { sources: ['TRAVEL_AGENT', 'WEBSITE'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 12 } } }, h.OM));
    await h.refused(h.call('POST', rp(`policies/${d.id}/publish`), undefined, h.OM), 403, 'SAME_PERSON');
    await h.refused(h.call('POST', rp(`policies/${d.id}/publish`), undefined, GMM), 403, 'SAME_PERSON');                      // nor its author
    const listed = ((await h.ok(h.call('GET', rp('policies')))).items as Array<{ id: string; editedBy: string[]; mine: boolean }>).find((p) => p.id === d.id)!;
    expect(listed.editedBy).toHaveLength(1);
    expect(listed.mine).toBe(true);                                                                                          // the owner's screen offers no Publish button
    // the database holds the same rule, whatever the service does
    const owner = (await adminDb.selectFrom('payment_policy').select('edited_by').where('id', '=', d.id).executeTakeFirstOrThrow()).edited_by;
    await expect(adminDb.updateTable('payment_policy').set({ status: 'PUBLISHED', published_by: owner[0]!, published_at: new Date() }).where('id', '=', d.id).execute()).rejects.toThrow(/payment_policy_checker_not_editor/);
    // a third manager, who neither drafted nor changed it, publishes what it now says
    const gm2 = await addUser(T.tenantId, 'gm2@rvp.test'); await assignRole(T.tenantId, gm2, 'general_manager', 'PROPERTY', h.pid);
    await h.ok(h.call('POST', rp(`policies/${d.id}/publish`), undefined, as(T.tenantId, gm2, { mfa: true })));
    const row = await adminDb.selectFrom('payment_policy').select(['status', 'name', 'published_by']).where('id', '=', d.id).executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'PUBLISHED', name: 'Agents pay the first night', published_by: gm2 });
    await h.ok(h.call('POST', rp(`policies/${d.id}/retire`), undefined, h.OM));
  });

  it('a booking made in the evening for that night is given the fair window, never a deadline before it was made', async () => {
    const d = await h.ok(h.call('POST', rp('policies'), { key: 'crs-first-night', name: 'CRS first night', conditions: { sources: ['CRS'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 24 }, lateBookingHours: 3 } }, GM));
    await h.ok(h.call('POST', rp(`policies/${d.id}/publish`), undefined, h.OM));
    await h.businessDate('2026-11-05');
    try {
      testClock.set(Date.parse('2026-11-05T15:00:00Z'));                                                                // 20:00 in Karachi; check-in was at 14:00
      const b = await h.book({ arrival: '2026-11-05', departure: '2026-11-06', body: { source: 'CRS' } });
      const v = await view(b.id);
      expect(v.deadline).toBe('2026-11-05T18:00:00.000Z');                                                               // three hours after booking
      expect(v.assurance.status).not.toBe('OVERDUE');
      expect(v.risk.factors.map((f: { factor: string }) => f.factor)).not.toContain('PAYMENT_OVERDUE');
    } finally { await h.businessDate('2026-11-01'); testClock.set(T0); await h.ok(h.call('POST', rp(`policies/${d.id}/retire`), undefined, h.OM)); }
  });

  it('a deadline counted from the booking is kept as set, and a company-credit policy does not hold a booking that names no company', async () => {
    const quick = await h.ok(h.call('POST', rp('policies'), { key: 'website-hour', name: 'Website, within the hour', conditions: { sources: ['WEBSITE'] }, requirement: { method: 'FIRST_NIGHT', due: { at: 'BOOKING', withinHours: 1 }, lateBookingHours: 24 } }, GM));
    await h.ok(h.call('POST', rp(`policies/${quick.id}/publish`), undefined, h.OM));
    const credit = await h.ok(h.call('POST', rp('policies'), { key: 'corporate-credit', name: 'Companies on credit', priority: 5, conditions: { sources: ['CORPORATE'] }, requirement: { method: 'CORPORATE_CREDIT', due: { at: 'BOOKING', withinHours: 24 } } }, GM));
    await h.ok(h.call('POST', rp(`policies/${credit.id}/publish`), undefined, h.OM));
    try {
      const w = await h.book({ arrival: '2026-11-20', departure: '2026-11-21', body: { source: 'WEBSITE' } });
      expect((await view(w.id)).deadline).toBe(new Date(T0 + HOUR).toISOString());                                     // within the hour, as the policy says: the booking was not late
      // a corporate booking with no company named: the rate plan's advance applies and the guest is asked for it, not nobody
      const c = await h.book({ arrival: '2026-11-20', departure: '2026-11-21', body: { source: 'CORPORATE' } });
      const v = await view(c.id);
      expect(v.required.amount).toBe('10000.00');
      expect(v.terms[0]).toMatchObject({ basis: 'RATE_PLAN', responsibility: 'GUEST_PAYS_PROPERTY' });
      expect(v.assurance.status).toBe('DEPOSIT_PENDING');
      const stored = await adminDb.selectFrom('reservation_payment_terms').select('terms').where('reservation_id', '=', c.id).executeTakeFirstOrThrow();
      expect((stored.terms as { explanation: Array<{ code: string }> }).explanation.map((e) => e.code)).toContain('CORPORATE_CREDIT_NEEDS_COMPANY');
    } finally {
      for (const id of [quick.id, credit.id]) await h.ok(h.call('POST', rp(`policies/${id}/retire`), undefined, h.OM));
    }
  });
  it('a change to the booking applies its own version of the policy again, never a newer one', async () => {
    const d = await h.ok(h.call('POST', rp('policies'), { ...FULL, key: 'half', requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 12 } } }, GM));
    await h.ok(h.call('POST', rp(`policies/${d.id}/publish`), undefined, h.OM));
    try {
    const b = await h.book();
    expect((await view(b.id)).required.amount).toBe('10000.00');
    const line = (await h.ok(h.call('GET', h.u(`reservations/${b.id}`)))).lines[0];
    await h.ok(h.call('PATCH', h.u(`reservations/${b.id}/rooms/${line.id}`), { departure: '2026-11-09', version: line.version, reason: 'Staying two nights more' }));
    const v = await view(b.id);
    expect(v.required.amount).toBe('20000.00');                                                                  // half of four nights
    expect(v.terms.map((t: { version: number; reason: string }) => [t.version, t.reason])).toEqual([[2, 'MODIFIED'], [1, 'BOOKED']]);
    expect(v.terms[0].detail.policy.key).toBe('half');
    } finally { await h.ok(h.call('POST', rp(`policies/${d.id}/retire`), undefined, h.OM)); }
  });

  it('refuses card guarantees no provider is approved for, and policies outside the plan', async () => {
    const card = await h.refused(h.call('POST', rp('policies'), { ...FULL, key: 'card', requirement: { method: 'CARD_GUARANTEE', due: { at: 'BOOKING', withinHours: 1 } } }, GM), 422, 'POLICY_INVALID');
    expect(card.problems[0].code).toBe('CAPABILITY_NOT_APPROVED');
    await adminDb.insertInto('revenue_protect_plan').values({ tenant_id: T.tenantId, tier: 'BASIC', set_by: T.ownerUserId }).execute();
    try {
      await h.refused(h.call('POST', rp('policies'), { ...FULL, key: 'basic-plan' }, GM), 403, 'NOT_IN_PLAN');
      expect((await h.ok(h.call('GET', rp('settings')))).plan).toEqual({ tier: 'BASIC', features: ['RP_PAYMENT_LINKS'] });
      await h.refused(h.call('GET', rp('no-shows')), 403, 'NOT_IN_PLAN');
      // without risk levels in the plan the queue still lists the bookings, ordered by deadline, with no risk shown
      const q = await h.ok(h.call('GET', rp('attention')));
      expect(q.items.length).toBeGreaterThan(0);
      expect(q.items.every((i: { risk: unknown }) => i.risk === null)).toBe(true);
      expect(q.summary.high + q.summary.critical).toBe(0);
      await adminDb.updateTable('revenue_protect_plan').set({ tier: 'PROFESSIONAL' }).where('tenant_id', '=', T.tenantId).execute();
      await h.refused(h.call('POST', rp('policies'), { ...FULL, key: 'every-branch', allBranches: true }, h.OM), 403, 'NOT_IN_PLAN');
      expect((await h.ok(h.call('GET', rp('no-shows')))).items).toBeDefined();
    } finally { await adminDb.deleteFrom('revenue_protect_plan').where('tenant_id', '=', T.tenantId).execute(); }
  });

  it('the simulator prices a booking as it would be booked, shows which policies matched and why, and saves nothing', async () => {
    const d = await h.ok(h.call('POST', rp('policies'), { ...FULL, key: 'long-stay', name: 'Long stays', conditions: { minNights: 3 }, requirement: { method: 'NIGHTS', nights: 2, due: { at: 'BEFORE_ARRIVAL', days: 1 } } }, GM));
    const plan = (await h.ok(h.call('GET', h.u('rate-plans')))).items[0].id;
    const sim = (nights: string, draftId?: string) => h.ok(h.call('POST', rp('policies/simulate'), { roomTypeId: h.rt.STD, ratePlanId: plan, arrival: '2026-11-10', departure: nights, source: 'PHONE', channel: 'PHONE', ...(draftId ? { draftId } : {}) }), 200);
    const short = await sim('2026-11-11', d.id), long = await sim('2026-11-14', d.id);
    expect(short.terms.basis).toBe('RATE_PLAN');
    expect(short.candidates.find((c: { key: string }) => c.key === 'long-stay')).toMatchObject({ matched: false, failed: ['minNights'], draft: true });
    expect(long.terms).toMatchObject({ basis: 'POLICY', requiredMinor: '2000000' });
    expect(long.candidates.find((c: { key: string }) => c.key === 'long-stay')).toMatchObject({ matched: true, winner: true });
    expect((await sim('2026-11-14')).terms.basis).toBe('RATE_PLAN');                                             // the draft is not in force
    expect(await adminDb.selectFrom('reservation_payment_terms').select('reservation_id').where('policy_id', '=', d.id).execute()).toEqual([]);
    await h.ok(h.call('DELETE', rp(`policies/${d.id}`), undefined, GM));
  });

  it('prices a company’s booking for the desk too, and refuses someone who may not choose a company', async () => {
    const plan = (await h.ok(h.call('GET', h.u('rate-plans')))).items[0].id;
    const company = await h.ok(h.call('POST', '/v1/companies', { name: 'Simulated Ltd', ntn: '7654321-0', creditLimit: '100000', termsDays: 30 }, h.OM), 201);
    const body = { roomTypeId: h.rt.STD, ratePlanId: plan, arrival: '2026-11-10', departure: '2026-11-12', source: 'CORPORATE', channel: 'CORPORATE' };
    const refused = await h.call('POST', rp('policies/simulate'), { ...body, companyId: company.id }, CASHIER);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: 'PERMISSION_DENIED', permission: 'company.choose' });
    expect((await h.ok(h.call('POST', rp('policies/simulate'), body, CASHIER))).stayTotal).toBeDefined();
    for (const who of [DESK, GM]) expect((await h.ok(h.call('POST', rp('policies/simulate'), { ...body, companyId: company.id }, who))).stayTotal).toBeDefined();
  });
});

describe('OTA bookings and payment requests', () => {
  it('never asks for money the OTA takes, where its contract forbids it, or before anyone has checked or saved its terms', async () => {
    // the branch has not saved its terms with this OTA: the rate plan's advance, as before, but its guest is not asked directly until a manager saves them
    await adminDb.deleteFrom('channel_payment_profile').where('property_id', '=', h.pid).execute();
    const unsaved = await ota('BDC-099');
    const u = await view(unsaved.id);
    expect(u.required.amount).toBe('10000.00');
    expect(u.terms[0]).toMatchObject({ responsibility: 'PAY_AT_PROPERTY' });
    expect(u.mayAsk).toEqual({ ok: false, code: 'OTA_TERMS_UNCONFIRMED', from: null });
    await h.refused(h.call('POST', h.u(`reservations/${unsaved.id}/online-payments`), {}), 409, 'OTA_TERMS_UNCONFIRMED');

    await h.ok(profile({ collection: 'OTA_COLLECTS', offPlatformRequests: 'NOT_ALLOWED' }));
    const collected = await ota('BDC-100');
    const v = await view(collected.id);
    expect(v.required.amount).toBe('0.00');
    expect(v.assurance.status).toBe('OTA_COLLECTED');
    expect(v.terms[0]).toMatchObject({ responsibility: 'OTA_COLLECTED' });
    await h.refused(h.call('POST', h.u(`reservations/${collected.id}/online-payments`), {}), 409, 'OTA_COLLECTS');

    await h.ok(profile({}));
    const unchecked = await ota('BDC-101');
    expect((await view(unchecked.id)).mayAsk).toEqual({ ok: false, code: 'OTA_TERMS_UNCONFIRMED', from: null });
    await h.refused(h.call('POST', h.u(`reservations/${unchecked.id}/online-payments`), {}), 409, 'OTA_TERMS_UNCONFIRMED');
    await h.ok(profile({ offPlatformRequests: 'NOT_ALLOWED' }));
    await h.refused(h.call('POST', h.u(`reservations/${unchecked.id}/online-payments`), {}), 409, 'OTA_FORBIDS_REQUESTS');

    // allowing it needs a note of where the contract says so, and records who checked
    expect((await profile({ offPlatformRequests: 'ALLOWED' })).statusCode).toBe(400);
    expect((await profile({ offPlatformRequests: 'ALLOWED', termsNote: '  ' })).statusCode).toBe(400);
    const saved = await h.ok(profile({ offPlatformRequests: 'ALLOWED', termsNote: 'Agreement clause 4.2: property may send payment links' }));
    expect(saved.channels.find((c: { source: string }) => c.source === 'OTA_BOOKING_COM')).toMatchObject({ offPlatformRequests: 'ALLOWED', termsCheckedBy: expect.any(String) });
    // the rate plan has no cancellation rule, so the guest may cancel free of charge until arrival: a flexible OTA booking is not asked before then
    const wait = (await view(unchecked.id)).mayAsk;
    expect(wait).toMatchObject({ ok: false, code: 'NOT_BEFORE_FREE_CANCEL_END' });
    // a booking made before the terms were saved waits for its free cancellation to end too, worked out from the booking as it is now
    expect((await view(unsaved.id)).mayAsk).toEqual({ ok: false, code: 'NOT_BEFORE_FREE_CANCEL_END', from: wait.from });
    await h.refused(h.call('POST', h.u(`reservations/${unchecked.id}/online-payments`), {}), 409, 'NOT_BEFORE_FREE_CANCEL_END');
    testClock.set(new Date(wait.from).getTime() + MIN);
    expect((await view(unchecked.id)).mayAsk).toEqual({ ok: true });
    expect((await view(unsaved.id)).mayAsk).toEqual({ ok: true });
    testClock.set(T0);
    expect((await h.call('PUT', rp('channels/OTA_BOOKING_COM'), { collection: 'OTA_COLLECTS', offPlatformRequests: 'UNCONFIRMED', cardReplacementHours: 24, noShowReportHours: 48 }, GM)).statusCode).toBe(200);
    expect((await h.call('PUT', rp('channels/WALK_IN'), { collection: 'OTA_COLLECTS', offPlatformRequests: 'UNCONFIRMED', cardReplacementHours: 24, noShowReportHours: 48 }, h.OM)).statusCode).toBe(400);
    expect((await h.call('PUT', rp('channels/OTA_BOOKING_COM'), { collection: 'OTA_COLLECTS', offPlatformRequests: 'UNCONFIRMED', cardReplacementHours: 24, noShowReportHours: 48 }, DESK)).statusCode).toBe(403);
    await h.ok(profile({}));
  });
  it('never asks the guest of an OTA that pays the hotel with a virtual card, even where its terms allow asking', async () => {
    await h.ok(h.call('PUT', rp('channels/OTA_AGODA'), { collection: 'VIRTUAL_CARD', offPlatformRequests: 'ALLOWED', termsNote: 'Agoda agreement: links allowed', cardReplacementHours: 24, noShowReportHours: 48 }, h.OM));
    const b = await h.book({ body: { source: 'OTA_AGODA', externalRef: 'AG-500' } });
    const v = await view(b.id);
    expect(v.required.amount).toBe('0.00');
    expect(v.assurance.status).toBe('OTA_COLLECTED');
    expect(v.terms[0]).toMatchObject({ responsibility: 'OTA_COLLECTED' });
    expect(v.mayAsk).toMatchObject({ ok: false, code: 'OTA_COLLECTS' });
    testClock.set(Date.parse('2026-11-05T10:00:00Z'));                                                                  // free cancellation has ended
    await h.refused(h.call('POST', h.u(`reservations/${b.id}/online-payments`), {}), 409, 'OTA_COLLECTS');
    // the automatic deposit rule and follow-up use the same rule over many bookings
    const r = await sql<{ no: boolean }>`SELECT ${OTA_MAY_NOT_ASK} AS no FROM reservation r WHERE r.id = ${b.id}`.execute(adminDb);
    expect(r.rows[0]!.no).toBe(true);
    await adminDb.deleteFrom('channel_payment_profile').where('property_id', '=', h.pid).where('source', '=', 'OTA_AGODA').execute();
  });
});

describe('refundability as billing charges it', () => {
  it('a rate free to cancel until check-in time is flexible: its OTA guest is not asked before then, and cancelling before arrival costs nothing', async () => {
    const { id: plan, version } = (await h.ok(h.call('GET', h.u('rate-plans')))).items[0];
    const changed = await h.ok(h.call('PATCH', h.u(`rate-plans/${plan}`), { cancellationRule: { freeUntilHoursBefore: 0, feeType: 'PERCENT', feeValue: 10000 }, version }));
    try {
      await h.ok(profile({ offPlatformRequests: 'ALLOWED', termsNote: 'Agreement clause 4.2: property may send payment links' }));
      const b = await ota('BDC-0H', { arrival: '2026-11-20', departure: '2026-11-21' });
      const stored = await adminDb.selectFrom('reservation_payment_terms').select(['terms', 'request_from']).where('reservation_id', '=', b.id).executeTakeFirstOrThrow();
      expect((stored.terms as { refundability: string }).refundability).toBe('FLEXIBLE');
      expect(new Date(stored.request_from!).toISOString()).toBe('2026-11-20T09:00:00.000Z');                            // 14:00 in Karachi on the day of arrival
      expect((await view(b.id)).mayAsk).toMatchObject({ ok: false, code: 'NOT_BEFORE_FREE_CANCEL_END' });
      // and billing agrees: cancelled the day before arrival, nothing is charged
      testClock.set(Date.parse('2026-11-19T09:00:00Z'));
      await h.ok(h.call('POST', h.u(`reservations/${b.id}/cancel`), { reason: 'Guest cancelled' }));
      expect((await adminDb.selectFrom('reservation').select('penalty_minor').where('id', '=', b.id).executeTakeFirstOrThrow()).penalty_minor).toBe('0');
    } finally { testClock.set(T0); await h.ok(h.call('PATCH', h.u(`rate-plans/${plan}`), { cancellationRule: null, version: changed.version })); await h.ok(profile({})); }
  });
});

describe('a hold that confirms itself when its advance is paid', () => {
  it('waits for the advance, expires with its link, and becomes a confirmed booking in the same transaction as the payment', async () => {
    await h.refused(h.tryBook({ body: { confirmOnPayment: true } }), 422, 'CONFIRM_ON_PAYMENT_NEEDS_HOLD');
    const b = await h.book({ holdMinutes: 180, body: { confirmOnPayment: true } });
    expect(await h.status(b.id)).toBe('OPTION');
    const v = await view(b.id);
    expect(v).toMatchObject({ confirmOnPayment: true, required: { amount: '10000.00' } });
    expect(new Date(v.deadline).getTime()).toBe(new Date(v.holdUntil).getTime());
    expect(v.assurance.status).toBe('DEPOSIT_PENDING');
    await h.ok(pay(b.id, '4000'));
    expect(await h.status(b.id)).toBe('OPTION');                                                              // part of it is not enough
    await h.ok(pay(b.id, '6000'));
    expect(await h.status(b.id)).toBe('CONFIRMED');
    expect((await view(b.id)).assurance.status).toBe('SECURED');
    const hist = await adminDb.selectFrom('reservation_history').select(['action', 'reason', 'actor_id']).where('reservation_id', '=', b.id).where('action', '=', 'CONFIRM').execute();
    expect(hist).toEqual([{ action: 'CONFIRM', reason: 'The advance was paid: the hold confirmed itself', actor_id: T.ownerUserId }]);

    // an ordinary hold is not confirmed by a payment
    const plain = await h.book({ holdMinutes: 180 });
    await h.ok(pay(plain.id, '10000'));
    expect(await h.status(plain.id)).toBe('OPTION');
  });
});

describe('the desk’s follow-up', () => {
  it('lists bookings whose advance is outstanding, most at risk first; payment takes them off', async () => {
    const b = await h.book();
    const q = await h.ok(h.call('GET', rp('attention'), undefined, DESK));
    expect(q.items.find((i: { reservationId: string }) => i.reservationId === b.id)).toMatchObject({ assurance: { status: 'DEPOSIT_PENDING' }, outstanding: { amount: '10000.00' } });
    // the guest's phone goes only to those who may see guest details: the desk has it; the cashier, who may not open the guest or the booking, sees the name alone
    const mine = (x: { items: Array<{ reservationId: string; guest: string; phone: string | null }> }) => x.items.find((i) => i.reservationId === b.id)!;
    expect(mine(q).phone).toMatch(/^0300/);
    expect(mine(await h.ok(h.call('GET', rp('attention'), undefined, CASHIER)))).toMatchObject({ guest: mine(q).guest, phone: null });
    expect((await view(b.id, CASHIER)).phone).toBeNull(); expect((await view(b.id, DESK)).phone).toMatch(/^0300/);
    const scores = q.items.map((i: { risk: { score: number } }) => i.risk.score);
    expect(scores).toEqual([...scores].sort((a, z) => z - a));
    testClock.set(T0 + 25 * HOUR);
    const late = (await h.ok(h.call('GET', rp('attention')))).items.find((i: { reservationId: string }) => i.reservationId === b.id);
    expect(late.assurance.status).toBe('OVERDUE');
    expect(late.risk.factors.map((f: { factor: string }) => f.factor)).toContain('PAYMENT_OVERDUE');
    await h.ok(pay(b.id, '10000'));
    expect((await h.ok(h.call('GET', rp('attention')))).items.map((i: { reservationId: string }) => i.reservationId)).not.toContain(b.id);
    expect((await h.call('GET', rp('attention'), undefined, CASHIER)).statusCode).toBe(200);
  });

  it('records calls and their outcomes; a promise to pay becomes a follow-up when it falls due', async () => {
    const b = await h.book();
    expect((await h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'PAYMENT_PROMISED' }, DESK)).statusCode).toBe(400);
    expect((await h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'NO_ANSWER' }, CASHIER)).statusCode).toBe(403);
    await h.ok(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'NO_ANSWER' }, DESK));
    await h.ok(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'WHATSAPP', outcome: 'PAYMENT_PROMISED', promisedAt: new Date(T0 + 6 * HOUR).toISOString(), note: 'Will transfer after work' }, DESK));
    await h.refused(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'PAYMENT_PROMISED', promisedAt: new Date(T0 - HOUR).toISOString() }, DESK), 422, 'PROMISE_IN_PAST');
    const v = await view(b.id);
    expect(v.contacts.map((c: { outcome: string }) => c.outcome)).toEqual(['PAYMENT_PROMISED', 'NO_ANSWER']);
    expect(v.tasks).toEqual([expect.objectContaining({ stepKey: 'promise-2', action: 'PROMISE_DUE', status: 'OPEN' })]);
    expect(v.risk.factors.map((f: { factor: string }) => f.factor)).toContain('PAYMENT_PROMISED');
    await h.ok(h.call('POST', rp(`tasks/${v.tasks[0].id}/done`), { how: 'PHONE', note: 'Paid by transfer, checking with finance' }, DESK));
    await h.refused(h.call('POST', rp(`tasks/${v.tasks[0].id}/done`), { how: 'PHONE' }, DESK), 409, 'ALREADY_DONE');
    await expect(adminDb.updateTable('rp_contact_log').set({ outcome: 'ARRIVAL_CONFIRMED' }).where('reservation_id', '=', b.id).execute()).rejects.toThrow(/append-only/);
  });

  it('a manager may waive the advance or give more time, with a fresh second factor; a waiver stops the follow-up', async () => {
    const b = await h.book();
    const waive = { kind: 'WAIVE', reasonCode: 'RETURNING_GUEST', note: 'Stays every month, always pays at the desk' };
    await h.refused(h.call('POST', rp(`bookings/${b.id}/exceptions`), waive, h.O), 403, 'MFA_REQUIRED');
    expect((await h.call('POST', rp(`bookings/${b.id}/exceptions`), waive, DESK)).statusCode).toBe(403);
    await h.refused(h.call('POST', rp(`bookings/${b.id}/exceptions`), { kind: 'REVOKE', reasonCode: 'OTHER', note: 'Nothing to revoke' }, h.OM), 409, 'NOTHING_TO_REVOKE');
    await h.refused(h.call('POST', rp(`bookings/${b.id}/exceptions`), { kind: 'EXTEND', untilAt: '2026-11-06T09:00:00Z', reasonCode: 'PAYMENT_PROBLEM', note: 'Bank holiday' }, h.OM), 422, 'UNTIL_AFTER_ARRIVAL');
    await h.ok(h.call('POST', rp(`bookings/${b.id}/exceptions`), { kind: 'EXTEND', untilAt: new Date(T0 + 48 * HOUR).toISOString(), reasonCode: 'PAYMENT_PROBLEM', note: 'Bank holiday' }, h.OM));
    expect(new Date((await view(b.id)).deadline).getTime()).toBe(T0 + 48 * HOUR);
    await h.ok(h.call('POST', rp(`bookings/${b.id}/exceptions`), waive, h.OM));
    const v = await view(b.id);
    expect(v.assurance.status).toBe('EXCEPTION_APPROVED');
    expect(v.exceptions.map((e: { kind: string }) => e.kind)).toEqual(['WAIVE', 'EXTEND']);
    expect((await h.ok(h.call('GET', rp('attention')))).items.map((i: { reservationId: string }) => i.reservationId)).not.toContain(b.id);
    expect(await adminDb.selectFrom('reservation').select('at_risk').where('id', '=', b.id).executeTakeFirstOrThrow()).toEqual({ at_risk: false });
    await h.ok(h.call('POST', rp(`bookings/${b.id}/exceptions`), { kind: 'REVOKE', reasonCode: 'MANAGER_DISCRETION', note: 'Guest no longer in touch' }, h.OM));
    expect((await view(b.id)).assurance.status).toBe('DEPOSIT_PENDING');
  });

  it('is off until switched on; then due steps become tasks, a late start keeps only the latest, and payment closes them', async () => {
    const old = await h.book();
    expect(await round(T0 + 2 * HOUR)).toEqual({});                                                           // no branch has it on
    expect(await tasks(old.id)).toEqual([]);
    // switched on when this booking is already 13 hours old: only its latest step is asked for, the ones already late are not piled on the desk
    const T1 = T0 + 13 * HOUR; testClock.set(T1);
    await h.ok(followUp());
    try {
      await round(T1);
      expect((await tasks(old.id)).sort()).toEqual(['call-1:SKIPPED:NO_LONGER_DUE', 'escalate-1:OPEN', 'remind-1:SKIPPED:NO_LONGER_DUE']);
      expect((await view(old.id)).tasks.find((t: { stepKey: string }) => t.stepKey === 'escalate-1').forManager).toBe(true);

      testClock.set(T1); const fresh = await h.book();
      await round(T1 + 30 * MIN); expect(await tasks(fresh.id)).toEqual([]);
      await round(T1 + 61 * MIN); expect(await tasks(fresh.id)).toEqual(['remind-1:OPEN']);
      await round(T1 + 62 * MIN); expect(await tasks(fresh.id)).toEqual(['remind-1:OPEN']);                // once
      await round(T1 + 241 * MIN); expect(await tasks(fresh.id)).toEqual(['remind-1:OPEN', 'call-1:OPEN']);
      testClock.set(T1 + 242 * MIN); await h.ok(pay(fresh.id, '10000'));
      await round(T1 + 243 * MIN);
      expect((await tasks(fresh.id)).sort()).toEqual(['call-1:SKIPPED:PAID', 'remind-1:SKIPPED:PAID']);
      // the deadline is a review by a person: nothing is cancelled
      await round(T0 + 24 * HOUR + MIN);
      expect(await tasks(old.id)).toContain('deadline:OPEN');
      expect(await h.status(old.id)).toBe('CONFIRMED');
    } finally { testClock.set(T0); await h.ok(followUp({ active: false })); }
  });

  it('checks a branch’s own steps and keeps every business’s work to itself', async () => {
    const bad = await h.refused(followUp({ active: false, workflows: { FUTURE: [{ key: 'x', action: 'REMIND', afterMinutes: 10 }, { key: 'x', action: 'CALL', afterMinutes: 20 }] } }), 422, 'INVALID_STEPS');
    expect(bad.detail).toContain('FUTURE');
    const b = await h.book();
    const other = await hotel(app, B);
    const stranger = as(B.tenantId, B.ownerUserId, { mfa: true });
    for (const url of [rp(`bookings/${b.id}`), rp('attention'), rp('settings'), rp('policies')]) expect([403, 404]).toContain((await h.call('GET', url, undefined, stranger)).statusCode);
    expect([403, 404]).toContain((await h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'NO_ANSWER' }, stranger)).statusCode);
    expect((await h.call('GET', other.u(`revenue-protect/bookings/${b.id}`), undefined, stranger)).statusCode).toBe(404);
  });
});

describe('staff-assisted OTA work', () => {
  it('an invalid card: reported with evidence (never a card number), a wait for a new card, a manager’s decision, and rooms released only once the OTA accepts', async () => {
    const b = await ota('BDC-200');
    const evidence = { kind: 'INVALID_CARD', cardFailure: 'DECLINED_BY_ISSUER', validatedVia: 'CARD_TERMINAL', evidence: 'Terminal response 05 Do not honour, slip kept' };
    expect((await h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'INVALID_CARD', cardFailure: 'DECLINED_BY_ISSUER' }, DESK)).statusCode).toBe(400);
    // a card number typed into the evidence, a note or a reference is refused and nothing is kept (4111… is the well-known test number, not a card)
    await h.refused(h.call('POST', rp(`bookings/${b.id}/cases`), { ...evidence, evidence: 'Declined: 4111 1111 1111 1111' }, DESK), 422, 'CARD_NUMBER_IN_TEXT');
    await h.refused(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'NO_ANSWER', note: 'new card 4111-1111-1111-1111' }, DESK), 422, 'CARD_NUMBER_IN_TEXT');
    // however it is written down: with its expiry or security code, with dots, after a room number; nothing is kept, the contact log being append-only
    for (const note of ['card 4111111111111111 12/27', 'card 4111 1111 1111 1111 123', 'Visa 4111.1111.1111.1111', 'room 101 4111111111111111'])
      await h.refused(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'NO_ANSWER', note }, DESK), 422, 'CARD_NUMBER_IN_TEXT');
    expect(await adminDb.selectFrom('rp_contact_log').select('id').where('reservation_id', '=', b.id).where('note', 'like', '%4111%').execute()).toEqual([]);
    expect(await adminDb.selectFrom('rp_case').select('id').where('reservation_id', '=', b.id).execute()).toEqual([]);
    await h.refused(h.call('POST', rp(`bookings/${(await h.book()).id}/cases`), evidence, DESK), 422, 'NOT_AN_OTA_BOOKING');
    const c = await h.ok(h.call('POST', rp(`bookings/${b.id}/cases`), evidence, DESK));
    expect(c.next).toBe('REPORTED_TO_OTA');
    await h.refused(h.call('POST', rp(`bookings/${b.id}/cases`), evidence, DESK), 409, 'CASE_ALREADY_OPEN');
    const step = (body: Record<string, unknown>, who = DESK) => h.call('POST', rp(`cases/${c.id}/steps`), body, who);
    await h.refused(step({ step: 'RECHECKED', outcome: 'STILL_INVALID' }), 409, 'NOT_NEXT');
    await h.refused(step({ step: 'REPORTED_TO_OTA' }), 422, 'REFERENCE_NEEDED');
    await h.refused(step({ step: 'REPORTED_TO_OTA', reference: '4111111111111111' }), 422, 'CARD_NUMBER_IN_TEXT');
    const reported = await h.ok(step({ step: 'REPORTED_TO_OTA', reference: 'Extranet: invalid card reported 10:05' }));
    expect(new Date(reported.waitUntil).getTime()).toBe(T0 + 24 * HOUR);
    await h.refused(step({ step: 'RECHECKED', outcome: 'STILL_INVALID' }), 409, 'WAIT_NOT_OVER');
    testClock.set(T0 + 25 * HOUR);
    await h.ok(step({ step: 'RECHECKED', outcome: 'STILL_INVALID' }));
    await h.refused(step({ step: 'CANCELLATION_APPROVED', outcome: 'APPROVED' }), 403, 'PERMISSION_DENIED');
    await h.refused(step({ step: 'CANCELLATION_APPROVED', outcome: 'APPROVED' }, h.O), 403, 'MFA_REQUIRED');
    await h.ok(step({ step: 'CANCELLATION_APPROVED', outcome: 'APPROVED' }, h.OM));
    await h.ok(step({ step: 'CANCELLATION_SUBMITTED', reference: 'Cancellation request 88812' }));
    expect(await h.status(b.id)).toBe('CONFIRMED');                                                           // nothing is released until the OTA accepts
    const inv = (await h.day('STD', '2026-11-05')).reserved;
    const done = await h.ok(step({ step: 'OTA_CONFIRMED', outcome: 'ACCEPTED', reference: 'Cancelled by Booking.com, no charge' }));
    expect(done.effect).toMatchObject({ status: 'CANCELLED', waived: true });
    expect(await h.status(b.id)).toBe('CANCELLED');
    expect((await h.day('STD', '2026-11-05')).reserved).toBe(inv - 1);
    expect((await h.ok(step({ step: 'AVAILABILITY_REOPENED', outcome: 'DONE' }))).status).toBe('DONE');
    const v = await view(b.id);
    expect(v.cases[0]).toMatchObject({ status: 'DONE', cardFailure: 'DECLINED_BY_ISSUER', validatedVia: 'CARD_TERMINAL' });
    expect(v.cases[0].steps.map((s: { step: string }) => s.step)).toEqual(['REPORTED_TO_OTA', 'RECHECKED', 'CANCELLATION_APPROVED', 'CANCELLATION_SUBMITTED', 'OTA_CONFIRMED', 'AVAILABILITY_REOPENED']);
    await h.refused(step({ step: 'AVAILABILITY_REOPENED', outcome: 'DONE' }), 409, 'CASE_CLOSED');
  });

  it('a card the guest replaces ends the case with the booking kept; the OTA can refuse a cancellation', async () => {
    const b = await ota('BDC-201');
    const c = await h.ok(h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'INVALID_CARD', cardFailure: 'EXPIRED', validatedVia: 'OTA_CARD_TOOL', evidence: 'Card expiry 08/26 shown in the extranet' }, DESK));
    await h.ok(h.call('POST', rp(`cases/${c.id}/steps`), { step: 'REPORTED_TO_OTA', reference: 'Extranet report' }, DESK));
    testClock.set(T0 + 25 * HOUR);
    expect((await h.ok(h.call('POST', rp(`cases/${c.id}/steps`), { step: 'RECHECKED', outcome: 'CARD_UPDATED' }, DESK))).status).toBe('CLOSED');
    expect(await h.status(b.id)).toBe('CONFIRMED');

    const k = await h.ok(h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'OTA_CANCELLATION', reason: 'Guest asked by phone to cancel' }, DESK));
    await h.ok(h.call('POST', rp(`cases/${k.id}/steps`), { step: 'CANCELLATION_APPROVED', outcome: 'APPROVED' }, h.OM));
    await h.ok(h.call('POST', rp(`cases/${k.id}/steps`), { step: 'CANCELLATION_SUBMITTED', reference: 'Request 1' }, DESK));
    expect((await h.ok(h.call('POST', rp(`cases/${k.id}/steps`), { step: 'OTA_CONFIRMED', outcome: 'REFUSED', reference: 'OTA declined: guest disputes' }, DESK))).status).toBe('CLOSED');
    expect(await h.status(b.id)).toBe('CONFIRMED');
    expect((await h.ok(h.call('GET', rp('cases?status=ALL')))).items.filter((x: { reservationId: string }) => x.reservationId === b.id).map((x: { status: string }) => x.status)).toEqual(['CLOSED', 'CLOSED']);
  });

  it('where the OTA takes the money there is no card to report', async () => {
    await h.ok(profile({ collection: 'OTA_COLLECTS' }));
    try {
      const b = await ota('BDC-202');
      await h.refused(h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'INVALID_CARD', cardFailure: 'EXPIRED', validatedVia: 'OTA_CARD_TOOL', evidence: 'Expired card' }, DESK), 409, 'OTA_COLLECTS');
    } finally { await h.ok(profile({})); }
  });
});

describe('results', () => {
  it('the dashboard counts what was recorded: advances held (not revenue), refunds taken off, and follow-up only where it came first', async () => {
    // payments and calls are stamped by the database's clock, so this test runs on the real one
    testClock.reset();
    const period = `dashboard?from=2026-01-01&to=2027-12-31`;
    const before = await h.ok(h.call('GET', rp(period)));
    const b = await h.book();
    await h.ok(h.call('POST', rp(`bookings/${b.id}/contacts`), { how: 'PHONE', outcome: 'PAYMENT_PROMISED', promisedAt: new Date(Date.now() + 2 * HOUR).toISOString() }, DESK));
    await h.ok(pay(b.id, '10000'));
    const c = await h.book(); await h.ok(pay(c.id, '3000'));
    const after = await h.ok(h.call('GET', rp(period)));
    const minor = (x: { amount: string }) => Math.round(Number(x.amount) * 100);
    expect(minor(after.money.advanceCollected) - minor(before.money.advanceCollected)).toBe(1_300_000);
    expect(minor(after.money.collectedAfterFollowUp) - minor(before.money.collectedAfterFollowUp)).toBe(1_000_000);
    expect(after.money.heldNet).toEqual({ amount: (Number(after.money.advanceCollected.amount) - Number(after.money.refunded.amount)).toFixed(2), currency: 'PKR' });
    expect(after.bookings.total - before.bookings.total).toBe(2);
    expect(after.followUp.promises - before.followUp.promises).toBe(1);
    expect(after.followUp.promisesKept - before.followUp.promisesKept).toBe(1);
    expect(after.notMeasured).toEqual(['GATEWAY_FEES', 'CHARGEBACKS_AT_PROVIDER']);
    expect(Object.keys(after.money)).not.toContain('revenue');
    expect((await h.call('GET', rp(period), undefined, DESK)).statusCode).toBe(403);
    expect((await h.call('GET', rp('dashboard?from=2026-12-31&to=2026-10-01'))).statusCode).toBe(400);
  });

  it('says plainly what the payment provider can and cannot do: no card guarantee is approved today', async () => {
    const c = await h.ok(h.call('GET', rp('capabilities')));
    expect(c.cardGuarantees.approved).toBe(false);
    expect(c.providers.PAYFAST.built).toBe(true);
    expect(c.providers.PAYFAST.can).toMatchObject({ TOKENIZATION: 'UNKNOWN', PREAUTH_CAPTURE: 'UNKNOWN', NO_SHOW_CHARGE: 'UNKNOWN' });
  });
});

describe('no-shows (run last: moves the business date)', () => {
  it('a cut-off or expected arrival after midnight is that night, never the morning of the arrival day', async () => {
    await h.ok(h.call('PUT', rp('settings'), { noShow: { cutoffTime: '00:30', graceMinutes: 60 } }, h.OM));
    const b = await h.book(); const late = await h.book(); const o = await ota('BDC-310');
    await adminDb.updateTable('reservation').set({ expected_arrival: '01:00' }).where('id', '=', late.id).execute();      // the guest said they would come at 1 at night
    await h.businessDate('2026-11-05');
    const item = async (id: string) => ((await h.ok(h.call('GET', rp('no-shows')))).items as Array<{ reservationId: string; eligible: boolean; checks: Array<{ key: string; ok: boolean; params: { after?: string } }> }>).find((i) => i.reservationId === id)!;
    try {
      testClock.set(Date.parse('2026-11-05T10:00:00Z'));                                                                       // 15:00 in Karachi on the arrival day
      const day = await item(b.id);
      expect(day.eligible).toBe(false);
      expect(day.checks.find((c) => c.key === 'EXPECTED_TIME_PASSED')).toMatchObject({ ok: false, params: { after: '2026-11-05T19:30:00.000Z' } });   // 00:30 that night
      await h.refused(h.call('POST', rp(`bookings/${o.id}/cases`), { kind: 'OTA_NO_SHOW' }, DESK), 409, 'NOT_YET_A_NO_SHOW');      // nor can the OTA be told it is one
      testClock.set(Date.parse('2026-11-05T19:45:00Z'));                                                                       // 00:45 that night
      expect((await item(b.id)).eligible).toBe(true);
      expect((await item(late.id)).checks.find((c) => c.key === 'EXPECTED_TIME_PASSED')).toMatchObject({ ok: false, params: { after: '2026-11-05T21:00:00.000Z' } });   // 01:00 that night, plus the hour of grace
      testClock.set(Date.parse('2026-11-05T21:05:00Z'));
      expect((await item(late.id)).eligible).toBe(true);
    } finally { await h.businessDate('2026-11-01'); await h.ok(h.call('PUT', rp('settings'), { noShow: { cutoffTime: '22:00', graceMinutes: 60 } }, h.OM)); }
  });
  it('is not a no-show before the expected time has passed; an OTA no-show is reported to the OTA before it is marked', async () => {
    const b = await ota('BDC-300');
    const direct = await h.book();
    await h.businessDate('2026-11-05');
    try {
      testClock.set(Date.parse('2026-11-05T10:00:00Z'));
      const early = (await h.ok(h.call('GET', rp('no-shows')))).items.find((i: { reservationId: string }) => i.reservationId === direct.id);
      expect(early.eligible).toBe(false);
      expect(early.checks.filter((c: { ok: boolean; blocking: boolean }) => !c.ok && c.blocking).map((c: { key: string }) => c.key)).toEqual(['EXPECTED_TIME_PASSED']);
      await h.refused(h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'OTA_NO_SHOW' }, DESK), 409, 'NOT_YET_A_NO_SHOW');
      testClock.set(Date.parse('2026-11-05T18:30:00Z'));                                                         // 23:30 in Karachi: past 22:00 and the hour of grace
      const late = (await h.ok(h.call('GET', rp('no-shows')))).items.find((i: { reservationId: string }) => i.reservationId === b.id);
      expect(late).toMatchObject({ eligible: true, ota: true, maxFee: { amount: expect.any(String) } });
      expect(late.phone).toMatch(/^0300/);
      expect((await h.ok(h.call('GET', rp('no-shows'), undefined, CASHIER))).items.find((i: { reservationId: string }) => i.reservationId === b.id)).toMatchObject({ guest: late.guest, phone: null });
      expect(late.otaReportBy).toBeTruthy();
      const c = await h.ok(h.call('POST', rp(`bookings/${b.id}/cases`), { kind: 'OTA_NO_SHOW' }, DESK));
      // reporting it marks the booking a no-show: someone who may work OTA cases but not mark no-shows (a reservation agent) is refused, and nothing is recorded
      const agent = await addUser(T.tenantId, 'agent@rvp.test'); await assignRole(T.tenantId, agent, 'reservation_agent', 'PROPERTY', h.pid); const AGENT = as(T.tenantId, agent, { mfa: true });
      await h.refused(h.call('POST', h.u(`reservations/${b.id}/no-show`), { reason: 'Did not arrive' }, AGENT), 403, 'PERMISSION_DENIED');
      await h.refused(h.call('POST', rp(`cases/${c.id}/steps`), { step: 'REPORTED_TO_OTA', reference: 'No-show reported in extranet' }, AGENT), 403, 'PERMISSION_DENIED');
      expect(await h.status(b.id)).toBe('CONFIRMED');
      expect(await adminDb.selectFrom('rp_case_event').select('id').where('case_id', '=', c.id).execute()).toEqual([]);
      const r = await h.ok(h.call('POST', rp(`cases/${c.id}/steps`), { step: 'REPORTED_TO_OTA', reference: 'No-show reported in extranet' }, DESK));
      expect(r.effect).toMatchObject({ status: 'NO_SHOW' });
      expect(await h.status(b.id)).toBe('NO_SHOW');
    } finally { await h.businessDate('2026-11-01'); }
  });
});
