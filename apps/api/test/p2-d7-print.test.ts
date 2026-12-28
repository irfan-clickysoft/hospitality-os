import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { p1Kit } from './p1-kit.js';

// Phase 2 D7 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): printed reports in the branch's look. The staff app prints every report on A4
// under the branch's letterhead; the API's part is to give the app that letterhead (the colour, logo, address and phone its receipts carry)
// with the branches the person works at, to anyone who works there, since it is what the paper shows.
const K = p1Kit('d7print');
const { call, ok, hotel, u, staff } = K;
beforeAll(K.setup); afterAll(K.teardown);

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
function upload(url: string, headers: Record<string, string>, data: Buffer) {
  const b = '----hosboundary';
  const payload = Buffer.concat([Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="file"; filename="logo.png"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return K.k.app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
}
type Mine = { id: string; letterhead: { color: string; logoUrl: string | null; address: string | null; phone: string | null } };

describe('printed reports', () => {
  it('gives the staff app each branch letterhead, as its receipts show it', async () => {
    const O = K.k.O;
    const w = await hotel(), w2 = await hotel();
    const mine = async (h: Record<string, string>) => (await ok(call('GET', '/v1/me/properties', h))).items as Mine[];

    // a branch that has set nothing prints in the receipts' default colour, with only its name
    expect((await mine(O)).find((x) => x.id === w.pid)?.letterhead).toEqual({ color: '#1d4e5f', logoUrl: null, address: null, phone: null });

    // its look, set once on Branding, is what the paper carries: the colour, the logo, the address and both phone numbers
    const v = (await ok(call('GET', `/v1/properties/${w.pid}`, O))).version;
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { address: '12 Seaview Road', phone: '+92 21 1234567', landline: '021 7654321', brandColor: '#0a6c74', version: v }));
    const res = await upload(u(w, 'branding/logo'), O, PNG); expect(res.statusCode, res.body).toBe(201);
    const logoUrl = res.json().logoUrl as string;
    const lh = (await mine(O)).find((x) => x.id === w.pid)!.letterhead;
    expect(lh).toEqual({ color: '#0a6c74', logoUrl, address: '12 Seaview Road', phone: '+92 21 1234567 / 021 7654321' });
    expect((await K.k.app.inject({ method: 'GET', url: logoUrl })).statusCode).toBe(200);
    // each branch keeps its own
    expect((await mine(O)).find((x) => x.id === w2.pid)?.letterhead.color).toBe('#1d4e5f');

    // someone who works at the branch without managing it gets the same letterhead, for the reports they may print
    const fd = await staff(w, 'front_desk_agent');
    const theirs = await mine(fd);
    expect(theirs.map((x) => x.id)).toEqual([w.pid]);
    expect(theirs[0]!.letterhead).toEqual(lh);

    // taking the logo away takes it off the paper
    expect((await K.k.app.inject({ method: 'DELETE', url: u(w, 'branding/logo'), headers: O })).statusCode).toBe(204);
    expect((await mine(O)).find((x) => x.id === w.pid)?.letterhead.logoUrl).toBeNull();
  });
});
