import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'hos-finatt-'));
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown) => app.inject({ method, url, headers, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));
const upload = (url: string, headers: Record<string, string>, data: Buffer, name = 'invoice.pdf') => {
  const b = '----hosboundary';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
};
const pdf = (extra = 'x') => Buffer.from(`%PDF-1.4\n% ${extra}\n%%EOF\n`);
const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'fatt'); O = as(T.tenantId, T.ownerUserId); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());
const U = (t: string) => `/v1/finance/${t}`;

describe('finance attachments', () => {
  it('keeps invoice copies with a voucher or a request: type and size limits, branch scope, private download, removal only until posted', async () => {
    at('2026-11-10', '10:00');
    const OM = as(T.tenantId, T.ownerUserId, { mfa: true });
    const mkProp = async () => (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `FA${++n}`, name: `Branch ${n}` })).json().id as string;
    const p1 = await mkProp(), p2 = await mkProp();
    const mk = async (role: string, scope: 'TENANT' | 'PROPERTY' = 'TENANT', pid: string | null = null) => { const id = await addUser(T.tenantId, `${role}${++n}@fatt.test`); await assignRole(T.tenantId, id, role, scope, pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };
    const prep = await mk('accountant'), ba = await mk('branch_accountant', 'PROPERTY', p1), fd = await mk('front_desk_agent');
    await ok(call('POST', U('accounts/starter'), OM));
    const jv = async (pid: string) => (await ok(call('POST', U('vouchers'), prep.h, { type: 'JV', date: '2026-11-10', narration: 'Repair paid in cash', lines: [{ account: '5100', branchId: pid, debit: '15000' }, { account: '1010', branchId: pid, credit: '15000' }] }), 201)).id as string;
    const v1 = await jv(p1), v2 = await jv(p2);
    // adding: a real file in, a text file out
    const a = await ok(upload(U(`vouchers/${v1}/files`), prep.h, pdf(), 'Mart invoice 88.pdf'), 201);
    await code(upload(U(`vouchers/${v1}/files`), prep.h, Buffer.from('just some notes here, not a document'), 'notes.txt'), 400, 'MEDIA_TYPE_UNSUPPORTED');
    await code(upload(U(`vouchers/${v1}/files`), prep.h, Buffer.concat([pdf(), Buffer.alloc(10 * 1024 * 1024)]), 'big.pdf'), 413, 'MEDIA_TOO_LARGE');
    await ok(upload(U(`vouchers/${v1}/files`), prep.h, png(), 'receipt.png'), 201);
    const list = await ok(call('GET', U(`vouchers/${v1}/files`), prep.h)); expect(list.items.map((x: any) => x.name)).toEqual(['Mart invoice 88.pdf', 'receipt.png']); expect(list.locked).toBe(false);
    // stored on disk in the private folder, not served publicly
    const dir = join(process.env.MEDIA_DIR!, T.tenantId, 'private'); expect(readdirSync(dir)).toHaveLength(2);
    // downloading returns the same bytes, privately
    const dl = await call('GET', U(`vouchers/${v1}/files/${a.id}`), prep.h); expect(dl.statusCode).toBe(200); expect(dl.headers['content-type']).toBe('application/pdf'); expect(dl.headers['cache-control']).toBe('private, no-store'); expect(dl.rawPayload.equals(pdf())).toBe(true);
    // who may do what
    await code(call('GET', U(`vouchers/${v1}/files`), fd.h), 403, 'PERMISSION_DENIED');
    await code(upload(U(`vouchers/${v1}/files`), fd.h, pdf('fd')), 403, 'PERMISSION_DENIED');
    await ok(call('GET', U(`vouchers/${v1}/files`), ba.h)); await ok(upload(U(`vouchers/${v1}/files`), ba.h, pdf('ba'), 'branch copy.pdf'), 201);   // own branch
    await code(call('GET', U(`vouchers/${v2}/files`), ba.h), 403, 'BRANCH_NOT_ALLOWED'); await code(upload(U(`vouchers/${v2}/files`), ba.h, pdf('no')), 403, 'BRANCH_NOT_ALLOWED'); await code(call('GET', U(`vouchers/${v2}/files/${a.id}`), prep.h), 404, 'NOT_FOUND');
    // a file belongs to its own entry only
    await code(call('GET', U(`vouchers/${v2}/files/${a.id}`), ba.h), 403, 'BRANCH_NOT_ALLOWED');
    // at most 10 per entry
    for (let i = 0; i < 7; i++) await ok(upload(U(`vouchers/${v2}/files`), prep.h, pdf(`f${i}`), `f${i}.pdf`), 201);
    await ok(upload(U(`vouchers/${v2}/files`), prep.h, pdf('f7'), 'f7.pdf'), 201); await ok(upload(U(`vouchers/${v2}/files`), prep.h, pdf('f8'), 'f8.pdf'), 201); await ok(upload(U(`vouchers/${v2}/files`), prep.h, pdf('f9'), 'f9.pdf'), 201);
    await code(upload(U(`vouchers/${v2}/files`), prep.h, pdf('f10'), 'f10.pdf'), 409, 'ATTACHMENT_LIMIT');
    // removal while a draft; the file leaves the disk
    const before = readdirSync(dir).length; await ok(call('DELETE', U(`vouchers/${v1}/files/${a.id}`), prep.h)); expect(readdirSync(dir)).toHaveLength(before - 1);
    expect((await ok(call('GET', U(`vouchers/${v1}/files`), prep.h))).items.map((x: any) => x.name)).toEqual(['receipt.png', 'branch copy.pdf']); await code(call('GET', U(`vouchers/${v1}/files/${a.id}`), prep.h), 404, 'NOT_FOUND');
    // once posted the papers stay as evidence, but a late copy can still be added
    await ok(call('POST', U(`vouchers/${v1}/submit`), prep.h)); await ok(call('POST', U(`vouchers/${v1}/approve`), OM));
    const keep = (await ok(call('GET', U(`vouchers/${v1}/files`), prep.h))); expect(keep.locked).toBe(true);
    await code(call('DELETE', U(`vouchers/${v1}/files/${keep.items[0].id}`), prep.h), 409, 'ATTACHMENT_LOCKED');
    await ok(upload(U(`vouchers/${v1}/files`), prep.h, pdf('late'), 'late invoice.pdf'), 201);
    // expense requests keep their quotation the same way
    const sup = (await ok(call('POST', U('suppliers'), prep.h, { name: 'Hardware Mart', paymentTermsDays: 7 }), 201)).id as string; void sup;
    const rq = (await ok(call('POST', U('requests'), prep.h, { branchId: p1, title: 'New water pump', reason: 'The old pump failed', account: '5060', amount: '40000' }), 201)).id as string;
    const q = await ok(upload(U(`requests/${rq}/files`), prep.h, pdf('quote'), 'quotation.pdf'), 201);
    expect((await ok(call('GET', U(`requests/${rq}/files`), ba.h))).items).toHaveLength(1); await code(call('GET', U(`requests/${rq}/files`), fd.h), 403, 'PERMISSION_DENIED');
    expect((await call('GET', U(`requests/${rq}/files/${q.id}`), ba.h)).rawPayload.equals(pdf('quote'))).toBe(true);
    await ok(call('DELETE', U(`requests/${rq}/files/${q.id}`), prep.h)); expect((await ok(call('GET', U(`requests/${rq}/files`), prep.h))).items).toHaveLength(0);
  });
});
