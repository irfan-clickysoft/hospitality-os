import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D2, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): several contacts per company with their roles (07.05, 11.12), and
// profile links: the company a guest works for and family (07.17). A link shows on both sides and follows a merged profile.
const K = p1Kit('dcon');
const { call, ok, code, hotel, staff, adminDb, guest } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const OM = () => K.k.OM;
let n = 0;
const company = async (o: Record<string, unknown> = {}) => (await ok(call('POST', '/v1/companies', OM(), { name: `Firm ${++n} ${Date.now()}`, ...o }), 201)).id as string;

describe('company contacts', () => {
  it('a company keeps several contacts, each with what they look after; the old single contact became the first; changes are recorded', async () => {
    const id = await company({ contactName: 'Sara Khan', contactPhone: '03001112233', contactEmail: 'sara@firm.test' });
    // the migration copies existing contacts; a company made after it starts with none, so make the copy here as the migration did, and check its shape
    await adminDb.insertInto('company_contact').values({ tenant_id: K.k.T.tenantId, company_id: id, full_name: 'Sara Khan', roles: ['BOOKINGS', 'BILLS'], phone: '03001112233', email: 'sara@firm.test' }).execute();
    const base = `/v1/companies/${id}/contacts`;
    expect((await ok(call('GET', base, O()))).items.map((c: any) => [c.fullName, c.roles])).toEqual([['Sara Khan', ['BOOKINGS', 'BILLS']]]);

    const ali = await ok(call('POST', base, O(), { fullName: 'Ali Raza', jobTitle: 'Accounts payable', roles: ['BILLS', 'BILLS'], email: 'ap@firm.test' }), 201);
    expect(ali.roles).toEqual(['BILLS']);
    await ok(call('POST', base, O(), { fullName: 'Hina Malik', roles: ['SALES'], phone: '03215556677', note: 'Call after 11' }), 201);
    await code(call('POST', base, O(), { fullName: 'No Way', roles: ['BOOKINGS'] }), 400, 'VALIDATION_FAILED');
    await code(call('POST', base, O(), { fullName: 'Nobody', roles: [], phone: '0300' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', base, O(), { fullName: 'Bad Role', roles: ['CEO'], phone: '0300' }), 400, 'VALIDATION_FAILED');

    const moved = await ok(call('PATCH', `${base}/${ali.id}`, O(), { roles: ['BILLS', 'BOOKINGS'], version: ali.version }));
    expect(moved.roles).toEqual(['BILLS', 'BOOKINGS']); expect(moved.email).toBe('ap@firm.test');
    await code(call('PATCH', `${base}/${ali.id}`, O(), { jobTitle: 'Late', version: ali.version }), 409, 'STALE');
    await code(call('PATCH', `${base}/${ali.id}`, O(), { email: null, version: moved.version }), 400, 'VALIDATION_FAILED');

    const list = (await ok(call('GET', base, O()))).items;
    expect(list.map((c: any) => c.fullName)).toEqual(['Sara Khan', 'Ali Raza', 'Hina Malik']);
    const hina = list[2];
    await ok(call('DELETE', `${base}/${hina.id}`, O()));
    await code(call('DELETE', `${base}/${hina.id}`, O()), 404, 'NOT_FOUND');
    expect((await ok(call('GET', base, O()))).items.map((c: any) => c.fullName)).toEqual(['Sara Khan', 'Ali Raza']);

    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', id).where('action', 'like', 'company.contact_%').orderBy('occurred_at').execute();
    expect(audit.map((a) => a.action)).toEqual(['company.contact_add', 'company.contact_add', 'company.contact_update', 'company.contact_remove']);
  });

  it('only those who manage companies change contacts; an archived company takes no new one', async () => {
    const w = await hotel();
    const id = await company();
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    const acc = await staff(w, 'accountant', 'TENANT');
    await code(call('GET', `/v1/companies/${id}/contacts`, desk), 403, 'PERMISSION_DENIED');
    await ok(call('POST', `/v1/companies/${id}/contacts`, acc, { fullName: 'Usman Tariq', roles: ['BILLS'], email: 'u@firm.test' }), 201);
    const ro = await staff(w, 'central_bookings_manager', 'TENANT');                // sees companies, does not change them
    expect((await ok(call('GET', `/v1/companies/${id}/contacts`, ro))).items).toHaveLength(1);
    await code(call('POST', `/v1/companies/${id}/contacts`, ro, { fullName: 'Not Allowed', roles: ['BILLS'], email: 'x@firm.test' }), 403, 'PERMISSION_DENIED');
    await adminDb.updateTable('company').set({ status: 'ARCHIVED' }).where('id', '=', id).execute();
    await code(call('POST', `/v1/companies/${id}/contacts`, O(), { fullName: 'Too Late', roles: ['BILLS'], email: 'late@firm.test' }), 409, 'COMPANY_ARCHIVED');
    await code(call('GET', `/v1/companies/00000000-0000-4000-8000-000000000000/contacts`, O()), 404, 'NOT_FOUND');
  });
});

describe('profile links', () => {
  it('a guest works for a company and has family; each link shows on both sides and can be taken off', async () => {
    const w = await hotel();
    const id = await company();
    const omar = await guest({ fullName: 'Omar Farooq' });
    const zara = await guest({ fullName: 'Zara Farooq' });
    const adam = await guest({ fullName: 'Adam Farooq' });

    const a = await ok(call('POST', `/v1/guests/${omar}/links`, O(), { kind: 'WORKS_FOR', companyId: id, relation: 'Finance manager' }), 201);
    expect(a.worksFor.map((x: any) => [x.company.id, x.relation])).toEqual([[id, 'Finance manager']]);
    await code(call('POST', `/v1/guests/${omar}/links`, O(), { kind: 'WORKS_FOR', companyId: id }), 409, 'LINK_EXISTS');
    await ok(call('POST', `/v1/guests/${omar}/links`, O(), { kind: 'FAMILY', guestId: zara, relation: 'wife' }), 201);
    await ok(call('POST', `/v1/guests/${adam}/links`, O(), { kind: 'FAMILY', guestId: omar, relation: 'father' }), 201);
    // the same pair, added from the other side, is the same link
    await code(call('POST', `/v1/guests/${zara}/links`, O(), { kind: 'FAMILY', guestId: omar }), 409, 'LINK_EXISTS');
    await code(call('POST', `/v1/guests/${zara}/links`, O(), { kind: 'FAMILY', guestId: zara }), 400, 'VALIDATION_FAILED');
    await code(call('POST', `/v1/guests/${zara}/links`, O(), { kind: 'WORKS_FOR', companyId: '00000000-0000-4000-8000-000000000000' }), 422, 'COMPANY_NOT_FOUND');
    await code(call('POST', `/v1/guests/${zara}/links`, O(), { kind: 'FRIEND', guestId: omar }), 400, 'VALIDATION_FAILED');

    const om = await ok(call('GET', `/v1/guests/${omar}/links`, O()));
    expect(om.family.map((f: any) => [f.guest.fullName, f.relation, f.reads])).toEqual([['Adam Farooq', 'father', 'THIS'], ['Zara Farooq', 'wife', 'THEIRS']]);
    const zs = await ok(call('GET', `/v1/guests/${zara}/links`, O()));
    expect(zs.family.map((f: any) => [f.guest.fullName, f.reads])).toEqual([['Omar Farooq', 'THIS']]);
    expect(zs.worksFor).toEqual([]);
    expect((await ok(call('GET', `/v1/companies/${id}/people`, O()))).items.map((p: any) => [p.guest.fullName, p.relation])).toEqual([['Omar Farooq', 'Finance manager']]);

    // the desk links family (it manages guests) but cannot see the company's people list; a link is removed from either side
    const desk = await staff(w, 'front_desk_agent', 'TENANT');
    expect((await ok(call('GET', `/v1/guests/${omar}/links`, desk))).worksFor).toHaveLength(1);
    await code(call('GET', `/v1/companies/${id}/people`, desk), 403, 'PERMISSION_DENIED');
    const wife = om.family.find((f: any) => f.guest.fullName === 'Zara Farooq').linkId;
    const after = await ok(call('DELETE', `/v1/guests/${zara}/links/${wife}`, desk));
    expect(after.family).toEqual([]);
    expect((await ok(call('GET', `/v1/guests/${omar}/links`, O()))).family.map((f: any) => f.guest.fullName)).toEqual(['Adam Farooq']);
    await code(call('DELETE', `/v1/guests/${adam}/links/${wife}`, O()), 404, 'NOT_FOUND');
    // once taken off, the same pair can be linked again
    await ok(call('POST', `/v1/guests/${zara}/links`, desk, { kind: 'FAMILY', guestId: omar, relation: 'husband' }), 201);

    const audit = await adminDb.selectFrom('audit_log').select(['action', 'resource_id']).where('action', 'like', 'guest.link_%').where('resource_id', 'in', [omar, zara, adam]).execute();
    expect(audit.filter((x) => x.action === 'guest.link_add')).toHaveLength(7);       // a family link is written on both guests' histories
    expect(audit.filter((x) => x.action === 'guest.link_remove')).toHaveLength(1);
  });

  it('merging two profiles carries their links to the kept one, without repeating a link or linking it to itself', async () => {
    const w = await hotel();
    const co1 = await company(); const co2 = await company();
    const keep = await guest({ fullName: 'Nadia Hussain', phone: '03007770001' });
    const gone = await guest({ fullName: 'Nadia Husain', phone: '03007770002' });
    const sister = await guest({ fullName: 'Rabia Hussain' });
    const mother = await guest({ fullName: 'Shazia Hussain' });
    await ok(call('POST', `/v1/guests/${keep}/links`, O(), { kind: 'WORKS_FOR', companyId: co1 }), 201);
    await ok(call('POST', `/v1/guests/${gone}/links`, O(), { kind: 'WORKS_FOR', companyId: co1 }), 201);   // the same company on both: one stays
    await ok(call('POST', `/v1/guests/${gone}/links`, O(), { kind: 'WORKS_FOR', companyId: co2 }), 201);
    await ok(call('POST', `/v1/guests/${keep}/links`, O(), { kind: 'FAMILY', guestId: sister, relation: 'sister' }), 201);
    await ok(call('POST', `/v1/guests/${sister}/links`, O(), { kind: 'FAMILY', guestId: gone, relation: 'sister' }), 201);   // the same sister, from her side
    await ok(call('POST', `/v1/guests/${mother}/links`, O(), { kind: 'FAMILY', guestId: gone, relation: 'daughter' }), 201);
    await ok(call('POST', `/v1/guests/${keep}/links`, O(), { kind: 'FAMILY', guestId: gone }), 201);                           // the two profiles themselves

    const req = await ok(call('POST', '/v1/guest-merges', O(), { keepId: keep, mergeId: gone, reason: 'Same person, spelt twice' }), 201);
    const gm = await staff(w, 'general_manager', 'TENANT');
    const done = await ok(call('POST', `/v1/guest-merges/${req.id}/approve`, gm, {}));
    expect(done.status).toBe('DONE'); expect(done.moved.links).toBe(2);       // the second company and the mother

    const kl = await ok(call('GET', `/v1/guests/${keep}/links`, O()));
    expect(kl.worksFor.map((x: any) => x.company.id).sort()).toEqual([co1, co2].sort());
    expect(kl.family.map((f: any) => [f.guest.fullName, f.relation])).toEqual([['Rabia Hussain', 'sister'], ['Shazia Hussain', 'daughter']]);
    expect((await ok(call('GET', `/v1/guests/${mother}/links`, O()))).family.map((f: any) => f.guest.id)).toEqual([keep]);
    expect((await ok(call('GET', `/v1/guests/${sister}/links`, O()))).family.map((f: any) => f.guest.id)).toEqual([keep]);
    expect((await ok(call('GET', `/v1/guests/${gone}/links`, O())))).toEqual({ worksFor: [], family: [] });
    await code(call('POST', `/v1/guests/${gone}/links`, O(), { kind: 'WORKS_FOR', companyId: co2 }), 409, 'GUEST_MERGED');
    await code(call('POST', `/v1/guests/${sister}/links`, O(), { kind: 'FAMILY', guestId: gone }), 409, 'GUEST_MERGED');
  });
});
