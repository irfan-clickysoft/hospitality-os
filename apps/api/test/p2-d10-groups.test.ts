import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MailService } from '../src/mail/mail.service.js';
import { washShare } from '../src/reservations/groups.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D10 slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md#d10): group blocks follow the business's own statuses, saying which
// of them hold rooms (19.22); a wash schedule gives back a share of the rooms nobody has taken on dates before the cutoff (19.20); and the group
// confirmation, rooming-list request and invoice letter come from templates each branch can edit (19.24).

const K = p1Kit('d10grp');
const { call, ok, code, key, at, hotel, staff, u, setBd, guest, adminDb } = K;
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
let w: W, wa: W;
let desk: Record<string, string>, mgr: Record<string, string>, gm: Record<string, string>;
const st: Record<string, string> = {};
const quote = async (x: W, arrival: string, departure: string) => (await call('POST', u(x, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' })).json().options[0].quoteToken as string;
const blocked = async (x: W, d: string) => (await ok(call('GET', u(x, `availability?from=${d}&to=${d.slice(0, 8)}${String(Number(d.slice(8)) + 1).padStart(2, '0')}`), O()))).roomTypes[0].nights[0] as { blocked: number; available: number };
const issues = async (x: W) => (await ok(call('GET', u(x, 'inventory-check'), O()))).issues as unknown[];
const group = (x: W, id: string) => ok(call('GET', u(x, `groups/${id}`), O()));
const mk = async (x: W, name: string, rooms: number, extra: Record<string, unknown> = {}, cutoff = '2026-11-15', a = '2026-11-20', d = '2026-11-22') =>
  (await ok(call('POST', u(x, 'groups'), O(), { name, contactName: 'Hamid Raza', contactPhone: '03001234567', contactEmail: 'hamid@engro.test', cutoffDate: cutoff, blocks: [{ roomTypeId: x.rt, arrival: a, departure: d, rooms }], ...extra }), 201)).id as string;
const bookFor = async (x: W, g: string, a = '2026-11-20', d = '2026-11-22') => ok(call('POST', u(x, `groups/${g}/reservations`), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(x, a, d) }] }, key()), 201);
const setStatus = (x: W, g: string, statusId: string, reason?: string, h = O()) => call('PUT', u(x, `groups/${g}/status`), h, { statusId, ...(reason ? { reason } : {}) });

beforeAll(async () => {
  await K.setup();
  w = await hotel(); wa = await hotel();
  at('2026-11-01', '10:00');
  desk = await staff(w, 'front_desk_agent'); mgr = await staff(w, 'property_admin'); gm = await staff(w, 'general_manager');
});
afterAll(() => K.teardown());

describe('group statuses set by the business (19.22)', () => {
  it('start as inquiry, tentative, definite and lost; the business can add its own', async () => {
    const l = await ok(call('GET', '/v1/group-statuses', desk));
    expect(l.items.map((s: any) => [s.code, s.holdsRooms, s.lost, s.isDefault])).toEqual([['INQUIRY', false, false, false], ['TENTATIVE', true, false, false], ['DEFINITE', true, false, true], ['LOST', false, true, false]]);
    for (const s of l.items) st[s.code] = s.id;
    await code(call('POST', '/v1/group-statuses', desk, { name: 'Provisional', holdsRooms: false }), 403, 'PERMISSION_DENIED');
    await code(call('POST', '/v1/group-statuses', O(), { name: 'Gone', holdsRooms: true, lost: true }), 400, 'VALIDATION_FAILED');
    const p = await ok(call('POST', '/v1/group-statuses', O(), { name: 'Provisional', nameUr: 'ابتدائی', holdsRooms: false, sortOrder: 15 }), 201);
    expect(p).toMatchObject({ code: 'PROVISIONAL', name: 'Provisional', holdsRooms: false, lost: false, isDefault: false, active: true });
    st.PROVISIONAL = p.id;
    await code(call('POST', '/v1/group-statuses', O(), { name: 'provisional', holdsRooms: true }), 409, 'STATUS_EXISTS');
    expect((await ok(call('GET', '/v1/group-statuses', O()))).items.map((s: any) => s.code)).toEqual(['INQUIRY', 'PROVISIONAL', 'TENTATIVE', 'DEFINITE', 'LOST']);
  });

  it('a new group starts in the default status and holds its rooms, as before', async () => {
    const g = await mk(w, 'Engro offsite', 2);
    const v = await group(w, g);
    expect(v).toMatchObject({ blockStatus: { code: 'DEFINITE', name: 'Definite', holdsRooms: true }, holdsRooms: true });
    expect((await blocked(w, '2026-11-20')).blocked).toBe(2);
    expect((await ok(call('GET', u(w, 'groups'), O()))).items[0]).toMatchObject({ blockStatus: { code: 'DEFINITE' }, holdsRooms: true });
    await code(call('POST', u(w, 'groups'), O(), { name: 'Lost one', contactName: 'Somebody', cutoffDate: '2026-11-15', statusId: st.LOST, blocks: [{ roomTypeId: w.rt, arrival: '2026-11-20', departure: '2026-11-21', rooms: 1 }] }), 422, 'STATUS_LOST');
    st.gEngro = g;
  });

  it('an inquiry only notes the rooms asked for: nothing is out of sale and nothing can be booked for it', async () => {
    const g = await mk(w, 'Wedding inquiry', 3, { statusId: st.INQUIRY });
    expect(await group(w, g)).toMatchObject({ blockStatus: { code: 'INQUIRY' }, holdsRooms: false, summary: { roomNightsHeld: 6 } });
    expect((await blocked(w, '2026-11-20')).blocked).toBe(2);                                              // only the definite group's two
    expect(await issues(w)).toEqual([]);
    await code(call('POST', u(w, `groups/${g}/reservations`), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-11-20', '2026-11-22') }] }, key()), 409, 'GROUP_NOT_HOLDING');
    // the plan can still change, without touching what is on sale
    const block = (await group(w, g)).blocks[0].id;
    await ok(call('PUT', u(w, `groups/${g}/blocks/${block}`), O(), { nights: [{ date: '2026-11-20', rooms: 4 }, { date: '2026-11-21', rooms: 4 }] }));
    expect((await blocked(w, '2026-11-20')).blocked).toBe(2);
    expect(await issues(w)).toEqual([]);
    st.gWedding = g;
  });

  it('moving to a status that holds rooms takes them out of sale, if they are free; moving back gives them back', async () => {
    // 6 rooms, 2 held for Engro: the wedding's 4 fit
    await code(setStatus(w, st.gWedding, st.INQUIRY), 409, 'NO_CHANGE');
    await code(setStatus(w, st.gWedding, st.TENTATIVE, undefined, (await staff(w, 'housekeeper'))), 403, 'PERMISSION_DENIED');
    const t = await ok(setStatus(w, st.gWedding, st.TENTATIVE));
    expect(t).toMatchObject({ blockStatus: { code: 'TENTATIVE' }, holdsRooms: true });
    expect((await blocked(w, '2026-11-20')).blocked).toBe(6);
    expect(await issues(w)).toEqual([]);
    // a third group asking for rooms that are no longer free stays an inquiry, and says which nights are short
    const g3 = await mk(w, 'Tour asking too much', 2, { statusId: st.INQUIRY });
    const r = await setStatus(w, g3, st.DEFINITE);
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe('GROUP_NOT_ENOUGH_ROOMS'); expect(r.json().nights.map((n: any) => n.date)).toEqual(['2026-11-20', '2026-11-21']);
    expect((await group(w, g3)).blockStatus.code).toBe('INQUIRY');
    // back to an inquiry: the wedding's rooms go back on sale, and the tour's then fit
    await ok(setStatus(w, st.gWedding, st.PROVISIONAL));
    expect((await blocked(w, '2026-11-20')).blocked).toBe(2);
    await ok(setStatus(w, g3, st.DEFINITE));
    expect((await blocked(w, '2026-11-20')).blocked).toBe(4);
    expect(await issues(w)).toEqual([]);
    const audit = await adminDb.selectFrom('audit_log').select(['before', 'after']).where('resource_id', '=', st.gWedding).where('action', '=', 'group.status').orderBy('occurred_at').execute();
    expect(audit.map((a) => [(a.before as any).status, (a.after as any).status])).toEqual([['INQUIRY', 'TENTATIVE'], ['TENTATIVE', 'PROVISIONAL']]);
    expect((audit[0]!.after as any).roomNightsHeld).toBe(8);
    st.gTour = g3;
  });

  it('whether a status holds rooms cannot change while open groups are in it; the default stays switched on', async () => {
    await code(call('PATCH', `/v1/group-statuses/${st.DEFINITE}`, O(), { holdsRooms: false }), 409, 'STATUS_IN_USE');
    await code(call('PATCH', `/v1/group-statuses/${st.DEFINITE}`, O(), { active: false }), 409, 'STATUS_DEFAULT');
    await code(call('PATCH', `/v1/group-statuses/${st.LOST}`, O(), { holdsRooms: true }), 422, 'STATUS_LOST_HOLDS');
    expect(await ok(call('PATCH', `/v1/group-statuses/${st.TENTATIVE}`, O(), { isDefault: true, name: 'Tentative hold' }))).toMatchObject({ isDefault: true, name: 'Tentative hold' });
    const l = (await ok(call('GET', '/v1/group-statuses', O()))).items;
    expect(l.filter((s: any) => s.isDefault).map((s: any) => s.code)).toEqual(['TENTATIVE']);
    expect(l.find((s: any) => s.code === 'DEFINITE').openGroups).toBe(2);
    const g = await mk(w, 'Starts tentative', 0 || 1, {}, '2026-11-15', '2026-11-25', '2026-11-26');
    expect((await group(w, g)).blockStatus.code).toBe('TENTATIVE');
    await ok(call('PATCH', `/v1/group-statuses/${st.DEFINITE}`, O(), { isDefault: true }));
    await ok(call('POST', u(w, `groups/${g}/cancel`), O()));
    await ok(call('PATCH', `/v1/group-statuses/${st.TENTATIVE}`, O(), { holdsRooms: false }));               // nobody open in it now
    await ok(call('PATCH', `/v1/group-statuses/${st.TENTATIVE}`, O(), { holdsRooms: true, name: 'Tentative' }));
  });

  it('a group is lost with a reason, gives its rooms back, and takes no bookings; a group with bookings is cancelled instead', async () => {
    await bookFor(w, st.gEngro);
    await code(setStatus(w, st.gEngro, st.LOST, 'Went to another hotel'), 409, 'GROUP_HAS_BOOKINGS');
    await code(setStatus(w, st.gTour, st.LOST), 422, 'REASON_REQUIRED');
    const l = await ok(setStatus(w, st.gTour, st.LOST, 'Chose a hotel nearer the venue'));
    expect(l).toMatchObject({ blockStatus: { code: 'LOST', lost: true }, holdsRooms: false, lostReason: 'Chose a hotel nearer the venue' });
    expect((await blocked(w, '2026-11-20')).blocked).toBe(1);                                              // Engro's one room still waiting
    await code(call('POST', u(w, `groups/${st.gTour}/reservations`), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: await quote(w, '2026-11-20', '2026-11-22') }] }, key()), 409, 'GROUP_NOT_HOLDING');
    await code(call('POST', u(w, `groups/${st.gTour}/letters`), O(), { kind: 'CONFIRMATION' }), 409, 'GROUP_CLOSED');
    // won back: definite again, its rooms out of sale again
    expect(await ok(setStatus(w, st.gTour, st.DEFINITE))).toMatchObject({ holdsRooms: true, lostReason: null });
    expect((await blocked(w, '2026-11-20')).blocked).toBe(3);
    expect(await issues(w)).toEqual([]);
  });

  it('the pickup report shows each group\'s status, and counts nothing held for a group that holds no rooms', async () => {
    const r = await ok(call('GET', u(w, 'insights/group-pickup?from=2026-11-19&to=2026-11-23'), O()));
    const row = (n: string) => r.rows.find((x: any) => x.name === n);
    expect(row('Wedding inquiry')).toMatchObject({ stage: 'Provisional', held: 0, waiting: 0, state: 'Not holding rooms' });
    expect(row('Engro offsite')).toMatchObject({ stage: 'Definite', held: 4, picked: 2, waiting: 2 });
    expect(r.columns.map((c: any) => c.key)).toContain('stage');
    const f = await ok(call('GET', u(w, 'insights/forecast?from=2026-11-20&to=2026-11-20'), O()));
    expect(f.rows[0].held).toBe(3);                                                                         // Engro's 1 and the tour's 2; not the wedding's 4
  });
});

describe('wash schedules (19.20)', () => {
  it('rounds a share of the rooms left to the nearest room', () => {
    expect([washShare(3, 50), washShare(1, 50), washShare(1, 49), washShare(10, 25), washShare(4, 100), washShare(0, 50)]).toEqual([2, 1, 0, 3, 4, 0]);
  });

  it('gives back a share of the rooms nobody has taken on each date before the cutoff, at the night audit', async () => {
    await setBd(wa, '2026-11-01');
    const g = await mk(wa, 'Conference', 4);
    await bookFor(wa, g);
    expect((await blocked(wa, '2026-11-20')).blocked).toBe(3);
    await code(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-10-30', pct: 50 }] }), 422, 'WASH_DATE');
    await code(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-15', pct: 50 }] }), 422, 'WASH_DATE');           // the cutoff itself gives everything back anyway
    await code(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-03', pct: 50 }, { on: '2026-11-03', pct: 20 }] }), 400, 'VALIDATION_FAILED');
    await code(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-03', pct: 0 }] }), 400, 'VALIDATION_FAILED');
    const s = await ok(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-01', pct: 50 }, { on: '2026-11-05', pct: 100 }] }));
    expect(s.wash.map((x: any) => [x.on, x.pct, x.doneAt])).toEqual([['2026-11-01', 50, null], ['2026-11-05', 100, null]]);

    at('2026-11-01', '23:40');
    const run = await ok(call('POST', u(wa, 'night-audit/runs'), O(), {}));
    expect(run.status).toBe('COMPLETED');
    expect(JSON.stringify(run)).toContain('"groupWashes":1');
    const v = await group(wa, g);
    expect(v.wash[0]).toMatchObject({ on: '2026-11-01', released: 4 }); expect(v.wash[0].doneAt).toBeTruthy();         // 3 left a night, half rounds to 2, two nights
    expect(v.blocks[0].plan.map((n: any) => [n.rooms, n.booked])).toEqual([[2, 1], [2, 1]]);
    expect(v.blocks[0].rooms).toBe(2);
    expect((await blocked(wa, '2026-11-20')).blocked).toBe(1);
    expect(await issues(wa)).toEqual([]);

    // a date already washed cannot be planned again; the rest can be replaced
    await code(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-01', pct: 20 }] }), 422, 'WASH_DATE');
    const s2 = await ok(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-02', pct: 100 }] }));
    expect(s2.wash.map((x: any) => [x.on, x.pct, !!x.doneAt])).toEqual([['2026-11-01', 50, true], ['2026-11-02', 100, false]]);
    at('2026-11-02', '23:40');
    expect((await ok(call('POST', u(wa, 'night-audit/runs'), O(), {}))).status).toBe('COMPLETED');
    const v2 = await group(wa, g);
    expect(v2.wash[1]).toMatchObject({ released: 2 }); expect(v2.summary).toMatchObject({ roomNightsPickedUp: 2, roomNightsWaiting: 0 });
    expect((await blocked(wa, '2026-11-20')).blocked).toBe(0);
    expect(await issues(wa)).toEqual([]);
    const a = await adminDb.selectFrom('audit_log').select(['after']).where('resource_id', '=', g).where('action', '=', 'group.wash').orderBy('occurred_at').orderBy('id').execute();
    expect(a.map((x) => (x.after as any).roomNights)).toEqual([4, 2]);
  });

  it('a group holding no rooms on the date has nothing to give back', async () => {
    const g = await mk(wa, 'Inquiry with a schedule', 2, { statusId: st.INQUIRY }, '2026-11-15', '2026-11-24', '2026-11-25');
    await ok(call('PUT', u(wa, `groups/${g}/wash`), O(), { steps: [{ on: '2026-11-03', pct: 50 }] }));
    at('2026-11-03', '23:40');
    expect((await ok(call('POST', u(wa, 'night-audit/runs'), O(), {}))).status).toBe('COMPLETED');
    const v = await group(wa, g);
    expect(v.wash[0].released).toBe(0); expect(v.blocks[0].plan[0].rooms).toBe(2);
    expect(await issues(wa)).toEqual([]);
  });
});

describe('group letters from templates the branch can edit (19.24)', () => {
  it('start from the standard wording; a branch manager can change it, with the placeholders each letter offers', async () => {
    const t = await ok(call('GET', u(w, 'group-letter-templates'), desk));
    expect(t.items.map((x: any) => [x.kind, x.custom])).toEqual([['CONFIRMATION', false], ['ROOMING_LIST', false], ['INVOICE', false]]);
    expect(t.items[0].variables).toEqual(expect.arrayContaining(['group_name', 'cutoff_date', 'details', 'wash_schedule']));
    expect(t.items[0].body).toContain('{{details}}');
    await code(call('PUT', u(w, 'group-letter-templates/CONFIRMATION'), desk, { subject: 'Hi', body: 'Dear {{recipient_name}}, hello' }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', u(w, 'group-letter-templates/CONFIRMATION'), mgr, { subject: 'Hi', body: 'Dear {{recipient_name}}, hello' }), 403, 'PERMISSION_DENIED');   // like market segments: the general manager's
    await code(call('PUT', u(w, 'group-letter-templates/CONFIRMATION'), gm, { subject: 'Hi', body: 'Dear {{guest_name}}, welcome to us' }), 422, 'UNKNOWN_PLACEHOLDER');
    await code(call('PUT', u(w, 'group-letter-templates/INVOICE'), gm, { subject: 'Hi', body: 'Rooms: {{rooms_to_name}} to go' }), 422, 'UNKNOWN_PLACEHOLDER');
    await code(call('PUT', u(w, 'group-letter-templates/MENU'), gm, { subject: 'Hi', body: 'Dear {{recipient_name}}, hello' }), 404, 'NOT_FOUND');
    await code(call('PUT', u(w, 'group-letter-templates/CONFIRMATION'), gm, { subject: 'Two\nlines', body: 'Dear {{recipient_name}}, hello' }), 400, 'VALIDATION_FAILED');
    const s = await ok(call('PUT', u(w, 'group-letter-templates/CONFIRMATION'), gm, { subject: 'Your rooms at {{property_name}}: {{group_code}}', body: 'Assalam o Alaikum {{recipient_name}},\n\nYour rooms for {{group_name}} are confirmed ({{status}}).\n\n{{details}}\n\nNames by {{cutoff_date}}, please.\nWash: {{wash_schedule}}\n\n{{manager_name}}' }));
    expect(s).toMatchObject({ kind: 'CONFIRMATION', custom: true });
  });

  it('a confirmation is filled in from the group, printed in the branch\'s look, and kept as it was made', async () => {
    const g = st.gEngro; const block = (await group(w, g)).blocks[0].id;
    await ok(call('PUT', u(w, `groups/${g}/blocks/${block}/rate`), O(), { amount: '9000' }));
    await code(call('POST', u(w, `groups/${g}/letters`), O(), { kind: 'MENU' }), 400, 'VALIDATION_FAILED');
    const l = await ok(call('POST', u(w, `groups/${g}/letters`), desk, { kind: 'CONFIRMATION' }), 201);
    expect(l).toMatchObject({ number: 'GL-0001', kind: 'CONFIRMATION', subject: expect.stringMatching(/^Your rooms at d10grp 1: GRP-0001$/) });
    expect(l.text).toContain('Assalam o Alaikum Hamid Raza,'); expect(l.text).toContain('Your rooms for Engro offsite are confirmed (Definite).');
    expect(l.text).toContain('STD Standard: 20 Nov 2026 to 22 Nov 2026, 2 room(s), 4 room-night(s), PKR 9,000.00 a night');
    expect(l.text).toContain('Names by 15 November 2026, please.'); expect(l.text).not.toContain('Wash:');                    // no wash dates: the line is left out
    const v = await group(w, g);
    expect(v.letters[0]).toMatchObject({ number: 'GL-0001', kind: 'CONFIRMATION', views: 0 });
    const page = await call('GET', u(w, `groups/${g}/letters/${l.id}/page`), desk);
    expect(page.statusCode).toBe(200); expect(page.headers['content-type']).toContain('text/html');
    const html = page.body as string;
    expect(html).toContain('Group confirmation'); expect(html).toContain('GL-0001'); expect(html).toContain('<td>STD Standard</td>'); expect(html).toContain('PKR 9,000.00');
    expect(html.indexOf('are confirmed')).toBeLessThan(html.indexOf('<table>')); expect(html.indexOf('Names by')).toBeGreaterThan(html.indexOf('<table>'));   // the rooms go where {{details}} is
    // changing the group later does not change the letter already made
    await ok(call('PUT', u(w, `groups/${g}/blocks/${block}/rate`), O(), { amount: '9500' }));
    expect((await call('GET', u(w, `groups/${g}/letters/${l.id}/page`), desk)).body).toContain('PKR 9,000.00');
    st.l1 = l.id;
  });

  it('the rooming-list request says what is still to be named, in the standard wording', async () => {
    await ok(call('PUT', u(w, `groups/${st.gEngro}/wash`), O(), { steps: [{ on: '2026-11-10', pct: 50 }] }));
    const l = await ok(call('POST', u(w, `groups/${st.gEngro}/letters`), O(), { kind: 'ROOMING_LIST' }), 201);
    expect(l.number).toBe('GL-0002'); expect(l.subject).toBe('Rooming list for Engro offsite (GRP-0001): please reply by 15 November 2026');
    expect(l.text).toContain('So far we have the names for 1 booking(s); 2 room-night(s) are still to be named.');
    expect(l.text).toContain('STD Standard: 20 Nov 2026 to 22 Nov 2026, 4 room-night(s), 2 still to name');
    expect(l.text).toContain('on these dates: 10 November 2026 (50%).');
  });

  it('the invoice letter needs the group bill and the right to see bills, and says it is not a tax invoice', async () => {
    const hk = await staff(w, 'housekeeper');
    await code(call('POST', u(w, `groups/${st.gEngro}/letters`), hk, { kind: 'INVOICE' }), 403, 'PERMISSION_DENIED');
    await code(call('POST', u(w, `groups/${st.gEngro}/letters`), O(), { kind: 'INVOICE' }), 409, 'NO_GROUP_BILL');
    await ok(call('POST', u(w, `groups/${st.gEngro}/bill`), O()), 201);
    const l = await ok(call('POST', u(w, `groups/${st.gEngro}/letters`), O(), { kind: 'INVOICE' }), 201);
    expect(l.text).toContain('The balance due is PKR 0.00.'); expect(l.text).toContain('Balance due: PKR 0.00');
    const html = (await call('GET', u(w, `groups/${st.gEngro}/letters/${l.id}/page`), O())).body as string;
    expect(html).toContain('This letter is not a tax invoice'); expect(html).toContain('No tax invoices have been made out yet.');
  });

  it('goes to the group by a private link, with its text, by WhatsApp or e-mail', async () => {
    const m = await ok(call('POST', u(w, `groups/${st.gEngro}/letters/${st.l1}/message`), desk));
    expect(m).toMatchObject({ phone: '03001234567', email: 'hamid@engro.test', recipient: 'Hamid Raza', subject: null });
    expect(m.text).toContain('Assalam o Alaikum Hamid Raza,'); expect(m.text).toMatch(/View or print the letter: .*\/v1\/guest\/group-letters\/[0-9a-f]{32}-[0-9a-f]{32}$/);
    const token = (m.url as string).split('/').pop()!;
    expect((await ok(call('POST', u(w, `groups/${st.gEngro}/letters/${st.l1}/message?channel=EMAIL`), desk))).url).toBe(m.url);   // the same link again
    const open = await K.k.app.inject({ method: 'GET', url: `/v1/guest/group-letters/${token}` });
    expect(open.statusCode).toBe(200); expect(open.body).toContain('Engro offsite'); expect(open.headers['x-robots-tag']).toBe('noindex');
    expect((await K.k.app.inject({ method: 'GET', url: `/v1/guest/group-letters/${token.slice(0, 40)}${'0'.repeat(25)}` })).statusCode).toBe(404);
    expect((await group(w, st.gEngro)).letters.find((x: any) => x.id === st.l1).views).toBe(1);

    const mail = K.k.app.get(MailService); const sent: Array<Record<string, any>> = []; const keep = mail.transport;
    process.env.MAIL_FROM = 'groups@hotel.test';
    mail.transport = { send: async (x) => { sent.push(x); return { id: `d10-letter-${randomUUID()}` }; } };   // the provider's id is unique across every test's emails
    try {
      const e = await ok(call('POST', u(w, `groups/${st.gEngro}/letters/${st.l1}/message?channel=EMAIL`), desk));
      await ok(call('POST', u(w, `email/group-letter/${st.l1}`), desk, { to: e.email, subject: e.subject, text: e.text }));
      expect(sent[0]).toMatchObject({ to: 'hamid@engro.test', subject: 'Your rooms at d10grp 1: GRP-0001' });
      expect((await ok(call('GET', u(w, 'email/recent'), O()))).items[0]).toMatchObject({ purpose: 'GROUP', status: 'SENT' });
      await code(call('POST', u(w, 'email/group-letter/00000000-0000-4000-8000-000000000000'), desk, { to: 'a@b.test', subject: 'Hi', text: 'Hello there group' }), 404, 'NOT_FOUND');
    } finally { mail.transport = keep; delete process.env.MAIL_FROM; }
  });

  it('a branch can go back to the standard wording', async () => {
    const r = await call('DELETE', u(w, 'group-letter-templates/CONFIRMATION'), gm); expect(r.statusCode).toBe(204);
    expect((await ok(call('GET', u(w, 'group-letter-templates'), O()))).items[0].custom).toBe(false);
    const l = await ok(call('POST', u(w, `groups/${st.gEngro}/letters`), O(), { kind: 'CONFIRMATION' }), 201);
    expect(l.text).toContain('We are pleased to confirm the rooms below for your group, from 20 November 2026 to 22 November 2026.');
    expect(l.subject).toBe('Group confirmation GRP-0001: Engro offsite at d10grp 1');
  });
});
