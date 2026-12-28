import { describe, expect, it } from 'vitest';
import { lanes } from './Rack.js';

const u = (lineId: string, arrival: string, departure: string) => ({ lineId, reservationId: lineId, confirmationNo: lineId, roomTypeId: 't', arrival, departure, status: 'CONFIRMED', guestName: lineId, atRisk: false });
const ids = (rows: ReturnType<typeof u>[]) => lanes(rows).map((l) => l.map((x) => x.lineId));

describe('bookings without a room on the calendar', () => {
  it('share a line when one leaves on the day the next arrives, and never when they share a night', () => {
    expect(ids([])).toEqual([]);
    expect(ids([u('b', '2026-12-30', '2027-01-02'), u('a', '2026-12-28', '2026-12-30')])).toEqual([['a', 'b']]);
    expect(ids([u('a', '2026-12-28', '2026-12-31'), u('b', '2026-12-30', '2027-01-02')])).toEqual([['a'], ['b']]);
    expect(ids([u('a', '2026-12-28', '2026-12-29'), u('b', '2026-12-28', '2027-01-04'), u('c', '2026-12-29', '2026-12-30'), u('d', '2027-01-04', '2027-01-05')])).toEqual([['a', 'c', 'd'], ['b']]);
  });
});
