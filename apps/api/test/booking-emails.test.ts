import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { BookingEmails, readStopToken, stopToken } from '../src/booking-page/email-sender.js';
import { bookingEmail, money, type EmailFacts } from '../src/booking-page/emails.js';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { MailService } from '../src/mail/mail.service.js';
import { OutboxRelay } from '../src/outbox/outbox.relay.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page's emails (docs/booking-page.md, step 5). The hotel's day is 1 November 2026, 11:00 in Karachi; guests book 10–12 November
// on BAR, 10,000 a night with one night's advance. A transfer must arrive within 24 hours. Mail goes to a stand-in that keeps what it is given.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const HOUR = 3_600_000;
const SITE = 'https://book.hotel.test';
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let H: Hotel;
let page: string, accountId: string;
let ipNo = 0, n = 0;
const sent: Array<{ to: string; subject: string; text: string; html?: string; fromName: string }> = [];
const visitor = () => `10.3.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; json: () => any };
const inject = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown): Promise<Res> => app.inject({ method, url, remoteAddress: visitor(), payload: payload as object | undefined });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const me = (o: Record<string, unknown> = {}) => ({ fullName: 'Ayesha Khan', phone: `0300 ${String(3000000 + ++n).slice(-7)}`, email: `guest${n}@example.com`, nationality: 'PK', ...o });
/** A guest books on the page, the way the page does it. */
const book = async (o: { pay?: 'AT_HOTEL' | 'TRANSFER'; language?: 'en' | 'ur'; offers?: boolean; guest?: Record<string, unknown> } = {}) => {
  const r = await ok(inject('GET', `${page}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`));
  const offer = (r.offers as Array<{ roomType: { name: string }; price: { name: string }; priceToken: string; total: string }>).find((f) => f.roomType.name === 'STD' && f.price.name === 'BAR')!;
  const h = await ok(inject('POST', `${page}/holds`, { rooms: [{ priceToken: offer.priceToken }] }), 201) as { token: string };
  const guest = me({ offers: o.offers ?? false, ...o.guest });
  await ok(inject('PATCH', `${page}/holds/${h.token}/guest`, guest));
  const x = await ok(inject('POST', `${page}/holds/${h.token}/confirm`, { pay: o.pay ?? 'AT_HOTEL', total: offer.total, ...(o.language ? { language: o.language } : {}) }));
  const res = await adminDb.selectFrom('reservation').select(['id', 'guest_id']).where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', x.confirmationNo).executeTakeFirstOrThrow();
  return { no: x.confirmationNo as string, id: res.id, guestId: res.guest_id, email: guest.email as string, total: offer.total };
};
const relay = () => app.get(OutboxRelay).drain();
const round = () => app.get(BookingEmails).round();
const rows = (id: string) => adminDb.selectFrom('booking_email').select(['kind', 'language', 'status', 'reason']).where('reservation_id', '=', id).orderBy('created_at').execute();
const to = (email: string) => sent.filter((m) => m.to === email);

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'be-sunset');
  H = await hotel(app, T, { std: 15, dlx: 2, depositNights: 1 });
  page = `/v1/public/be-sunset/${(await adminDb.selectFrom('property').select('code').where('id', '=', H.pid).executeTakeFirstOrThrow()).code.toLowerCase()}`;
  testClock.set(MORNING);
  accountId = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678', ownerType: 'COMPANY' }, H.OM), 201)).id;
  await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
  const s = await H.ok(H.call('GET', H.u('booking-page')));
  // every booking here is for the same two nights, most not yet paid: all of them may be, as a manager can set (booking-unpaid.test.ts tests the share)
  await H.ok(H.call('PUT', H.u('booking-page'), { state: 'ON', unpaidSharePct: 100, version: s.version }));
  process.env.MAIL_FROM = 'bookings@hotel.test'; process.env.PUBLIC_BASE_URL = SITE;
  app.get(MailService).transport = { send: async (m) => { sent.push(m); return { id: `be-${Date.now()}-${sent.length}` }; } };     // provider ids are unique across the test database
});
afterAll(async () => { await app.close(); testClock.reset(); delete process.env.MAIL_FROM; delete process.env.PUBLIC_BASE_URL; });

describe('the confirmation email', () => {
  it('goes once to every guest who booked on the page, with the stay, the total, their booking page and how to stop offers', async () => {
    const b = await book({ offers: true });
    await relay(); await relay();                                                         // an event read twice is noted once
    expect(await rows(b.id)).toEqual([{ kind: 'BOOKED', language: 'en', status: 'WAITING', reason: null }]);
    expect((await round()).failed).toBe(0);                                              // with any web bookings the other test files left
    expect(await round()).toMatchObject({ sent: 0 });
    const [m, ...more] = to(b.email); expect(more).toEqual([]);
    expect(m!.subject).toBe(`Booking confirmed: ${b.no} at ${(await adminDb.selectFrom('property').select('name').where('id', '=', H.pid).executeTakeFirstOrThrow()).name}`);
    expect(m!.text).toContain('Dear Ayesha Khan,');
    expect(m!.text).toContain('Your booking is confirmed.');
    expect(m!.text).toContain(`Booking number: ${b.no}`);
    expect(m!.text).toMatch(/Check-in: Tue, 10 November 2026, from \d/);
    expect(m!.text).toContain('Rooms: 1 × STD (2 adults)');
    expect(m!.text).toContain(`Total: PKR ${Number(b.total).toLocaleString('en-US')} (tax included)`);
    expect(m!.text).toContain('The hotel asks for an advance of PKR 10,000');
    // the guest's own page, which opens
    const link = /Your booking page: (\S+)/.exec(m!.text)![1]!;
    expect(link.startsWith(`${SITE}/#/b/`)).toBe(true);
    expect((await ok(inject('GET', `/v1/guest/booking/${link.slice(`${SITE}/#/b/`.length)}`))).booking.confirmationNo).toBe(b.no);
    // and the way out of the offers they said yes to
    expect(m!.text).toMatch(/You agreed to receive offers from .+\. To stop them at any time:\nhttps:\/\/book\.hotel\.test\/book\/stop-offers\?t=/);
    expect(m!.html).toContain('<html lang="en" dir="ltr">');
    const sentRow = await adminDb.selectFrom('booking_email as be').innerJoin('email_message as em', (j) => j.onRef('em.tenant_id', '=', 'be.tenant_id').onRef('em.id', '=', 'be.email_message_id'))
      .select(['em.status', 'em.purpose', 'em.ref_id', 'em.to_address']).where('be.reservation_id', '=', b.id).executeTakeFirstOrThrow();
    expect(sentRow).toEqual({ status: 'SENT', purpose: 'GUEST', ref_id: b.id, to_address: b.email });
  });

  it('is written in the language the guest booked in, and gives a transfer’s account in full with the deadline', async () => {
    const b = await book({ pay: 'TRANSFER', language: 'ur' });
    await relay(); await round();
    expect(await rows(b.id)).toEqual([{ kind: 'BOOKED', language: 'ur', status: 'SENT', reason: null }]);
    const [m] = to(b.email);
    expect(m!.subject).toContain(`بُک ہو گیا: `); expect(m!.subject).toContain(b.no);
    expect(m!.text).toContain('محترم Ayesha Khan،');
    expect(m!.text).toContain('ہوٹل کو آپ کی ٹرانسفر ملتے ہی بُکنگ کی تصدیق ہو جائے گی۔');
    for (const line of ['بینک: Meezan Bank', 'اکاؤنٹ ٹائٹل: Sunset BnB', 'اکاؤنٹ نمبر: 0101-0102345678', 'IBAN: PK71 MEZN 0001 0101 0234 5678', `حوالہ: ${b.no}`]) expect(m!.text).toContain(line);
    expect(m!.text).toContain('PKR 10,000 ٹرانسفر کریں');
    expect(m!.text).toMatch(/2 نومبر، 2026/);                                              // the deadline, a day on, at the hotel's own time
    expect(m!.text).toContain('آپ نے پیشکشیں نہیں مانگیں');                                // no offers asked for: none will come
    expect(m!.text).not.toContain('stop-offers');
    expect(m!.text).toContain('منسوخی');                                                   // the rules, in Urdu too
    expect(m!.html).toContain('<html lang="ur" dir="rtl">');
  });

  it('is not sent for a booking the desk made: the desk tells its own guests', async () => {
    const before = sent.length;
    const g = await H.ok(H.call('POST', '/v1/guests', { fullName: 'Desk Guest', phone: '0301 1112223', email: 'desk@example.com', nationality: 'PK' }), 201);
    const r = await H.book({ guestId: g.id });
    await relay(); await round();
    expect(await rows(r.id)).toEqual([]); expect(sent.length).toBe(before);
  });
});

describe('a booking that waits for its transfer', () => {
  it('reminds the guest once before the deadline, unless a slip was sent, and says so when the money arrives', async () => {
    const quiet = await book({ pay: 'TRANSFER' }); const slip = await book({ pay: 'TRANSFER' });
    await relay(); await round();
    // one guest sent a slip from their booking page
    const g = /Your booking page: \S+\/#\/b\/(\S+)/.exec(to(slip.email)[0]!.text)![1]!;
    const bd = '----hosboundary';
    const head = Object.entries({ amount: '10000', reference: 'MEZN-9001', bank: 'Meezan' }).map(([k, v]) => `--${bd}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
    const payload = Buffer.concat([Buffer.from(`${head}--${bd}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'), Buffer.from(`\r\n--${bd}--\r\n`)]);
    expect((await app.inject({ method: 'POST', url: `/v1/guest/booking/${g}/slips`, headers: { 'content-type': `multipart/form-data; boundary=${bd}` }, payload })).statusCode).toBe(201);

    // too early: more than six hours before the deadline
    testClock.set(MORNING + 12 * HOUR); await round();
    expect((await rows(quiet.id)).map((r) => r.kind)).toEqual(['BOOKED']);
    // six hours before it
    testClock.set(MORNING + 19 * HOUR); await round(); await round();
    expect((await rows(quiet.id)).map((r) => [r.kind, r.status])).toEqual([['BOOKED', 'SENT'], ['REMINDER', 'SENT']]);
    expect((await rows(slip.id)).map((r) => r.kind)).toEqual(['BOOKED']);
    const [, reminder] = to(quiet.email);
    expect(reminder!.subject).toMatch(new RegExp(`^Reminder: your transfer for booking ${quiet.no} is due by `));
    expect(reminder!.text).toContain('Please transfer PKR 10,000 by');
    expect(reminder!.text).toContain('Account number: 0101-0102345678');
    expect(reminder!.text).toContain('Already sent it? Send the receipt from your booking page');

    // the money arrives and is checked: the booking confirms itself, and the guest hears so
    testClock.set(MORNING + 20 * HOUR);
    const pay = await H.ok(app.inject({ method: 'POST', url: H.u(`reservations/${quiet.id}/payments`), headers: { ...H.O, 'idempotency-key': `be-pay-${++n}` },
      payload: { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '10000', reference: 'MEZN-7781', counterparty: 'Ayesha Khan', paymentAccountId: accountId } }), 201);
    const acc = await addUser(T.tenantId, `acc${++n}@be.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    await H.ok(app.inject({ method: 'POST', url: H.u(`payments/${pay.payment.id}/verify`), headers: as(T.tenantId, acc), payload: { approve: true } }));
    await relay(); await round();
    expect((await rows(quiet.id)).map((r) => [r.kind, r.status])).toEqual([['BOOKED', 'SENT'], ['REMINDER', 'SENT'], ['CONFIRMED', 'SENT']]);
    const done = to(quiet.email)[2]!;
    expect(done.subject).toBe(`Your booking ${quiet.no} is confirmed`);
    expect(done.text).toContain('is now confirmed');
    expect(done.text).toContain('Paid in advance: PKR 10,000');
    expect(done.text).not.toContain('Account number');
    testClock.set(MORNING);
  });

  it('sends no reminder in the deadline’s last hour: it would come too late to act on', async () => {
    const b = await book({ pay: 'TRANSFER' });
    await relay(); await round();
    testClock.set(MORNING + 23.5 * HOUR); await round(); testClock.set(MORNING);
    expect((await rows(b.id)).map((r) => r.kind)).toEqual(['BOOKED']);
  });

  it('tells the guest when the booking lapsed, with a way to book again, and keeps the one whose slip waits', async () => {
    const lapsing = await book({ pay: 'TRANSFER', language: 'ur' });
    await relay(); await round();
    testClock.set(MORNING + 25 * HOUR);
    await app.get(PlatformJobs).expireHolds();
    await relay(); await round();
    expect((await rows(lapsing.id)).map((r) => [r.kind, r.status])).toEqual([['BOOKED', 'SENT'], ['LAPSED', 'SENT']]);
    const m = to(lapsing.email).at(-1)!;
    expect(m.subject).toBe(`بُکنگ ${lapsing.no} ختم ہو گئی`);
    expect(m.text).toContain('بُکنگ ختم ہو گئی ہے اور کمرے اب آپ کے لیے روکے نہیں گئے');
    expect(m.text).toContain(`${SITE}/book/be-sunset/`);
    expect(m.text).not.toContain('/#/b/');
    expect(m.text).not.toContain('0101-0102345678');
    testClock.set(MORNING);
  });
});

describe('the way out of offers', () => {
  it('stops every yes to offers the guest gave, from the link in any email, and nobody else’s', async () => {
    const b = await book({ offers: true }); const other = await book({ offers: true });
    await relay(); await round();
    const link = /To stop them at any time:\n(\S+)/.exec(to(b.email)[0]!.text)![1]!;
    const token = new URL(link).searchParams.get('t')!;
    expect(readStopToken(token)).toEqual({ tenantId: T.tenantId, guestId: b.guestId });
    const consent = async (g: string) => (await adminDb.selectFrom('guest_consent').select(['channel', 'granted', 'source']).where('guest_id', '=', g).where('purpose', '=', 'MARKETING').orderBy('channel').execute());
    expect(await ok(inject('POST', '/v1/public-offers/stop', { token }))).toMatchObject({ stopped: true });
    expect(await consent(b.guestId)).toEqual(['EMAIL', 'SMS', 'WHATSAPP'].map((channel) => ({ channel, granted: false, source: 'EMAIL_LINK' })));
    expect((await consent(other.guestId)).every((c) => c.granted && c.source === 'BOOKING_PAGE')).toBe(true);
    expect(await ok(inject('POST', '/v1/public-offers/stop', { token }))).toMatchObject({ stopped: true });   // pressed twice: the same answer
    expect(await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', b.guestId).where('action', '=', 'guest.consent').execute()).toHaveLength(1);
    // the desk sees it on the guest's profile, given and taken back by the guest themselves
    const shown = (await H.ok(H.call('GET', `/v1/guests/${b.guestId}/profile`))) as { consent: Array<{ channel: string; purpose: string; granted: boolean; source: string; by: string | null }> };
    expect(shown.consent.filter((c) => c.purpose === 'MARKETING').map((c) => [c.channel, c.granted, c.source, c.by]).sort()).toEqual([['EMAIL', false, 'EMAIL_LINK', null], ['SMS', false, 'EMAIL_LINK', null], ['WHATSAPP', false, 'EMAIL_LINK', null]]);
    // a changed or made-up token stops nothing
    const forged = stopToken(T.tenantId, other.guestId).replace(/\.(.)/, (_, c: string) => `.${c === 'A' ? 'B' : 'A'}`);
    expect((await inject('POST', '/v1/public-offers/stop', { token: forged })).statusCode).toBe(404);
    expect((await inject('POST', '/v1/public-offers/stop', { token: 'not-a-token-at-all' })).statusCode).toBe(404);
    expect((await consent(other.guestId)).every((c) => c.granted)).toBe(true);
  });

  it('stops the yes the same person gave on their other bookings too: each web booking has its own guest record', async () => {
    const first = await book({ offers: true });
    const again = await book({ offers: true, guest: { email: first.email.toUpperCase() } });                       // the same email, typed in capitals
    const phone = (await adminDb.selectFrom('guest').select('phone').where('id', '=', first.guestId).executeTakeFirstOrThrow()).phone!;
    const byPhone = await book({ offers: true, guest: { phone: phone.replace(/\s/g, '') } });                      // the same mobile number, another email
    const stranger = await book({ offers: true });
    expect(new Set([first.guestId, again.guestId, byPhone.guestId]).size).toBe(3);
    const yes = async (g: string) => (await adminDb.selectFrom('guest_consent').select('granted').where('guest_id', '=', g).where('purpose', '=', 'MARKETING').execute()).map((c) => c.granted);
    expect(await ok(inject('POST', '/v1/public-offers/stop', { token: stopToken(T.tenantId, first.guestId) }))).toMatchObject({ stopped: true });   // the link in the first booking's email
    for (const g of [first, again, byPhone]) expect(await yes(g.guestId)).toEqual([false, false, false]);
    expect(await yes(stranger.guestId)).toEqual([true, true, true]);
    const notes = await adminDb.selectFrom('audit_log').select(['resource_id', 'note']).where('action', '=', 'guest.consent').where('resource_id', 'in', [first.guestId, again.guestId, byPhone.guestId]).execute();
    expect(notes.map((x) => x.resource_id).sort()).toEqual([first.guestId, again.guestId, byPhone.guestId].sort());
    expect(notes.find((x) => x.resource_id === first.guestId)!.note).toBe('The guest stopped offers from the link in an email');
    expect(notes.find((x) => x.resource_id === again.guestId)!.note).toMatch(/another of their bookings/);
  });
});

describe('when nothing can go', () => {
  it('notes why, for the manager, when email is off, and never sends a stale one later', async () => {
    const from = process.env.MAIL_FROM; delete process.env.MAIL_FROM;
    const off = await book();
    await relay(); await round();
    expect(await rows(off.id)).toEqual([{ kind: 'BOOKED', language: 'en', status: 'SKIPPED', reason: 'Email is not switched on for this system.' }]);
    process.env.MAIL_FROM = from;
    await round(); expect(to(off.email)).toEqual([]);
    // one that waited too long (a server down for a day) is dropped rather than sent late
    const late = await book(); await relay();
    testClock.set(MORNING + 7 * HOUR); await round(); testClock.set(MORNING);
    expect(await rows(late.id)).toEqual([{ kind: 'BOOKED', language: 'en', status: 'SKIPPED', reason: 'It waited too long to be sent.' }]);
    expect(to(late.email)).toEqual([]);
  });
});

describe('the wording', () => {
  const facts = (o: Partial<EmailFacts> = {}): EmailFacts => ({
    kind: 'BOOKED', lang: 'en', guestName: 'Sara <b>', business: 'Sunset & Co', confirmationNo: 'SB-1001', waiting: false,
    hotel: { name: 'Creek <Inn>', city: 'Karachi', address: '12 Creek Road', phone: '021 1234567', whatsapp: null, mapsUrl: 'javascript:alert(1)', checkIn: '14:00', checkOut: '12:00', timezone: 'Asia/Karachi' },
    arrival: '2026-11-10', departure: '2026-11-12', rooms: [{ name: 'STD', count: 2, adults: 2, children: 1 }], currency: 'PKR', totalMinor: 2_300_050n, paidMinor: 0n,
    advance: null, account: null, guestPage: null, bookAgain: null, policy: null, offers: false, stopOffers: null, ...o,
  });
  it('escapes what the hotel and the guest typed, and links only to web addresses', () => {
    const m = bookingEmail(facts());
    expect(m.html).toContain('Dear Sara &lt;b&gt;,'); expect(m.html).toContain('Creek &lt;Inn&gt;'); expect(m.html).not.toContain('<b>');
    expect(m.html).not.toContain('javascript:'); expect(m.text).not.toContain('javascript:');
    expect(m.text).toContain('Rooms: 2 × STD (2 adults, 1 child)');
    expect(m.text).toContain('Check-in: Tue, 10 November 2026, from 2:00 pm'); expect(m.text).toContain('Check-out: Thu, 12 November 2026, by 12:00 pm');
  });
  it('reads right in Urdu, keeps long links from widening the email, and has a heading', () => {
    const m = bookingEmail(facts({ lang: 'ur', guestName: 'Sara', hotel: { ...facts().hotel, name: 'Creek Inn' }, offers: true, stopOffers: 'https://book.hotel.test/book/stop-offers?t=' + 'x'.repeat(120) }));
    expect(m.html).toContain('<h1 style="margin:0 0 20px;font-size:20px;line-height:1.4">Creek Inn, Karachi</h1>');
    expect(m.html).toContain('role="main"'); expect(m.html).toContain('overflow-wrap:anywhere');
    expect(m.html).toContain('>2 × STD (2 بالغ، 1 بچہ)</td>');                       // mixed: the email's own right-to-left
    expect(m.html).toContain('<bdi>SB-1001</bdi>');                                     // Latin alone: kept whole
    expect(m.html).toMatch(/<a href="https:\/\/book\.hotel\.test\/book\/stop-offers\?t=x+" style="color:#0b63c5">پیشکشیں بند کریں<\/a>/);
    expect(m.text).toContain('https://book.hotel.test/book/stop-offers?t=');              // the plain text keeps the address itself
    expect(bookingEmail(facts({ hotel: { ...facts().hotel, address: null, phone: null, mapsUrl: null } })).text).not.toContain('Finding us');
  });
  it('writes amounts as a receipt does', () => {
    expect(money(2_300_050n, 'PKR')).toBe('PKR 23,000.50'); expect(money(1_000_000n, 'PKR')).toBe('PKR 10,000'); expect(money(0n, 'PKR')).toBe('PKR 0');
  });
  it('tells a guest who said yes to offers how to stop them, even with no link to give', () => {
    expect(bookingEmail(facts({ offers: true })).text).toContain('To stop them at any time, tell the hotel.');
    expect(bookingEmail(facts({ offers: true, lang: 'ur' })).text).toContain('ہوٹل کو بتا دیں');
  });
});
