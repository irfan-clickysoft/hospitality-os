import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D10 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): leads with a source and a salesperson (20.01), opportunities
// with a stage, value and expected date (20.02) on a pipeline board (20.09), calls, visits and e-mails logged with an account (20.04), and the
// salesperson's follow-ups in their list and their Inbox (20.05).

const K = p1Kit('d10sales');
const { call, ok, code, at, hotel, staff, u, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W, creek: W;
let S: Record<string, string>, S2: Record<string, string>, desk: Record<string, string>;
const ids: Record<string, string> = {};
const meId = async (h: Record<string, string>) => (await ok(call('GET', '/v1/auth/me', h))).user.id as string;
const lead = (id: string, h = S) => ok(call('GET', `/v1/sales/leads/${id}`, h));
const opp = (id: string, h = S) => ok(call('GET', `/v1/sales/opportunities/${id}`, h));
const inbox = (h: Record<string, string>) => ok(call('GET', u(w, 'inbox'), h)).then((r) => (r.items as Array<{ kind: string; count?: number }>));

beforeAll(async () => {
  await K.setup();
  w = await hotel(); creek = await hotel();
  at('2026-11-05', '09:00');
  S = await staff(w, 'sales_executive', 'TENANT'); S2 = await staff(w, 'sales_executive', 'TENANT'); desk = await staff(w, 'front_desk_agent');
  ids.S = await meId(S); ids.S2 = await meId(S2); ids.desk = await meId(desk); ids.owner = await meId(O());
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', 'in', [ids.S, ids.S2, ids.desk, ids.owner]).execute();   // only active staff are given sales work
  ids.co = (await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Engro Corp', creditLimit: '100000' }), 201)).id;
});
afterAll(() => K.teardown());

describe('who works the pipeline', () => {
  it('is the sales team and the managers; the front desk does not see it', async () => {
    await code(call('GET', '/v1/sales/leads', desk), 403, 'PERMISSION_DENIED');
    const people = (await ok(call('GET', '/v1/sales/people', S))).items.map((x: { id: string }) => x.id);
    expect(people).toEqual(expect.arrayContaining([ids.S, ids.S2, ids.owner]));
    expect(people).not.toContain(ids.desk);
  });
});

describe('leads (20.01)', () => {
  it('have a source and a salesperson: whoever adds one has it, unless given to someone else on the team', async () => {
    await code(call('POST', '/v1/sales/leads', S, { name: 'Pak Telecom', source: 'REFERRAL', email: 'not-an-address' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/sales/leads', S, { name: 'Pak Telecom', source: 'REFERRAL', ownerId: ids.desk }), 422, 'NOT_A_SALESPERSON');
    const a = await ok(call('POST', '/v1/sales/leads', S, { name: 'Pak Telecom', contactName: 'Sadia Khan', phone: '0300 1234567', email: 'sadia@paktel.test', source: 'REFERRAL', note: 'Training stays every quarter' }), 201);
    ids.lead = a.id;
    const b = await ok(call('POST', '/v1/sales/leads', S, { name: 'Wedding: Malik family', source: 'WALK_IN', ownerId: ids.S2, propertyId: creek.pid }), 201);
    ids.lead2 = b.id;
    const l = await lead(ids.lead);
    expect(l).toMatchObject({ name: 'Pak Telecom', contactName: 'Sadia Khan', source: 'REFERRAL', status: 'NEW', owner: { id: ids.S }, property: null, company: null });
    const mine = (await ok(call('GET', '/v1/sales/leads?owner=me', S))).items.map((x: { id: string }) => x.id);
    expect(mine).toEqual([ids.lead]);
    expect((await ok(call('GET', '/v1/sales/leads?q=malik', S))).items.map((x: { id: string }) => x.id)).toEqual([ids.lead2]);
  });

  it('are worked: the first activity moves a new lead to working, and a planned one is its next follow-up', async () => {
    await ok(call('POST', '/v1/sales/activities', S, { kind: 'CALL', subject: 'First call', leadId: ids.lead, outcome: 'Wants rates for 40 nights a quarter' }), 201);
    const f = await ok(call('POST', '/v1/sales/activities', S, { kind: 'VISIT', subject: 'Visit their office', leadId: ids.lead, dueOn: '2026-11-06' }), 201);
    ids.visit = f.id;
    const l = await lead(ids.lead);
    expect(l.status).toBe('WORKING');
    expect(l.nextFollowUp).toBe('2026-11-06');
    expect(l.activities.map((x: { subject: string; status: string }) => `${x.subject}:${x.status}`).sort()).toEqual(['First call:DONE', 'Visit their office:PLANNED']);
    await code(call('POST', '/v1/sales/activities', S, { kind: 'VISIT', subject: 'Planned with an outcome', leadId: ids.lead, dueOn: '2026-11-07', outcome: 'x' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/sales/activities', S, { kind: 'CALL', subject: 'About nobody' }), 400, 'VALIDATION_FAILED');
  });

  it('are closed with a reason when not worth working, and may be reopened; a stale change is refused', async () => {
    const l = await lead(ids.lead2, S2);
    await code(call('POST', `/v1/sales/leads/${ids.lead2}/disqualify`, S2, { reason: 'x', version: l.version }), 400, 'VALIDATION_FAILED');
    const d = await ok(call('POST', `/v1/sales/leads/${ids.lead2}/disqualify`, S2, { reason: 'Booked another venue', version: l.version }));
    await code(call('PATCH', `/v1/sales/leads/${ids.lead2}`, S2, { note: 'later', version: d.version }), 409, 'LEAD_CLOSED');
    await code(call('POST', `/v1/sales/leads/${ids.lead2}/reopen`, S2, { version: l.version }), 409, 'VERSION_CONFLICT');
    const r = await ok(call('POST', `/v1/sales/leads/${ids.lead2}/reopen`, S2, { version: d.version }));
    expect(r.status).toBe('WORKING');
    expect((await lead(ids.lead2, S2)).closedReason).toBeNull();
  });
});

describe('qualifying a lead makes an opportunity (20.02)', () => {
  it('for a branch, worth an amount in its money, expected on a day; the lead is closed and keeps the link', async () => {
    const l = await lead(ids.lead);
    await code(call('POST', `/v1/sales/leads/${ids.lead}/qualify`, S, { value: '480000', expectedOn: '2026-12-15', version: l.version }), 422, 'VALIDATION_FAILED');
    const q = await ok(call('POST', `/v1/sales/leads/${ids.lead}/qualify`, S, { propertyId: w.pid, value: '480000', expectedOn: '2026-12-15', roomNights: 160, companyId: ids.co, version: l.version }), 201);
    ids.opp = q.opportunityId;
    const o = await opp(ids.opp);
    expect(o).toMatchObject({ name: 'Pak Telecom', stage: 'PROSPECT', value: { amount: '480000.00', currency: 'PKR' }, expectedOn: '2026-12-15', roomNights: 160,
      property: { id: w.pid }, company: { id: ids.co, name: 'Engro Corp' }, lead: { id: ids.lead, source: 'REFERRAL' }, owner: { id: ids.S } });
    expect(o.activities.length).toBe(2);                                           // the lead's calls and visits come with it
    const after = await lead(ids.lead);
    expect(after).toMatchObject({ status: 'QUALIFIED', opportunityId: ids.opp, company: { id: ids.co } });
    await code(call('POST', `/v1/sales/leads/${ids.lead}/qualify`, S, { propertyId: w.pid, value: '1', expectedOn: '2026-12-15', version: after.version }), 409, 'LEAD_CLOSED');
    expect((await ok(call('GET', '/v1/sales/leads', S))).items.map((x: { id: string }) => x.id)).not.toContain(ids.lead);   // open leads only, unless asked
  });

  it('can also be added straight on the board, for another salesperson', async () => {
    const o = await ok(call('POST', '/v1/sales/opportunities', S, { name: 'Bank Alfalah offsite', propertyId: creek.pid, ownerId: ids.S2, value: '150000.50', expectedOn: '2026-11-20' }), 201);
    ids.opp2 = o.id;
    expect((await opp(ids.opp2, S2))).toMatchObject({ owner: { id: ids.S2 }, value: { amount: '150000.50' }, lead: null });
  });
});

describe('the pipeline board (20.09)', () => {
  it('moves along the stages; lost says why, and moving it back reopens it', async () => {
    let o = await opp(ids.opp);
    o = await ok(call('POST', `/v1/sales/opportunities/${ids.opp}/stage`, S, { stage: 'PROPOSAL', version: o.version }));
    await code(call('POST', `/v1/sales/opportunities/${ids.opp}/stage`, S, { stage: 'PROPOSAL', version: o.version }), 409, 'SAME_STAGE');
    await code(call('POST', `/v1/sales/opportunities/${ids.opp}/stage`, S, { stage: 'LOST', version: o.version }), 400, 'VALIDATION_FAILED');
    o = await ok(call('POST', `/v1/sales/opportunities/${ids.opp}/stage`, S, { stage: 'LOST', reason: 'Went with a hotel nearer the office', version: o.version }));
    let full = await opp(ids.opp);
    expect(full).toMatchObject({ stage: 'LOST', lostReason: 'Went with a hotel nearer the office' });
    expect(full.closedAt).not.toBeNull();
    o = await ok(call('POST', `/v1/sales/opportunities/${ids.opp}/stage`, S, { stage: 'NEGOTIATION', version: o.version }));
    full = await opp(ids.opp);
    expect(full).toMatchObject({ stage: 'NEGOTIATION', lostReason: null, closedAt: null });
    const audit = await adminDb.selectFrom('audit_log').select(['action', 'note']).where('resource_id', '=', ids.opp).orderBy('occurred_at').execute();
    expect(audit.map((x) => x.action)).toEqual(['sales.opportunity.stage', 'sales.opportunity.lost', 'sales.opportunity.stage']);
    expect(audit[1]!.note).toBe('Went with a hotel nearer the office');
  });

  it('shows each stage with how many and what they are worth; by salesperson and by branch', async () => {
    const b = await ok(call('GET', '/v1/sales/pipeline', S));
    const stage = (s: string) => b.stages.find((x: { stage: string }) => x.stage === s);
    expect(b.stages.map((x: { stage: string }) => x.stage)).toEqual(['PROSPECT', 'PROPOSAL', 'NEGOTIATION', 'WON', 'LOST']);
    expect(stage('NEGOTIATION')).toMatchObject({ count: 1, worth: [{ amount: '480000.00', currency: 'PKR' }] });
    expect(stage('PROSPECT')).toMatchObject({ count: 1, worth: [{ amount: '150000.50', currency: 'PKR' }] });
    const mine = await ok(call('GET', '/v1/sales/pipeline?owner=me', S2));
    expect(mine.stages.flatMap((x: { items: Array<{ id: string }> }) => x.items.map((i) => i.id))).toEqual([ids.opp2]);
    const here = await ok(call('GET', `/v1/sales/pipeline?propertyId=${w.pid}`, S));
    expect(here.stages.flatMap((x: { items: Array<{ id: string }> }) => x.items.map((i) => i.id))).toEqual([ids.opp]);
    let o = await opp(ids.opp2, S2);
    await ok(call('POST', `/v1/sales/opportunities/${ids.opp2}/stage`, S2, { stage: 'WON', version: o.version }));
    o = await opp(ids.opp2, S2);
    expect(o.closedAt).not.toBeNull();
    const after = await ok(call('GET', '/v1/sales/pipeline', S));
    expect(after.stages.find((x: { stage: string }) => x.stage === 'WON')).toMatchObject({ count: 1, worth: [{ amount: '150000.50' }] });
  });

  it('keeps an opportunity\'s details up to date, and says when one is past its expected day', async () => {
    const o = await opp(ids.opp);
    await code(call('PATCH', `/v1/sales/opportunities/${ids.opp}`, S, { ownerId: ids.desk, version: o.version }), 422, 'NOT_A_SALESPERSON');
    await ok(call('PATCH', `/v1/sales/opportunities/${ids.opp}`, S, { value: '520000', expectedOn: '2026-11-01', version: o.version }));
    const n = await opp(ids.opp);
    expect(n).toMatchObject({ value: { amount: '520000.00' }, expectedOn: '2026-11-01', late: true });
  });
});

describe('activities with an account (20.04) and follow-ups (20.05)', () => {
  it('logged with an opportunity, they are the account\'s too; another account is refused', async () => {
    const other = (await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Other Ltd', creditLimit: '1000' }), 201)).id;
    await code(call('POST', '/v1/sales/activities', S, { kind: 'EMAIL', subject: 'Sent the rates', opportunityId: ids.opp, companyId: other }), 422, 'VALIDATION_FAILED');
    await ok(call('POST', '/v1/sales/activities', S, { kind: 'EMAIL', subject: 'Sent the rates', opportunityId: ids.opp }), 201);
    await ok(call('POST', '/v1/sales/activities', S2, { kind: 'MEETING', subject: 'Lunch with the admin head', companyId: ids.co, dueOn: '2026-11-05' }), 201);
    const acc = await ok(call('GET', `/v1/sales/accounts/${ids.co}`, S));
    expect(acc.company.name).toBe('Engro Corp');
    expect(acc.opportunities.map((x: { id: string }) => x.id)).toEqual([ids.opp]);
    expect(acc.planned.map((x: { subject: string }) => x.subject)).toEqual(['Lunch with the admin head', 'Visit their office']);   // by the day due; the lead's follow-up came with it on qualifying
    expect(acc.activities.map((x: { subject: string }) => x.subject)).toEqual(['Sent the rates', 'First call']);
  });

  it('a salesperson sees their own follow-ups, and the Inbox from the day one is due', async () => {
    const mine = await ok(call('GET', '/v1/sales/activities', S));
    expect(mine.items.map((x: { subject: string; overdue: boolean; dueToday: boolean }) => [x.subject, x.dueToday, x.overdue])).toEqual([['Visit their office', false, false]]);
    expect((await inbox(S)).find((x) => x.kind === 'SALES_FOLLOW_UPS')).toBeUndefined();
    expect((await inbox(S2)).find((x) => x.kind === 'SALES_FOLLOW_UPS')).toMatchObject({ count: 1 });       // due today
    at('2026-11-07', '09:00');
    const late = await ok(call('GET', '/v1/sales/activities', S));
    expect(late.items[0]).toMatchObject({ subject: 'Visit their office', overdue: true });
    expect((await inbox(S)).find((x) => x.kind === 'SALES_FOLLOW_UPS')).toMatchObject({ count: 1 });
    expect((await inbox(desk)).find((x) => x.kind === 'SALES_FOLLOW_UPS')).toBeUndefined();
  });

  it('are moved to another day or salesperson, done with an outcome, or called off with a reason', async () => {
    let a = (await ok(call('GET', '/v1/sales/activities', S))).items[0];
    await ok(call('PATCH', `/v1/sales/activities/${a.id}`, S, { dueOn: '2026-11-09', ownerId: ids.S2, version: a.version }));
    expect((await ok(call('GET', '/v1/sales/activities', S))).items).toEqual([]);
    a = (await ok(call('GET', '/v1/sales/activities', S2))).items.find((x: { id: string }) => x.id === a.id);
    expect(a).toMatchObject({ dueOn: '2026-11-09', owner: { id: ids.S2 }, overdue: false });
    const d = await ok(call('POST', `/v1/sales/activities/${a.id}/done`, S2, { outcome: 'They want a two-year contract', version: a.version }));
    await code(call('POST', `/v1/sales/activities/${a.id}/done`, S2, { version: d.version }), 409, 'NOT_PLANNED');
    await code(call('PATCH', `/v1/sales/activities/${a.id}`, S2, { dueOn: '2026-11-10', version: d.version }), 409, 'NOT_PLANNED');
    const lunch = (await ok(call('GET', '/v1/sales/activities', S2))).items[0];
    await code(call('POST', `/v1/sales/activities/${lunch.id}/cancel`, S2, { version: lunch.version }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', `/v1/sales/activities/${lunch.id}/cancel`, S2, { reason: 'They postponed to January', version: lunch.version }));
    expect((await ok(call('GET', '/v1/sales/activities', S2))).items).toEqual([]);
    expect((await inbox(S2)).find((x) => x.kind === 'SALES_FOLLOW_UPS')).toBeUndefined();
    const all = await ok(call('GET', `/v1/sales/activities?status=ALL&companyId=${ids.co}`, S));
    expect(all.items.find((x: { id: string }) => x.id === lunch.id)).toMatchObject({ status: 'CANCELLED', cancelledReason: 'They postponed to January' });
    expect(all.items.find((x: { id: string }) => x.id === a.id)).toMatchObject({ status: 'DONE', outcome: 'They want a two-year contract' });
  });
});
