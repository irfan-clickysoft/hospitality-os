import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { PlatformJobs } from '../src/jobs/platform-jobs.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';
import { hotel, type Hotel } from './hotel.js';

// The booking page's last step (docs/booking-page.md, step 3): the guest's details, what they will pay, and the booking. The hotel's day is
// 1 November 2026, 11:00 in Karachi. Its public price BAR is for Pakistani guests, 10,000 a night, with one night's advance due within 24 hours;
// WEB is for every nationality. Finance has chosen the Meezan account for guests' transfers.
const MORNING = zonedToUtcMs('2026-11-01', '11:00', 'Asia/Karachi');
const HOUR = 3_600_000;
let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>, X: Awaited<ReturnType<typeof provision>>;
let H: Hotel, other: Hotel;
let page: string, otherPage: string;
let accountId: string;
let ipNo = 0, n = 0;
const visitor = () => `10.2.${Math.floor(++ipNo / 250)}.${ipNo % 250 + 1}`;

type Res = { statusCode: number; body: string; json: () => any };
const inject = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown): Promise<Res> => app.inject({ method, url, remoteAddress: visitor(), payload: payload as object | undefined });
const ok = async (r: Promise<Res>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const refused = async (r: Promise<Res>, status: number, code: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(code); return x.json(); };
/** The price token of one room type on one public price, from a search as the page makes it. */
const offer = async (o: { type?: string; price?: string; arrival?: string; departure?: string; abroad?: boolean; at?: string } = {}) => {
  const r = await ok(inject('GET', `${o.at ?? page}/offers?arrival=${o.arrival ?? '2026-11-10'}&departure=${o.departure ?? '2026-11-12'}&adults=2${o.abroad ? '&abroad=1' : ''}`));
  const x = (r.offers as Array<{ roomType: { name: string }; price: { name: string }; priceToken: string; total: string; pay: { atHotel: boolean; bankTransfer: boolean } }>)
    .find((f) => f.roomType.name === (o.type ?? 'STD') && f.price.name === (o.price ?? 'BAR'));
  expect(x, `${o.type ?? 'STD'} ${o.price ?? 'BAR'} offered`).toBeTruthy(); return x!;
};
const hold = async (o: Parameters<typeof offer>[0] = {}) => {
  const tokens = [(await offer(o)).priceToken];
  return (await ok(inject('POST', `${o.at ?? page}/holds`, { rooms: tokens.map((priceToken) => ({ priceToken })) }), 201)) as { token: string };
};
const me = (o: Record<string, unknown> = {}) => ({ fullName: 'Ayesha Khan', phone: `0300 ${String(2000000 + ++n).slice(-7)}`, email: `ayesha${n}@example.com`, nationality: 'PK', ...o });
const details = (h: { token: string }, body: Record<string, unknown>, at = page) => inject('PATCH', `${at}/holds/${h.token}/guest`, body);
const confirm = (h: { token: string }, body: Record<string, unknown>, at = page) => inject('POST', `${at}/holds/${h.token}/confirm`, body);
const reservation = (no: string) => adminDb.selectFrom('reservation').selectAll().where('tenant_id', '=', T.tenantId).where('confirmation_no', '=', no).executeTakeFirstOrThrow();
const setPage = async (h: Hotel, change: Record<string, unknown>) => { const s = await h.ok(h.call('GET', h.u('booking-page'))); return h.ok(h.call('PUT', h.u('booking-page'), { ...change, version: s.version })); };
const night = async (type: string, d: string) => { const x = await H.day(type, d); return { held: x.held, reserved: x.reserved }; };
const clean = async (h = H) => expect((await h.check()).issues).toEqual([]);
/** The same words for every reason the desk must call: only the phone ending differs. */
const words = (m: string) => m.replace(/ending \d{4}/, 'ending ####');

beforeAll(async () => {
  app = await createTestApp();
  T = await provision(app, 'bc-sunset'); X = await provision(app, 'bc-other');
  H = await hotel(app, T, { std: 15, dlx: 2, depositNights: 1 }); other = await hotel(app, X);
  const web = (await H.ok(H.call('POST', H.u('rate-plans'), { code: 'WEB', name: 'WEB', residency: 'ANY' }))).id as string;
  await H.ok(H.call('PUT', H.u(`rate-plans/${web}/base-rates`), { items: ['STD', 'DLX'].map((c) => ({ roomTypeId: H.rt[c], amount: '11000', extraAdult: '3000', extraChild: '1500' })) }));
  const codeOf = async (h: Hotel) => (await adminDb.selectFrom('property').select('code').where('id', '=', h.pid).executeTakeFirstOrThrow()).code.toLowerCase();
  page = `/v1/public/bc-sunset/${await codeOf(H)}`; otherPage = `/v1/public/bc-other/${await codeOf(other)}`;
  testClock.set(MORNING);
  accountId = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Meezan — Sunset', bankName: 'Meezan Bank', accountTitle: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678', ownerType: 'COMPANY' }, H.OM), 201)).id;
  await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
  await setPage(H, { state: 'ON' }); await setPage(other, { state: 'ON' });
});
afterAll(async () => { await app.close(); testClock.reset(); });

describe('paying at the hotel', () => {
  it('shows the total and the advance before the guest confirms, then books it once, with no one at the hotel involved', async () => {
    const shown = await offer();
    const h = await hold();
    expect(await night('STD', '2026-11-10')).toMatchObject({ held: 1 });
    const d = await ok(details(h, me({ requests: 'A quiet room, please', arrivalTime: '15:00', offers: true })));
    expect(d.guest).toMatchObject({ fullName: 'Ayesha Khan', nationality: 'PK', arrivalTime: '15:00', offers: true });
    expect(d.summary).toMatchObject({ total: shown.total, priceChanged: null, pay: { atHotel: { advance: '10000.00' }, bankTransfer: { amount: '10000.00', payWithinHours: 24, confirmedWhenPaid: true } } });
    expect(new Date(d.summary.pay.atHotel.payBy).getTime()).toBe(MORNING + 24 * HOUR);
    expect(new Date(d.summary.pay.bankTransfer.payBy).getTime()).toBe(MORNING + 24 * HOUR);                      // arrival is far off: the branch's 24 hours
    // showing the summary booked nothing: the trial booking was undone, and the room is still only held
    expect(await adminDb.selectFrom('reservation').select('id').where('property_id', '=', H.pid).where('source', '=', 'WEBSITE').execute()).toEqual([]);
    expect(await night('STD', '2026-11-10')).toEqual({ held: 1, reserved: 0 });

    // the same confirm twice at once (a double tap, a retried request): one booking, the same answer
    const [a, b] = await Promise.all([confirm(h, { pay: 'AT_HOTEL', total: shown.total }), confirm(h, { pay: 'AT_HOTEL', total: shown.total })]);
    expect(a.statusCode, a.body).toBe(200); expect(b.statusCode, b.body).toBe(200);
    const [x, y] = [a.json(), b.json()];
    expect(x.confirmationNo).toBe(y.confirmationNo); expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
    expect(x).toMatchObject({ status: 'CONFIRMED', rooms: [{ roomType: 'STD', arrival: '2026-11-10', departure: '2026-11-12', beforeTax: '20000.00' }],
      advance: { amount: '10000.00', confirmsBooking: false, transferTo: { bank: 'Meezan Bank', title: 'Sunset BnB', accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678', reference: x.confirmationNo } } });
    expect(await adminDb.selectFrom('reservation').select('id').where('property_id', '=', H.pid).where('source', '=', 'WEBSITE').execute()).toHaveLength(1);
    expect(await night('STD', '2026-11-10')).toEqual({ held: 0, reserved: 1 });
    await clean();

    const r = await reservation(x.confirmationNo);
    expect(r).toMatchObject({ status: 'CONFIRMED', source: 'WEBSITE', channel: 'DIRECT', created_by: null, special_requests: 'A quiet room, please', at_risk: true, deposit_required_minor: '1000000' });
    expect(String(r.expected_arrival).slice(0, 5)).toBe('15:00');
    expect(await adminDb.selectFrom('reservation_history').select(['action', 'actor_id', 'reason']).where('reservation_id', '=', r.id).execute())
      .toEqual([{ action: 'CREATE', actor_id: null, reason: 'Booked by the guest on the website' }]);
    // the hold is done with: the details live on in the booking, not on the hold
    expect(await adminDb.selectFrom('booking_hold').select(['status', 'reservation_id', 'guest_name', 'guest_phone', 'guest_email']).where('reservation_id', '=', r.id).execute())
      .toEqual([{ status: 'CONVERTED', reservation_id: r.id, guest_name: null, guest_phone: null, guest_email: null }]);
    // the yes to offers is kept where the desk keeps consent, for each way the words name, with the words agreed to and no staff member
    expect(await adminDb.selectFrom('guest_consent').select(['guest_id', 'channel', 'purpose', 'granted', 'source', 'recorded_by', 'words']).where('reservation_id', '=', r.id).orderBy('channel').execute())
      .toEqual(['EMAIL', 'SMS', 'WHATSAPP'].map((channel) => ({ guest_id: r.guest_id, channel, purpose: 'MARKETING', granted: true, source: 'BOOKING_PAGE', recorded_by: null, words: d.offersWords.en })));
    // the guest's own page opens from the link in the answer
    expect(x.guestPage).toMatch(/^#\/b\//);
    const gp = await ok(inject('GET', `/v1/guest/booking/${x.guestPage.slice(4)}`));
    expect(gp.booking).toMatchObject({ confirmationNo: x.confirmationNo, status: 'CONFIRMED', guestName: 'Ayesha Khan' });
    // and the hold's token goes on giving the same booking, for a while
    expect(await ok(confirm(h, { pay: 'TRANSFER', total: '1.00' }))).toMatchObject({ confirmationNo: x.confirmationNo, replayed: true });
    testClock.set(MORNING + 2 * HOUR);
    await refused(confirm(h, { pay: 'AT_HOTEL', total: shown.total }), 404, 'NOT_FOUND');
    testClock.set(MORNING);
  });

  it('never shows, or is stopped by, another guest with the same mobile or email: each web booking has a guest record of its own', async () => {
    const known = await H.ok(H.call('POST', '/v1/guests', { fullName: 'Bilal Ahmed', phone: '0333 7654321', email: 'bilal@example.com', nationality: 'PK' }), 201);
    const shown = await offer();
    const h = await hold();
    const d = await details(h, me({ fullName: 'Someone Else', phone: '0333 7654321', email: 'bilal@example.com' }));
    expect(d.statusCode, d.body).toBe(200);
    expect(d.body).not.toContain('Bilal'); expect(d.body).not.toContain(known.id);
    const x = await ok(confirm(h, { pay: 'AT_HOTEL', total: shown.total }));
    expect(JSON.stringify(x)).not.toContain('Bilal');
    const r = await reservation(x.confirmationNo);
    expect(r.guest_id).not.toBe(known.id);
    expect(await adminDb.selectFrom('guest').select('id').where('tenant_id', '=', T.tenantId).where('phone_norm', '=', (await adminDb.selectFrom('guest').select('phone_norm').where('id', '=', known.id).executeTakeFirstOrThrow()).phone_norm).execute()).toHaveLength(2);
  });
});

describe('a changed price or nationality is shown, never charged silently', () => {
  it('asks the guest to confirm the new total when the price changed after they chose', async () => {
    const shown = await offer({ type: 'DLX' });
    const h = await hold({ type: 'DLX' });
    await ok(details(h, me()));
    const plan = (await adminDb.selectFrom('rate_plan').select('id').where('property_id', '=', H.pid).where('code', '=', 'BAR').executeTakeFirstOrThrow()).id;
    await H.ok(H.call('PUT', H.u(`rate-plans/${plan}/base-rates`), { items: [{ roomTypeId: H.rt.DLX, amount: '12000', extraAdult: '3000', extraChild: '1500' }] }));
    const c = await refused(confirm(h, { pay: 'AT_HOTEL', total: shown.total }), 409, 'PRICE_CHANGED');
    expect(c.summary).toMatchObject({ beforeTax: '24000.00', priceChanged: { heldBeforeTax: '20000.00' } });
    expect(c.detail).toContain(c.summary.total);
    expect(await adminDb.selectFrom('reservation').select('id').where('property_id', '=', H.pid).where('source', '=', 'WEBSITE').where('status', '<>', 'CANCELLED').execute()).toHaveLength(2);   // nothing booked
    const x = await ok(confirm(h, { pay: 'AT_HOTEL', total: c.summary.total }));
    expect(x.rooms).toMatchObject([{ roomType: 'DLX', beforeTax: '24000.00' }]);
    await H.ok(H.call('PUT', H.u(`rate-plans/${plan}/base-rates`), { items: [{ roomTypeId: H.rt.DLX, amount: '10000', extraAdult: '3000', extraChild: '1500' }] }));
  });

  it('sends a guest back to search when their nationality has its own prices, and prices again when the same price is for everyone', async () => {
    const h = await hold();                                                        // BAR: Pakistani guests only
    const c = await refused(details(h, me({ nationality: 'GB' })), 409, 'RESIDENCY_CHANGED');
    expect(c).toMatchObject({ residency: 'NON_RESIDENT' }); expect(c.detail).toMatch(/search again/);
    // nothing was kept or booked, and the hold is still theirs to go back from
    expect(await ok(inject('GET', `${page}/holds/${h.token}`))).toMatchObject({ status: 'ACTIVE', guest: null });
    expect((await inject('DELETE', `${page}/holds/${h.token}`)).statusCode).toBe(204);

    const w = await hold({ price: 'WEB' });                                         // WEB: every nationality, chosen as a Pakistani guest
    const d = await ok(details(w, me({ nationality: 'GB' })));
    expect(d.summary.priceChanged).toMatchObject({ heldBeforeTax: '22000.00', message: 'The price is for your nationality, so it differs from the one you chose.' });
    const x = await ok(confirm(w, { pay: 'AT_HOTEL', total: d.summary.total }));
    expect(await reservation(x.confirmationNo)).toMatchObject({ residency: 'NON_RESIDENT' });
    await clean();
  });
});

describe('paying by bank transfer', () => {
  it('holds the booking until the transfer is in, and confirms it by itself once two people have checked the money', async () => {
    const shown = await offer();
    const h = await hold();
    const d = await ok(details(h, me()));
    const x = await ok(confirm(h, { pay: 'TRANSFER', total: shown.total }));
    expect(x).toMatchObject({ status: 'AWAITING_TRANSFER', advance: { amount: '10000.00', confirmsBooking: true, transferTo: { accountNumber: '0101-0102345678', reference: x.confirmationNo } } });
    expect(new Date(x.advance.payBy).getTime()).toBe(MORNING + 24 * HOUR);
    const r = await reservation(x.confirmationNo);
    expect(r).toMatchObject({ status: 'OPTION', confirm_on_payment: true, deposit_required_minor: '1000000' });
    expect(new Date(r.option_expires_at!).getTime()).toBe(MORNING + 24 * HOUR);
    expect(d.summary.pay.bankTransfer.amount).toBe('10000.00');

    // the desk enters the transfer; it waits for a second person to find it on the statement
    const pay = await H.ok(app.inject({ method: 'POST', url: H.u(`reservations/${r.id}/payments`), headers: { ...H.O, 'idempotency-key': `bc-pay-${++n}` },
      payload: { method: 'BANK_TRANSFER', kind: 'DEPOSIT', amount: '10000', reference: 'MEZN-7781', counterparty: 'Ayesha Khan', paymentAccountId: accountId } }), 201);
    expect(await H.status(r.id)).toBe('OPTION');
    const acc = await addUser(T.tenantId, `acc${++n}@bc.test`); await assignRole(T.tenantId, acc, 'accountant', 'TENANT', null);
    await H.ok(app.inject({ method: 'POST', url: H.u(`payments/${pay.payment.id}/verify`), headers: as(T.tenantId, acc), payload: { approve: true } }));
    // nobody pressed Confirm
    expect(await H.status(r.id)).toBe('CONFIRMED');
    expect(await adminDb.selectFrom('reservation_history').select(['action', 'reason']).where('reservation_id', '=', r.id).where('action', '=', 'CONFIRM').execute())
      .toEqual([{ action: 'CONFIRM', reason: 'The advance was paid: the hold confirmed itself' }]);
    await clean();
  });

  it('keeps the booking while a slip the guest sent waits to be checked, and lets one with nothing sent lapse', async () => {
    const book = async () => { const s = await offer(); const h = await hold(); await ok(details(h, me())); return ok(confirm(h, { pay: 'TRANSFER', total: s.total })); };
    const sent = await book(); const silent = await book();
    const g = sent.guestPage.slice(4);
    const b = '----hosboundary'; const fields = { amount: '10000', reference: 'MEZN-9001', bank: 'Meezan' };
    const text = Object.entries(fields).map(([k, v]) => `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('');
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const payload = Buffer.concat([Buffer.from(`${text}--${b}\r\nContent-Disposition: form-data; name="file"; filename="x"\r\nContent-Type: application/octet-stream\r\n\r\n`), pdf, Buffer.from(`\r\n--${b}--\r\n`)]);
    const up = await app.inject({ method: 'POST', url: `/v1/guest/booking/${g}/slips`, headers: { 'content-type': `multipart/form-data; boundary=${b}` }, payload });
    expect(up.statusCode, up.body).toBe(201);
    testClock.set(MORNING + 25 * HOUR);
    await app.get(PlatformJobs).expireHolds();
    expect((await reservation(sent.confirmationNo)).status).toBe('OPTION');
    expect((await reservation(silent.confirmationNo)).status).not.toBe('OPTION');
    testClock.set(MORNING);
    await clean();
  });

  it('is offered only with time for the money to arrive and an account to pay into; with no advance asked, the booking is confirmed at once', async () => {
    // arriving tomorrow: too soon for a transfer (B-7)
    const soon = await offer({ arrival: '2026-11-02', departure: '2026-11-03' });
    expect(soon.pay).toEqual({ atHotel: true, bankTransfer: false });
    const h = await hold({ arrival: '2026-11-02', departure: '2026-11-03' });
    await refused(confirm(h, { pay: 'AT_HOTEL', total: soon.total }), 422, 'DETAILS_NEEDED');
    const d = await ok(details(h, me()));
    expect(d.summary.pay.bankTransfer).toBeNull();
    await refused(confirm(h, { pay: 'TRANSFER', total: soon.total }), 422, 'PAYMENT_NOT_OFFERED');
    await ok(confirm(h, { pay: 'AT_HOTEL', total: soon.total }));

    // the other business has no account chosen: no transfer anywhere on its page
    expect((await offer({ at: otherPage })).pay).toEqual({ atHotel: true, bankTransfer: false });
    expect((await ok(inject('GET', otherPage))).booking.bankTransfer).toBeNull();
    const acct = (await other.ok(other.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'HBL', bankName: 'HBL', accountTitle: 'Other Hotel', accountNumber: '1234-5678901', ownerType: 'COMPANY' }, other.OM), 201)).id;
    await other.ok(other.call('PUT', other.u('booking-page/transfer-account'), { paymentAccountId: acct }, other.OM));
    const o = await offer({ at: otherPage }); expect(o.pay).toEqual({ atHotel: true, bankTransfer: true });
    // its price asks no advance, so a transfer has nothing to wait for
    const oh = await hold({ at: otherPage });
    const od = await ok(details(oh, me(), otherPage));
    expect(od.summary.pay).toMatchObject({ atHotel: { advance: null, payBy: null }, bankTransfer: { amount: null, confirmedWhenPaid: false } });
    expect(await ok(confirm(oh, { pay: 'TRANSFER', total: o.total }, otherPage))).toMatchObject({ status: 'CONFIRMED', advance: null });
    await clean(other);
  });

  it('for an arrival tomorrow, shows the time the money must be in by, the end of today, and keeps the booking to it; with under 2 hours left, it is not offered', async () => {
    const stay = { arrival: '2026-11-02', departure: '2026-11-03' };
    const midnight = zonedToUtcMs('2026-11-02', '00:00', 'Asia/Karachi');
    await setPage(H, { transferMinDays: 1 });
    try {
      // 11:00: 13 hours left today, fewer than the branch's 24
      const s = await offer(stay);
      expect(s.pay).toEqual({ atHotel: true, bankTransfer: true });
      const h = await hold(stay);
      const d = await ok(details(h, me()));
      expect(d.summary.pay.bankTransfer).toMatchObject({ amount: '10000.00', payWithinHours: 13, confirmedWhenPaid: true });
      expect(new Date(d.summary.pay.bankTransfer.payBy).getTime()).toBe(midnight);
      const x = await ok(confirm(h, { pay: 'TRANSFER', total: s.total }));
      expect(x).toMatchObject({ status: 'AWAITING_TRANSFER', advance: { amount: '10000.00', confirmsBooking: true } });
      expect(new Date(x.advance.payBy).getTime()).toBe(midnight);                                                    // the booking lapses at the time shown
      expect((await reservation(x.confirmationNo)).option_expires_at!.getTime()).toBe(midnight);

      // 22:30: an hour and a half left, too little to make a transfer: not offered, and cannot be asked for
      testClock.set(zonedToUtcMs('2026-11-01', '22:30', 'Asia/Karachi'));
      const late = await offer(stay);
      expect(late.pay).toEqual({ atHotel: true, bankTransfer: false });
      const lh = await hold(stay);
      expect((await ok(details(lh, me()))).summary.pay.bankTransfer).toBeNull();
      await refused(confirm(lh, { pay: 'TRANSFER', total: late.total }), 422, 'PAYMENT_NOT_OFFERED');
      await ok(confirm(lh, { pay: 'AT_HOTEL', total: late.total }));
      await clean();
    } finally {
      testClock.set(MORNING);
      await setPage(H, { transferMinDays: 2 });
    }
  });
});

describe('bookings the desk must finish (B-10)', () => {
  it('turns a "do not rent" match or a compliance rule into a call-back request, and tells the guest only that we will call', async () => {
    const bad = await H.ok(H.call('POST', '/v1/guests', { fullName: 'Known Trouble', phone: '0345 1112223', email: 'trouble@example.com', nationality: 'PK' }), 201);
    await H.ok(H.call('PATCH', `/v1/guests/${bad.id}`, { doNotRent: true, version: bad.version }, H.OM));
    const was = await night('STD', '2026-11-10');
    const h = await hold();
    // giving details answers as for anyone, so that typing someone's number or email never tells whether they are on the list; confirming checks
    const d = await ok(details(h, me({ fullName: 'New Name', phone: '+92 345 1112223' })));
    expect(d.status).toBe('ACTIVE'); expect(d.summary.total).toMatch(/^\d+\.\d\d$/);
    const a = await ok(confirm(h, { pay: 'AT_HOTEL', total: d.summary.total }));
    expect(a).toMatchObject({ status: 'CALL_US', phoneEnding: '2223', replayed: false });
    expect(a.message).not.toMatch(/rent|blocked|compliance|rule/i);
    expect(await night('STD', '2026-11-10')).toEqual(was);                        // the room went back to sale
    const cb = await adminDb.selectFrom('callback_request').selectAll().where('property_id', '=', H.pid).orderBy('created_at', 'desc').executeTakeFirstOrThrow();
    expect(cb).toMatchObject({ name: 'New Name', phone_source: 'GIVEN', arrival: '2026-11-10', departure: '2026-11-12', guests: 2, status: 'NEW' });
    expect(cb.topic).toContain('do not rent');
    expect(await adminDb.selectFrom('booking_hold').select(['status', 'callback_id', 'guest_name']).where('callback_id', '=', cb.id).execute()).toEqual([{ status: 'CALL_BACK', callback_id: cb.id, guest_name: null }]);
    // asking again changes nothing
    expect(await ok(confirm(h, { pay: 'AT_HOTEL', total: '1.00' }))).toMatchObject({ status: 'CALL_US', replayed: true });
    await refused(details(h, me()), 409, 'HOLD_ENDED');

    // a compliance rule that needs a manager: the same words, a call-back, no booking
    const rule = await H.ok(H.call('POST', '/v1/compliance/rules', { name: 'Afghan nationals', stages: ['BOOKING'], conditions: { nationalities: ['AF'] }, action: 'REQUIRE_APPROVAL', message: 'Approval and police form needed' }, H.OM), 201);
    await H.ok(H.call('PUT', `/v1/compliance/rules/${rule.id}/status`, { status: 'ACTIVE', version: rule.version }, H.OM));
    const before = await adminDb.selectFrom('reservation').select(({ fn }) => fn.countAll<string>().as('n')).where('property_id', '=', H.pid).executeTakeFirstOrThrow();
    const w = await hold({ price: 'WEB' });
    const b = await ok(details(w, me({ nationality: 'AF' })));
    expect(b.status).toBe('CALL_US'); expect(words(b.message)).toBe(words(a.message));
    expect(JSON.stringify(b)).not.toMatch(/Afghan|police|approval/i);
    expect((await adminDb.selectFrom('callback_request').select('topic').where('property_id', '=', H.pid).orderBy('created_at', 'desc').executeTakeFirstOrThrow()).topic).toContain('Afghan nationals');
    expect(await adminDb.selectFrom('reservation').select(({ fn }) => fn.countAll<string>().as('n')).where('property_id', '=', H.pid).executeTakeFirstOrThrow()).toEqual(before);
    expect(await adminDb.selectFrom('compliance_hit').select('id').where('property_id', '=', H.pid).execute()).toEqual([]);   // the trial booking was undone, its record too
    await H.ok(H.call('PUT', `/v1/compliance/rules/${rule.id}/status`, { status: 'DISABLED', version: rule.version + 1 }, H.OM));
    await clean();
  });
});

describe('refusals', () => {
  it('checks the details, the hold and the time of day', async () => {
    const h = await hold();
    await refused(details(h, me({ phone: '+12 345' })), 422, 'PHONE_INVALID');
    expect((await details(h, me({ idNumber: '35202-1234567-1' }))).statusCode).toBe(400);           // no ID number is asked for, or taken
    expect((await details(h, { fullName: 'A Khan' })).statusCode).toBe(400);
    expect((await confirm(h, { pay: 'CARD', total: '1' })).statusCode).toBe(400);
    await refused(details({ token: 'A'.repeat(22) }, me()), 404, 'NOT_FOUND');
    // a hold that ran out can no longer be booked
    await ok(details(h, me()));
    testClock.set(MORNING + 16 * 60_000);
    await refused(confirm(h, { pay: 'AT_HOTEL', total: '22000.00' }), 409, 'HOLD_ENDED');
    await refused(details(h, me()), 409, 'HOLD_ENDED');
    // tonight's bookings close at 18:00 (B-8), even for a hold taken before
    testClock.set(zonedToUtcMs('2026-11-01', '17:55', 'Asia/Karachi'));
    const t = await offer({ arrival: '2026-11-01', departure: '2026-11-02' });
    const th = await hold({ arrival: '2026-11-01', departure: '2026-11-02' });
    await ok(details(th, me()));
    testClock.set(zonedToUtcMs('2026-11-01', '18:01', 'Asia/Karachi'));
    await refused(confirm(th, { pay: 'AT_HOTEL', total: t.total }), 409, 'SAME_DAY_CLOSED');
    testClock.set(zonedToUtcMs('2026-11-01', '18:20', 'Asia/Karachi'));
    await app.get(PlatformJobs).expireWebHolds();
    expect(await adminDb.selectFrom('booking_hold').select('id').where('property_id', '=', H.pid).where('status', '=', 'ACTIVE').execute()).toEqual([]);
    testClock.set(MORNING);
    await clean();
  });
});

describe('the account guests transfer to', () => {
  it('is chosen by Finance from accounts that can take guests\' money, and shown in full only on the guest\'s own page', async () => {
    const fd = await addUser(T.tenantId, `fd${++n}@bc.test`); await assignRole(T.tenantId, fd, 'front_desk_agent', 'TENANT', null);
    await H.refused(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, as(T.tenantId, fd, { mfa: true })), 403, 'PERMISSION_DENIED');
    const half = (await H.ok(H.call('POST', '/v1/payment-accounts', { kind: 'BANK', name: 'Alfalah', bankName: 'Bank Alfalah', last4: '7788', ownerType: 'COMPANY' }, H.OM), 201)).id;
    await H.refused(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: half }, H.OM), 409, 'ACCOUNT_NOT_USABLE');
    const view = await H.ok(H.call('GET', H.u('booking-page/transfer-account')));
    expect(view.chosen).toMatchObject({ id: accountId, accountNumber: '0101-0102345678' });
    expect(view.choices.map((c: { id: string }) => c.id)).toEqual([accountId]);       // the one with no number to type cannot be chosen
    expect((await H.ok(H.call('GET', H.u('booking-page')))).transferAccount).toEqual({ id: accountId, bank: 'Meezan Bank', title: 'Sunset BnB', last4: '5678' });

    // the guest's page: the chosen account first and in full; any other by its last four digits only
    const s = await offer(); const h = await hold(); await ok(details(h, me()));
    const x = await ok(confirm(h, { pay: 'AT_HOTEL', total: s.total }));
    const gp = await ok(inject('GET', `/v1/guest/booking/${x.guestPage.slice(4)}`));
    expect(gp.payInto[0]).toMatchObject({ id: accountId, forTransfers: true, accountNumber: '0101-0102345678', iban: 'PK71MEZN0001010102345678' });
    expect(gp.payInto.find((a: { id: string }) => a.id === half)).toEqual({ id: half, bankName: 'Bank Alfalah', title: null, last4: '7788' });

    // transfer only, and no account: the page could not take payment, so it cannot be turned on that way
    await setPage(H, { payAtHotel: false });
    await H.refused(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: null }, H.OM), 409, 'NO_WAY_TO_PAY');
    await setPage(H, { payAtHotel: true });
    await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: null }, H.OM));
    expect((await offer()).pay.bankTransfer).toBe(false);
    await H.refused(H.call('PUT', H.u('booking-page'), { payAtHotel: false, version: (await H.ok(H.call('GET', H.u('booking-page')))).version }), 409, 'NO_WAY_TO_PAY');
    await H.ok(H.call('PUT', H.u('booking-page/transfer-account'), { paymentAccountId: accountId }, H.OM));
  });
});

describe('how far ahead a price may be booked, while the night audit is late (D-109)', () => {
  const planOf = async (code: string) => adminDb.selectFrom('rate_plan').select(['id', 'version']).where('property_id', '=', H.pid).where('code', '=', code).executeTakeFirstOrThrow();
  const pageNames = async (a: string, d: string) => ((await ok(inject('GET', `${page}/offers?arrival=${a}&departure=${d}&adults=2`))).offers as Array<{ roomType: { name: string }; price: { name: string } }>)
    .filter((o) => o.roomType.name === 'STD').map((o) => o.price.name).sort();
  const deskCodes = async (a: string, d: string) => ((await H.ok(H.call('POST', H.u('quotes'), { arrival: a, departure: d, adults: 2 }))).options as Array<{ plan: { code: string }; roomType: { code: string } }>)
    .filter((o) => o.roomType.code === 'STD').map((o) => o.plan.code).sort();
  afterAll(() => testClock.set(MORNING));

  it('is counted from the hotel\'s own day on the page, as when the room is held and booked: what the page offers it books, and it offers what it books', async () => {
    const bar = await planOf('BAR');
    // booked at least 10 days ahead, and at most 9 days ahead
    await H.ok(H.call('POST', H.u('rate-plans'), { code: 'EARLY', name: 'Early bird', residency: 'RESIDENT', minAdvanceDays: 10, derive: { parentPlanId: bar.id, type: 'PERCENT', value: -2000, roundTo: '1' } }));
    await H.ok(H.call('POST', H.u('rate-plans'), { code: 'SHORT', name: 'Short notice', residency: 'RESIDENT', maxAdvanceDays: 9, derive: { parentPlanId: bar.id, type: 'PERCENT', value: -1000, roundTo: '1' } }));
    // 09:00 on 2 November at the hotel; the audit of 1 November has not run, so the business date is still 1 November. 11 November is 9 days ahead
    testClock.set(zonedToUtcMs('2026-11-02', '09:00', 'Asia/Karachi'));
    expect(await deskCodes('2026-11-11', '2026-11-12')).toEqual(['BAR', 'SHORT', 'WEB']);
    expect(await pageNames('2026-11-11', '2026-11-12')).toEqual(['BAR', 'Short notice', 'WEB']);
    // what the page offers it books
    const h = await hold({ price: 'Short notice', arrival: '2026-11-11', departure: '2026-11-12' });
    await ok(details(h, me()));
    expect((await inject('DELETE', `${page}/holds/${h.token}`)).statusCode).toBeLessThan(300);
    // one day later it is 10 days ahead: Early bird, not Short notice
    expect(await pageNames('2026-11-12', '2026-11-13')).toEqual(['BAR', 'Early bird', 'WEB']);
    for (const code of ['EARLY', 'SHORT']) { const pl = await planOf(code); await H.ok(H.call('PATCH', H.u(`rate-plans/${pl.id}`), { status: 'INACTIVE', version: pl.version })); }
  });
});

describe('a price only a promotion code opens (D-99)', () => {
  const planOf = async (code: string) => adminDb.selectFrom('rate_plan').select(['id', 'version']).where('property_id', '=', H.pid).where('code', '=', code).executeTakeFirstOrThrow();
  const promoOnly = async (code: string, on: boolean) => { const p = await planOf(code); await H.ok(H.call('PATCH', H.u(`rate-plans/${p.id}`), { promoOnly: on, version: p.version })); };

  it('is never offered or sold on the page, which has no box for a code; one made code-only after the guest chose it is refused before booking', async () => {
    // 30% below BAR, public and sold direct, but only for guests who have its code: the desk leaves it out without the code
    const bar = await planOf('BAR');
    await H.ok(H.call('POST', H.u('rate-plans'), { code: 'PROMO30', name: 'Promo 30', residency: 'RESIDENT', promoOnly: true, derive: { parentPlanId: bar.id, type: 'PERCENT', value: -3000, roundTo: '1' } }));
    const desk = (await H.ok(H.call('POST', H.u('quotes'), { arrival: '2026-11-10', departure: '2026-11-12', adults: 2 }))).options as Array<{ plan: { code: string }; roomType: { code: string } }>;
    expect(desk.filter((o) => o.roomType.code === 'STD').map((o) => o.plan.code).sort()).toEqual(['BAR', 'WEB']);

    const found = await ok(inject('GET', `${page}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`));
    expect((found.offers as Array<{ roomType: { name: string }; price: { name: string }; total: string }>).filter((o) => o.roomType.name === 'STD').map((o) => o.price.name).sort()).toEqual(['BAR', 'WEB']);
    expect(((await H.ok(H.call('GET', H.u('booking-page')))).prices as Array<{ name: string }>).map((p) => p.name)).not.toContain('Promo 30');

    // a guest holds WEB; the manager then makes WEB a promotion-only price: the page will not book it without the code
    const h = await hold({ price: 'WEB' });
    await promoOnly('WEB', true);
    const before = await adminDb.selectFrom('reservation').select('id').where('property_id', '=', H.pid).where('source', '=', 'WEBSITE').execute();
    await refused(details(h, me()), 409, 'NOT_SELLABLE');
    expect(await adminDb.selectFrom('reservation').select('id').where('property_id', '=', H.pid).where('source', '=', 'WEBSITE').execute()).toHaveLength(before.length);
    expect((await offer({ price: 'BAR' })).priceToken).toEqual(expect.any(String));        // the other prices are still sold
    await promoOnly('WEB', false);
    const promo = await planOf('PROMO30');
    await H.ok(H.call('PATCH', H.u(`rate-plans/${promo.id}`), { status: 'INACTIVE', version: promo.version }));
  });
});

describe('the advance on a transfer booking\'s own page, and the page\'s words when payment policies set the advance (D-110)', () => {
  afterAll(() => testClock.set(MORNING));

  it('shows a booking held for its transfer the advance, the time it must arrive by, and that the booking lapses without it', async () => {
    testClock.set(MORNING);
    const shown = await offer();
    const h = await hold();
    await ok(details(h, me()));
    const x = await ok(confirm(h, { pay: 'TRANSFER', total: shown.total }));
    expect(x).toMatchObject({ status: 'AWAITING_TRANSFER', advance: { amount: '10000.00', confirmsBooking: true } });
    const gp = await ok(inject('GET', `/v1/guest/booking/${x.guestPage.slice(4)}`));
    expect(gp.pricing.deposit).toEqual({ required: { amount: '10000.00', currency: 'PKR' }, outstanding: { amount: '10000.00', currency: 'PKR' }, received: false, dueBy: x.advance.payBy, lapses: true });
  });

  it('does not say "no deposit" for a price without a deposit rule when the branch\'s payment policies ask for one', async () => {
    testClock.set(MORNING);
    const words = async () => ((await ok(inject('GET', `${page}/offers?arrival=2026-11-10&departure=2026-11-12&adults=2`))).offers as Array<{ roomType: { name: string }; price: { name: string }; deposit: string | null; policy: { deposit: string; ur: { deposit: string } } }>)
      .find((o) => o.roomType.name === 'STD' && o.price.name === 'WEB')!;
    expect((await words()).policy.deposit).toBe('No deposit is needed to book.');      // WEB has no deposit rule, and no policy is published
    // a policy for bookings from the website: half of the stay, at booking
    const gm = await addUser(T.tenantId, `bc-gm-${++n}@bc.test`); await assignRole(T.tenantId, gm, 'general_manager', 'PROPERTY', H.pid);
    const rp = (tail: string) => H.u(`revenue-protect/${tail}`);
    const d = await H.ok(H.call('POST', rp('policies'), { key: 'web-half', name: 'Half at booking', conditions: { sources: ['WEBSITE'] }, requirement: { method: 'PERCENT', percentBp: 5000, due: { at: 'BOOKING', withinHours: 12 } } }, as(T.tenantId, gm)));
    await H.ok(H.call('POST', rp(`policies/${d.id}/publish`), undefined, H.OM));
    testClock.set(MORNING + 31_000);                                                  // the page's answers are kept 30 seconds, as for a change of price
    try {
      const w = await words();
      expect(w.policy.deposit).toBe('Any advance this booking needs is shown on the next step, before you book.');
      expect(w.policy.ur.deposit).not.toContain('درکار نہیں');
      expect(w.deposit).toBeNull();
      // and the next step does ask for one: what the words now leave to it
      const h = await hold({ price: 'WEB' });
      const s = await ok(details(h, me()));
      expect(s.summary.pay.atHotel.advance).not.toBeNull();
      expect((await inject('DELETE', `${page}/holds/${h.token}`)).statusCode).toBeLessThan(300);
    } finally { await H.ok(H.call('POST', rp(`policies/${d.id}/retire`), undefined, H.OM)); }
    testClock.set(MORNING + 62_000);
    expect((await words()).policy.deposit).toBe('No deposit is needed to book.');
  });
});
