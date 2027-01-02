import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';

const MEDIA = process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'hos-payroll-'));

let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let O: Record<string, string>; let OM: Record<string, string>; let A: string; let B: string;
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const E = 'payroll/employees';
// the hotels' business date in the tests is 20 October 2026
const person = (over: object = {}) => ({ fullName: 'Rashid Khan', jobTitle: 'Security guard', branchId: A, joinedOn: '2026-08-10', payMethod: 'CASH', ...over });
const who = async (name: string, role: string, branch?: string) => { const u = await addUser(T.tenantId, `${name}@payroll.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u); };
const find = async (id: string, h = O) => ((await ok(call('GET', E, h))).items as any[]).find((e) => e.id === id);

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'payroll'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds; });
afterAll(async () => { await app.close(); });

describe('payroll: employees and what they are paid', () => {
  it('keeps every salary by month: a raise later, a correction for the same month, and the total for people working now', async () => {
    const { id, number } = await ok(call('POST', E, O, person({ salary: '35000' })), 201); expect(number).toBe('EMP-0001');
    expect(await find(id)).toMatchObject({ salary: '35000.00', next: null, left: false, accountLast4: null });
    await ok(call('POST', `${E}/${id}/salaries`, O, { fromMonth: '2026-12', amount: '42000', reason: 'Yearly increase' }), 201);
    expect(await find(id)).toMatchObject({ salary: '35000.00', next: { fromMonth: '2026-12', amount: '42000.00' } });
    await ok(call('POST', `${E}/${id}/salaries`, O, { fromMonth: '2026-10', amount: '36000', reason: 'Raise' }), 201);
    await ok(call('POST', `${E}/${id}/salaries`, O, { fromMonth: '2026-10', amount: '37000', reason: 'Typed wrong' }), 201);
    expect((await find(id)).salary).toBe('37000.00');
    const h = (await ok(call('GET', `${E}/${id}/salaries`, O))).items as any[];
    expect(h.map((s) => [s.fromMonth, s.amount, s.replaced])).toEqual([['2026-12', '42000.00', false], ['2026-10', '37000.00', false], ['2026-10', '36000.00', true], ['2026-08', '35000.00', false]]);

    const b = await ok(call('POST', E, O, person({ fullName: 'Sana Bibi', jobTitle: 'Housekeeper', branchId: B, salary: '30000' })), 201);
    let l = await ok(call('GET', E, O)); expect([l.active, l.monthly]).toEqual([2, '67000.00']);
    // the last working day still counts; the day after, they have left
    await ok(call('PUT', `${E}/${b.id}`, O, person({ fullName: 'Sana Bibi', jobTitle: 'Housekeeper', branchId: B, leftOn: '2026-10-20' }))); expect(await find(b.id)).toMatchObject({ left: false, leftOn: '2026-10-20' });
    await ok(call('PUT', `${E}/${b.id}`, O, person({ fullName: 'Sana Bibi', jobTitle: 'Housekeeper', branchId: B, leftOn: '2026-10-19' })));
    l = await ok(call('GET', E, O)); expect([l.active, l.monthly, l.items.length]).toEqual([1, '37000.00', 2]);
    await code(call('POST', `${E}/${b.id}/salaries`, O, { fromMonth: '2026-11', amount: '31000', reason: 'Raise' }), 409, 'EMPLOYEE_LEFT');
  });

  it('refuses what does not make sense', async () => {
    for (const bad of [{ salary: '0' }, {}, { salary: '-5' }, { salary: '100', joinedOn: '2026-02-30' }, { salary: '100', fullName: ' ' }]) expect((await call('POST', E, O, person(bad))).statusCode, JSON.stringify(bad)).toBe(400);
    await code(call('POST', E, O, person({ salary: '100', payMethod: 'BANK', bankName: 'HBL' })), 400, 'BANK_DETAILS_NEEDED');
    const { id } = await ok(call('POST', E, O, person({ fullName: 'Date Check', salary: '20000' })), 201);
    await code(call('PUT', `${E}/${id}`, O, person({ leftOn: '2026-08-09' })), 400, 'LEFT_BEFORE_JOINED');
    // an earlier joining month needs a salary for it first
    await code(call('PUT', `${E}/${id}`, O, person({ joinedOn: '2026-07-01' })), 409, 'SALARY_STARTS_LATER');
    await ok(call('POST', `${E}/${id}/salaries`, O, { fromMonth: '2026-07', amount: '20000', reason: 'Joined earlier' }), 201); await ok(call('PUT', `${E}/${id}`, O, person({ joinedOn: '2026-07-01' })));
  });

  it('numbers employees one by one even when they are added at the same moment', async () => {
    const r = await Promise.all([1, 2, 3, 4].map((n) => ok(call('POST', E, O, person({ fullName: `Together ${n}`, salary: '1000' })), 201)));
    expect(new Set(r.map((x) => x.number)).size).toBe(4);
  });

  it('keeps the bank account encrypted, shows its last four digits only, and keeps it when the form leaves it empty', async () => {
    const no = 'PK36SCBL0000001123456702';
    const { id } = await ok(call('POST', E, O, person({ fullName: 'Bank Person', payMethod: 'BANK', bankName: 'SCB', accountNumber: 'pk36 scbl 0000 0011 2345 6702', salary: '50000' })), 201);
    const row = () => adminDb.selectFrom('payroll_employee').select(['account_sealed', 'account_last4']).where('id', '=', id).executeTakeFirstOrThrow();
    const first = await row(); expect(first.account_sealed).toMatch(/^v1:/); expect(first.account_last4).toBe('6702'); expect((await call('GET', E, O)).body).not.toContain(no);
    await ok(call('PUT', `${E}/${id}`, O, person({ fullName: 'Bank Person', payMethod: 'BANK', bankName: 'SCB' }))); expect(await row()).toEqual(first);
    await ok(call('PUT', `${E}/${id}`, O, person({ fullName: 'Bank Person', payMethod: 'BANK', bankName: 'HBL', accountNumber: '1234-5678901' }))); expect((await row()).account_last4).toBe('8901');
    const log = await sql<{ t: string }>`SELECT coalesce(string_agg(coalesce(before::text, '') || coalesce(after::text, ''), ' '), '') AS t FROM audit_log WHERE tenant_id = ${T.tenantId} AND action LIKE 'payroll.%'`.execute(adminDb);
    const t = log.rows[0]!.t; expect(t).toContain('Bank Person'); expect(t).toContain('"fromMonth"'); for (const secret of [no, '12345678901', '50000', '37000']) expect(t, secret).not.toContain(secret);
  });

  it('is only for people with the payroll right, at their branches, and never for another business', async () => {
    const accountant = await who('acc', 'accountant'), gm = await who('gm', 'general_manager'), one = await who('one', 'accountant', A);
    await ok(call('GET', E, accountant)); await ok(call('POST', E, accountant, person({ fullName: 'By Accountant', salary: '1000' })), 201);
    for (const h of [gm, await who('fd', 'front_desk_agent', A), await who('ba', 'branch_accountant', A)]) { await code(call('GET', E, h), 403, 'PERMISSION_DENIED'); await code(call('POST', E, h, person({ salary: '1' })), 403, 'PERMISSION_DENIED'); }
    const other = await ok(call('POST', E, O, person({ fullName: 'Other Branch', branchId: B, salary: '1000' })), 201); const mine = await ok(call('POST', E, one, person({ fullName: 'My Branch', salary: '1000' })), 201);
    const seen = (await ok(call('GET', E, one))).items as any[]; expect(seen.length).toBeGreaterThan(0); expect(new Set(seen.map((e) => e.branchId))).toEqual(new Set([A]));
    await code(call('GET', `${E}/${other.id}/salaries`, one), 404, 'NOT_FOUND'); await code(call('PUT', `${E}/${other.id}`, one, person()), 404, 'NOT_FOUND'); await code(call('POST', `${E}/${other.id}/salaries`, one, { fromMonth: '2026-10', amount: '9', reason: 'Raise' }), 404, 'NOT_FOUND');
    await code(call('POST', E, one, person({ branchId: B, salary: '1000' })), 403, 'BRANCH_NOT_ALLOWED'); await code(call('PUT', `${E}/${mine.id}`, one, person({ branchId: B })), 403, 'BRANCH_NOT_ALLOWED');
    const T2 = await provision(app, 'payroll2'); const O2 = as(T2.tenantId, T2.ownerUserId);
    expect((await ok(call('GET', E, O2))).items).toEqual([]); await code(call('GET', `${E}/${mine.id}/salaries`, O2), 404, 'NOT_FOUND'); await code(call('POST', E, O2, person({ salary: '1000' })), 400, 'BRANCH_UNKNOWN');
  });

  it('keeps the rest of a person: identity card, address, how they are employed, who to call, and three pictures', async () => {
    const cnic = '35202-1234567-1'; const full = { fatherName: 'Gul Khan', dateOfBirth: '1990-03-05', gender: 'MALE', maritalStatus: 'MARRIED', bloodGroup: 'B+', cnic, cnicExpiry: '2026-10-01', email: 'rashid@example.com', address: 'House 4, Street 2', city: 'Lahore', district: 'Lahore', village: 'Kot Lakhpat',
      department: 'Security', employmentType: 'CONTRACT', contractEndsOn: '2027-08-09', workingDays: 6, emergencyContacts: [{ name: 'Gul Khan', relationship: 'Father', phone: '0300 1112223' }, { name: 'Amna', relationship: 'Wife', phone: '0301 4445556' }] };
    const { id } = await ok(call('POST', E, O, person({ fullName: 'Full Record', salary: '40000', ...full })), 201);
    const d = await ok(call('GET', `${E}/${id}`, O)); expect(d).toMatchObject({ ...full, cnic: '3520212345671', files: [] });
    expect(await find(id)).toMatchObject({ department: 'Security', employmentType: 'CONTRACT', contractEndsOn: '2027-08-09', cardExpired: true, photo: null });
    // the card number is encrypted, and neither it nor the address reaches the list or the audit trail
    const row = await adminDb.selectFrom('payroll_employee').select(['cnic_sealed', 'cnic_last4']).where('id', '=', id).executeTakeFirstOrThrow(); expect(row.cnic_sealed).toMatch(/^v1:/); expect(row.cnic_last4).toBe('5671');
    expect((await call('GET', E, O)).body).not.toContain('3520212345671');
    // an older form that does not know these details leaves them alone; an empty one clears it; the list of people to call is replaced whole
    await ok(call('PUT', `${E}/${id}`, O, person({ fullName: 'Full Record' }))); expect(await ok(call('GET', `${E}/${id}`, O))).toMatchObject({ ...full, cnic: '3520212345671' });
    await ok(call('PUT', `${E}/${id}`, O, person({ fullName: 'Full Record', cnic: '', village: '', workingDays: null, employmentType: 'PERMANENT', emergencyContacts: [{ name: 'Amna', phone: '0301 4445556' }] })));
    expect(await ok(call('GET', `${E}/${id}`, O))).toMatchObject({ cnic: null, village: null, workingDays: null, employmentType: 'PERMANENT', city: 'Lahore', emergencyContacts: [{ name: 'Amna', relationship: null, phone: '0301 4445556' }] });
    const log = await sql<{ t: string }>`SELECT coalesce(string_agg(coalesce(before::text, '') || coalesce(after::text, ''), ' '), '') AS t FROM audit_log WHERE tenant_id = ${T.tenantId} AND resource_id = ${id}`.execute(adminDb);
    for (const secret of ['3520212345671', 'Street 2', '1112223']) expect(log.rows[0]!.t, secret).not.toContain(secret);
    for (const bad of [{ dateOfBirth: '2026-08-10' }, { workingDays: 8 }, { email: 'not-an-email' }, { cnic: '12' }, { gender: 'X' }, { emergencyContacts: [{ name: 'A', phone: '1' }] }, { emergencyContacts: Array.from({ length: 6 }, () => ({ name: 'Someone', phone: '0300 0000000' })) }])
      expect((await call('PUT', `${E}/${id}`, O, person({ fullName: 'Full Record', ...bad }))).statusCode, JSON.stringify(bad)).toBe(400);

    // pictures: one of each kind, a new one replaces the old one, and the person's picture is a picture
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]); const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]); const pdf = Buffer.from('%PDF-1.4 a scanned card');
    const up = (kind: string, data: Buffer, h = O, who = id) => { const b = '----hosboundary'; return app.inject({ method: 'POST', url: `/v1/${E}/${who}/files/${kind}`, headers: { ...h, 'content-type': `multipart/form-data; boundary=${b}` }, payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]) }); };
    await ok(up('PHOTO', jpg), 201); await ok(up('CNIC_FRONT', jpg), 201); await ok(up('CNIC_BACK', pdf), 201); await ok(up('PHOTO', png), 201);
    await code(up('PHOTO', pdf), 400, 'MEDIA_TYPE_UNSUPPORTED'); await code(up('PHOTO', Buffer.from('just some text, not a picture')), 400, 'MEDIA_TYPE_UNSUPPORTED'); expect((await up('SELFIE', jpg)).statusCode).toBe(404);
    expect((await ok(call('GET', `${E}/${id}`, O))).files).toEqual(['PHOTO', 'CNIC_FRONT', 'CNIC_BACK']); expect((await find(id)).photo).toMatch(/^[0-9a-f-]{36}$/);
    const got = await call('GET', `${E}/${id}/files/PHOTO`, O); expect(got.statusCode).toBe(200); expect(got.headers['content-type']).toBe('image/png'); expect(got.headers['cache-control']).toContain('no-store'); expect(got.rawPayload.equals(png)).toBe(true);
    expect(await adminDb.selectFrom('payroll_employee_file').select(['kind']).where('employee_id', '=', id).where('removed_at', 'is', null).execute()).toHaveLength(3);
    // only with the payroll right, and only at the person's branch
    const other = await who('files-b', 'accountant', B), gm = await who('files-gm', 'general_manager');
    await code(call('GET', `${E}/${id}`, other), 404, 'NOT_FOUND'); await code(call('GET', `${E}/${id}/files/PHOTO`, other), 404, 'NOT_FOUND'); await code(up('PHOTO', jpg, other), 404, 'NOT_FOUND');
    await code(call('GET', `${E}/${id}`, gm), 403, 'PERMISSION_DENIED'); await code(call('GET', `${E}/${id}/files/CNIC_FRONT`, gm), 403, 'PERMISSION_DENIED');
    await ok(app.inject({ method: 'DELETE', url: `/v1/${E}/${id}/files/CNIC_BACK`, headers: O })); await code(call('GET', `${E}/${id}/files/CNIC_BACK`, O), 404, 'NOT_FOUND');
    expect((await ok(call('GET', `${E}/${id}`, O))).files).toEqual(['PHOTO', 'CNIC_FRONT']);

    // the list asks for a small face, and a new picture has a new id, so the browser does not go on showing the old one
    const real = (c: string) => sharp({ create: { width: 1200, height: 900, channels: 3, background: c } }).jpeg().toBuffer(); const was = (await find(id)).photo;
    await ok(up('PHOTO', await real('#a33')), 201); const now = (await find(id)).photo; expect(now).toMatch(/^[0-9a-f-]{36}$/); expect(now).not.toBe(was);
    const face = await call('GET', `${E}/${id}/files/PHOTO?size=small&v=${now}`, O); expect(face.headers['content-type']).toBe('image/webp'); expect(face.headers['cache-control']).toContain('no-store'); expect(await sharp(face.rawPayload).metadata()).toMatchObject({ width: 128, height: 128 });
    expect((await call('GET', `${E}/${id}/files/PHOTO?size=small`, O)).rawPayload.equals(face.rawPayload)).toBe(true); expect((await call('GET', `${E}/${id}/files/PHOTO`, O)).headers['content-type']).toBe('image/jpeg');
    await code(call('GET', `${E}/${id}/files/PHOTO?size=small`, other), 404, 'NOT_FOUND');
    const faces = () => readdirSync(join(MEDIA, T.tenantId, 'private')).filter((n) => n.startsWith('.face-')); expect(faces()).toHaveLength(1);
    await ok(app.inject({ method: 'DELETE', url: `/v1/${E}/${id}/files/PHOTO`, headers: O })); expect(faces()).toEqual([]); expect((await find(id)).photo).toBeNull();
  });

  it('keeps who was shown an identity card number or a side of the card, and not when only the face was seen', async () => {
    const { id } = await ok(call('POST', E, O, person({ fullName: 'Card Seen', salary: '30000', cnic: '35202-7654321-1' })), 201); const plain = await ok(call('POST', E, O, person({ fullName: 'No Card', salary: '30000' })), 201);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]); const b = '----hosboundary';
    for (const kind of ['PHOTO', 'CNIC_FRONT']) await ok(app.inject({ method: 'POST', url: `/v1/${E}/${id}/files/${kind}`, headers: { ...O, 'content-type': `multipart/form-data; boundary=${b}` }, payload: Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: image/jpeg\r\n\r\n`), jpg, Buffer.from(`\r\n--${b}--\r\n`)]) }), 201);
    const seen = async (who: string) => (await adminDb.selectFrom('audit_log').select(['after', 'actor_id']).where('tenant_id', '=', T.tenantId).where('action', '=', 'payroll.employee.card.reveal').where('resource_id', '=', who).orderBy('occurred_at').execute());
    await call('GET', E, O); await call('GET', `${E}/${id}/files/PHOTO`, O); expect(await seen(id)).toEqual([]);
    await ok(call('GET', `${E}/${id}`, O)); expect((await call('GET', `${E}/${id}/files/CNIC_FRONT`, O)).statusCode).toBe(200); await ok(call('GET', `${E}/${plain.id}`, O));
    const log = await seen(id); expect(log.map((r) => r.after)).toEqual([{ shown: 'NUMBER' }, { shown: 'CNIC_FRONT' }]); expect(log.every((r) => !!r.actor_id)).toBe(true); expect(await seen(plain.id)).toEqual([]);
  });

  it('adds the accounts payroll needs to books that began without them, and says when a code is taken by something else', async () => {
    await code(call('POST', 'payroll/accounts', OM), 409, 'NO_CHART'); await ok(call('POST', 'finance/accounts/starter', OM));
    expect(await ok(call('GET', 'payroll/accounts', O))).toMatchObject({ ready: true });           // a new list has them
    await adminDb.deleteFrom('gl_account').where('tenant_id', '=', T.tenantId).where('code', 'in', ['5011', '5012', '5013', '1320']).execute();   // an older one does not
    expect((await ok(call('GET', 'payroll/accounts', O))).items.filter((a: any) => a.status === 'MISSING').map((a: any) => a.code)).toEqual(['5011', '5012', '5013', '1320']);
    await ok(call('POST', 'finance/accounts', OM, { code: '5012', name: 'Something owned', type: 'asset', parentCode: '1000' }), 201);
    await code(call('POST', 'payroll/accounts', O), 403, 'MFA_REQUIRED');
    expect((await ok(call('POST', 'payroll/accounts', OM))).added).toEqual(['5011', '5013', '1320']); expect((await ok(call('POST', 'payroll/accounts', OM))).added).toEqual([]);
    const a = await ok(call('GET', 'payroll/accounts', O)); expect(a.ready).toBe(false); expect(a.items.find((x: any) => x.code === '5012')).toMatchObject({ status: 'UNUSABLE', name: 'Something owned' });
  });
});
