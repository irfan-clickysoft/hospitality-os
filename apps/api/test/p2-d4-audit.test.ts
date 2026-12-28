import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NightAuditAutoService } from '../src/night-audit/auto.js';
import { runWithTenant } from '../src/tenancy/tenant-context.js';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D4, slice 5 (docs/opera-gap-analysis/03-phase-2-plan.md): the night audit on a schedule when its pre-checks pass (18.17), and the
// income audit the morning after, with each line marked as checked or corrected and the day signed off (18.18).
const K = p1Kit('dau5');
const { call, ok, code, key, at, hotel, u, setBd, staff, guest, checkIn, adminDb } = K;
beforeAll(() => K.setup());
afterAll(() => K.teardown());
beforeEach(() => testClock.reset());
const O = () => K.k.O, OM = () => K.k.OM;
type W = Awaited<ReturnType<typeof hotel>>;
const book = async (w: W, arrival: string, departure: string) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: opt.quoteToken }] }, key()), 201) as Promise<{ id: string; confirmationNo: string; lines: Array<{ id: string }> }>;
};
const round = () => runWithTenant({ tenantId: K.k.T.tenantId, requestId: 'test' }, () => K.k.app.get(NightAuditAutoService).roundForTenant());
const bdOf = async (w: W) => (await adminDb.selectFrom('property').select('business_date').where('id', '=', w.pid).executeTakeFirstOrThrow()).business_date;
const inbox = async (w: W, h = O()) => (await ok(call('GET', u(w, 'inbox'), h))).items as Array<{ id: string; kind: string; count?: number; title?: string }>;
const audits = (w: W, action: string) => adminDb.selectFrom('audit_log').select(['note']).where('property_id', '=', w.pid).where('action', '=', action).execute();
const checkOut = (w: W, r: { id: string; lines: Array<{ id: string }> }, body: Record<string, unknown> = {}) => ok(call('POST', u(w, `reservations/${r.id}/rooms/${r.lines[0].id}/check-out`), OM(), body));

describe('the night audit on a schedule', () => {
  it('runs by itself at the set time when nothing stands in the way, waits while something does, and stays within its window', async () => {
    const w = await hotel({ rooms: 4 });
    await setBd(w, '2026-11-04'); at('2026-11-04', '12:00');
    const late = await book(w, '2026-11-04', '2026-11-05');
    await checkIn(w, late, w.room['101']!);
    await setBd(w, '2026-11-05');                                                               // the guest should have left today: an overdue departure stops the audit
    const desk = await staff(w, 'front_desk_agent'), auditor = await staff(w, 'night_auditor');

    expect(await ok(call('GET', u(w, 'night-audit/auto'), O()))).toMatchObject({ at: null, by: null, due: null, tries: [] });
    await code(call('PUT', u(w, 'night-audit/auto'), desk, { at: '02:00' }), 403, 'PERMISSION_DENIED');
    await code(call('PUT', u(w, 'night-audit/auto'), auditor, { at: '02:00' }), 403, 'PERMISSION_DENIED');   // may run it, may not schedule it
    await code(call('PUT', u(w, 'night-audit/auto'), O(), { at: '15:00' }), 400, 'VALIDATION_FAILED');     // the day is not over at 15:00
    await code(call('PUT', u(w, 'night-audit/auto'), O(), { at: '2am' }), 400, 'VALIDATION_FAILED');
    const set = await ok(call('PUT', u(w, 'night-audit/auto'), O(), { at: '02:00' }));
    expect(set).toMatchObject({ at: '02:00', waitOnWarnings: false, by: { active: true }, due: { businessDate: '2026-11-05', date: '2026-11-06', time: '02:00' } });
    expect(await audits(w, 'night_audit.schedule')).toHaveLength(1);

    // not yet due: nothing happens
    at('2026-11-05', '23:30');
    expect(await round()).toEqual({ started: 0, waiting: 0 });

    // due, but the overdue guest stops it: it waits, says why, and tries again at each round without writing the log again
    at('2026-11-06', '02:05');
    expect(await round()).toEqual({ started: 0, waiting: 1 });
    expect(await bdOf(w)).toBe('2026-11-05');
    let v = await ok(call('GET', u(w, 'night-audit/auto'), O()));
    expect(v.tries[0]).toMatchObject({ businessDate: '2026-11-05', outcome: 'WAITING', tries: 1, runId: null });
    expect(v.tries[0].reasons.map((x: any) => x.kind)).toEqual(['DEPARTURE_OVERDUE']);
    expect((await inbox(w)).find((x) => x.kind === 'AUDIT_AUTO_WAITING')).toMatchObject({ id: 'AUDIT_AUTO_WAITING:2026-11-05', count: 1 });
    at('2026-11-06', '02:10'); await round();
    expect((await ok(call('GET', u(w, 'night-audit/auto'), O()))).tries[0].tries).toBe(2);
    expect(await audits(w, 'night_audit.auto_waiting')).toHaveLength(1);

    // the desk sorts it out: the next round closes the day, as the manager who turned it on, and says it ran by itself
    await checkOut(w, late, { balanceReason: 'test: settled elsewhere' });
    at('2026-11-06', '02:15');
    expect(await round()).toEqual({ started: 1, waiting: 0 });
    expect(await bdOf(w)).toBe('2026-11-06');
    v = await ok(call('GET', u(w, 'night-audit/auto'), O()));
    expect(v.tries[0]).toMatchObject({ businessDate: '2026-11-05', outcome: 'STARTED', tries: 3 });
    const run = await ok(call('GET', u(w, `night-audit/runs/${v.tries[0].runId}`), O()));
    expect(run).toMatchObject({ status: 'COMPLETED', mode: 'AUTO', startedBy: K.k.T.ownerUserId, businessDate: '2026-11-05' });
    expect((await audits(w, 'night_audit.start'))[0]!.note).toBe('started by itself at the set time');
    expect((await inbox(w)).some((x) => x.kind.startsWith('AUDIT_AUTO'))).toBe(false);
    expect(v.due).toEqual({ businessDate: '2026-11-06', date: '2026-11-07', time: '02:00' });
    expect(await round()).toEqual({ started: 0, waiting: 0 });                                   // the new day is not due until tomorrow night

    // waiting for the warnings too, if the branch asks: a guest not arrived holds it; turned back, the audit marks the no-show as a person's would
    await ok(call('PUT', u(w, 'night-audit/auto'), O(), { at: '21:00', waitOnWarnings: true }));
    const noShow = await book(w, '2026-11-06', '2026-11-08');
    at('2026-11-06', '21:05');
    expect(await round()).toEqual({ started: 0, waiting: 1 });
    expect((await ok(call('GET', u(w, 'night-audit/auto'), O()))).tries[0].reasons.map((x: any) => [x.kind, x.severity])).toEqual([['ARRIVAL_PENDING', 'WARNING']]);
    await ok(call('PUT', u(w, 'night-audit/auto'), O(), { at: '21:00', waitOnWarnings: false }));
    at('2026-11-06', '21:20');
    expect(await round()).toEqual({ started: 1, waiting: 0 });
    expect(await bdOf(w)).toBe('2026-11-07');
    expect((await ok(call('GET', u(w, `reservations/${noShow.id}`), O()))).status).toBe('NO_SHOW');

    // twelve hours after the set time it no longer starts: the day is late, and a person closes it
    at('2026-11-08', '09:30');
    expect(await round()).toEqual({ started: 0, waiting: 0 });
    expect(await bdOf(w)).toBe('2026-11-07');
    expect((await inbox(w)).some((x) => x.kind === 'AUDIT_MISSED')).toBe(true);

    // it runs in the name of the person who turned it on: once they may no longer, it waits for someone to turn it on in their own name
    const gm = await staff(w, 'general_manager');
    const mine = await ok(call('PUT', u(w, 'night-audit/auto'), gm, { at: '23:00' }));
    await setBd(w, '2026-11-08'); at('2026-11-08', '23:10');
    await adminDb.updateTable('staff_user').set({ status: 'DISABLED' }).where('id', '=', mine.by.id).execute();
    expect(await round()).toEqual({ started: 0, waiting: 1 });
    expect((await ok(call('GET', u(w, 'night-audit/auto'), O()))).tries[0]).toMatchObject({ businessDate: '2026-11-08', outcome: 'NO_RIGHT' });
    expect((await inbox(w)).find((x) => x.kind === 'AUDIT_AUTO_NO_RIGHT')).toMatchObject({ id: 'AUDIT_AUTO_WAITING:2026-11-08' });
    expect(await ok(call('PUT', u(w, 'night-audit/auto'), O(), { at: null }))).toMatchObject({ at: null, by: null, due: null });
    expect(await round()).toEqual({ started: 0, waiting: 0 });
  });
});

describe('the income audit', () => {
  it('lists the lines of the closed day that need a look, takes a mark for each, signs the day off, and asks again when the day is closed again', async () => {
    const w = await hotel({ rooms: 4 });
    await setBd(w, '2026-11-05'); at('2026-11-05', '10:00');
    const a = await book(w, '2026-11-05', '2026-11-07'), b = await book(w, '2026-11-05', '2026-11-07'), c = await book(w, '2026-11-05', '2026-11-06');
    await checkIn(w, a, w.room['101']!); await checkIn(w, b, w.room['102']!); await checkIn(w, c, w.room['103']!);
    const desk = await staff(w, 'front_desk_agent'), auditor = await staff(w, 'night_auditor'), accounts = await staff(w, 'accountant');
    const folioA = (await ok(call('GET', u(w, `reservations/${a.id}/folio`), O()))).folio.id as string;

    // the day's work: a charge taken back, cash paid out of a drawer counted 100 short, a transfer not yet verified, a guest who left owing
    const ch = await ok(call('POST', u(w, `folios/${folioA}/charges`), O(), { txnCode: 'LAUNDRY', amount: '800', description: 'Shirts' }), 201);
    await ok(call('POST', u(w, `folios/${folioA}/postings/${ch.postingId}/reverse`), OM(), { reason: 'Wrong room' }));
    const sess = await ok(call('POST', u(w, 'cashier/sessions'), desk, { openingFloat: '5000' }), 201);
    await ok(call('POST', u(w, `reservations/${a.id}/paid-outs`), desk, { amount: '1500', payee: 'Rickshaw driver', reason: 'Taxi from the station' }), 201);
    await ok(call('POST', u(w, `cashier/sessions/${sess.id}/close`), desk, { counted: '3400' }));
    const bank = await ok(call('POST', '/v1/payment-accounts', OM(), { kind: 'BANK', name: `Bank ${w.pid.slice(0, 4)}`, bankName: 'Faysal Bank', accountTitle: 'Sunset BnB', accountNumber: '3456-7890123-4521', ownerType: 'COMPANY' }), 201);
    const trf = (await ok(call('POST', u(w, `reservations/${b.id}/payments`), O(), { method: 'BANK_TRANSFER', kind: 'PAYMENT', amount: '5000', reference: 'TRF-77', counterparty: 'Sender', paymentAccountId: bank.id }, key()), 201)).payment as { id: string };
    const folioC = (await ok(call('GET', u(w, `reservations/${c.id}/folio`), O()))).folio.id as string;
    await ok(call('POST', u(w, `folios/${folioC}/charges`), O(), { txnCode: 'LAUNDRY', amount: '2000', description: 'Suit' }), 201);
    at('2026-11-05', '18:00');
    await checkOut(w, c, { reason: 'Plans changed', balanceReason: 'Company will pay' });

    await code(call('GET', u(w, 'income-audit/2026-11-05'), accounts), 404, 'DAY_NOT_CLOSED');
    at('2026-11-05', '23:40');
    await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    // a night that should have been charged and was not, and a free night (made by hand: the audit charges every night)
    const d = await book(w, '2026-11-06', '2026-11-08');
    await adminDb.updateTable('reservation_room').set({ status: 'CHECKED_IN', arrival: '2026-11-05', checked_in_business_date: '2026-11-05' }).where('id', '=', d.lines[0]!.id).execute();
    const bNight = await adminDb.selectFrom('stay_night').select(['room_minor', 'total_minor']).where('reservation_room_id', '=', b.lines[0]!.id).where('business_date', '=', '2026-11-05').executeTakeFirstOrThrow();
    await adminDb.insertInto('stay_night').values({ tenant_id: K.k.T.tenantId, property_id: w.pid, reservation_room_id: d.lines[0]!.id, business_date: '2026-11-05', source: 'BASE', room_minor: '1200000', extras_minor: '0', total_minor: '1200000' } as never).execute();
    await adminDb.updateTable('stay_night').set({ total_minor: '0', room_minor: '0' }).where('reservation_room_id', '=', b.lines[0]!.id).where('business_date', '=', '2026-11-05').execute();

    // who may look: finance and the managers, not the desk or the night auditor whose night it was
    await code(call('GET', u(w, 'income-audit/2026-11-05'), desk), 403, 'PERMISSION_DENIED');
    await code(call('GET', u(w, 'income-audit/2026-11-05'), auditor), 403, 'PERMISSION_DENIED');
    let v = await ok(call('GET', u(w, 'income-audit/2026-11-05'), accounts));
    expect(v).toMatchObject({ businessDate: '2026-11-05', closedAutomatically: false, signedOff: null, earlierSignOffs: [], canSignOff: false });
    expect(v.figures.revenue.room.amount).toBe('36000.00');
    const lines = (k: string) => v.checks.find((x: any) => x.kind === k).items as Array<{ ref: string; title: string; amount: { amount: string } | null; detail: string | null; confirmationNo: string | null }>;
    expect(lines('REVERSALS').map((x: any) => [x.title, x.code, x.amount!.amount, x.detail])).toEqual([['Shirts', 'LAUNDRY', '-800.00', 'Wrong room']]);
    expect(lines('PAID_OUTS').map((x) => x.amount!.amount)).toEqual(['1500.00']);
    expect(lines('CASHIER_VARIANCE').map((x) => [x.ref, x.amount!.amount])).toEqual([[sess.id, '-100.00']]);
    expect(lines('PENDING_PAYMENTS').map((x: any) => [x.ref, x.code, x.title, x.amount!.amount])).toEqual([[trf.id, 'BANK_TRANSFER', 'TRF-77', '5000.00']]);
    expect(lines('OPEN_BALANCES').map((x) => x.confirmationNo)).toEqual([c.confirmationNo]);
    expect(lines('NO_ROOM_CHARGE').map((x) => [x.ref, x.confirmationNo])).toEqual([[`${d.lines[0]!.id}:2026-11-05`, d.confirmationNo]]);
    expect(lines('FREE_NIGHTS').map((x) => x.confirmationNo)).toEqual([b.confirmationNo]);
    expect(lines('ADJUSTMENTS')).toEqual([]); expect(lines('DISCOUNTS')).toEqual([]);
    expect(v.flagged).toBe(7); expect(v.open).toBe(7);
    expect((await inbox(w, accounts)).find((x) => x.kind === 'INCOME_AUDIT_DUE')).toMatchObject({ id: 'INCOME_AUDIT_DUE:2026-11-05', title: '2026-11-05' });
    expect((await inbox(w, desk)).some((x) => x.kind === 'INCOME_AUDIT_DUE')).toBe(false);

    // nothing is signed off while a line has not been looked at; each mark is for a line on the list, and a correction says what was done
    const un = await code(call('POST', u(w, 'income-audit/2026-11-05/sign-off'), accounts, {}), 409, 'UNCHECKED_LINES');
    expect(un.lines).toHaveLength(7);
    const mark = (body: Record<string, unknown>) => call('POST', u(w, 'income-audit/2026-11-05/marks'), accounts, body);
    await code(mark({ kind: 'REVERSALS', ref: 'nope', outcome: 'CHECKED' }), 404, 'LINE_NOT_FOUND');
    await code(mark({ kind: 'ADJUSTMENTS', ref: '*', outcome: 'CHECKED' }), 422, 'NOTHING_TO_CHECK');
    await code(mark({ kind: 'NO_ROOM_CHARGE', ref: lines('NO_ROOM_CHARGE')[0]!.ref, outcome: 'CORRECTED' }), 400, 'VALIDATION_FAILED');
    await ok(mark({ kind: 'REVERSALS', ref: '*', outcome: 'CHECKED', note: 'All with a reason' }));
    await ok(mark({ kind: 'NO_ROOM_CHARGE', ref: lines('NO_ROOM_CHARGE')[0]!.ref, outcome: 'CORRECTED', note: 'Night charged on 6 Nov with a note' }));
    for (const k of ['PAID_OUTS', 'CASHIER_VARIANCE', 'PENDING_PAYMENTS', 'OPEN_BALANCES']) await ok(mark({ kind: k, ref: lines(k)[0]!.ref, outcome: 'CHECKED' }));
    v = await ok(mark({ kind: 'FREE_NIGHTS', ref: lines('FREE_NIGHTS')[0]!.ref, outcome: 'CHECKED', note: 'Owner’s guest' }));
    expect(v).toMatchObject({ open: 0, canSignOff: true });
    expect(v.checks.find((x: any) => x.kind === 'REVERSALS').whole).toMatchObject({ outcome: 'CHECKED', note: 'All with a reason' });

    const signed = await ok(call('POST', u(w, 'income-audit/2026-11-05/sign-off'), accounts, { note: 'Day agrees' }));
    expect(signed).toMatchObject({ signedOff: { flagged: 7, corrected: 1, note: 'Day agrees' }, canSignOff: false });
    await code(call('POST', u(w, 'income-audit/2026-11-05/sign-off'), accounts, {}), 409, 'ALREADY_SIGNED_OFF');
    await code(mark({ kind: 'PAID_OUTS', ref: lines('PAID_OUTS')[0]!.ref, outcome: 'CHECKED' }), 409, 'ALREADY_SIGNED_OFF');
    expect((await inbox(w, accounts)).some((x) => x.kind === 'INCOME_AUDIT_DUE')).toBe(false);
    expect((await ok(call('GET', u(w, 'income-audit'), accounts))).items[0]).toMatchObject({ businessDate: '2026-11-05', signedOff: { flagged: 7, corrected: 1 } });
    expect(await audits(w, 'income_audit.mark')).toHaveLength(7);
    expect(await audits(w, 'income_audit.sign_off')).toHaveLength(1);

    // the day reopened and closed again is a new close: the old sign-off stays on record, and the day is gone through again
    await adminDb.deleteFrom('stay_night').where('reservation_room_id', '=', d.lines[0]!.id).where('business_date', '=', '2026-11-05').execute();
    await adminDb.updateTable('reservation_room').set({ status: 'CONFIRMED', arrival: '2026-11-06', checked_in_business_date: null }).where('id', '=', d.lines[0]!.id).execute();
    await adminDb.updateTable('stay_night').set(bNight).where('reservation_room_id', '=', b.lines[0]!.id).where('business_date', '=', '2026-11-05').execute();
    at('2026-11-06', '09:00');
    const first = (await ok(call('GET', u(w, 'night-audit/runs'), O()))).items[0].id as string;
    await ok(call('POST', u(w, 'night-audit/reopen'), OM(), { runId: first, reason: 'Late charge for the day' }));
    expect(await bdOf(w)).toBe('2026-11-05');
    at('2026-11-06', '09:30');
    await ok(call('POST', u(w, 'night-audit/runs'), O(), {}));
    expect(await bdOf(w)).toBe('2026-11-06');
    v = await ok(call('GET', u(w, 'income-audit/2026-11-05'), accounts));
    expect(v.signedOff).toBeNull();
    expect(v.earlierSignOffs).toEqual([expect.objectContaining({ flagged: 7, corrected: 1, note: 'Day agrees' })]);
    expect(v.checks.find((x: any) => x.kind === 'NO_ROOM_CHARGE').items).toEqual([]);
    expect((await inbox(w, accounts)).some((x) => x.id === 'INCOME_AUDIT_DUE:2026-11-05')).toBe(true);
  });
});
