import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D10 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): contracts with companies with their dates, renewal
// reminders and a signed copy (20.08); production per salesperson (20.11); lead conversion by source and salesperson (20.14); and the group
// business on the books and still held in the forecast report (19.17).

const K = p1Kit('d10ctr');
const { call, ok, code, key, at, hotel, staff, u, book, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W, creek: W;
let S: Record<string, string>, S2: Record<string, string>, desk: Record<string, string>, mgr: Record<string, string>;
const ids: Record<string, string> = {};
const meId = async (h: Record<string, string>) => (await ok(call('GET', '/v1/auth/me', h))).user.id as string;
const contract = (id: string, h = S) => ok(call('GET', `/v1/sales/contracts/${id}`, h));
const inbox = (h: Record<string, string>) => ok(call('GET', u(w, 'inbox'), h)).then((r) => (r.items as Array<{ kind: string; count?: number }>));
const report = (id: string, q: string, h = O()) => ok(call('GET', u(w, `insights/${id}?${q}`), h));
const sign = (cid: string, h: Record<string, string>, fields: Record<string, string>, data: Buffer, name = 'signed.pdf') => {
  const b = '----hosboundary';
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  const payload = Buffer.concat([...parts, Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return K.k.app.inject({ method: 'POST', url: `/v1/sales/contracts/${cid}/sign`, headers: { ...h, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const pdf = () => Buffer.from('%PDF-1.4\n% signed contract\n%%EOF\n');

beforeAll(async () => {
  await K.setup();
  w = await hotel(); creek = await hotel();
  at('2026-11-05', '09:00');
  S = await staff(w, 'sales_executive', 'TENANT'); S2 = await staff(w, 'sales_executive', 'TENANT'); desk = await staff(w, 'front_desk_agent'); mgr = await staff(w, 'property_admin');
  ids.S = await meId(S); ids.S2 = await meId(S2); ids.desk = await meId(desk); ids.mgr = await meId(mgr);
  await adminDb.updateTable('staff_user').set({ status: 'ACTIVE' }).where('id', 'in', [ids.S, ids.S2, ids.desk, ids.mgr]).execute();   // only active staff are given sales work
  ids.co = (await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Engro Corp', creditLimit: '100000' }), 201)).id;
  ids.co2 = (await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Lucky Cement', creditLimit: '100000' }), 201)).id;
});
afterAll(() => K.teardown());

describe('contracts (20.08)', () => {
  it('are made by the sales team for a company, with the dates they are valid between', async () => {
    const base = { companyId: ids.co, propertyId: w.pid, title: 'Engro corporate rates', validFrom: '2026-11-10', validTo: '2026-12-20', noticeDays: 30, roomNights: 200, terms: 'PKR 11,000 a night, breakfast included' };
    await code(call('POST', '/v1/sales/contracts', desk, base), 403, 'PERMISSION_DENIED');
    await code(call('POST', '/v1/sales/contracts', mgr, base), 403, 'PERMISSION_DENIED');                                 // a branch manager may look, not make
    await code(call('POST', '/v1/sales/contracts', S, { ...base, validTo: '2026-11-01' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/sales/contracts', S, { ...base, validTo: '2032-01-01' }), 400, 'VALIDATION_FAILED');
    await code(call('POST', '/v1/sales/contracts', S, { ...base, ownerId: ids.desk }), 422, 'NOT_A_SALESPERSON');
    await code(call('POST', '/v1/sales/contracts', S, { ...base, companyId: w.pid }), 422, 'REFERENCE_INVALID');
    const c = await ok(call('POST', '/v1/sales/contracts', S, base), 201);
    ids.c1 = c.id;
    expect(c).toMatchObject({ number: 'CT-0001', title: 'Engro corporate rates', company: { id: ids.co, name: 'Engro Corp' }, property: { id: w.pid }, owner: { id: ids.S },
      validFrom: '2026-11-10', validTo: '2026-12-20', noticeDays: 30, renewBy: '2026-11-20', roomNights: 200, status: 'DRAFT', state: 'DRAFT', renewalDue: false, signed: null, version: 1 });
    expect((await contract(ids.c1, mgr)).number).toBe('CT-0001');
    await code(call('GET', `/v1/sales/contracts/${ids.c1}`, desk), 403, 'PERMISSION_DENIED');
  });

  it('can be changed until signed, then sent', async () => {
    await code(call('PATCH', `/v1/sales/contracts/${ids.c1}`, S, { title: 'x', version: 1 }), 400, 'VALIDATION_FAILED');
    const e = await ok(call('PATCH', `/v1/sales/contracts/${ids.c1}`, S, { title: 'Engro corporate rates 2026', noticeDays: 35, version: 1 }));
    expect(e).toMatchObject({ title: 'Engro corporate rates 2026', noticeDays: 35, renewBy: '2026-11-15', version: 2 });
    await code(call('PATCH', `/v1/sales/contracts/${ids.c1}`, S, { title: 'Old copy', version: 1 }), 409, 'VERSION_CONFLICT');
    const s = await ok(call('POST', `/v1/sales/contracts/${ids.c1}/send`, S, { version: 2 }));
    expect(s).toMatchObject({ status: 'SENT', state: 'SENT', version: 3 }); expect(s.sentAt).toBeTruthy();
    await code(call('POST', `/v1/sales/contracts/${ids.c1}/send`, S, { version: 3 }), 409, 'NOT_DRAFT');
  });

  it('are signed with the day, who signed and a copy of the signed paper, kept privately', async () => {
    await code(sign(ids.c1, S, { signedOn: '2026-11-06', signedBy: 'Hamid Raza', version: '3' }, pdf()), 400, 'VALIDATION_FAILED');      // not in the future
    await code(sign(ids.c1, S, { signedOn: '2026-11-04', signedBy: 'Hamid Raza', version: '3' }, Buffer.from('just some text')), 400, 'MEDIA_TYPE_UNSUPPORTED');
    await code(sign(ids.c1, S, { signedOn: '2026-11-04', version: '3' }, pdf()), 400, 'VALIDATION_FAILED');                              // who signed is needed
    await code(sign(ids.c1, desk, { signedOn: '2026-11-04', signedBy: 'Hamid Raza', version: '3' }, pdf()), 403, 'PERMISSION_DENIED');
    const c = await ok(sign(ids.c1, S, { signedOn: '2026-11-04', signedBy: 'Hamid Raza', version: '3' }, pdf(), 'Engro signed.pdf'));
    expect(c).toMatchObject({ status: 'SIGNED', state: 'UPCOMING', renewalDue: false, signed: { on: '2026-11-04', by: 'Hamid Raza', fileName: 'Engro signed.pdf', contentType: 'application/pdf' } });
    const copy = await call('GET', `/v1/sales/contracts/${ids.c1}/signed-copy`, mgr);
    expect(copy.statusCode).toBe(200); expect(copy.headers['content-type']).toBe('application/pdf'); expect(copy.body.startsWith('%PDF-')).toBe(true);
    expect(String(copy.headers['cache-control'])).toContain('no-store');
    expect((await call('GET', `/v1/sales/contracts/${ids.c1}/signed-copy`, desk)).statusCode).toBe(403);
    const opened = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', ids.c1).execute();
    expect(opened.map((x) => x.action)).toEqual(expect.arrayContaining(['sales.contract.add', 'sales.contract.update', 'sales.contract.send', 'sales.contract.sign', 'sales.contract.open_copy']));
    await code(sign(ids.c1, S, { signedOn: '2026-11-04', signedBy: 'Hamid Raza', version: String(c.version) }, pdf()), 409, 'ALREADY_SIGNED');
    // signed: the terms stay as signed; who looks after it and when the reminder starts may still change
    await code(call('PATCH', `/v1/sales/contracts/${ids.c1}`, S, { validTo: '2027-01-31', version: c.version }), 409, 'CONTRACT_SIGNED');
    const e = await ok(call('PATCH', `/v1/sales/contracts/${ids.c1}`, S, { noticeDays: 35, version: c.version }));
    expect(e.version).toBe(c.version + 1);
  });

  it('come up for renewal from their notice day: the salesperson sees them in the Inbox until renewed or ended', async () => {
    expect((await inbox(S)).find((x) => x.kind === 'CONTRACTS_TO_RENEW')).toBeUndefined();
    at('2026-11-16', '09:00');
    const c = await contract(ids.c1);
    expect(c).toMatchObject({ state: 'IN_FORCE', renewalDue: true, daysLeft: 34 });
    expect((await inbox(S)).find((x) => x.kind === 'CONTRACTS_TO_RENEW')).toMatchObject({ count: 1, level: 'ACTION' });
    expect((await inbox(S2)).find((x) => x.kind === 'CONTRACTS_TO_RENEW')).toBeUndefined();
    expect((await ok(call('GET', '/v1/sales/contracts?state=RENEWAL&owner=me', S))).items.map((x: { id: string }) => x.id)).toEqual([ids.c1]);
    expect((await ok(call('GET', '/v1/sales/contracts?state=RENEWAL&owner=me', S2))).items).toEqual([]);
    // renewed: a draft that starts the day after, as long as the old one ran
    const r = await ok(call('POST', `/v1/sales/contracts/${ids.c1}/renew`, S, { version: c.version }), 201);
    ids.c2 = r.id;
    expect(r).toMatchObject({ number: 'CT-0002', status: 'DRAFT', validFrom: '2026-12-21', validTo: '2027-01-30', title: c.title, roomNights: 200, owner: { id: ids.S }, renewedFrom: { id: ids.c1, number: 'CT-0001' } });
    expect(await contract(ids.c1)).toMatchObject({ renewalDue: false, renewal: { id: ids.c2, number: 'CT-0002', status: 'DRAFT' } });
    expect((await inbox(S)).find((x) => x.kind === 'CONTRACTS_TO_RENEW')).toBeUndefined();
    await code(call('POST', `/v1/sales/contracts/${ids.c1}/renew`, S, { version: c.version }), 409, 'ALREADY_RENEWED');
    await code(call('POST', `/v1/sales/contracts/${ids.c2}/renew`, S, { version: 1 }), 409, 'NOT_SIGNED');
    // the renewal falls through: the old contract is due again
    await code(call('POST', `/v1/sales/contracts/${ids.c2}/end`, S, { reason: 'no', version: 1 }), 400, 'VALIDATION_FAILED');
    expect(await ok(call('POST', `/v1/sales/contracts/${ids.c2}/end`, S, { reason: 'Their procurement wants a new tender', version: 1 }))).toMatchObject({ status: 'ENDED', ended: { reason: 'Their procurement wants a new tender' } });
    await code(call('PATCH', `/v1/sales/contracts/${ids.c2}`, S, { title: 'Again', version: 2 }), 409, 'CONTRACT_ENDED');
    expect(await contract(ids.c1)).toMatchObject({ renewalDue: true, renewal: null });
  });

  it('that run out stay due until someone decides; ended, they leave the current list but are kept', async () => {
    at('2026-12-22', '09:00');
    expect(await contract(ids.c1)).toMatchObject({ state: 'EXPIRED', renewalDue: true, daysLeft: null });
    const current = (await ok(call('GET', '/v1/sales/contracts', S))).items.map((x: { id: string }) => x.id);
    expect(current).toEqual([ids.c1]);
    const c = await contract(ids.c1);
    await ok(call('POST', `/v1/sales/contracts/${ids.c1}/end`, S, { reason: 'Let it lapse: they moved their stays elsewhere', version: c.version }));
    expect((await ok(call('GET', '/v1/sales/contracts', S))).items).toEqual([]);
    expect((await ok(call('GET', `/v1/sales/contracts?state=ALL&companyId=${ids.co}`, S))).items.map((x: { number: string }) => x.number)).toEqual(['CT-0002', 'CT-0001']);
    expect((await inbox(S)).find((x) => x.kind === 'CONTRACTS_TO_RENEW')).toBeUndefined();
    at('2026-11-05', '09:00');
  });

  it('cannot be made for an archived account', async () => {
    const co = (await ok(call('POST', '/v1/companies', K.k.OM, { name: 'Gone Ltd', creditLimit: '1000' }), 201)).id;
    await ok(call('PUT', `/v1/companies/${co}/status`, K.k.OM, { status: 'ARCHIVED', reason: 'Closed down' }));
    await code(call('POST', '/v1/sales/contracts', S, { companyId: co, title: 'Late deal', validFrom: '2026-12-01', validTo: '2027-11-30' }), 409, 'ACCOUNT_ARCHIVED');
  });
});

describe('who looks after an account', () => {
  it('is one salesperson, set by the sales team and shown on the account', async () => {
    await code(call('PUT', `/v1/sales/accounts/${ids.co}/owner`, S, { ownerId: ids.desk }), 422, 'NOT_A_SALESPERSON');
    await code(call('PUT', `/v1/sales/accounts/${ids.co}/owner`, mgr, { ownerId: ids.S }), 403, 'PERMISSION_DENIED');
    expect(await ok(call('PUT', `/v1/sales/accounts/${ids.co}/owner`, S, { ownerId: ids.S }))).toMatchObject({ salesOwner: { id: ids.S } });
    await code(call('PUT', `/v1/sales/accounts/${ids.co}/owner`, S, { ownerId: ids.S }), 409, 'NO_CHANGE');
    expect((await ok(call('GET', `/v1/sales/accounts/${ids.co}`, mgr))).company).toMatchObject({ id: ids.co, name: 'Engro Corp', salesOwner: { id: ids.S } });
    expect((await ok(call('GET', `/v1/sales/accounts/${ids.co2}`, S))).company.salesOwner).toBeNull();
  });
});

describe('production per salesperson (20.11)', () => {
  it('counts the stays booked for the accounts each one looks after, what they won and what they did', async () => {
    const corp = async (h: W, arrival: string, departure: string, companyId: string) => {                    // a company booking: the company is on the quote
      const q = (await ok(call('POST', u(h, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE', companyId }))).options[0].quoteToken as string;
      const g = await ok(call('POST', '/v1/guests', O(), { fullName: `Corporate guest ${arrival}`, phone: `0300${String(6100000 + Math.floor(Math.random() * 99999)).slice(-7)}`, nationality: 'PK' }), 201);
      return ok(call('POST', u(h, 'reservations'), O(), { guestId: g.id, source: 'CORPORATE', lines: [{ quoteToken: q }] }, key()), 201);
    };
    await corp(w, '2026-11-10', '2026-11-12', ids.co);                                                       // 2 nights for Engro (looked after by S)
    await corp(w, '2026-11-11', '2026-11-12', ids.co2);                                                      // 1 night for an account nobody looks after
    await book(w, { arrival: '2026-11-11', departure: '2026-11-12' });                                       // not corporate: not sales production
    await corp(creek, '2026-11-11', '2026-11-12', ids.co);                                                   // another branch
    at('2026-11-06', '10:00');
    const o = await ok(call('POST', '/v1/sales/opportunities', S, { name: 'Engro training block', propertyId: w.pid, companyId: ids.co, value: '480000', expectedOn: '2026-12-01' }), 201);
    await ok(call('POST', `/v1/sales/opportunities/${o.id}/stage`, S, { stage: 'WON', version: o.version }));
    const lost = await ok(call('POST', '/v1/sales/opportunities', S, { name: 'Lucky conference', propertyId: w.pid, value: '200000', expectedOn: '2026-12-05' }), 201);
    await ok(call('POST', `/v1/sales/opportunities/${lost.id}/stage`, S, { stage: 'LOST', reason: 'Chose a hotel nearer their plant', version: lost.version }));
    await ok(call('POST', '/v1/sales/activities', S, { kind: 'VISIT', subject: 'Met the admin manager', companyId: ids.co }), 201);
    await ok(call('POST', '/v1/sales/activities', S2, { kind: 'CALL', subject: 'Cold call', companyId: ids.co2 }), 201);
    at('2026-11-05', '09:00');

    await code(call('GET', u(w, 'insights/sales-production?from=2026-11-01&to=2026-11-30'), desk), 403, 'PERMISSION_DENIED');
    const r = await report('sales-production', 'from=2026-11-01&to=2026-11-30', S);
    const row = (who: string) => r.rows.find((x: { who: string }) => x.who === who);
    const name = async (id: string) => (await adminDb.selectFrom('staff_user').select('full_name').where('id', '=', id).executeTakeFirstOrThrow()).full_name;
    expect(row(await name(ids.S))).toMatchObject({ accounts: 1, bookings: 1, nights: 2, rev: '2400000', adr: '1200000', won: 1, lost: 1, winRate: 50, value: '48000000', signed: 1, acts: 1 });
    expect(row(await name(ids.S2))).toMatchObject({ accounts: 0, nights: 0, won: 0, acts: 1 });
    expect(row('No salesperson')).toMatchObject({ bookings: 1, nights: 1, rev: '1200000', won: null });
    expect(r.rows[r.rows.length - 1].who).toBe('No salesperson');
    const kpi = (k: string) => r.kpis.find((x: { key: string }) => x.key === k).value;
    expect(kpi('rev')).toBe('24000.00'); expect(kpi('share')).toBeCloseTo(66.7, 1); expect(kpi('value')).toBe('480000.00'); expect(kpi('rate')).toBe(50);
    // a period with none of it
    expect((await report('sales-production', 'from=2026-10-01&to=2026-10-31')).rows.find((x: { who: string }) => x.who === 'No salesperson')).toBeUndefined();
  });
});

describe('lead conversion (20.14)', () => {
  it('shows, by source or by salesperson, how many leads were qualified and became business won', async () => {
    at('2026-11-07', '11:00');
    const add = (b: Record<string, unknown>, h = S) => ok(call('POST', '/v1/sales/leads', h, b), 201);
    const a = await add({ name: 'Systems Ltd', source: 'REFERRAL', propertyId: w.pid });
    const q = await ok(call('POST', `/v1/sales/leads/${a.id}/qualify`, S, { value: '300000', expectedOn: '2026-12-10', version: a.version }), 201);
    const won = await ok(call('GET', `/v1/sales/opportunities/${q.opportunityId}`, S));
    await ok(call('POST', `/v1/sales/opportunities/${won.id}/stage`, S, { stage: 'WON', version: won.version }));
    const b = await add({ name: 'Tiny startup', source: 'REFERRAL', propertyId: w.pid });
    await ok(call('POST', `/v1/sales/leads/${b.id}/disqualify`, S, { reason: 'No budget this year', version: b.version }));
    await add({ name: 'Caller from Multan', source: 'PHONE', propertyId: w.pid }, S2);
    await add({ name: 'Expo contact', source: 'EVENT' });                                                      // no branch yet
    await add({ name: 'Creek wedding', source: 'PHONE', propertyId: creek.pid });                              // another branch
    at('2026-11-05', '09:00');

    const r = await report('sales-conversion', 'from=2026-11-01&to=2026-11-30', S);
    const row = (what: string) => r.rows.find((x: { what: string }) => x.what === what);
    expect(r.rows.map((x: { what: string }) => x.what)).toEqual(['Referral', 'Phone']);
    expect(row('Referral')).toMatchObject({ leads: 2, open: 0, qualified: 1, dq: 1, qPct: 50, won: 1, lost: 0, pipe: 0, winRate: 100, toWon: 50, value: '30000000' });
    expect(row('Phone')).toMatchObject({ leads: 1, open: 1, qualified: 0, won: 0, winRate: null });
    const by = await report('sales-conversion', 'from=2026-11-01&to=2026-11-30&view=OWNER');
    const name = async (id: string) => (await adminDb.selectFrom('staff_user').select('full_name').where('id', '=', id).executeTakeFirstOrThrow()).full_name;
    expect(by.rows.find((x: { what: string }) => x.what === 'Salesperson' || x.what === undefined)).toBeUndefined();
    expect(by.rows.find((x: { what: string }) => x.what === 'Unknown')).toBeUndefined();
    expect(by.rows.map((x: { what: string; leads: number }) => [x.what, x.leads])).toEqual(expect.arrayContaining([[await name(ids.S), 2], [await name(ids.S2), 1]]));
    expect(by.columns[0].label).toBe('Salesperson');
    const all = await report('sales-conversion', 'from=2026-11-01&to=2026-11-30&group=ALL');
    expect(all.kpis.find((x: { key: string }) => x.key === 'leads').value).toBe(5);
    expect(all.meta.params).toMatchObject({ view: 'SOURCE', group: 'ALL' });
  });
});

describe('group business in the forecast (19.17)', () => {
  it('shows group nights and revenue on the books and the rooms still held at the agreed rate', async () => {
    const g = (await ok(call('POST', u(w, 'groups'), O(), { name: 'Engro offsite', contactName: 'Hamid Raza', companyId: ids.co, cutoffDate: '2026-11-15', blocks: [{ roomTypeId: w.rt, arrival: '2026-11-20', departure: '2026-11-22', rooms: 3 }] }), 201)).id as string;
    const block = (await ok(call('GET', u(w, `groups/${g}`), O()))).blocks[0].id as string;
    await ok(call('PUT', u(w, `groups/${g}/blocks/${block}/rate`), O(), { amount: '9000' }));
    const q = (await call('POST', u(w, 'quotes'), O(), { arrival: '2026-11-20', departure: '2026-11-22', adults: 2, channel: 'PHONE', groupId: g })).json();
    const gu = await ok(call('POST', '/v1/guests', O(), { fullName: 'Group Guest', phone: '03007712345', nationality: 'PK' }), 201);
    await ok(call('POST', u(w, `groups/${g}/reservations`), O(), { guestId: gu.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);

    const r = await report('forecast', 'from=2026-11-19&to=2026-11-23');
    const row = (d: string) => r.rows.find((x: { date: string }) => x.date === d);
    expect(row('2026-11-19')).toMatchObject({ gOtb: 0, held: 0, heldRev: '0' });
    expect(row('2026-11-20')).toMatchObject({ gOtb: 1, gRev: '900000', held: 2, heldRev: '1800000' });
    expect(row('2026-11-21')).toMatchObject({ gOtb: 1, held: 2, heldRev: '1800000' });
    const kpi = (k: string) => r.kpis.find((x: { key: string }) => x.key === k).value;
    expect(kpi('held')).toBe(4); expect(kpi('grp')).toBe('54000.00');                                          // 2 nights on the books at 9,000 + 4 held at 9,000
    expect(r.columns.map((c: { key: string }) => c.key)).toEqual(expect.arrayContaining(['gOtb', 'gRev', 'held', 'heldRev']));
    expect(r.notes.join(' ')).toContain('shown beside the forecast');
    // a block with no agreed rate is valued at the date's ADR
    await ok(call('PUT', u(w, `groups/${g}/blocks/${block}/rate`), O(), { amount: null }));
    expect((await report('forecast', 'from=2026-11-20&to=2026-11-20')).rows[0]).toMatchObject({ held: 2, heldRev: String(2 * 900000) });
  });

  it('adds the rooms still held to the forecast when asked, never above the rooms that can be sold', async () => {
    // history: twelve past dates with 2 rooms on the books 15 days before and 4 finally sold, so a date 15 days ahead has a forecast
    const rt = w.rt; const owner = (await adminDb.selectFrom('staff_user').select('id').where('tenant_id', '=', K.k.T.tenantId).executeTakeFirstOrThrow()).id;
    const runId = (await adminDb.insertInto('night_audit_run').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, business_date: '2026-10-01', status: 'COMPLETED', started_by: owner } as never).returning('id').executeTakeFirstOrThrow()).id;
    for (let n = 0; n < 12; n++) {
      const d = new Date(Date.UTC(2026, 9, 10 + n)).toISOString().slice(0, 10); const sd = new Date(Date.parse(`${d}T00:00:00Z`) - 15 * 86_400_000).toISOString().slice(0, 10);
      await adminDb.insertInto('booking_snapshot').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, snapshot_date: sd, stay_date: d, room_type_id: rt, channel: 'PHONE', rooms: 2, revenue_minor: '2400000' } as never).execute();
      await adminDb.insertInto('daily_property_stats').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, business_date: d, run_id: runId, currency: 'PKR', rooms_total: 6, rooms_out_of_order: 0, rooms_available: 6, rooms_sold: 4, occupancy_bp: 6667,
        room_revenue_minor: '4800000', fees_minor: '0', other_revenue_minor: '0', adr_minor: '1200000', revpar_minor: '800000', arrivals: 0, departures: 0, in_house: 0, no_shows: 0, cancellations: 0, guest_ledger_minor: '0', advance_deposits_minor: '0', payments: '{}', cashier_variance_minor: '0', details: '{}' } as never).execute();
    }
    await adminDb.updateTable('property').set({ business_date: '2026-11-05' }).where('id', '=', w.pid).execute();
    const beside = (await report('forecast', 'from=2026-11-20&to=2026-11-20')).rows[0];
    const added = (await report('forecast', 'from=2026-11-20&to=2026-11-20&view=ADD')).rows[0];
    expect(beside.nights).not.toBeNull();
    expect(added.held).toBe(2);
    expect(added.nights).toBe(Math.min(6, beside.nights + 2));
    expect(BigInt(added.revenue)).toBeGreaterThan(BigInt(beside.revenue));
  });
});
