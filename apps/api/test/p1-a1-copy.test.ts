import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A1: copying a booking (register 04.15).
const K = p1Kit('cpy');
const { call, ok, code, key, hotel, u, setBd, book, detail, staff } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());

describe('copying a booking', () => {
  it('prices the copy afresh, takes no money across, and records the copy on both bookings', async () => {
    const w = await hotel(); await setBd(w, '2026-11-01');
    const a = await book(w, { arrival: '2026-11-05', departure: '2026-11-07', extra: { notesInternal: 'Quiet room please' } });
    await ok(call('POST', u(w, `reservations/${a.id}/payments`), K.k.O, { kind: 'DEPOSIT', method: 'BANK_TRANSFER', amount: '5000', reference: 'TRF-1', counterparty: 'HBL' }, key()), 201);
    const q = (await ok(call('POST', u(w, 'quotes'), K.k.O, { arrival: '2026-11-20', departure: '2026-11-23', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
    const c = await ok(call('POST', u(w, 'reservations'), K.k.O, { guestId: a.guest.id, source: 'PHONE', lines: [{ quoteToken: q }], copiedFrom: a.id, notesInternal: 'Quiet room please' }, key()), 201);
    expect(c.id).not.toBe(a.id);
    expect(c.lines[0].nights).toBe(3);
    expect(c.lines[0].total.amount).toBe('36000.00');
    expect(c.guarantee.depositPaid.amount).toBe('0.00');
    expect(c.history.find((h: any) => h.action === 'COPIED_FROM').details.confirmationNo).toBe(a.confirmationNo);
    const a2 = await detail(w, a.id);
    expect(a2.history.find((h: any) => h.action === 'COPIED_TO').details.reservationId).toBe(c.id);
    const pays = await K.adminDb.selectFrom('payment as p').innerJoin('folio as f', 'f.id', 'p.folio_id').select(['f.reservation_id']).where('f.reservation_id', 'in', [a.id, c.id]).execute();
    expect(pays.map((p) => p.reservation_id)).toEqual([a.id]);         // the deposit stays with the original
  });

  it('refuses a copy of a booking at another property, and needs the right to make bookings', async () => {
    const w = await hotel(); const x = await hotel();
    const a = await book(x);
    const q = (await ok(call('POST', u(w, 'quotes'), K.k.O, { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
    await code(call('POST', u(w, 'reservations'), K.k.O, { guestId: a.guest.id, source: 'PHONE', lines: [{ quoteToken: q }], copiedFrom: a.id }, key()), 404, 'COPY_SOURCE_NOT_FOUND');
    const hk = await staff(w, 'housekeeper');
    const r = await call('POST', u(w, 'reservations'), hk, { guestId: a.guest.id, source: 'PHONE', lines: [{ quoteToken: q }], copiedFrom: a.id }, key());
    expect(r.statusCode).toBe(403);
  });
});
