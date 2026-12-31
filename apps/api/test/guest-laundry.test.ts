import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { as, provision } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 3, work package G2, slice 2 (docs/opera-gap-analysis/04-phase-3-plan.md): guest laundry (31.13). A bag is taken on a ticket at the branch's list
// price; nothing is on the bill until it is handed back; a stay cannot be checked out with a bag still out.
// Laundry goes by the branch's own date (the real one, read from the list), so the stays here are booked around it: Asad is in 101 for two more nights,
// Bina in 102 until tomorrow, Erum came yesterday and leaves 103 today, and a fourth booking has not arrived.
const K = p1Kit('glau');
const { call, ok, code, at, hotel, u, setBd, staff, guest, book, checkIn, adminDb } = K;
type W = Awaited<ReturnType<typeof hotel>>; type Booking = { id: string; lines: Array<{ id: string }> }; type H = Record<string, string>;
type Lines = Array<[string, 'WASH' | 'PRESS' | 'DRY_CLEAN', number]>;
let w: W; let today: string; let asad: Booking; let bina: Booking; let erum: Booking; let notHere: Booking;
let GM: H; let SUP: H; let FD: H; let MAID: H; let ACC: H; let T1: string; let T2: string; const price: Record<string, string> = {};
const day = (d: string, add: number) => new Date(Date.parse(`${d}T00:00:00Z`) + add * 86_400_000).toISOString().slice(0, 10);
const G = (tail = '') => u(w, `laundry${tail}`);
const add = async (name: string, body: object) => { price[name] = (await ok(call('POST', G('/prices'), GM, { name, ...body }), 201)).id; };
const ls = (x: Lines) => x.map(([n, service, qty]) => ({ priceId: price[n], service, qty }));
const take = (r: Booking, x: Lines, extra: object = {}, h: H = SUP) => call('POST', G('/tickets'), h, { lineId: r.lines[0]!.id, dueOn: today, lines: ls(x), ...extra });
const open = async (h: H = SUP) => (await ok(call('GET', G(), h))).open as any[];
const month = async (h: H = ACC) => ok(call('GET', G(`/tickets?month=${today.slice(0, 7)}`), h));
const shape = (t: any) => t.lines.map((l: any) => [l.name, l.service, l.qty, l.unit, l.amount]);
const laundryOn = async (r: Booking) => ((await ok(call('GET', u(w, `reservations/${r.id}/folio`), K.k.O))).postings as any[]).filter((p) => p.txnCode === 'LAUNDRY' && p.type === 'CHARGE')
  .map((p) => [p.description, p.quantity, p.amount.amount, p.reversed]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
const act = (id: string, what: 'deliver' | 'cancel', body: object, h: H = FD) => call('POST', G(`/tickets/${id}/${what}`), h, body);

beforeAll(async () => {
  await K.setup(); w = await hotel({ rooms: 5 });
  today = (await ok(call('GET', G(), K.k.O))).today; const yesterday = day(today, -1);
  await setBd(w, yesterday); at(yesterday, '14:00');
  erum = await book(w, { arrival: yesterday, departure: today, guestId: await guest({ fullName: 'Erum Leaving' }) }); await checkIn(w, erum, w.room['103']!);
  await setBd(w, today); at(today, '10:00');
  asad = await book(w, { arrival: today, departure: day(today, 2), guestId: await guest({ fullName: 'Asad Khan' }) }); await checkIn(w, asad, w.room['101']!);
  bina = await book(w, { arrival: today, departure: day(today, 1), guestId: await guest({ fullName: 'Bina Shah' }) }); await checkIn(w, bina, w.room['102']!);
  notHere = await book(w, { arrival: today, departure: day(today, 1) });
  GM = await staff(w, 'general_manager'); SUP = await staff(w, 'housekeeping_supervisor'); FD = await staff(w, 'front_desk_agent'); MAID = await staff(w, 'housekeeper'); ACC = await staff(w, 'accountant', 'TENANT');
});
afterAll(() => K.teardown());

describe('guest laundry: the price list and the ticket', () => {
  it('lets a manager set the list; the desk and the supervisor take bags, the accountant only looks, a room attendant sees nothing', async () => {
    await code(call('POST', G('/prices'), SUP, { name: 'Shirt', wash: '150' }), 403, 'PERMISSION_DENIED');
    await add('Shirt', { wash: '150', press: '80', dryClean: '300' }); await add('Suit', { dryClean: '900' }); await add('Saree', { press: '250' }); await add('Blanket', { wash: '600' });
    await code(call('POST', G('/prices'), GM, { name: ' SHIRT ', wash: '100' }), 409, 'LAUNDRY_ITEM_EXISTS');
    await code(call('POST', G('/prices'), GM, { name: 'Tie' }), 400, 'VALIDATION_FAILED');                                   // a garment needs at least one price
    await code(call('POST', G('/prices'), GM, { name: 'Tie', press: '0' }), 400, 'VALIDATION_FAILED');                      // and a price is more than nothing
    await code(call('GET', G(), MAID), 403, 'PERMISSION_DENIED');
    const o = await ok(call('GET', G(), ACC));
    expect(o.prices.map((p: any) => [p.name, p.wash, p.press, p.dryClean, p.active])).toEqual([['Blanket', '600.00', null, null, true], ['Saree', null, '250.00', null, true], ['Shirt', '150.00', '80.00', '300.00', true], ['Suit', null, null, '900.00', true]]);
    expect(o.stays.map((s: any) => [s.room, s.guest, s.leavesOn])).toEqual([['101', 'Asad Khan', day(today, 2)], ['102', 'Bina Shah', day(today, 1)], ['103', 'Erum Leaving', today]]);
    expect(o.open).toEqual([]); expect(o.late).toBe(0);
    await code(take(asad, [['Shirt', 'WASH', 1]], {}, ACC), 403, 'PERMISSION_DENIED');
  });

  it('takes a bag on a ticket at the list price and charges nothing yet', async () => {
    const t = await ok(take(asad, [['Shirt', 'WASH', 3], ['Shirt', 'PRESS', 2], ['Suit', 'DRY_CLEAN', 1]], { dueOn: day(today, 1), note: 'Light starch' }, FD), 201);
    expect(t).toMatchObject({ number: 'GL-0001', room: '101' }); T1 = t.id;
    const [x] = await open();
    expect(x).toMatchObject({ number: 'GL-0001', status: 'OPEN', room: '101', guest: 'Asad Khan', takenOn: today, dueOn: day(today, 1), late: false, leaving: false, pieces: 6, total: '1510.00', note: 'Light starch' });
    expect(shape(x)).toEqual([['Shirt', 'PRESS', 2, '80.00', '160.00'], ['Shirt', 'WASH', 3, '150.00', '450.00'], ['Suit', 'DRY_CLEAN', 1, '900.00', '900.00']]);
    expect(await laundryOn(asad)).toEqual([]);
  });

  it('refuses a bag for nobody, a day that cannot be, and what is not on the list', async () => {
    await code(take(notHere, [['Shirt', 'WASH', 1]]), 409, 'LAUNDRY_NO_STAY');
    await code(take(asad, [['Shirt', 'WASH', 1]], { dueOn: day(today, -1) }), 400, 'LAUNDRY_DUE_PAST');
    expect((await code(take(asad, [['Shirt', 'WASH', 1]], { dueOn: day(today, 3) }), 400, 'LAUNDRY_DUE_AFTER_STAY')).leavesOn).toBe(day(today, 2));
    expect(await code(take(asad, [['Suit', 'WASH', 1]]), 409, 'LAUNDRY_NOT_OFFERED')).toMatchObject({ item: 'Suit', service: 'WASH' });
    await code(take(asad, [['Shirt', 'WASH', 1], ['Shirt', 'WASH', 2]]), 400, 'LAUNDRY_LINE_TWICE');
    await code(take(asad, [['Shirt', 'WASH', 0]]), 400, 'VALIDATION_FAILED'); await code(take(asad, []), 400, 'VALIDATION_FAILED');
    await ok(call('PUT', G(`/prices/${price.Blanket}`), GM, { name: 'Blanket', wash: '600', active: false }));
    await code(take(asad, [['Blanket', 'WASH', 1]]), 409, 'LAUNDRY_ITEM_OFF');
    await code(call('POST', G('/tickets'), SUP, { lineId: asad.lines[0]!.id, dueOn: today, lines: [{ priceId: asad.id, service: 'WASH', qty: 1 }] }), 400, 'LAUNDRY_ITEM_UNKNOWN');
    expect(await open()).toHaveLength(1);
  });

  it('lets an open ticket be put right; a line that stays keeps the price it was written at', async () => {
    await ok(call('PUT', G(`/prices/${price.Shirt}`), GM, { name: 'Shirt', wash: '200', press: '80', dryClean: '300' }));
    await ok(call('PUT', G(`/tickets/${T1}`), SUP, { dueOn: day(today, 1), lines: ls([['Shirt', 'WASH', 4], ['Saree', 'PRESS', 1]]), note: 'Light starch' }));
    const [x] = await open();
    expect(shape(x)).toEqual([['Saree', 'PRESS', 1, '250.00', '250.00'], ['Shirt', 'WASH', 4, '150.00', '600.00']]); expect(x).toMatchObject({ pieces: 5, total: '850.00', note: 'Light starch' });
    await code(call('PUT', G(`/tickets/${T1}`), SUP, { dueOn: day(today, 5), lines: ls([['Shirt', 'WASH', 4]]) }), 400, 'LAUNDRY_DUE_AFTER_STAY');
    T2 = (await ok(take(bina, [['Shirt', 'WASH', 1]]), 201)).id;                                                           // a new bag is at the new price
    expect((await open()).map((t) => [t.number, t.room, t.total])).toEqual([['GL-0002', '102', '200.00'], ['GL-0001', '101', '850.00']]);
  });
});

describe('guest laundry: handing a bag back', () => {
  it('puts each line on the guest’s bill when the bag is handed back, and only once', async () => {
    expect(await code(act(T1, 'deliver', { total: '1510.00' }), 409, 'LAUNDRY_TICKET_CHANGED')).toMatchObject({ total: '850.00' });   // the total the screen showed is no longer the ticket's
    await code(act(T1, 'deliver', { total: '850.00' }, ACC), 403, 'PERMISSION_DENIED');
    expect(await ok(act(T1, 'deliver', { total: '850.00' }))).toMatchObject({ number: 'GL-0001', room: '101', total: '850.00' });
    expect(await laundryOn(asad)).toEqual([['Laundry GL-0001: Saree (press)', 1, '250.00', false], ['Laundry GL-0001: Shirt (wash)', 4, '600.00', false]]);
    await code(act(T1, 'deliver', { total: '850.00' }), 409, 'LAUNDRY_TICKET_CLOSED'); await code(act(T1, 'cancel', { reason: 'Second thoughts' }), 409, 'LAUNDRY_TICKET_CLOSED');
    await code(call('PUT', G(`/tickets/${T1}`), SUP, { dueOn: today, lines: ls([['Shirt', 'WASH', 9]]) }), 409, 'LAUNDRY_TICKET_CLOSED');
    // two people hand the same bag back in the same moment: one of them is told it is done, and the bill has it once
    const both = await Promise.all([act(T2, 'deliver', { total: '200.00' }, FD), act(T2, 'deliver', { total: '200.00' }, SUP)]);
    expect(both.map((r) => r.statusCode).sort()).toEqual([200, 409]); expect(await laundryOn(bina)).toEqual([['Laundry GL-0002: Shirt (wash)', 1, '200.00', false]]);
    const m = await month();
    expect(m).toMatchObject({ delivered: 2, cancelled: 0, pieces: 6, charged: '1050.00', offBill: null, kept: '1050.00' });
    expect(m.byService).toEqual([{ service: 'WASH', pieces: 5, amount: '800.00' }, { service: 'PRESS', pieces: 1, amount: '250.00' }]);
    expect(m.items.map((t: any) => [t.number, t.status, t.deliveredOn, t.total]).sort()).toEqual([['GL-0001', 'DELIVERED', today, '850.00'], ['GL-0002', 'DELIVERED', today, '200.00']]);
    expect(await open()).toEqual([]);
  });

  it('shows on the ticket a line the desk has since taken off the bill', async () => {
    const f = await ok(call('GET', u(w, `reservations/${asad.id}/folio`), K.k.O)); const saree = f.postings.find((p: any) => p.description === 'Laundry GL-0001: Saree (press)');
    await ok(call('POST', u(w, `folios/${f.folio.id}/postings/${saree.id}/reverse`), K.k.OM, { reason: 'Came back with a mark' }));
    const m = await month();
    expect(m).toMatchObject({ charged: '1050.00', offBill: '250.00', kept: '800.00' }); expect(m.byService).toEqual([{ service: 'WASH', pieces: 5, amount: '800.00' }]);
    const t = m.items.find((x: any) => x.number === 'GL-0001'); expect(t.lines.map((l: any) => [l.name, l.offBill])).toEqual([['Saree', true], ['Shirt', false]]); expect(t.offBill).toBe('250.00');
  });

  it('does not let a guest leave, or a check-in be undone, with a bag still out', async () => {
    const t = await ok(take(bina, [['Shirt', 'DRY_CLEAN', 2]]), 201); const line = (tail: string) => u(w, `reservations/${bina.id}/rooms/${bina.lines[0]!.id}/${tail}`);
    const leave = () => call('POST', line('check-out'), K.k.OM, { reason: 'Leaving a day early', balanceReason: 'test: settled elsewhere' });
    expect((await ok(call('GET', line('check-out-preview'), FD))).laundryOpen).toEqual([{ id: t.id, number: 'GL-0003', room: '102', dueOn: today, pieces: 2, total: { amount: '600.00', currency: 'PKR' } }]);
    const no = await code(leave(), 409, 'LAUNDRY_OPEN'); expect(no.laundry.map((x: any) => x.number)).toEqual(['GL-0003']); expect(no.message ?? no.detail ?? '').toContain('GL-0003');
    await code(call('POST', line('undo-check-in'), K.k.O, { reason: 'the wrong booking' }), 409, 'LAUNDRY_OPEN');
    await code(act(t.id, 'cancel', {}), 400, 'VALIDATION_FAILED');                                                         // why it goes back unwashed is said
    await ok(act(t.id, 'cancel', { reason: 'The guest took the bag back unwashed' }));
    expect((await ok(call('GET', line('check-out-preview'), FD))).laundryOpen).toEqual([]);
    await ok(leave());
    await code(take(bina, [['Shirt', 'WASH', 1]]), 409, 'LAUNDRY_NO_STAY');                                              // she has left: there is no bill to put it on
    expect(await laundryOn(bina)).toHaveLength(1);                                                                        // the cancelled bag charged nothing
    const m = await month(); expect(m).toMatchObject({ delivered: 2, cancelled: 1, charged: '1050.00' });
    expect(m.items.find((x: any) => x.number === 'GL-0003')).toMatchObject({ status: 'CANCELLED', cancelReason: 'The guest took the bag back unwashed', room: '102', total: '600.00' });
  });

  it('tells whoever hands the bags back about one that is late and one whose guest leaves today', async () => {
    const late = await ok(take(asad, [['Shirt', 'WASH', 1]]), 201); const going = await ok(take(erum, [['Shirt', 'PRESS', 1]]), 201);
    await code(take(erum, [['Shirt', 'PRESS', 1]], { dueOn: day(today, 1) }), 400, 'LAUNDRY_DUE_AFTER_STAY');              // she leaves today
    await adminDb.updateTable('laundry_ticket').set({ taken_on: day(today, -2), due_on: day(today, -1) }).where('id', '=', late.id).execute();
    const o = await ok(call('GET', G(), SUP)); expect(o.late).toBe(1);
    expect(o.open.map((t: any) => [t.number, t.room, t.late, t.leaving])).toEqual([['GL-0004', '101', true, false], ['GL-0005', '103', false, true]]);
    const inbox = async (h: H) => ((await ok(call('GET', u(w, 'inbox'), h))).items as any[]).filter((i) => i.kind.startsWith('LAUNDRY_')).map((i) => [i.kind, i.level, i.title]).sort((a, b) => a[2].localeCompare(b[2]));
    expect(await inbox(SUP)).toEqual([['LAUNDRY_TICKET_LATE', 'ACTION', expect.stringMatching(new RegExp(`^GL-0004 · room 101 · due ${day(today, -1)} · `))],
      ['LAUNDRY_GUEST_LEAVING', 'ACTION', expect.stringMatching(new RegExp(`^GL-0005 · room 103 · leaves ${today} · `))]]);
    expect(await inbox(FD)).toHaveLength(2); expect(await inbox(ACC)).toEqual([]);                                         // whoever hands the bags back is told, not whoever only looks
    await ok(call('PUT', G(`/tickets/${late.id}`), SUP, { dueOn: day(today, -1), lines: ls([['Shirt', 'WASH', 2]]) }));     // a late bag keeps its day when only its pieces change
    await ok(act(going.id, 'deliver', { total: '80.00' })); expect(await inbox(SUP)).toHaveLength(1);
  });

  it('keeps a closed ticket as it was, writes each step to the audit log, and keeps one business’s laundry from another', async () => {
    await expect(sql`UPDATE laundry_ticket SET note = 'x' WHERE id = ${T1}`.execute(adminDb)).rejects.toThrow(/cannot be changed/);
    await expect(sql`UPDATE laundry_ticket_line SET qty = 9 WHERE ticket_id = ${T1}`.execute(adminDb)).rejects.toThrow(/cannot be changed/);
    await expect(sql`DELETE FROM laundry_ticket_line WHERE ticket_id = ${T1}`.execute(adminDb)).rejects.toThrow(/cannot be changed/);
    const n = await sql<{ action: string }>`SELECT action FROM audit_log WHERE tenant_id = ${K.k.T.tenantId} AND action LIKE 'laundry.%' GROUP BY action ORDER BY action`.execute(adminDb);
    expect(n.rows.map((r) => r.action)).toEqual(['laundry.price', 'laundry.ticket.cancel', 'laundry.ticket.change', 'laundry.ticket.deliver', 'laundry.ticket.take']);
    const X = await provision(K.k.app, 'glau-other'); const other = as(X.tenantId, X.ownerUserId, { mfa: true }); const theirs = `/v1/properties/${X.propertyIds[0]}/laundry`;
    expect([403, 404]).toContain((await call('GET', G(), other)).statusCode);
    expect(await ok(call('GET', theirs, other))).toMatchObject({ prices: [], open: [], stays: [] });
    expect((await ok(call('POST', `${theirs}/prices`, other, { name: 'Shirt', wash: '90' }), 201)).id).toBeTruthy();     // the same garment in another business is its own
  });
});
