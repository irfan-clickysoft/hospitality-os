import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GuestNoticesService } from '../src/guest-portal/notices.js';
import { MailService } from '../src/mail/mail.service.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): special occasions on the profile with a reminder to the desk before
// arrival (14.10); the booking page asks the guest about their preferences and dates where the branch asks (22.05); and departure instructions from the
// evening before check-out, on the page and by email (14.08).
const K = p1Kit('dgst');
const { call, ok, code, at, hotel, u, setBd, staff, guest, book, checkIn, adminDb } = K;
let mails: Array<{ to: string; subject: string; text: string }> = [];
const env = { MAIL_FROM: process.env.MAIL_FROM };
beforeAll(async () => {
  await K.setup();
  process.env.MAIL_FROM = 'desk@hotel.test';
  K.k.app.get(MailService).transport = { send: async (m) => { mails.push({ to: m.to, subject: m.subject, text: m.text }); return { id: `d3-${randomUUID()}` }; } };   // unique: the test database is shared
});
afterAll(async () => { process.env.MAIL_FROM = env.MAIL_FROM; await K.teardown(); });
beforeEach(() => { testClock.reset(); mails = []; });
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const round = (force = true, pid?: string) => runWithTenant({ tenantId: K.k.T.tenantId }, () => K.k.app.get(GuestNoticesService).round(force, pid));
const tokenOf = async (w: W, id: string) => (await ok(call('GET', u(w, `reservations/${id}/guest-link`), O()))).token as string;
const page = (t: string) => ok(call('GET', `/v1/guest/booking/${t}`, {}));
const info = (w: W, body: Record<string, unknown>) => ok(call('PUT', u(w, 'guest-info'), O(), body));

describe('special occasions', () => {
  it('are kept on the profile; one in a stay reminds the desk three days before arrival, once, with an alert at check-in', async () => {
    const w = await hotel();
    const g = await guest({ fullName: 'Ayesha Khan' });
    const b = await book(w, { guestId: g, arrival: '2026-11-10', departure: '2026-11-13' });
    const base = `/v1/guests/${g}/occasions`;
    const bday = await ok(call('POST', base, O(), { kind: 'BIRTHDAY', month: 11, day: 11, note: 'Her birthday' }), 201);
    expect(bday).toMatchObject({ kind: 'BIRTHDAY', month: 11, day: 11, year: null, note: 'Her birthday', source: 'STAFF' });
    await ok(call('POST', base, O(), { kind: 'ANNIVERSARY', month: 11, day: 13, year: 2016 }), 201);
    await ok(call('POST', base, O(), { kind: 'OTHER', month: 11, day: 20, note: 'Graduation' }), 201);     // after the stay: never reminded
    await code(call('POST', base, O(), { kind: 'BIRTHDAY', month: 2, day: 30 }), 400, 'VALIDATION_FAILED');
    await code(call('POST', base, O(), { kind: 'BIRTHDAY', month: 2, day: 29, year: 2023 }), 400, 'VALIDATION_FAILED');
    await code(call('POST', base, O(), { kind: 'BIRTHDAY', month: 11, day: 11 }), 409, 'OCCASION_EXISTS');
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', base, hk, { kind: 'BIRTHDAY', month: 1, day: 1 }), 403, 'PERMISSION_DENIED');
    expect((await ok(call('GET', base, O()))).items.map((o: any) => [o.kind, o.month, o.day, o.addedBy !== null])).toEqual([['BIRTHDAY', 11, 11, true], ['ANNIVERSARY', 11, 13, true], ['OTHER', 11, 20, true]]);

    await setBd(w, '2026-11-06');
    expect((await round(true, w.pid)).reminders).toBe(0);                                 // four days out: not yet
    await setBd(w, '2026-11-07');
    expect((await round(true, w.pid)).reminders).toBe(2);
    expect((await round(true, w.pid)).reminders).toBe(0);                                 // once a booking
    const traces = await adminDb.selectFrom('trace').select(['department', 'due_date', 'message', 'created_by']).where('reservation_id', '=', b.id).orderBy('message').execute();
    expect(traces.map((t) => [t.department, String(t.due_date) === '2026-11-07', t.message, t.created_by])).toEqual([
      ['FRONT_DESK', true, 'Anniversary on 13 November, during this stay', null], ['FRONT_DESK', true, 'Birthday on 11 November, during this stay: Her birthday', null]]);
    const alerts = await adminDb.selectFrom('reservation_alert').select(['moment', 'message']).where('reservation_id', '=', b.id).orderBy('message').execute();
    expect(alerts).toEqual([{ moment: 'CHECK_IN', message: 'Anniversary on 13 November, during this stay' }, { moment: 'CHECK_IN', message: 'Birthday on 11 November, during this stay: Her birthday' }]);
    // a date added later, while the guest is in the house, still reaches the desk, without an alert at a check-in already done
    await setBd(w, '2026-11-10');
    for (const a of await adminDb.selectFrom('reservation_alert').select('id').where('reservation_id', '=', b.id).where('moment', '=', 'CHECK_IN').execute())
      await ok(call('POST', u(w, `reservations/${b.id}/alerts/${a.id}/done`), O()));          // the desk reads them and marks them done; check-in waits until then
    await checkIn(w, b, w.room['101']!);
    await ok(call('POST', base, O(), { kind: 'OTHER', month: 11, day: 12, note: 'Promotion party' }), 201);
    expect((await round(true, w.pid)).reminders).toBe(1);
    expect(await adminDb.selectFrom('reservation_alert').select('id').where('reservation_id', '=', b.id).execute()).toHaveLength(2);
    // taken off the profile: gone, with what it reminded of
    expect((await call('DELETE', `${base}/${bday.id}`, O())).statusCode).toBe(204);
    expect((await ok(call('GET', base, O()))).items).toHaveLength(3);
    expect(await adminDb.selectFrom('occasion_reminder').select('occasion_id').where('reservation_id', '=', b.id).execute()).toHaveLength(2);
    const audit = await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', g).where('action', 'like', 'guest.occasion%').execute();
    expect(audit.map((a) => a.action).sort()).toEqual(['guest.occasion_add', 'guest.occasion_add', 'guest.occasion_add', 'guest.occasion_add', 'guest.occasion_remove']);
  });

  it('follow a merged profile; a date both had stays once; a merged profile takes no new dates', async () => {
    const w = await hotel();
    const keep = await guest({ fullName: 'Kamran Shah' }); const gone = await guest({ fullName: 'Kamran Shah' });
    await ok(call('POST', `/v1/guests/${keep}/occasions`, O(), { kind: 'BIRTHDAY', month: 7, day: 9 }), 201);
    await ok(call('POST', `/v1/guests/${gone}/occasions`, O(), { kind: 'BIRTHDAY', month: 7, day: 9, note: 'Typed twice' }), 201);
    await ok(call('POST', `/v1/guests/${gone}/occasions`, O(), { kind: 'ANNIVERSARY', month: 1, day: 20 }), 201);
    const req = await ok(call('POST', '/v1/guest-merges', O(), { keepId: keep, mergeId: gone, reason: 'Same person' }), 201);
    const done = await ok(call('POST', `/v1/guest-merges/${req.id}/approve`, await staff(w, 'general_manager', 'TENANT'), { note: 'Checked' }));
    expect(done.moved.occasions).toBe(1);
    expect((await ok(call('GET', `/v1/guests/${keep}/occasions`, O()))).items.map((o: any) => [o.kind, o.month, o.day, o.note])).toEqual([['ANNIVERSARY', 1, 20, null], ['BIRTHDAY', 7, 9, null]]);
    expect((await ok(call('GET', `/v1/guests/${gone}/occasions`, O()))).items).toEqual([]);
    await code(call('POST', `/v1/guests/${gone}/occasions`, O(), { kind: 'OTHER', month: 3, day: 3 }), 409, 'GUEST_MERGED');
  });
});

describe('the booking page asks about the guest', () => {
  it('only where the branch asks; the answers go onto the profile, the desk’s own dates stay hidden, and the guest can change them', async () => {
    const w = await hotel();
    const g = await guest({ fullName: 'Bilal Ahmed' });
    const b = await book(w, { guestId: g });
    const t = await tokenOf(w, b.id);
    expect((await page(t)).about).toBeNull();
    await code(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [], occasions: [] }), 409, 'NOT_OFFERED');
    await info(w, { askPreferences: true });
    await ok(call('POST', `/v1/guests/${g}/occasions`, O(), { kind: 'BIRTHDAY', month: 3, day: 4, note: 'Surprise from his wife' }), 201);
    const about = (await page(t)).about;
    expect(about.chosen).toEqual([]); expect(about.occasions).toEqual([]);                  // the desk's date is not shown
    const id = (c: string) => about.options.find((o: any) => o.name === c)!.id as string;
    expect(about.options.length).toBeGreaterThan(10);
    const saved = await ok(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [id('Soft pillow'), id('Vegetarian')], occasions: [{ kind: 'ANNIVERSARY', month: 12, day: 25, note: 'Our 10th' }] }));
    expect(saved.chosen.sort()).toEqual([id('Soft pillow'), id('Vegetarian')].sort());
    expect(saved.occasions).toMatchObject([{ kind: 'ANNIVERSARY', month: 12, day: 25, note: 'Our 10th' }]);
    const prof = await ok(call('GET', `/v1/guests/${g}/profile`, O()));
    expect(prof.preferences.map((p: any) => [p.name, p.source]).sort()).toEqual([['Soft pillow', 'GUEST'], ['Vegetarian', 'GUEST']]);
    expect((await ok(call('GET', `/v1/guests/${g}/occasions`, O()))).items.map((o: any) => [o.kind, o.source])).toEqual([['BIRTHDAY', 'STAFF'], ['ANNIVERSARY', 'GUEST']]);
    // they change their mind: a preference off, a firm pillow on, the note changed; the desk's date is untouched
    const again = await ok(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [id('Firm pillow'), id('Vegetarian')], occasions: [{ kind: 'ANNIVERSARY', month: 12, day: 25, note: 'Our tenth' }] }));
    expect(again.chosen.sort()).toEqual([id('Firm pillow'), id('Vegetarian')].sort());
    expect((await ok(call('GET', `/v1/guests/${g}/occasions`, O()))).items.map((o: any) => o.note)).toEqual(['Surprise from his wife', 'Our tenth']);
    await code(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [randomUUID()], occasions: [] }), 422, 'PREFERENCE_UNKNOWN');
    await code(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [], occasions: [{ kind: 'BIRTHDAY', month: 5, day: 1 }, { kind: 'BIRTHDAY', month: 5, day: 1 }] }), 422, 'OCCASION_TWICE');
    await code(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [], occasions: [{ kind: 'BIRTHDAY', month: 4, day: 31 }] }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [], occasions: Array.from({ length: 6 }, (_, i) => ({ kind: 'OTHER', month: 6, day: i + 1 })) }), 400, 'VALIDATION_FAILED');
    // taking everything off removes the guest's own, and only theirs
    await ok(call('PUT', `/v1/guest/booking/${t}/about`, {}, { preferences: [], occasions: [] }));
    expect((await ok(call('GET', `/v1/guests/${g}/profile`, O()))).preferences).toEqual([]);
    expect((await ok(call('GET', `/v1/guests/${g}/occasions`, O()))).items.map((o: any) => o.source)).toEqual(['STAFF']);
    expect(await adminDb.selectFrom('audit_log').select('action').where('resource_id', '=', g).where('action', '=', 'guest.about_from_page').execute()).toHaveLength(3);
    // a cancelled booking asks nothing more
    await ok(call('POST', u(w, `reservations/${b.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    expect((await page(t)).about).toBeNull();
  });
});

describe('departure instructions', () => {
  it('show on the page from the day before check-out, and go by email after 5 pm to guests who leave tomorrow, once; not to those who said no', async () => {
    const w = await hotel();
    await info(w, { departure: 'Please leave the key at the desk. A taxi to the airport takes 30 minutes.' });
    const withMail = await book(w, { guestId: await guest({ fullName: 'Sana Iqbal', email: 'sana@d3.test' }), arrival: '2026-11-05', departure: '2026-11-07' });
    const noMail = await book(w, { guestId: await guest({ fullName: 'Hamid Ali' }), arrival: '2026-11-05', departure: '2026-11-07' });
    const saidNo = await guest({ fullName: 'Rabia Noor', email: 'rabia@d3.test' });
    await ok(call('PUT', `/v1/guests/${saidNo}/consent`, O(), { channel: 'EMAIL', purpose: 'SERVICE', granted: false, source: 'ASKED_AT_DESK' }));
    const declined = await book(w, { guestId: saidNo, arrival: '2026-11-05', departure: '2026-11-07' });
    const later = await book(w, { guestId: await guest({ fullName: 'Late Leaver', email: 'late@d3.test' }), arrival: '2026-11-05', departure: '2026-11-08' });
    await setBd(w, '2026-11-05');
    for (const [b, room] of [[withMail, '101'], [noMail, '102'], [declined, '103'], [later, '104']] as const) await checkIn(w, b, w.room[room]!);
    const t = await tokenOf(w, withMail.id);
    expect((await page(t)).departure).toBeNull();                                          // two nights to go
    await setBd(w, '2026-11-06');
    expect((await page(t)).departure).toEqual({ date: '2026-11-07', time: expect.stringMatching(/^\d\d:\d\d$/), text: 'Please leave the key at the desk. A taxi to the airport takes 30 minutes.' });
    // the email waits until the branch switches it on, and until the evening
    at('2026-11-06', '18:00');
    expect((await round(false, w.pid)).departures).toBe(0);
    await info(w, { departure: 'Please leave the key at the desk. A taxi to the airport takes 30 minutes.', departureEmail: true });
    at('2026-11-06', '16:30');
    expect((await round(false, w.pid)).departures).toBe(0);
    at('2026-11-06', '17:30');
    expect(await round(false, w.pid)).toMatchObject({ departures: 3, sent: 1, noAddress: 1, declined: 1, failed: 0 });
    expect(mails.map((m) => m.to)).toEqual(['sana@d3.test']);
    expect(mails[0]!.subject).toMatch(/^Before you check out — /);
    expect(mails[0]!.text).toContain('Dear Sana Iqbal,'); expect(mails[0]!.text).toContain('Please leave the key at the desk.'); expect(mails[0]!.text).toContain('/#/b/');
    at('2026-11-06', '19:00');
    expect((await round(false, w.pid)).departures).toBe(0);                                // once a booking
    const notes = await adminDb.selectFrom('departure_notice').select(['reservation_id', 'status', 'sent_to']).where('property_id', '=', w.pid).execute();
    expect(Object.fromEntries(notes.map((n) => [n.reservation_id, [n.status, n.sent_to]]))).toEqual({ [withMail.id]: ['SENT', 'sana@d3.test'], [noMail.id]: ['NO_ADDRESS', null], [declined.id]: ['DECLINED', null] });
    // the next evening, the guest who stays a night longer
    await setBd(w, '2026-11-07');
    at('2026-11-07', '20:00');
    expect(await round(false, w.pid)).toMatchObject({ departures: 1, sent: 1 });
    expect(mails.map((m) => m.to)).toEqual(['sana@d3.test', 'late@d3.test']);
    // the desk can send the same message by WhatsApp, in the hotel's own words
    const wa = await ok(call('POST', u(w, 'messages/compose'), O(), { event: 'DEPARTURE', channel: 'WHATSAPP', reservationId: later.id }));
    expect(wa.text).toContain('Please leave the key at the desk.'); expect(wa.text).toContain('Your check-out is');
    expect((await ok(call('GET', '/v1/message-templates', K.k.OM))).items.filter((x: any) => x.event === 'DEPARTURE').map((x: any) => x.channel).sort()).toEqual(['EMAIL', 'WHATSAPP']);
    // running the round by hand is for whoever manages the branch
    const desk = await staff(w, 'front_desk_agent');
    await code(call('POST', u(w, 'guest-notices/run'), desk, {}), 403, 'PERMISSION_DENIED');
    expect(await ok(call('POST', u(w, 'guest-notices/run'), O(), {}))).toMatchObject({ departures: 0 });
  });
});
