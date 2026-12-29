import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { testClock } from './harness.js';
import { p1Kit } from './p1-kit.js';

// Phase 1, work package A6: one screen that prices a stay at every branch (27.01, 27.05), booking any of them and moving a booking between branches with its
// guest, notes and deposit (27.06); the right to book is checked at each branch.
const K = p1Kit('cro');
const { call, ok, code, at, hotel, u, setBd, book, staff, guest, key, detail } = K;
beforeAll(K.setup);
afterAll(K.teardown);
beforeEach(() => testClock.reset());
const O = () => K.k.O;
type W = Awaited<ReturnType<typeof hotel>>;
const central = (h: Record<string, string>, body: Record<string, unknown>) => ok(call('POST', '/v1/central/quotes', h, body));

describe('central reservations across branches', () => {
  it('prices a stay at every branch the person may book at, side by side, and books any of them from the same screen', async () => {
    const a = await hotel({ rate: '12000' }); const b = await hotel({ rate: '9000' });
    for (const w of [a, b]) await setBd(w, '2026-11-05');
    at('2026-11-05', '10:00');
    const all = await central(O(), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, propertyIds: [a.pid, b.pid] });
    expect(all.branches.map((x: any) => x.id)).toEqual(expect.arrayContaining([a.pid, b.pid]));
    const at_ = (w: W) => all.branches.find((x: any) => x.id === w.pid);
    expect(at_(a).options[0].totalExTax.amount).toBe('24000.00');
    expect(at_(b).options[0].totalExTax.amount).toBe('18000.00');
    // the cheaper branch is booked from the same quote
    const r = await ok(call('POST', u(b, 'reservations'), O(), { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: at_(b).options[0].quoteToken }] }, key()), 201);
    expect(r.confirmationNo).toBeTruthy();
    // a branch that cannot price the stay says why, the others still answer
    await setBd(a, '2026-11-06');
    const later = await central(O(), { arrival: '2026-11-05', departure: '2026-11-07', adults: 2, propertyIds: [a.pid, b.pid] });
    expect(later.branches.find((x: any) => x.id === a.pid).problem).toBeTruthy();
    expect(later.branches.find((x: any) => x.id === b.pid).options.length).toBeGreaterThan(0);

    // a desk agent of branch A sees only A; booking B is refused at B
    await setBd(a, '2026-11-05');
    const desk = await staff(a, 'front_desk_agent');
    const mine = await central(desk, { arrival: '2026-11-05', departure: '2026-11-07', adults: 2 });
    expect(mine.branches.map((x: any) => x.id)).toEqual([a.pid]);
    expect(mine.withoutRights).toBeGreaterThan(0);
    expect((await call('POST', u(b, 'reservations'), desk, { guestId: await guest(), source: 'PHONE', lines: [{ quoteToken: at_(b).options[0].quoteToken }] }, key())).statusCode).toBe(403);
  });

  it('moves a booking to another branch with its guest, notes, alerts and deposit; the old booking ends without a fee and the books show one branch owing the other', async () => {
    const a = await hotel({ rate: '12000' }); const b = await hotel({ rate: '9000' });
    for (const w of [a, b]) await setBd(w, '2026-11-05');
    at('2026-11-05', '10:00');
    await ok(call('POST', '/v1/finance/accounts/starter', K.k.OM));
    await ok(call('POST', '/v1/finance/pms/enable', K.k.OM, { from: '2026-11-01' }));
    const g = await guest({ fullName: 'Nadia Hussain' });
    const r = await book(a, { arrival: '2026-11-08', departure: '2026-11-10', guestId: g });
    await ok(call('PATCH', u(a, `reservations/${r.id}`), O(), { notesInternal: 'Prefers a quiet room', specialRequests: 'Extra pillows', version: (await detail(a, r.id)).version }));
    await ok(call('POST', u(a, `reservations/${r.id}/alerts`), O(), { moment: 'CHECK_IN', message: 'Collect the balance in cash' }), 201);
    await ok(call('POST', u(a, 'cashier/sessions'), O(), { openingFloat: '0' }), 201);
    await ok(call('POST', u(a, `reservations/${r.id}/payments`), O(), { method: 'CASH', amount: '5000', kind: 'DEPOSIT' }, key()), 201);
    const qb = (await ok(call('POST', u(b, 'quotes'), O(), { arrival: '2026-11-08', departure: '2026-11-10', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
    const qbWrong = (await ok(call('POST', u(b, 'quotes'), O(), { arrival: '2026-11-08', departure: '2026-11-11', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
    const move = (body: Record<string, unknown>, h = O()) => call('POST', u(a, `reservations/${r.id}/move-branch`), h, body, key());
    const line = r.lines[0].id;
    // only someone who may book at the new branch can move a booking there
    const deskA = await staff(a, 'front_desk_agent');
    await code(move({ toPropertyId: b.pid, lines: [{ lineId: line, quoteToken: qb }], reason: 'Guest prefers the other branch' }, deskA), 403, 'NO_RIGHTS_AT_BRANCH');
    // a move keeps the dates
    await code(move({ toPropertyId: b.pid, lines: [{ lineId: line, quoteToken: qbWrong }], reason: 'Guest prefers the other branch' }), 422, 'LINES_MISMATCH');
    await code(move({ toPropertyId: a.pid, lines: [{ lineId: line, quoteToken: qb }], reason: 'Same' }), 422, 'SAME_BRANCH');

    const m = await ok(call('POST', u(a, `reservations/${r.id}/move-branch`), O(), { toPropertyId: b.pid, lines: [{ lineId: line, quoteToken: qb }], reason: 'Guest prefers the other branch' }, key()));
    expect(m.deposit.amount).toBe('5000.00');
    const old = await detail(a, r.id);
    expect(old.status).toBe('CANCELLED');
    expect(old.cancelReason).toContain(`as ${m.to.confirmationNo}`);
    expect((await K.adminDb.selectFrom('reservation_room').select('cancel_code').where('id', '=', line).executeTakeFirstOrThrow()).cancel_code).toBe('MOVED_BRANCH');
    const nu = await detail(b, m.to.reservationId);
    expect(nu.guest.id).toBe(g);
    expect(nu.notes).toMatchObject({ internal: 'Prefers a quiet room', specialRequests: 'Extra pillows' });
    expect(nu.lines[0]).toMatchObject({ arrival: '2026-11-08', departure: '2026-11-10' });
    expect(nu.guarantee.depositPaid.amount).toBe('5000.00');
    expect((await ok(call('GET', u(b, `reservations/${nu.id}/alerts`), O()))).items.map((x: any) => x.message)).toEqual(['Collect the balance in cash']);
    // the money: off the old bill, onto the new one; no fee, nothing owed at the old branch
    const fa = await ok(call('GET', u(a, `reservations/${r.id}/folio`), O()));
    expect(fa.folio.balance.amount).toBe('0.00');
    expect(fa.postings.some((p: any) => p.txnCode === 'CANCEL_FEE')).toBe(false);
    const fb = await ok(call('GET', u(b, `reservations/${nu.id}/folio`), O()));
    expect(fb.folio.balance.amount).toBe('-5000.00');
    // the moved deposit is one amount on two bills: neither half can be taken off on its own
    for (const [w, f] of [[a, fa], [b, fb]] as const) {
      const half = f.postings.find((p: any) => p.sourceType === 'BRANCH_MOVE'); expect(half, 'the bill shows the moved deposit').toBeTruthy();
      for (const what of ['reverse', 'corrections']) await code(call('POST', u(w, `folios/${f.folio.id}/postings/${half.id}/${what}`), K.k.OM, { reason: 'Taken off by mistake' }), 422, 'USE_BRANCH_MOVE');
    }
    // each history points to the other
    const ha = (await detail(a, r.id)).history.find((h: any) => h.action === 'MOVED_TO_BRANCH');
    const hb = nu.history.find((h: any) => h.action === 'MOVED_FROM_BRANCH');
    expect(ha.details.confirmationNo).toBe(nu.confirmationNo); expect(hb.details.confirmationNo).toBe(r.confirmationNo);
    // the books: branch A owes branch B the deposit, and both sides agree
    const mx = await ok(call('GET', '/v1/finance/interbranch/matrix?to=2026-11-30', K.k.OM));
    const pair = mx.rows.find((x: any) => [x.aId, x.bId].sort().join() === [a.pid, b.pid].sort().join());
    expect(pair).toMatchObject({ status: 'AGREE' });
    expect([pair.aBooks, pair.bBooks].sort()).toEqual(['-5000.00', '5000.00']);
    // a booking whose guest is in the house does not move
    const r2 = await book(a, { arrival: '2026-11-05', departure: '2026-11-06' });
    await K.checkIn(a, r2, a.room['102']!);
    const q2 = (await ok(call('POST', u(b, 'quotes'), O(), { arrival: '2026-11-05', departure: '2026-11-06', adults: 2, channel: 'PHONE' }))).options[0].quoteToken as string;
    await code(call('POST', u(a, `reservations/${r2.id}/move-branch`), O(), { toPropertyId: b.pid, lines: [{ lineId: r2.lines[0].id, quoteToken: q2 }], reason: 'Too late' }, key()), 409, 'NOT_MOVABLE');
  });
});
