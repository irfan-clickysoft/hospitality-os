import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { PAYMENT_PROVIDERS, type PaymentProviders } from '../src/online-payments/provider.js';
import { FakeGateway, KEY } from './fake-gateway.js';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 2, work package D4, slice 4 (docs/opera-gap-analysis/03-phase-2-plan.md): one change to many bookings at once from the bookings list (04.29), and
// deposits asked, charges posted and online payments checked for many bookings in one go (15.30). Each booking goes through its own path; what cannot be
// changed is listed with the reason, and the others go ahead.
const K = p1Kit('dbk4');
const { call, ok, code, key, at, hotel, u, setBd: setBdOnly, staff, guest, checkIn, adminDb } = K;
const env = { ...process.env };
beforeAll(async () => { process.env.PUBLIC_BASE_URL = 'https://stay.test'; await K.setup(); });
afterAll(async () => { process.env.PUBLIC_BASE_URL = env.PUBLIC_BASE_URL ?? ''; await K.teardown(); });
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
type Res = { id: string; lines: Array<{ id: string }> };
const setBd = async (w: W, d: string, time = '10:00') => { await setBdOnly(w, d); at(d, time); };
const book = async (w: W, arrival: string, departure: string, o: { rooms?: number; guestId?: string } = {}) => {
  const q = await ok(call('POST', u(w, 'quotes'), O(), { arrival, departure, adults: 2, channel: 'PHONE' }));
  const opt = q.options.find((x: any) => x.roomType.code === 'STD' && x.plan.code === 'BAR');
  return ok(call('POST', u(w, 'reservations'), O(), { guestId: o.guestId ?? await guest(), source: 'PHONE', lines: Array.from({ length: o.rooms ?? 1 }, () => ({ quoteToken: opt.quoteToken })) }, key()), 201) as Promise<Res>;
};
const bulk = (w: W, lineIds: string[], action: unknown, h = O(), runId = randomUUID()) => call('POST', u(w, 'bulk-runs'), h, { runId, lineIds, action });
const res = (w: W, id: string) => ok(call('GET', u(w, `reservations/${id}`), O()));
const history = (id: string) => adminDb.selectFrom('reservation_history').select(['action', 'reason', 'details']).where('reservation_id', '=', id).where('action', '=', 'BULK_CHANGE').execute();
const failures = (run: any) => run.results.filter((r: any) => !r.ok).map((r: any) => [r.confirmationNo, r.code]);

describe('changing many bookings at once', () => {
  it('adds a note, changes the segment, the price and cancels, each booking as it would be alone, listing those that cannot be changed', async () => {
    const w = await hotel({ rooms: 8 });
    await setBd(w, '2026-11-05');
    const a = await book(w, '2026-11-06', '2026-11-08'), b = await book(w, '2026-11-06', '2026-11-08'), c = await book(w, '2026-11-06', '2026-11-08');
    const d = await book(w, '2026-11-05', '2026-11-07'); await checkIn(w, d, w.room['101']!);
    const e = await book(w, '2026-11-06', '2026-11-07'); await ok(call('POST', u(w, `reservations/${e.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    const two = await book(w, '2026-11-06', '2026-11-08', { rooms: 2 });
    const lines = (...r: Res[]) => r.map((x) => x.lines[0]!.id);
    const confNo = async (r: Res) => (await res(w, r.id)).confirmationNo as string;

    // who may: the right to change many bookings, and the right each change needs
    const desk = await staff(w, 'front_desk_agent'), central = await staff(w, 'central_bookings_manager');
    await code(bulk(w, lines(a), { kind: 'NOTE', text: 'Early breakfast' }, desk), 403, 'PERMISSION_DENIED');
    await code(bulk(w, lines(a), { kind: 'CHARGE', txnCode: 'MISC', amount: '100', description: 'Test' }, central), 403, 'PERMISSION_DENIED');      // no right to post charges
    await code(bulk(w, [], { kind: 'NOTE', text: 'Early breakfast' }), 400, 'VALIDATION_FAILED');
    await code(bulk(w, Array.from({ length: 101 }, () => randomUUID()), { kind: 'NOTE', text: 'x y' }), 400, 'VALIDATION_FAILED');
    await code(bulk(w, lines(a), { kind: 'DELETE' }), 400, 'VALIDATION_FAILED');

    // a note at the end of each booking's notes; a booking elsewhere is listed; the same run sent again is done once
    const v = (await res(w, a.id)).version;
    await ok(call('PATCH', u(w, `reservations/${a.id}`), O(), { notesInternal: 'Wants a quiet room', version: v }));
    await adminDb.updateTable('reservation').set({ notes_internal: 'x'.repeat(1990) }).where('id', '=', b.id).execute();
    const runId = randomUUID(); const stranger = randomUUID();
    const n1 = await ok(bulk(w, [...lines(a, b, c), stranger], { kind: 'NOTE', text: 'Wedding party: late check-out asked' }, O(), runId));
    expect(n1).toMatchObject({ id: runId, kind: 'NOTE', asked: 4, done: 2, failed: 2, status: 'DONE', params: { text: 'Wedding party: late check-out asked' } });
    expect(failures(n1)).toEqual([[null, 'NOT_FOUND'], [await confNo(b), 'NOTE_TOO_LONG']]);
    expect((await res(w, a.id)).notes.internal).toBe('Wants a quiet room\nWedding party: late check-out asked');
    expect((await res(w, c.id)).notes.internal).toBe('Wedding party: late check-out asked');
    expect(await ok(bulk(w, lines(a, b, c), { kind: 'NOTE', text: 'Wedding party: late check-out asked' }, O(), runId))).toMatchObject({ id: runId, done: 2 });
    expect((await res(w, a.id)).notes.internal).toBe('Wants a quiet room\nWedding party: late check-out asked');      // not twice
    await code(bulk(w, lines(a), { kind: 'NOTE', text: 'Someone else' }, central, runId), 409, 'RUN_ID_TAKEN');
    expect(await history(a.id)).toMatchObject([{ action: 'BULK_CHANGE', reason: 'Note added to many bookings', details: { runId, kind: 'NOTE' } }]);

    // the market segment: an unknown one is refused for each booking; one already in it is left alone
    await adminDb.updateTable('reservation').set({ market_segment: 'CORPORATE' }).where('id', '=', c.id).execute();
    const s0 = await ok(bulk(w, lines(a, c), { kind: 'SEGMENT', code: 'NO_SUCH' }));
    expect(failures(s0).map((f: any) => f[1])).toEqual(['SEGMENT_UNKNOWN', 'SEGMENT_UNKNOWN']);
    const s1 = await ok(bulk(w, lines(a, c), { kind: 'SEGMENT', code: 'CORPORATE' }, central));
    expect(s1).toMatchObject({ done: 2, failed: 0 });
    expect(s1.results.map((r: any) => r.detail)).toEqual([{ from: 'LEISURE' }, { unchanged: true }]);
    expect((await res(w, a.id)).marketSegment).toBe('CORPORATE');

    // the price of the nights to come: a stay to come from its first night, a guest in the house from tonight; an ended booking is listed
    const p = await ok(bulk(w, lines(a, d, e), { kind: 'PRICE', how: 'PCT', value: '10', reason: { code: 'CORPORATE', note: 'Wedding rate' } }));
    expect(p).toMatchObject({ done: 2, failed: 1 });
    expect(failures(p)).toEqual([[await confNo(e), 'NOT_LIVE']]);
    expect(p.results[0].detail.newTotal).toEqual({ amount: '21600.00', currency: 'PKR' });
    expect((await res(w, a.id)).lines[0].total.amount).toBe('21600.00');
    expect((await res(w, d.id)).lines[0].total.amount).toBe('21600.00');
    await code(bulk(w, lines(a), { kind: 'PRICE', how: 'PCT', value: '10' }), 400, 'VALIDATION_FAILED');         // a discount needs its reason

    // cancelling: only the rooms picked; a guest in the house cannot be cancelled
    const cx = await ok(bulk(w, [two.lines[0]!.id, ...lines(c, d)], { kind: 'CANCEL', code: 'PLANS_CHANGED', reason: 'Wedding moved to another date' }));
    expect(cx).toMatchObject({ done: 2, failed: 1 });
    expect(failures(cx)).toEqual([[await confNo(d), 'INVALID_STATE_TRANSITION']]);
    expect(cx.results[0].detail).toMatchObject({ rooms: 1, whole: false });
    expect((await res(w, two.id)).lines.map((l: any) => l.status)).toEqual(['CANCELLED', 'CONFIRMED']);
    expect((await res(w, c.id)).status).toBe('CANCELLED');

    // each booking has its own audit entry, the run one more; the runs are kept
    const upd = await adminDb.selectFrom('audit_log').select('resource_id').where('action', '=', 'reservation.update').where('resource_id', 'in', [a.id, c.id]).execute();
    expect(upd.length).toBeGreaterThanOrEqual(3);
    const trail = await adminDb.selectFrom('audit_log').select(['resource_id', 'after']).where('action', '=', 'reservation.bulk_change').where('property_id', '=', w.pid).execute();
    expect(trail.length).toBe(5);
    expect(trail.find((x) => x.resource_id === runId)!.after).toMatchObject({ kind: 'NOTE', asked: 4, done: 2, failed: 2 });
    const recent = await ok(call('GET', u(w, 'bulk-runs'), central));
    expect(recent.items.map((r: any) => r.kind)).toEqual(['CANCEL', 'PRICE', 'SEGMENT', 'SEGMENT', 'NOTE']);
    expect(recent.items[0].results).toBeUndefined();
    expect((await ok(call('GET', u(w, `bulk-runs/${runId}`), O()))).results).toHaveLength(4);
    await code(call('GET', u(w, 'bulk-runs'), desk), 403, 'PERMISSION_DENIED');
  });

  it('asks many guests for a deposit, checks the payments they began, and posts one charge to each guest in the house', async () => {
    const w = await hotel({ rooms: 8 });
    await setBd(w, '2026-11-05');
    const acct = (await ok(call('POST', '/v1/payment-accounts', K.k.OM, { kind: 'GATEWAY', name: 'PayFast', propertyId: w.pid }), 201)).id;
    const gw = new FakeGateway(); K.k.app.get<PaymentProviders>(PAYMENT_PROVIDERS).PAYFAST = gw;
    await ok(call('PUT', `/v1/payment-accounts/${acct}/gateway`, K.k.OM, { environment: 'SANDBOX', merchantId: 'M-1', securedKey: KEY }));
    const f = await book(w, '2026-11-08', '2026-11-10'), g = await book(w, '2026-11-08', '2026-11-10'), h = await book(w, '2026-11-08', '2026-11-10');
    await adminDb.updateTable('reservation').set({ deposit_required_minor: '1000000' }).where('id', 'in', [f.id, g.id]).execute();
    const central = await staff(w, 'central_bookings_manager');
    await code(bulk(w, [f.lines[0]!.id], { kind: 'DEPOSIT' }, central), 403, 'PERMISSION_DENIED');

    // a request to each guest for what their booking needs; the messages wait in the inbox for the desk to send
    const dep = await ok(bulk(w, [f, g, h].map((r) => r.lines[0]!.id), { kind: 'DEPOSIT' }));
    expect(dep).toMatchObject({ done: 2, failed: 1 });
    expect(dep.results.map((r: any) => r.ok ? r.detail.amount.amount : r.code)).toEqual(['10000.00', '10000.00', 'NOTHING_DUE']);
    const reqs = await adminDb.selectFrom('online_payment_request').select(['reservation_id', 'ref', 'automatic', 'waiting_for', 'amount_minor']).where('reservation_id', 'in', [f.id, g.id]).execute();
    expect(reqs.map((r) => [r.automatic, r.waiting_for, r.amount_minor])).toEqual([[false, 'SEND', '1000000'], [false, 'SEND', '1000000']]);
    const inbox = await ok(call('GET', u(w, 'inbox'), O()));
    expect(JSON.stringify(inbox)).toContain(f.id);
    expect(failures(await ok(bulk(w, [f.lines[0]!.id], { kind: 'DEPOSIT' })))[0][1]).toBe('ALREADY_OPEN');

    // the guest of f begins paying; asking the payment company records it; g has begun nothing
    const { token } = await ok(call('GET', u(w, `reservations/${f.id}/guest-link`), O()));
    await ok(call('POST', `/v1/guest/booking/${token}/online-payment`));
    const ref = reqs.find((r) => r.reservation_id === f.id)!.ref;
    gw.status.set(ref, { ref, state: 'PAID', providerRef: 'PF-BULK', amountMinor: 1000000n, currency: 'PKR', instrument: 'CARD' });
    const chk = await ok(bulk(w, [f, g].map((r) => r.lines[0]!.id), { kind: 'CHECK_PAYMENTS' }));
    expect(chk.results.map((r: any) => r.detail)).toEqual([{ outcome: 'PAID', checked: 1 }, { outcome: 'NONE' }]);
    expect((await ok(call('GET', u(w, `reservations/${f.id}/folio`), O()))).payments).toMatchObject([{ reference: 'PF-BULK' }]);

    // one charge on the bill of each room picked whose guest is in the house
    const i = await book(w, '2026-11-05', '2026-11-07'), j = await book(w, '2026-11-05', '2026-11-07');
    await checkIn(w, i, w.room['101']!); await checkIn(w, j, w.room['102']!);
    const chg = await ok(bulk(w, [i, j, f].map((r) => r.lines[0]!.id), { kind: 'CHARGE', txnCode: 'MISC', amount: '1500', description: 'Gala dinner' }));
    expect(chg).toMatchObject({ done: 2, failed: 1 });
    expect(failures(chg).map((x: any) => x[1])).toEqual(['CHARGE_NOT_IN_HOUSE']);
    for (const [r, room] of [[i, '101'], [j, '102']] as const) {
      const bill = await ok(call('GET', u(w, `reservations/${r.id}/folio`), O()));
      expect(bill.postings.filter((x: any) => x.txnCode === 'MISC').map((x: any) => [x.description, x.amount.amount])).toEqual([[`Gala dinner (room ${room})`, '1500.00']]);
    }
    expect(await history(i.id)).toMatchObject([{ reason: 'Charged with many bookings', details: { kind: 'CHARGE', amount: '1500' } }]);
  });
});
