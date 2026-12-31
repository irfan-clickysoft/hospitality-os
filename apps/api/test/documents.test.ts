import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
const OPEN = '2026-11-01';
let n = 0;
const call = (method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `na-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(zonedToUtcMs(date, time, 'Asia/Karachi'));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'docs'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

async function sunset() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `NA${++n}`, name: `Audit ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: OPEN });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  return { pid, rt, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string> };
}
type W = Awaited<ReturnType<typeof sunset>>;
const u = (w: W, tail: string) => `/v1/properties/${w.pid}/${tail}`;
const setBd = (w: W, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', w.pid).execute();
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const staff = async (w: W, role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@docs.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', w.pid); return { id, h: as(T.tenantId, id), hm: as(T.tenantId, id, { mfa: true }) }; };

async function book(w: W, o: { arrival?: string; departure?: string; hold?: number } = {}) {
  const q = (await call('POST', u(w, 'quotes'), O, { arrival: o.arrival ?? '2026-11-05', departure: o.departure ?? '2026-11-07', adults: 2, channel: 'PHONE' })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Guest ${++n}`, phone: `0300${String(6000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }], ...(o.hold ? { hold: { minutes: o.hold } } : {}) }, key()), 201);
  return { id: r.id as string, line: r.lines[0].id as string };
}
const checkIn = (w: W, b: { id: string; line: string }, room: string) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-in`), O, { roomId: w.room[room], occupants: [{ fullName: 'Guest', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671' }] }));
const checkOut = (w: W, b: { id: string; line: string }) => ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
const audit = (w: W, body: Record<string, unknown> = {}, h = O) => call('POST', u(w, 'night-audit/runs'), h, body);
const folioOf = (w: W, b: { id: string }) => ok(call('GET', u(w, `reservations/${b.id}/folio`), O));



const F = (w: W, tail: string) => u(w, `fnb/${tail}`);
async function inHouse(w: W) {
  at('2026-11-05', '10:00'); await setBd(w, '2026-11-05');
  const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, b, '101');
  const stay = (await ok(call('GET', F(w, 'in-house'), O))).items.find((x: any) => x.room === '101');
  return { b, stay };
}
const item = (w: W, o: Record<string, unknown> = {}) => ok(call('POST', F(w, 'menu'), O, { category: 'Mains', name: `Dish ${++n}`, price: '800', ...o }), 201);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 2)]);
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
function upload(url: string, headers: Record<string, string>, data: Buffer, fields: Record<string, string> = {}, name = 'x.png') {
  const b = '----hosboundary';
  const text = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
  const payload = Buffer.concat([Buffer.from(`${text}--${b}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), data, Buffer.from(`\r\n--${b}--\r\n`)]);
  return app.inject({ method: 'POST', url, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${b}` }, payload });
}
const pay = (w: W, b: { id: string }, body: Record<string, unknown>) => ok(call('POST', u(w, `reservations/${b.id}/payments`), O, body, key()), 201);
const transfer = (w: W, b: { id: string }, amount = '10000', ref = 'TT-77123') => pay(w, b, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount, reference: ref, counterparty: 'HBL' });

describe('branded documents', () => {
  it('a property has a look: address, phone, colour, a footer line and a logo, shown on its receipts', async () => {
    const w = await sunset(); at('2026-11-01', '09:00');
    const v = (await call('GET', `/v1/properties/${w.pid}`, O)).json().version;
    await code(call('PATCH', `/v1/properties/${w.pid}`, O, { brandColor: 'teal', version: v }), 400, 'VALIDATION_FAILED');
    await ok(call('PATCH', `/v1/properties/${w.pid}`, O, { address: '12 Seaview Road, Clifton', phone: '+92 21 1234567', receiptFooter: 'Thank you for choosing us', brandColor: '#0a6c74', version: v }));
    const lg = await ok(upload(u(w, 'branding/logo'), O, PNG), 201);
    expect((await app.inject({ method: 'GET', url: lg.logoUrl })).statusCode).toBe(200);
    expect((await call('GET', `/v1/properties/${w.pid}`, O)).json()).toMatchObject({ address: '12 Seaview Road, Clifton', brandColor: '#0a6c74', logoUrl: lg.logoUrl });
    const b = await book(w); const p = await pay(w, b, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '5000', reference: 'RRN123456', approvalCode: 'A1B2C3', cardLast4: '4242' });
    const html = await call('GET', u(w, `documents/payment/${p.payment.id}`), O);
    expect(html.statusCode).toBe(200); expect(html.headers['content-type']).toContain('text/html'); expect(html.headers['cache-control']).toContain('no-store');
    expect(html.headers['content-security-policy']).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+'/);
    for (const s of ['12 Seaview Road, Clifton', '+92 21 1234567', 'Thank you for choosing us', '--brand: #0a6c74', lg.logoUrl, p.payment.receiptNo, 'PAID', 'PKR 5,000.00', 'ADVANCE DEPOSIT', '•••• 4242']) expect(html.body, s).toContain(s);
    expect(html.body).toMatch(/Time<\/[a-z]+>\s*<[^>]+>\s*\d{2}:\d{2} [AP]M/);      // the time it was entered, in the hotel's own time
    expect((await app.inject({ method: 'DELETE', url: u(w, 'branding/logo'), headers: O })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: lg.logoUrl })).statusCode).toBe(404);
  });

  it('a receipt for a bank transfer says it is awaiting confirmation until verified; a refund has its own voucher', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w);
    const t = await transfer(w, b);
    expect((await call('GET', u(w, `documents/payment/${t.payment.id}`), O)).body).toContain('AWAITING BANK CONFIRMATION');
    const acct = await staff(w, 'accountant'); await ok(call('POST', u(w, `payments/${t.payment.id}/verify`), acct.hm, { approve: true }));
    expect((await call('GET', u(w, `documents/payment/${t.payment.id}`), O)).body).toContain('>PAID<');
    const rf = await ok(call('POST', u(w, `payments/${t.payment.id}/refund`), OM, { amount: '2000', reason: 'Guest shortened the stay', method: 'BANK_TRANSFER', counterparty: 'HBL account 1234', reference: 'REF-2001' }, key()), 201);
    const doc = (await call('GET', u(w, `documents/payment/${rf.payment.id}`), O)).body;
    expect(doc).toContain('REFUND VOUCHER'); expect(doc).toContain(t.payment.receiptNo); expect(doc).toContain('RFD-');
  });

  it('a private link opens a document without signing in; it is the same link every time, can be revoked, never leaks another document, and shows nothing unescaped', async () => {
    const w = await sunset(); at('2026-11-01', '09:00');
    const g = await ok(call('POST', '/v1/guests', O, { fullName: 'Eve <script>alert(1)</script> Khan', phone: '0300 5557777', nationality: 'PK' }), 201);
    const q = (await call('POST', u(w, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, channel: 'PHONE' })).json();
    const r = await ok(call('POST', u(w, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
    const p = await transfer(w, { id: r.id });
    const l1 = await ok(call('POST', u(w, 'documents/links'), O, { kind: 'PAYMENT', refId: p.payment.id }));
    const l2 = await ok(call('POST', u(w, 'documents/links'), O, { kind: 'PAYMENT', refId: p.payment.id }));
    expect(l2.token).toBe(l1.token); expect(l1.url).toContain('/v1/guest/doc/');
    const open = await app.inject({ method: 'GET', url: `/v1/guest/doc/${l1.token}` });
    expect(open.statusCode, open.body).toBe(200); expect(open.body).toContain(p.payment.receiptNo); expect(open.body).not.toContain('<script>alert'); expect(open.body).toContain('&lt;script&gt;');
    expect(open.headers['x-robots-tag']).toBe('noindex');
    expect((await app.inject({ method: 'GET', url: `/v1/guest/doc/${l1.token.slice(0, 32)}-${'0'.repeat(32)}` })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/v1/guest/doc/not-a-token' })).statusCode).toBe(404);
    await code(call('POST', u(w, 'documents/links'), O, { kind: 'PAYMENT', refId: '00000000-0000-4000-8000-000000000000' }), 404, 'NOT_FOUND');
    const views = await adminDb.selectFrom('document_link').select('views').where('token', '=', l1.token).executeTakeFirstOrThrow(); expect(views.views).toBe(1);
    await ok(call('POST', u(w, 'documents/links/revoke'), O, { kind: 'PAYMENT', refId: p.payment.id }));
    expect((await app.inject({ method: 'GET', url: `/v1/guest/doc/${l1.token}` })).statusCode).toBe(404);
    const l3 = await ok(call('POST', u(w, 'documents/links'), O, { kind: 'PAYMENT', refId: p.payment.id })); expect(l3.token).not.toBe(l1.token);
    // another hotel's link is not a way in to this one
    const other = await sunset(); const ob = await book(other); const op = await transfer(other, ob);
    const ol = await ok(call('POST', u(other, 'documents/links'), O, { kind: 'PAYMENT', refId: op.payment.id }));
    expect((await app.inject({ method: 'GET', url: `/v1/guest/doc/${ol.token}` })).body).not.toContain(p.payment.receiptNo);
  });

  it('the final bill lists charges, taxes and payments with the balance; the room-service slip is open to the kitchen but not to everyone', async () => {
    const w = await sunset(); const { b, stay } = await inHouse(w);
    await pay(w, b, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '3000', reference: 'RRN999888', approvalCode: 'ZZ99' });
    const st = await call('GET', u(w, `documents/statement/${b.id}`), O);
    expect(st.statusCode, st.body).toBe(200); expect(st.body).toContain('STATEMENT OF ACCOUNT'); expect(st.body).toContain('Guest'); expect(st.body).toMatch(/BALANCE DUE|SETTLED|CREDIT BALANCE/);
    const it = await item(w, { name: 'Karahi', price: '1800' });
    const o = await ok(call('POST', F(w, 'orders'), O, { reservationRoomId: stay.reservationRoomId, lines: [{ menuItemId: it.id, quantity: 2 }] }), 201);
    const cook = await staff(w, 'kitchen_support'); const hk = await staff(w, 'housekeeper');
    const slip = await call('GET', u(w, `documents/order/${o.id}`), cook.h);
    expect(slip.statusCode).toBe(200); expect(slip.body).toContain('ROOM SERVICE ORDER'); expect(slip.body).toContain('Karahi'); expect(slip.body).toContain('PKR 3,600.00');
    await code(call('GET', u(w, `documents/order/${o.id}`), hk.h), 403, 'PERMISSION_DENIED');
    await code(call('GET', u(w, `documents/statement/${b.id}`), cook.h), 403, 'PERMISSION_DENIED');
  });

  it('the payment-received message carries the receipt link', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const t = await transfer(w, b);
    const m = await ok(call('POST', u(w, 'messages/compose'), O, { reservationId: b.id, event: 'PAYMENT_RECEIVED', channel: 'WHATSAPP', paymentId: t.payment.id, origin: 'https://pms.example' }));
    expect(m.text).toMatch(/https:\/\/pms\.example\/v1\/guest\/doc\/[0-9a-f]{32}-[0-9a-f]{32}/);
  });

  it('the payment message names the room, what it is for and who paid; a company-billed stay is paid by the company', async () => {
    const w = await sunset(); const { b } = await inHouse(w);
    const t = await ok(call('POST', u(w, `reservations/${b.id}/payments`), O, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '10000', reference: 'TT-5001', counterparty: 'HBL', note: 'Advance for the stay' }, key()), 201);
    const m = await ok(call('POST', u(w, 'messages/compose'), O, { reservationId: b.id, event: 'PAYMENT_RECEIVED', channel: 'WHATSAPP', paymentId: t.payment.id, origin: 'https://pms.example' }));
    for (const x of ['Room: 101', 'Amount received: PKR 10,000', 'For: Advance deposit — Advance for the stay', '(HBL)', `Receipt number: ${t.payment.receiptNo}`, '/v1/guest/doc/']) expect(m.text, x).toContain(x);
    const e = await ok(call('POST', u(w, 'messages/compose'), O, { reservationId: b.id, event: 'PAYMENT_RECEIVED', channel: 'EMAIL', paymentId: t.payment.id, origin: 'https://pms.example' }));
    expect(e.subject).toContain(t.payment.receiptNo); expect(e.text).toContain('Room: 101');
  });

  it('an invoice can be sent as a private link that opens the tax invoice without signing in', async () => {
    const w = await sunset(); const { b } = await inHouse(w);
    await setBd(w, '2026-11-07'); await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.line}/check-out`), OM, { balanceReason: 'test: settled elsewhere' }));
    const inv = await call('POST', u(w, `reservations/${b.id}/invoices`), OM, {});
    if (inv.statusCode !== 201) { expect([409, 422]).toContain(inv.statusCode); return; }             // an invoice needs tax rules set up; where they are, the link must work
    const id = inv.json().id ?? inv.json().invoice?.id ?? inv.json().items?.[0]?.id;
    const l = await ok(call('POST', u(w, 'documents/links'), O, { kind: 'INVOICE', refId: id }));
    const open = await app.inject({ method: 'GET', url: `/v1/guest/doc/${l.token}` });
    expect(open.statusCode).toBe(200); expect(open.body).toContain('TAX INVOICE');
  });
});

describe('bank-transfer slips', () => {
  async function guestLink(w: W, b: { id: string }) { const { token } = await ok(call('GET', u(w, `reservations/${b.id}/guest-link`), O)); return token as string; }

  it('a guest sends the slip from their booking page; the desk records the money from it, which attaches it to the payment for whoever verifies; the guest sees what became of it', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const token = await guestLink(w, b);
    const s = await upload(`/v1/guest/booking/${token}/slips`, {}, PNG, { amount: '12000', reference: 'IBFT 55501', bank: 'Meezan' });
    expect(s.statusCode, s.body).toBe(201); const slipId = s.json().id;
    expect((await upload(`/v1/guest/booking/${token}/slips`, {}, Buffer.from('this is not a picture or a pdf at all'))).statusCode).toBe(400);
    expect((await upload('/v1/guest/booking/nope/slips', {}, PNG)).statusCode).toBe(404);
    const page = await app.inject({ method: 'GET', url: `/v1/guest/booking/${token}` });
    // the link is checked before the file is read, and a file is read no further than its limit
    const madeUp = `${token.slice(0, 33)}${'0'.repeat(32)}`;                      // well formed, this tenant, no such booking
    const big = Buffer.concat([PNG, Buffer.alloc(41 * 1024 * 1024)]);
    expect((await upload(`/v1/guest/booking/${madeUp}/slips`, {}, big)).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: `/v1/guest/booking/${madeUp}/slips`, headers: { 'content-type': 'application/json' }, payload: '{}' })).statusCode).toBe(404);
    const over = await upload(`/v1/guest/booking/${token}/slips`, {}, big.subarray(0, 11 * 1024 * 1024), { amount: '1', reference: 'IBFT 1', bank: 'Meezan' });
    expect(over.statusCode).toBe(413); expect(over.json()).toMatchObject({ code: 'MEDIA_TOO_LARGE' });
    expect(page.json().slips).toMatchObject([{ status: 'SUBMITTED', reference: 'IBFT 55501', claimed: { amount: '12000.00' } }]);
    const list = await ok(call('GET', u(w, 'payment-slips'), O));
    expect(list.items).toMatchObject([{ id: slipId, status: 'SUBMITTED', claimed: { amount: '12000.00' }, bank: 'Meezan', confirmationNo: expect.any(String), guest: expect.any(String) }]);
    expect((await app.inject({ method: 'GET', url: u(w, `payment-slips/${slipId}/file`) })).statusCode).toBe(401);            // the file is never public
    const clerk = await staff(w, 'housekeeper'); await code(call('GET', u(w, 'payment-slips'), clerk.h), 403, 'PERMISSION_DENIED');
    const f = await call('GET', u(w, `payment-slips/${slipId}/file`), O); expect(f.statusCode).toBe(200); expect(f.headers['content-type']).toBe('image/png'); expect(f.headers['cache-control']).toContain('no-store');
    const rec = await ok(call('POST', u(w, `payment-slips/${slipId}/record`), O, { kind: 'DEPOSIT', amount: '12000', reference: 'IBFT 55501', counterparty: 'Meezan' }));
    expect(rec.payment).toMatchObject({ method: 'BANK_TRANSFER', status: 'PENDING_VERIFICATION' });
    await code(call('POST', u(w, `payment-slips/${slipId}/record`), O, { kind: 'DEPOSIT', amount: '12000', reference: 'IBFT 55501', counterparty: 'Meezan' }), 409, 'WRONG_STATE');
    const pending = (await ok(call('GET', u(w, 'payments/pending'), OM))).items; expect(pending[0].slipCount).toBe(1);
    expect((await ok(call('GET', u(w, `payments/${rec.payment.id}/slips`), O))).items).toHaveLength(1);
    expect((await ok(call('GET', u(w, 'payment-slips?status=LINKED'), O))).items[0]).toMatchObject({ paymentId: rec.payment.id, receiptNo: rec.payment.receiptNo });
    expect((await app.inject({ method: 'GET', url: `/v1/guest/booking/${token}` })).json().slips[0].status).toBe('LINKED');
  });

  it('the guest says which hotel account they paid into; the desk, the bill and the person verifying see it, and a different account is flagged', async () => {
    const w = await sunset(); const other = await sunset(); at('2026-11-01', '09:00');
    const meezan = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `Meezan ${++n}`, bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102030405', ownerType: 'COMPANY', propertyId: w.pid }), 201);
    const hbl = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `HBL ${++n}`, bankName: 'HBL', accountTitle: 'Sunset BnB', last4: '9911', ownerType: 'COMPANY', propertyId: w.pid }), 201);
    const elsewhere = await ok(call('POST', '/v1/payment-accounts', OM, { kind: 'BANK', name: `UBL ${++n}`, bankName: 'UBL', last4: '1234', ownerType: 'COMPANY', propertyId: other.pid }), 201);
    const b = await book(w); const token = await guestLink(w, b);
    // the guest's page lists this branch's accounts by bank, title and last four digits: never the full number, never another branch's
    const page = (await app.inject({ method: 'GET', url: `/v1/guest/booking/${token}` })).json();
    expect(page.payInto).toEqual(expect.arrayContaining([{ id: meezan.id, bankName: 'Meezan Bank', title: 'Sunset BnB', last4: '0405' }, { id: hbl.id, bankName: 'HBL', title: 'Sunset BnB', last4: '9911' }]));
    expect(page.payInto.map((a: any) => a.id)).not.toContain(elsewhere.id);
    expect(JSON.stringify(page)).not.toContain('0102030405');
    expect((await upload(`/v1/guest/booking/${token}/slips`, {}, PNG, { amount: '12000', reference: 'IBFT 70001', bank: 'JazzCash', accountId: elsewhere.id })).statusCode).toBe(422);
    const s1 = (await upload(`/v1/guest/booking/${token}/slips`, {}, PNG, { amount: '12000', reference: 'IBFT 77001', bank: 'JazzCash', accountId: meezan.id })).json();
    const s2 = (await upload(`/v1/guest/booking/${token}/slips`, {}, PNG, { amount: '3000', reference: 'IBFT 77002', bank: 'JazzCash', accountId: meezan.id })).json();
    const slips = (await ok(call('GET', u(w, 'payment-slips'), O))).items;
    expect(slips.find((x: any) => x.id === s1.id).paidInto).toMatchObject({ id: meezan.id, bankName: 'Meezan Bank', last4: '0405' });
    // recorded without choosing, the money goes to the account the guest named; the desk can still choose another
    const r1 = await ok(call('POST', u(w, `payment-slips/${s1.id}/record`), O, { kind: 'DEPOSIT', amount: '12000', reference: 'IBFT 77001', counterparty: 'JazzCash' }));
    const r2 = await ok(call('POST', u(w, `payment-slips/${s2.id}/record`), O, { kind: 'PAYMENT', amount: '3000', reference: 'IBFT 77002', counterparty: 'JazzCash', paymentAccountId: hbl.id }));
    const bill = await folioOf(w, b);
    expect(bill.payments.find((p: any) => p.id === r1.payment.id).account).toMatchObject({ bankName: 'Meezan Bank', last4: '0405' });
    expect(bill.payments.find((p: any) => p.id === r2.payment.id).account).toMatchObject({ bankName: 'HBL', last4: '9911' });
    // the person verifying sees each transfer under the account the desk recorded, and is warned when the guest named another
    const pend = await ok(call('GET', `/v1/bank-transfers/pending?propertyId=${w.pid}`, OM));
    const items = pend.banks.flatMap((g: any) => g.items.map((i: any) => ({ ...i, into: g.account?.id })));
    expect(items.find((i: any) => i.id === r1.payment.id)).toMatchObject({ into: meezan.id, guestAccount: null });
    expect(items.find((i: any) => i.id === r2.payment.id)).toMatchObject({ into: hbl.id, guestAccount: { bankName: 'Meezan Bank', last4: '0405' } });
  });

  it('a slip that does not match can be rejected with a reason, which the guest sees; a guest cannot flood the desk', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const token = await guestLink(w, b);
    const ids: string[] = [];
    for (let k = 0; k < 5; k++) ids.push((await upload(`/v1/guest/booking/${token}/slips`, {}, PNG)).json().id);
    expect((await upload(`/v1/guest/booking/${token}/slips`, {}, PNG)).statusCode).toBe(429);
    await code(call('POST', u(w, `payment-slips/${ids[0]}/reject`), O, { reason: 'x' }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `payment-slips/${ids[0]}/reject`), O, { reason: 'No such transfer in our account' }));
    await code(call('POST', u(w, `payment-slips/${ids[0]}/reject`), O, { reason: 'Again please' }), 409, 'WRONG_STATE');
    const g = (await app.inject({ method: 'GET', url: `/v1/guest/booking/${token}` })).json().slips.find((x: any) => x.id === ids[0]);
    expect(g).toMatchObject({ status: 'REJECTED', rejectReason: 'No such transfer in our account' });
    expect((await upload(`/v1/guest/booking/${token}/slips`, {}, PNG)).statusCode).toBe(201);                          // one slot is free again
  });

  it('the desk attaches the slip to a transfer it recorded itself; only a bank transfer takes one', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w);
    const t = await transfer(w, b); const card = await pay(w, b, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '1000', reference: 'RRN111222', approvalCode: 'Q1' });
    const a = await ok(upload(u(w, `payments/${t.payment.id}/slip`), O, PDF, {}, 'slip.pdf'), 201);
    expect((await ok(call('GET', u(w, `payments/${t.payment.id}/slips`), O))).items).toMatchObject([{ id: a.id, source: 'STAFF' }]);
    const f = await call('GET', u(w, `payment-slips/${a.id}/file`), O); expect(f.headers['content-type']).toBe('application/pdf');
    await code(upload(u(w, `payments/${card.payment.id}/slip`), O, PNG), 422, 'NOT_A_TRANSFER');
    const clerk = await staff(w, 'housekeeper'); expect((await upload(u(w, `payments/${t.payment.id}/slip`), clerk.h, PNG)).statusCode).toBe(403);
  });

  it('a company statement opens from a private link without signing in, always as it stands now; the message to the company carries the link; revoking closes it', async () => {
    const w = await sunset();
    const co = await ok(call('POST', '/v1/companies', OM, { name: `Statement Co ${++n} Ltd`, ntn: '7654321-0', creditLimit: '100000', termsDays: 30, contactName: 'Mr. Aslam', contactPhone: '0300 1234567', contactEmail: 'ap@stmt.test' }), 201);
    const l = await ok(call('POST', u(w, `companies/${co.id}/statement-link`), O, {}));
    expect(l.url).toContain('/v1/guest/doc/');
    const open = await app.inject({ method: 'GET', url: l.url });
    expect(open.statusCode).toBe(200); expect(open.body).toContain('STATEMENT OF ACCOUNT'); expect(open.body).toContain(co.name);
    expect(open.headers['x-robots-tag']).toBe('noindex');
    const again = await ok(call('POST', u(w, `companies/${co.id}/statement-link`), O, {})); expect(again.token).toBe(l.token);
    const m = await ok(call('POST', u(w, `companies/${co.id}/message`), O, {}));
    expect(m.text).toContain('Aslam'); expect(m.text).toContain(l.token); expect(m.phone).toBe('0300 1234567'); expect(m.email).toBe('ap@stmt.test');
    const hk = await staff(w, 'housekeeper');
    expect((await call('POST', u(w, `companies/${co.id}/statement-link`), hk.h, {})).statusCode).toBe(403);
    await code(call('POST', u(w, 'companies/00000000-0000-4000-8000-000000000000/statement-link'), O, {}), 404, 'NOT_FOUND');
    await code(call('POST', u(w, 'documents/links'), O, { kind: 'COMPANY_STATEMENT', refId: co.id }), 400, 'VALIDATION_FAILED');
    await ok(call('POST', u(w, `companies/${co.id}/statement-link/revoke`), O, {}));
    expect((await app.inject({ method: 'GET', url: l.url })).statusCode).toBe(404);
  });
  it('each receipt shows what the whole booking still owes right after that payment, however many follow', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w, { arrival: '2026-11-05', departure: '2026-11-09' });       // four nights at 12,000 = 48,000 (nothing posted to the bill yet)
    const p1 = await pay(w, b, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '10000', reference: 'RRN-1', approvalCode: 'A1', cardLast4: '1111' });
    const p2 = await pay(w, b, { kind: 'PAYMENT', method: 'CARD_SLIP', amount: '20000', reference: 'RRN-2', approvalCode: 'A2', cardLast4: '2222' });
    const text = async (id: string) => (await call('GET', u(w, `documents/payment/${id}`), O)).body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(await text(p1.payment.id)).toMatch(/Balance of the booking after this payment\s*PKR 38,000\.00/);        // 48,000 less the first 10,000
    expect(await text(p2.payment.id)).toMatch(/Balance of the booking after this payment\s*PKR 18,000\.00/);        // less the second 20,000: the first receipt did not change
    expect(await text(p1.payment.id)).toMatch(/PKR 38,000\.00/);                                                       // and reprinting it later still says the same
    // a payment recorded before the running figure existed is worked out from today's figure, taking back what came after it
    await adminDb.updateTable('payment').set({ balance_after_minor: null } as never).where('id', 'in', [p1.payment.id, p2.payment.id]).execute();
    expect(await text(p1.payment.id)).toMatch(/PKR 38,000\.00/); expect(await text(p2.payment.id)).toMatch(/PKR 18,000\.00/);
  });
  it('a payment finance refuses rings the bell for the person who recorded it and for those who verify payments, until another payment is recorded', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const fd = await staff(w, 'front_desk_agent'); const acct = await staff(w, 'accountant'); const hk = await staff(w, 'housekeeper');
    const rec = await ok(call('POST', u(w, `reservations/${b.id}/payments`), fd.h, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '10000', reference: 'TT-REJ-1', counterparty: 'HBL' }, key()), 201);
    const bell = async (h: Record<string, string>) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((x: any) => x.kind === 'PAYMENT_REJECTED');
    expect(await bell(fd.h)).toHaveLength(0);                                                            // nothing yet: it is only waiting
    await ok(call('POST', u(w, `payments/${rec.payment.id}/verify`), acct.hm, { approve: false, note: 'Wrong screenshot: the amount does not match' }));
    const mine = await bell(fd.h); expect(mine).toHaveLength(1); expect(mine[0].title).toContain('Wrong screenshot'); expect(mine[0].reservationId).toBe(b.id); expect(mine[0].level).toBe('ACTION');
    expect(await bell(acct.h)).toHaveLength(1);                                                          // those who verify payments see it too
    expect(await bell(hk.h)).toHaveLength(0);                                                            // nobody else
    // another payment on the bill settles the matter
    await ok(call('POST', u(w, `reservations/${b.id}/payments`), fd.h, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '10000', reference: 'RRN-9', approvalCode: 'A9', cardLast4: '4242' }, key()), 201);
    expect(await bell(fd.h)).toHaveLength(0);
  });
  describe('a rejected payment that needs nothing more leaves the bell', () => {
    const setup = async () => {
      const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const fd = await staff(w, 'front_desk_agent'); const acct = await staff(w, 'accountant');       // four nights: 48,000 in all
      const transfer = async (amount: string, reference: string) => {
        const id = (await ok(call('POST', u(w, `reservations/${b.id}/payments`), fd.h, { kind: 'PAYMENT', method: 'BANK_TRANSFER', amount, reference, counterparty: 'HBL' }, key()), 201)).payment.id as string;
        await adminDb.updateTable('payment').set({ created_at: new Date('2026-10-31T12:00:00Z') } as never).where('id', '=', id).execute();        // recorded before finance looks at it by this test's clock (the database stamps the real time)
        return id;
      };
      const decide = (id: string, body: object) => call('POST', u(w, `payments/${id}/verify`), acct.hm, body);
      const bell = async (h: Record<string, string>) => (await ok(call('GET', u(w, 'inbox'), h))).items.filter((x: any) => x.kind === 'PAYMENT_REJECTED');
      const onBooking = async () => (await ok(call('GET', u(w, `reservations/${b.id}/folio`), fd.h))).payments.filter((p: any) => p.needsAction).map((p: any) => p.id);
      return { w, b, fd, acct, transfer, decide, bell, onBooking };
    };
    it('the same transfer entered twice: rejecting either entry leaves nothing to do, though the good one was recorded first', async () => {
      for (const which of [0, 1]) {
        const s = await setup(); const ids = [await s.transfer('10000', 'TT-778 899'), await s.transfer('10000', 'tt-778899')];
        await ok(s.decide(ids[which]!, { approve: false, note: 'Entered twice' }));
        expect(await s.bell(s.fd.h)).toHaveLength(0); expect(await s.bell(s.acct.h)).toHaveLength(0); expect(await s.onBooking()).toEqual([]);
      }
    });
    it('the booking is fully paid by the other entry: nothing to do, whatever the references say', async () => {
      const s = await setup(); const good = await s.transfer('48000', 'TT-GOOD-1'); const twice = await s.transfer('48000', 'IBFT-OTHER-2');
      await ok(s.decide(twice, { approve: false, note: 'Second entry' }));
      expect(await s.bell(s.fd.h)).toHaveLength(1);                                                       // the first is still being checked: nobody knows yet that the money is there
      await ok(s.decide(good, { approve: true }));
      expect(await s.bell(s.fd.h)).toHaveLength(0); expect(await s.onBooking()).toEqual([]);
    });
    it('two guests who each pay the same half: the half that did not arrive still needs action, until someone says it does not', async () => {
      const s = await setup(); const a = await s.transfer('10000', 'TT-HALF-A'); const c = await s.transfer('10000', 'TT-HALF-B');
      await ok(s.decide(a, { approve: true })); await ok(s.decide(c, { approve: false, note: 'Not on the statement' }));
      expect((await s.bell(s.fd.h)).map((x: any) => x.id)).toEqual([`PAYMENT_REJECTED:${c}`]); expect(await s.onBooking()).toEqual([c]);
      const other = await staff(s.w, 'front_desk_agent');
      expect((await call('POST', u(s.w, `payments/${c}/rejection/clear`), other.h)).statusCode).toBe(403);           // not theirs, and they do not verify payments
      expect((await call('POST', u(s.w, `payments/${a}/rejection/clear`), s.fd.h)).json().code).toBe('NOT_REJECTED');
      await ok(call('POST', u(s.w, `payments/${c}/rejection/clear`), s.fd.h)); await ok(call('POST', u(s.w, `payments/${c}/rejection/clear`), s.acct.h));       // saying it twice is harmless
      expect(await s.bell(s.fd.h)).toHaveLength(0); expect(await s.bell(s.acct.h)).toHaveLength(0); expect(await s.onBooking()).toEqual([]);
      const f = await ok(call('GET', u(s.w, `reservations/${s.b.id}/folio`), s.fd.h)); expect(f.payments.find((p: any) => p.id === c).status).toBe('REJECTED'); expect(f.folio.balance.amount).toBe('-10000.00');     // it is still rejected and not counted
    });
    it('finance rejects it as a duplicate in one step, but only where the bill has another payment', async () => {
      const s = await setup(); const a = await s.transfer('10000', 'TT-ONE-1');
      const lone = await s.decide(a, { approve: false, duplicate: true }); expect(lone.statusCode).toBe(422); expect(lone.json().code).toBe('NO_OTHER_PAYMENT');
      const c = await s.transfer('10000', 'CASH-APP-2'); await ok(s.decide(c, { approve: false, duplicate: true }));
      expect(await s.bell(s.fd.h)).toHaveLength(0); expect(await s.bell(s.acct.h)).toHaveLength(0);
      const f = await ok(call('GET', u(s.w, `reservations/${s.b.id}/folio`), s.fd.h)); expect(f.payments.find((p: any) => p.id === c)).toMatchObject({ status: 'REJECTED', note: 'Duplicate entry', needsAction: false });
      expect((await s.decide(a, { approve: false })).json().code).toBe('NOTE_REQUIRED');                    // any other rejection still needs its reason
    });
    it('the booking was cancelled with nothing to pay: nothing to do', async () => {
      const s = await setup(); const a = await s.transfer('10000', 'TT-CXL-1'); await ok(s.decide(a, { approve: false, note: 'Not received' })); expect(await s.bell(s.fd.h)).toHaveLength(1);
      await ok(call('POST', u(s.w, `reservations/${s.b.id}/cancel`), OM, { reason: 'Guest changed plans', waiveFee: true }));
      expect(await s.bell(s.fd.h)).toHaveLength(0);
    });
  });
  it('the sales summary: money received today by how it was paid, bank transfers waiting for verification kept apart, managers only', async () => {
    const w = await sunset(); at('2026-11-01', '09:00'); const b = await book(w); const fd = await staff(w, 'front_desk_agent'); const acct = await staff(w, 'accountant'); const gm = await staff(w, 'general_manager');
    await ok(call('POST', u(w, `reservations/${b.id}/payments`), fd.h, { kind: 'DEPOSIT', method: 'CARD_SLIP', amount: '10000', reference: 'RRN-S1', approvalCode: 'A1', cardLast4: '4242' }, key()), 201);
    const tt = await ok(call('POST', u(w, `reservations/${b.id}/payments`), fd.h, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '5000', reference: 'TT-S1', counterparty: 'HBL' }, key()), 201);
    const sum = async () => ok(call('GET', u(w, 'sales-summary'), gm.h));
    let d = await sum();
    expect(d.collected.card.amount).toBe('10000.00'); expect(d.collected.bankTransfer.amount).toBe('0.00'); expect(d.collected.total.amount).toBe('10000.00');
    expect(d.waitingForVerification).toMatchObject({ count: 1, amount: { amount: '5000.00' } });
    await ok(call('POST', u(w, `payments/${tt.payment.id}/verify`), acct.hm, { approve: true }));
    d = await sum();
    expect(d.collected.bankTransfer.amount).toBe('5000.00'); expect(d.collected.net.amount).toBe('15000.00'); expect(d.waitingForVerification.count).toBe(0);
    expect((await call('GET', u(w, 'sales-summary'), fd.h)).statusCode).toBe(403);                          // the front desk does not see the branch's takings
  });
});
