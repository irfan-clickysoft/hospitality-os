import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { zonedToUtcMs } from '@hos/domain-types';
import { addUser, as, assignRole, testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// The desk's lists leave out the instructions, wake-up calls and messages of bookings that ended (the booking keeps them); and a housekeeping look that
// reaches the server late, through the offline queue, is compared with the front desk as it was when the attendant looked.
const K = p1Kit('ebl');
const { call, ok, at, hotel, u, setBd, book, staff, checkIn, detail } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
const looked = (d: string, t: string) => new Date(zonedToUtcMs(d, t, 'Asia/Karachi')).toISOString();
async function person(w: { pid: string }, role: string, name: string) {
  const id = await addUser(K.k.T.tenantId, `${name}@ebl.test`);
  await assignRole(K.k.T.tenantId, id, role, 'PROPERTY', w.pid);
  return as(K.k.T.tenantId, id);
}

describe('the desk\'s lists after a booking ends', () => {
  it('leave out the traces, wake-up calls and messages of a cancelled booking; the booking still shows them', async () => {
    const w = await hotel(); await setBd(w, '2026-11-04'); at('2026-11-04', '12:00');
    const keep = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' });
    const items = async (b: { id: string; lines: Array<{ id: string }> }, n: string) => ({
      trace: (await ok(call('POST', u(w, 'traces'), O(), { department: 'HOUSEKEEPING', dueDate: '2026-11-05', message: `Extra pillows ${n}`, reservationId: b.id }), 201)).id as string,
      wake: (await ok(call('POST', u(w, `reservations/${b.id}/rooms/${b.lines[0]!.id}/wake-up-calls`), O(), { date: '2026-11-06', time: '06:00' }), 201)).id as string,
      msg: (await ok(call('POST', u(w, `reservations/${b.id}/messages`), O(), { fromName: 'Mr Siddiqui', message: `Please call back ${n}` }), 201)).id as string,
    });
    const live = await items(keep, 'kept'); const gone = await items(r, 'cancelled');
    const own = await ok(call('POST', u(w, 'traces'), O(), { department: 'HOUSEKEEPING', dueDate: '2026-11-05', message: 'Polish the lobby floor' }), 201);       // no booking: stays
    await ok(call('POST', u(w, `reservations/${r.id}/cancel`), O(), { reason: 'Plans changed', code: 'PLANS_CHANGED' }));
    await setBd(w, '2026-11-05'); at('2026-11-05', '12:00');
    const hk = await staff(w, 'housekeeper');
    const traces = (await ok(call('GET', u(w, 'traces/housekeeping'), hk))).items.map((x: any) => x.id);
    expect(traces).toEqual(expect.arrayContaining([live.trace, own.id]));
    expect(traces).not.toContain(gone.trace);
    at('2026-11-06', '06:01');
    const calls = (await ok(call('GET', u(w, 'wake-up-calls'), O()))).items;
    expect(calls.find((x: any) => x.id === live.wake)?.due).toBe(true);
    expect(calls.map((x: any) => x.id)).not.toContain(gone.wake);
    const msgs = (await ok(call('GET', u(w, 'guest-messages'), O()))).items.map((x: any) => x.id);
    expect(msgs).toContain(live.msg);
    expect(msgs).not.toContain(gone.msg);
    // the cancelled booking keeps its own record of them
    expect((await ok(call('GET', u(w, `reservations/${r.id}/traces`), O()))).items.map((x: any) => x.id)).toContain(gone.trace);
    expect((await ok(call('GET', u(w, `reservations/${r.id}/wake-up-calls`), O()))).items.map((x: any) => x.id)).toContain(gone.wake);
    expect((await ok(call('GET', u(w, `reservations/${r.id}/messages`), O()))).items.map((x: any) => x.id)).toContain(gone.msg);
    expect((await detail(w, r.id)).status).toBe('CANCELLED');
  });
});

describe('a found-room look that arrives late', () => {
  it('is compared with the desk as it was when the attendant looked', async () => {
    const w = await hotel(); await setBd(w, '2026-11-05');
    const sup = await person(w, 'housekeeping_supervisor', 'ebl-sup'); const att = await person(w, 'housekeeper', 'ebl-att');
    at('2026-11-05', '10:30');
    const r = await book(w, { arrival: '2026-11-05', departure: '2026-11-07' }); await checkIn(w, r, w.room['101']!);
    at('2026-11-05', '11:00');
    const empty = await ok(call('POST', u(w, `housekeeping/rooms/${w.room['101']}/occupancy`), att, { found: 'VACANT', at: looked('2026-11-05', '10:00') }), 201);
    expect(empty).toMatchObject({ deskStatus: 'VACANT', discrepancy: null });                   // at 10:00 the desk too had the room empty
    expect((await ok(call('GET', u(w, 'housekeeping/discrepancies'), sup))).items).toEqual([]);
    const now = await ok(call('POST', u(w, `housekeeping/rooms/${w.room['101']}/occupancy`), att, { found: 'VACANT' }), 201);
    expect(now).toMatchObject({ deskStatus: 'OCCUPIED', discrepancy: 'SKIP' });                 // a look made now still disagrees with the desk
    // the other way: a guest in at 10:00 who checked out at 11:30; the 10:00 look, found in use, arrives at 12:00
    const s = await book(w, { arrival: '2026-11-05', departure: '2026-11-06' }); await checkIn(w, s, w.room['102']!);
    at('2026-11-05', '11:30');
    await ok(call('POST', u(w, `reservations/${s.id}/rooms/${s.lines[0].id}/check-out`), K.k.OM, { shortStay: { mode: 'FULL_NIGHT' }, reason: 'Guest left early', balanceReason: 'test: settled elsewhere' }));
    at('2026-11-05', '12:00');
    const used = await ok(call('POST', u(w, `housekeeping/rooms/${w.room['102']}/occupancy`), att, { found: 'OCCUPIED', at: looked('2026-11-05', '11:00') }), 201);
    expect(used).toMatchObject({ deskStatus: 'OCCUPIED', discrepancy: null });
  });
});
