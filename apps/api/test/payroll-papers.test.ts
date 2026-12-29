import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { inflateRawSync } from 'node:zlib';
import { sql } from 'kysely';
import { addUser, adminDb, as, assignRole, createTestApp, provision } from './harness.js';
import { toXlsx } from '../src/common/xlsx.js';

// the hotels' business date in the tests is 20 October 2026
let app: NestFastifyApplication; let T: Awaited<ReturnType<typeof provision>>; let A: string; let B: string; let OM: Record<string, string>; let ACC: Record<string, string>; let ACCM: Record<string, string>; let sep = ''; const emp: Record<string, string> = {};
const call = (method: 'GET' | 'POST' | 'PUT', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url: `/v1/payroll/${url}`, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); };
const user = async (name: string, role: string, branch?: string, mfa = false) => { const u = await addUser(T.tenantId, `${name}@papers.test`); await assignRole(T.tenantId, u, role, branch ? 'PROPERTY' : 'TENANT', branch ?? null); return as(T.tenantId, u, { mfa }); };
const hire = async (name: string, branchId: string, salary: string, over: object = {}) => { emp[name] = (await ok(call('POST', 'employees', ACC, { fullName: name, jobTitle: 'Cleaner', branchId, joinedOn: '2026-01-01', payMethod: 'CASH', salary, ...over }), 201)).id; };
const prepared = async (b: object) => (await ok(call('POST', 'runs', ACC, b), 201)).id as string;
const approve = async (id: string) => { await ok(call('POST', `runs/${id}/submit`, ACC)); await ok(call('POST', `runs/${id}/decide`, OM, { approve: true })); };
/** The parts of a workbook, by name. */
const parts = (file: Buffer) => { const out: Record<string, string> = {}; let at = 0; while (file.readUInt32LE(at) === 0x04034b50) { const size = file.readUInt32LE(at + 18), n = file.readUInt16LE(at + 26); const from = at + 30 + n; out[file.subarray(at + 30, from).toString()] = inflateRawSync(file.subarray(from, from + size)).toString('utf8'); at = from + size; } return out; };
const sheet = (r: { file: string }, i = 1) => parts(Buffer.from(r.file, 'base64'))[`xl/worksheets/sheet${i}.xml`]!;
const texts = (xml: string) => [...xml.matchAll(/<t [^>]*>([^<]*)<\/t>|<v>([^<]*)<\/v>/g)].map((m) => m[1] ?? m[2]);

beforeAll(async () => {
  app = await createTestApp(); T = await provision(app, 'paypapers'); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); [A, B] = T.propertyIds as [string, string];
  const acc = await addUser(T.tenantId, 'acc@papers.test'); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null); ACC = as(T.tenantId, acc); ACCM = as(T.tenantId, acc, { mfa: true });
  await hire('Ali', A, '30000'); await hire('=Bilal & Co', A, '45000', { payMethod: 'BANK', bankName: 'HBL', accountTitle: 'BILAL <A>', accountNumber: '0012345678901234567' }); await hire('Chand', B, '60000', { payMethod: 'BANK', bankName: 'Meezan', accountNumber: 'PK36 SCBL 0000 0011 2345 6702' });
  await ok(call('POST', 'advances', ACC, { employeeId: emp.Ali, amount: '5000', date: '2026-08-01', monthly: '2000' }), 201);
  sep = await prepared({ month: '2026-09' }); const d = await ok(call('GET', `runs/${sep}`, ACC)); const ali = d.lines.find((l: any) => l.name === 'Ali');
  await code(call('GET', `runs/${sep}/payslips`, ACC), 409, 'PAYROLL_STATE'); await code(call('POST', `runs/${sep}/bank-list`, ACCM, {}), 409, 'PAYROLL_STATE');
  await ok(call('PUT', `runs/${sep}/lines/${ali.id}`, ACC, { unpaidDays: 3, overtime: '1000', bonus: '0', salesBonus: '500', advance: '2000', tax: '100', note: 'Was late' })); await approve(sep);
});
afterAll(async () => { await app.close(); });

describe('payroll papers', () => {
  it('gives each person a payslip that adds up, with how they were paid and what they still owe', async () => {
    let d = await ok(call('GET', `runs/${sep}/payslips`, ACC)); expect(d).toMatchObject({ number: 'PR-0001', month: '2026-09', kind: 'MONTHLY' }); expect(d.slips).toHaveLength(3); const of = (n: string) => d.slips.find((s: any) => s.name === n);
    expect(of('Ali')).toMatchObject({ salary: '30000.00', days: 27, earned: '27000.00', overtime: '1000.00', salesBonus: '500.00', gross: '28500.00', advance: '2000.00', tax: '100.00', net: '26400.00', owes: '3000.00', paidBy: 'CASH', paidOn: null, accountLast4: null });
    expect(of('Chand')).toMatchObject({ paidBy: 'BANK', bank: 'Meezan', accountLast4: '6702', owes: '0.00' }); expect(JSON.stringify(d)).not.toMatch(/0012345678901234567|PK36SCBL|Was late/);
    await ok(call('POST', `runs/${sep}/pay`, ACC, { lineIds: [of('Chand').id], date: '2026-10-05', from: { book: 'CASH' } })); d = await ok(call('GET', `runs/${sep}/payslips`, ACC)); expect(of('Chand')).toMatchObject({ paidBy: 'CASH', paidOn: '2026-10-05', accountLast4: null });
    const p = (await ok(call('GET', `runs/${sep}`, ACC))).payments[0].id; await ok(call('POST', `runs/${sep}/payments/${p}/undo`, ACC, { reason: 'It was by bank' }));
  });

  it('gives the bank a list with whole account numbers kept as text, only after a second factor, and records it', async () => {
    await code(call('POST', `runs/${sep}/bank-list`, ACC, {}), 403, 'MFA_REQUIRED'); const r = await ok(call('POST', `runs/${sep}/bank-list`, ACCM, {})); expect(r).toMatchObject({ filename: 'bank-list-PR-0001-2026-09.xlsx', people: 2 });
    const xml = sheet(r); expect(xml).toContain('t="inlineStr"><is><t xml:space="preserve">0012345678901234567</t>'); expect(xml).not.toContain('<f>'); const x = texts(xml);
    expect(x.slice(9, 18)).toEqual(['1', 'EMP-0002', '=Bilal &amp; Co', 'BILAL &lt;A&gt;', 'HBL', '0012345678901234567', '45000.00', 'Salary 2026-09', expect.any(String)]); expect(x).toContain('PK36SCBL0000001123456702'); expect(x.slice(-2)).toEqual(['Total', '105000.00']); expect(x).not.toContain('Ali');
    // only the people chosen, and nobody already paid
    const d = await ok(call('GET', `runs/${sep}`, ACC)); const chand = d.lines.find((l: any) => l.name === 'Chand').id, ali = d.lines.find((l: any) => l.name === 'Ali').id; expect((await ok(call('POST', `runs/${sep}/bank-list`, ACCM, { lineIds: [chand, ali] }))).people).toBe(1); await code(call('POST', `runs/${sep}/bank-list`, ACCM, { lineIds: [ali] }), 409, 'NOBODY_TO_PAY');
    await ok(call('POST', `runs/${sep}/pay`, ACC, { lineIds: [chand], date: '2026-10-05', from: { book: 'CASH' } })); expect((await ok(call('POST', `runs/${sep}/bank-list`, ACCM, {}))).people).toBe(1);
    const log = JSON.stringify((await sql`SELECT after FROM audit_log WHERE tenant_id = ${T.tenantId} AND action = 'payroll.run.bank_list'`.execute(adminDb)).rows); expect(JSON.parse(log)).toHaveLength(3); expect(log).not.toMatch(/45000|0012345/);
  });

  it('reports what approved runs came to, by month and by person, and the file says the same', async () => {
    const eid = await prepared({ kind: 'EID', title: 'Eid bonus', date: '2026-10-10', amount: '1000' }); await approve(eid); const oct = await prepared({ month: '2026-10', branchId: A });     // still being prepared: not counted
    const d = await ok(call('GET', 'reports?from=2026-07&to=2026-10', ACC)); expect(d.months.map((m: any) => [m.month, m.people, m.salaries, m.eid, m.cost, m.net, m.due])).toEqual([['2026-09', 2, '73000.00', '0.00', '73500.00', '71400.00', '71400.00'], ['2026-09', 1, '60000.00', '0.00', '60000.00', '60000.00', '0.00'], ['2026-10', 2, '0.00', '2000.00', '2000.00', '2000.00', '2000.00'], ['2026-10', 1, '0.00', '1000.00', '1000.00', '1000.00', '1000.00']]);
    expect(d.people).toBe(3); expect(d.total).toMatchObject({ cost: '136500.00', advance: '2000.00', tax: '100.00', net: '134400.00', due: '74400.00', bonus: '0.00', sales: '500.00' }); expect(d.persons.find((p: any) => p.name === 'Ali')).toMatchObject({ salaries: '28000.00', eid: '1000.00', cost: '29500.00', net: '27400.00' });
    expect((await ok(call('GET', `reports?from=2026-10&to=2026-10&branchId=${B}`, ACC))).total.cost).toBe('1000.00'); const f = await ok(call('GET', 'reports/file?from=2026-07&to=2026-10', ACC)); expect(texts(sheet(f)).slice(-9)).toEqual([...Object.values(d.total)]); expect(texts(sheet(f, 2))).toContain('=Bilal &amp; Co');
    for (const bad of ['from=2026-10&to=2026-07', 'from=2026-13&to=2026-13', 'to=2026-10', 'from=2010-01&to=2026-10']) expect((await call('GET', `reports?${bad}`, ACC)).statusCode, bad).toBe(400);
    await ok(call('POST', `runs/${oct}/cancel`, ACC)); await ok(call('POST', `runs/${eid}/reverse`, OM, { reason: 'Wrong amount' })); expect((await ok(call('GET', 'reports?from=2026-10&to=2026-10', ACC))).months).toEqual([]); await code(call('GET', `runs/${eid}/payslips`, ACC), 409, 'PAYROLL_STATE');
  });

  it('shows people only what their right and their branches allow', async () => {
    const gm = await user('gm', 'general_manager', undefined, true), one = await user('one', 'accountant', A, true); for (const u of ['reports?from=2026-09&to=2026-09', 'reports/file?from=2026-09&to=2026-09', `runs/${sep}/payslips`]) await code(call('GET', u, gm), 403, 'PERMISSION_DENIED'); await code(call('POST', `runs/${sep}/bank-list`, gm, {}), 403, 'PERMISSION_DENIED');
    const d = await ok(call('GET', 'reports?from=2026-09&to=2026-09', one)); expect(d.persons.map((p: any) => p.name).sort()).toEqual(['=Bilal & Co', 'Ali']); await code(call('GET', `reports?from=2026-09&to=2026-09&branchId=${B}`, one), 404, 'NOT_FOUND'); await code(call('GET', `runs/${sep}/payslips`, one), 404, 'NOT_FOUND'); await code(call('POST', `runs/${sep}/bank-list`, one, {}), 404, 'NOT_FOUND');
    const T2 = await provision(app, 'paypapers2'); const O2 = as(T2.tenantId, T2.ownerUserId, { mfa: true }); await code(call('GET', `runs/${sep}/payslips`, O2), 404, 'NOT_FOUND'); await code(call('POST', `runs/${sep}/bank-list`, O2, {}), 404, 'NOT_FOUND'); expect((await ok(call('GET', 'reports?from=2026-09&to=2026-09', O2))).persons).toEqual([]);
  });
});

it('writes a workbook with safe names and text', () => {
  const p = parts(toXlsx([{ name: 'A/B:[C]?* and a name that is far too long for Excel', widths: [5], header: ['H'], rows: [['=1+1\u0001'], [null], [7]] }])); expect(Object.keys(p)).toHaveLength(6);
  expect(/sheet name="([^"]*)"/.exec(p['xl/workbook.xml']!)![1]).toHaveLength(31); expect(p['xl/workbook.xml']).not.toMatch(/name="[^"]*[/:?*[\]]/); expect(texts(p['xl/worksheets/sheet1.xml']!)).toEqual(['H', '=1+1', '7']);
});
