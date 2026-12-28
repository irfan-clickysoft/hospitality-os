import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { zonedToUtcMs } from '@hos/domain-types';
import { chargedUntil, leavingChoices, leavingDate } from '../src/folio/leaving-date.js';
import { addUser, adminDb, as, assignRole, createTestApp, provision, testClock } from './harness.js';

// Guests who check out in the morning while last night's audit has not been run yet: the business date is still yesterday's, and the night they slept is on the bill all the same.
const TZ = 'Asia/Karachi';
const ms = (date: string, time: string) => zonedToUtcMs(date, time, TZ);
const iso = (date: string, time: string) => new Date(ms(date, time)).toISOString();

describe('the date a guest leaves on', () => {
  const stay = { timezone: TZ, arrival: '2026-11-05', bookedAt: iso('2026-10-20', '15:00'), checkedInAt: iso('2026-11-05', '15:00'), checkedInBusinessDate: '2026-11-05' };
  it('is the business date until midnight, and the calendar date after it while the night audit is late', () => {
    expect(leavingDate({ ...stay, businessDate: '2026-11-07', now: ms('2026-11-07', '09:00') })).toBe('2026-11-07');
    expect(leavingDate({ ...stay, businessDate: '2026-11-07', now: ms('2026-11-07', '23:59') })).toBe('2026-11-07');
    expect(leavingDate({ ...stay, businessDate: '2026-11-07', now: ms('2026-11-08', '00:30') })).toBe('2026-11-08');
    expect(leavingDate({ ...stay, businessDate: '2026-11-07', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');
    expect(leavingDate({ ...stay, businessDate: '2026-11-08', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');           // the audit has been run: the same day
    expect(leavingDate({ ...stay, businessDate: '2026-11-08', now: ms('2026-11-07', '22:00') })).toBe('2026-11-08');           // a day closed early
    expect(leavingDate({ ...stay, businessDate: '2026-11-06', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');           // two audits missed
  });
  it('a guest who arrived after midnight, or in the morning on a booking for the day before, still pays for the last night', () => {
    expect(leavingDate({ ...stay, checkedInAt: iso('2026-11-06', '00:30'), businessDate: '2026-11-07', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');
    expect(leavingDate({ ...stay, bookedAt: iso('2026-11-06', '00:20'), checkedInAt: iso('2026-11-06', '00:30'), businessDate: '2026-11-07', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');
    expect(leavingDate({ ...stay, checkedInAt: iso('2026-11-06', '08:00'), businessDate: '2026-11-07', now: ms('2026-11-08', '09:00') })).toBe('2026-11-08');
  });
  it('a branch that was behind when the guest walked in does not charge its own backlog', () => {
    const walkIn = { ...stay, bookedAt: iso('2026-11-10', '15:00'), checkedInAt: iso('2026-11-10', '15:05') };                 // walked in on the 10th, on the books from the 5th
    expect(leavingDate({ ...walkIn, businessDate: '2026-11-05', now: ms('2026-11-10', '20:00') })).toBe('2026-11-05');
    expect(leavingDate({ ...walkIn, businessDate: '2026-11-05', now: ms('2026-11-11', '09:00') })).toBe('2026-11-06');          // one night slept, one charged
    expect(leavingDate({ ...walkIn, businessDate: '2026-11-11', now: ms('2026-11-11', '09:00') })).toBe('2026-11-11');
    expect(leavingDate({ ...walkIn, byCalendar: true, businessDate: '2026-11-05', now: ms('2026-11-11', '09:00') })).toBe('2026-11-11');      // since stays are dated by the calendar, its first night is right
    const inHouse = { ...stay, bookedAt: iso('2026-11-10', '12:00'), checkedInAt: iso('2026-11-10', '12:05'), checkedInBusinessDate: '2026-11-10' };   // already in the house when the hotel started on the system
    expect(leavingDate({ ...inHouse, businessDate: '2026-11-11', now: ms('2026-11-12', '09:00') })).toBe('2026-11-12');
  });
  it('charges at least one night and never past the booked departure, and offers only the dates that change the bill', () => {
    const l = { arrival: '2026-11-05', departure: '2026-11-08' };
    expect(chargedUntil('2026-11-05', l)).toBe('2026-11-06'); expect(chargedUntil('2026-11-07', l)).toBe('2026-11-07'); expect(chargedUntil('2026-11-09', l)).toBe('2026-11-08');
    expect(leavingChoices('2026-11-08', '2026-11-07', l)).toEqual(['2026-11-08', '2026-11-07']);
    expect(leavingChoices('2026-11-08', '2026-11-06', l)).toEqual(['2026-11-08', '2026-11-07', '2026-11-06']);
    expect(leavingChoices('2026-11-07', '2026-11-07', l)).toEqual(['2026-11-07']);
    expect(leavingChoices('2026-11-06', '2026-11-05', l)).toEqual(['2026-11-06']);                                               // the first night is always charged
    expect(leavingChoices('2026-11-09', '2026-11-08', l)).toEqual(['2026-11-08']);
  });
});

let app: NestFastifyApplication;
let T: Awaited<ReturnType<typeof provision>>;
let O: Record<string, string>, OM: Record<string, string>;
let n = 0;
const call = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, headers: Record<string, string>, body?: unknown, extra: Record<string, string> = {}) =>
  app.inject({ method, url, headers: { ...headers, ...extra }, payload: body as object | undefined });
const ok = async (r: Promise<any>, status = 200) => { const x = await r; expect(x.statusCode, x.body).toBe(status); return x.json(); };
const code = async (r: Promise<any>, status: number, c: string) => { const x = await r; expect(x.statusCode, x.body).toBe(status); expect(x.json().code).toBe(c); return x.json(); };
const key = () => ({ 'idempotency-key': `mc-${++n}-${Date.now()}` });
const at = (date: string, time: string) => testClock.set(ms(date, time));

beforeAll(async () => { app = await createTestApp(); T = await provision(app, 'morning'); O = as(T.tenantId, T.ownerUserId); OM = as(T.tenantId, T.ownerUserId, { mfa: true }); });
afterAll(async () => { await app.close(); testClock.reset(); });
beforeEach(() => testClock.reset());

/** A branch with four rooms at 12,000 a night, and its people. */
async function branch() {
  const pid = (await call('POST', '/v1/properties', O, { legalEntityId: T.legalEntityId, code: `MC${++n}`, name: `Morning ${n}` })).json().id as string;
  const rt = (await call('POST', `/v1/properties/${pid}/room-types`, O, { code: 'STD', name: 'Standard', maxAdults: 3, maxChildren: 2, maxOccupancy: 4, baseOccupancy: 2 })).json().id as string;
  await call('POST', `/v1/properties/${pid}/rooms/bulk`, O, { roomTypeId: rt, from: 101, to: 104 });
  await call('POST', `/v1/properties/${pid}/go-live`, O, { openingBusinessDate: '2026-11-01' });
  const rules = { cancellationRule: { freeUntilHoursBefore: 72, feeType: 'NIGHTS', feeValue: 1 }, noShowRule: { feeType: 'NIGHTS', feeValue: 1 }, depositRule: { type: 'NIGHTS', value: 1, dueWithinHours: 24 } };
  const bar = (await call('POST', `/v1/properties/${pid}/rate-plans`, O, { code: 'BAR', name: 'BAR', residency: 'RESIDENT', ...rules })).json().id as string;
  await call('PUT', `/v1/properties/${pid}/rate-plans/${bar}/base-rates`, O, { items: [{ roomTypeId: rt, amount: '12000', extraAdult: '3000', extraChild: '1500' }] });
  const rooms = (await call('GET', `/v1/properties/${pid}/rooms`, O)).json().items as Array<{ id: string; number: string }>;
  const person = async (role: string) => { const id = await addUser(T.tenantId, `${role}${++n}@morning.test`); await assignRole(T.tenantId, id, role, 'PROPERTY', pid); return id; };
  const desk = await person('front_desk_agent'); const gm = await person('general_manager');
  // the manager has just entered a code from their authenticator; gmNoCode is the same person without one
  return { pid, room: Object.fromEntries(rooms.map((r) => [r.number, r.id])) as Record<string, string>, desk: as(T.tenantId, desk), gm: as(T.tenantId, gm, { mfa: true }), gmNoCode: as(T.tenantId, gm) };
}
type B = Awaited<ReturnType<typeof branch>>;
const u = (b: B, tail: string) => `/v1/properties/${b.pid}/${tail}`;
const setBd = (b: B, d: string) => adminDb.updateTable('property').set({ business_date: d }).where('id', '=', b.pid).execute();
const patch = async (b: B, body: Record<string, unknown>) => ok(call('PATCH', `/v1/properties/${b.pid}`, O, { ...body, version: (await ok(call('GET', `/v1/properties/${b.pid}`, O))).version }));
type G = { id: string; line: string };
/** A guest in the house from the 5th (three nights unless said otherwise), checked in at 3 pm, who has paid `paid`. */
async function guest(b: B, o: { departure?: string; paid?: string; room?: string; time?: string } = {}): Promise<G> {
  await setBd(b, '2026-11-05'); at('2026-11-05', o.time ?? '15:00');
  const q = (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-05', departure: o.departure ?? '2026-11-08', adults: 2 })).json();
  const g = await ok(call('POST', '/v1/guests', O, { fullName: `Sleeper ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
  const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: g.id, source: 'PHONE', lines: [{ quoteToken: q.options[0].quoteToken }] }, key()), 201);
  const res = { id: r.id as string, line: r.lines[0].id as string };
  await ok(call('POST', u(b, `reservations/${res.id}/rooms/${res.line}/check-in`), O, { roomId: b.room[o.room ?? '101'], occupants: [{ fullName: 'Sleeper', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }] }));
  if (o.paid) await pay(b, res, o.paid);
  return res;
}
const pay = (b: B, g: G, amount: string) => ok(call('POST', u(b, `reservations/${g.id}/payments`), b.desk, { method: 'CARD_SLIP', amount, reference: `RRN${++n}${Date.now()}`, approvalCode: 'AB12' }, key()), 201);
const checkOut = (b: B, g: G, body: Record<string, unknown> = {}, h = b.desk) => call('POST', u(b, `reservations/${g.id}/rooms/${g.line}/check-out`), h, body);
const folio = (b: B, g: G) => ok(call('GET', u(b, `reservations/${g.id}/folio`), O));
const nightsOn = (f: any) => f.postings.filter((p: any) => p.txnCode === 'ROOM' && !p.reversed).map((p: any) => [p.description, p.businessDate]);
const audit = (b: B, body: Record<string, unknown> = {}) => ok(call('POST', u(b, 'night-audit/runs'), O, body));
const details = async (g: G) => (await adminDb.selectFrom('reservation_history').select('details').where('reservation_id', '=', g.id).where('action', '=', 'CHECK_OUT_DETAILS').executeTakeFirstOrThrow()).details as Record<string, any>;
/** The morning of the 8th, with the audit of the 7th still to be run. */
const morning = async (b: B, time = '09:00') => { await setBd(b, '2026-11-07'); at('2026-11-08', time); };

describe('checking out in the morning before the night audit', () => {
  it('a guest leaving on the booked date pays every night slept, needs no reason, and is not marked as leaving early', async () => {
    const b = await branch(); const g = await guest(b, { paid: '36000' }); await morning(b);
    const f = await folio(b, g);
    expect(f.projection).toMatchObject({ balanceLeavingToday: { amount: '0.00' }, leavingTodayDue: { amount: '36000.00' } });
    expect(f.projection.rooms[0]).toMatchObject({ leavesOn: '2026-11-08', leaveChoices: [{ date: '2026-11-08', nights: 3, due: { amount: '36000.00' } }, { date: '2026-11-07', nights: 2, due: { amount: '24000.00' } }] });
    const out = await ok(checkOut(b, g));
    expect(out.checkOut).toMatchObject({ earlyDeparture: false, originalDeparture: null, overstayNights: 0, leftOn: '2026-11-08', folio: { closed: true, balance: { amount: '0.00' } } });
    expect(out.lines[0]).toMatchObject({ status: 'CHECKED_OUT', departure: '2026-11-08' });
    expect(nightsOn(await folio(b, g))).toEqual([['Room 2026-11-05', '2026-11-07'], ['Room 2026-11-06', '2026-11-07'], ['Room 2026-11-07', '2026-11-07']]);
    const rep = await ok(call('GET', u(b, 'insights/checkouts?from=2026-11-08&to=2026-11-08'), O));                          // the day they left, counted from 6 AM, as arrivals are
    expect(rep.rows).toEqual([expect.objectContaining({ how: 'On the day', change: '', nights: 3 })]);
  });

  it('a guest who has paid for all but last night cannot leave without paying it: the case that lost a night', async () => {
    const b = await branch(); const g = await guest(b, { paid: '24000' }); await morning(b);
    expect((await code(checkOut(b, g, { reason: 'Leaving' }), 409, 'BALANCE_DUE')).balance.amount).toBe('12000.00');
    await pay(b, g, '12000');
    expect((await ok(checkOut(b, g))).checkOut.folio.closed).toBe(true);
  });

  it('comes to the same bill as after the audit', async () => {
    const totals: string[] = [];
    for (const audited of [false, true]) {
      const b = await branch(); const g = await guest(b); await setBd(b, '2026-11-07'); at('2026-11-08', '08:00');
      if (audited) await audit(b);
      totals.push((await folio(b, g)).projection.balanceLeavingToday.amount);
    }
    expect(totals).toEqual(['36000.00', '36000.00']);
  });

  it('a guest leaving days before the booked date pays up to and including last night, and gives a reason', async () => {
    const b = await branch(); const g = await guest(b, { departure: '2026-11-10', paid: '36000' }); await morning(b);
    await code(checkOut(b, g), 422, 'REASON_REQUIRED');
    const out = await ok(checkOut(b, g, { reason: 'Flight moved forward' }));
    expect(out.checkOut).toMatchObject({ earlyDeparture: true, originalDeparture: '2026-11-10', leftOn: '2026-11-08', folio: { closed: true } });
    expect(out.lines[0].departure).toBe('2026-11-08');
  });

  it('the day then closes with the guest counted as in the house that night', async () => {
    const b = await branch(); const g = await guest(b, { paid: '36000' }); await setBd(b, '2026-11-07'); at('2026-11-08', '09:00');
    await ok(checkOut(b, g)); at('2026-11-08', '11:00'); await audit(b);
    const rep = await ok(call('GET', u(b, 'night-audit/reports/2026-11-07'), O));
    expect(rep.occupancy).toMatchObject({ roomsSold: 1 });
    expect((await adminDb.selectFrom('property').select('business_date').where('id', '=', b.pid).executeTakeFirstOrThrow()).business_date).toBe('2026-11-08');
    expect(nightsOn(await folio(b, g))).toHaveLength(3);                                                    // the audit adds nothing to a bill that is settled
  });

  it('charges the late check-out fee on that morning too', async () => {
    const b = await branch(); await patch(b, { timingFeeRule: { early: [], late: [{ upToMinutes: 180, percent: 50 }] } });
    const g = await guest(b, { paid: '36000' }); await morning(b, '14:00');                                  // two hours after the standard time
    await code(checkOut(b, g), 422, 'TIMING_FEE_DECISION_REQUIRED');
    const fee = u(b, `reservations/${g.id}/rooms/${g.line}/timing-fee`);
    expect(await ok(call('GET', `${fee}?kind=LATE_CHECKOUT`, b.desk))).toMatchObject({ applies: true, minutes: 120, suggested: { amount: '6000.00' } });
    await ok(call('POST', fee, b.desk, { kind: 'LATE_CHECKOUT', action: 'CHARGE' })); await pay(b, g, '6000');
    expect((await ok(checkOut(b, g))).checkOut.folio.closed).toBe(true);
    const rep = await ok(call('GET', u(b, 'insights/early-late?from=2026-11-08&to=2026-11-08'), O));
    expect(rep.rows).toEqual([expect.objectContaining({ kind: 'Late checkout', mins: 120, status: 'Charged' })]);
  });

  it('one room of a party leaves with its own last night on the bill', async () => {
    const b = await branch(); await setBd(b, '2026-11-05'); at('2026-11-05', '15:00');
    const q = async () => (await call('POST', u(b, 'quotes'), O, { arrival: '2026-11-05', departure: '2026-11-08', adults: 2 })).json().options[0].quoteToken;
    const who = await ok(call('POST', '/v1/guests', O, { fullName: `Party ${++n}`, phone: `0300${String(7000000 + n).slice(-7)}`, nationality: 'PK' }), 201);
    const r = await ok(call('POST', u(b, 'reservations'), O, { guestId: who.id, source: 'PHONE', lines: [{ quoteToken: await q() }, { quoteToken: await q() }] }, key()), 201);
    for (const [k, l] of r.lines.entries()) await ok(call('POST', u(b, `reservations/${r.id}/rooms/${l.id}/check-in`), O, { roomId: b.room[`10${k + 1}`], occupants: [{ fullName: 'Party', isPrimary: true, idType: 'CNIC', idNumber: '3520212345671', nationality: 'PK' }] }));
    await morning(b); const one = { id: r.id, line: r.lines[0].id };
    await ok(checkOut(b, one));
    const f = await folio(b, one);
    expect(f.folio.balance.amount).toBe('36000.00'); expect(f.projection).toMatchObject({ balanceLeavingToday: { amount: '72000.00' }, balanceAtEndOfStay: { amount: '72000.00' } });
  });

  it('with two audits missed, a night the audit has not reached is still recorded on the open day', async () => {
    const b = await branch(); const g = await guest(b, { paid: '36000' }); await setBd(b, '2026-11-06'); at('2026-11-08', '09:00');
    expect((await ok(checkOut(b, g))).checkOut.folio.closed).toBe(true);
    expect(new Set(nightsOn(await folio(b, g)).map((x: string[]) => x[1]))).toEqual(new Set(['2026-11-06']));
  });

  it('nothing changes before midnight: a guest who leaves the evening before pays the nights slept', async () => {
    const b = await branch(); const g = await guest(b, { paid: '24000' }); await setBd(b, '2026-11-07'); at('2026-11-07', '21:00');
    const out = await ok(checkOut(b, g, { reason: 'Family emergency' }));
    expect(out.checkOut).toMatchObject({ earlyDeparture: true, leftOn: '2026-11-07', folio: { closed: true } });
    expect(await details(g)).not.toHaveProperty('leftOn');
  });
});

describe('a guest who had gone before last night', () => {
  it('only somebody who may change prices, with a fresh code, can take last night off, with a reason, and it is on record', async () => {
    const b = await branch(); const g = await guest(b, { paid: '24000' }); await morning(b, '07:00');
    await code(checkOut(b, g, { leftOn: '2026-11-07', reason: 'Left at 10 pm, recorded this morning' }), 403, 'PERMISSION_DENIED');
    await code(checkOut(b, g, { leftOn: '2026-11-07', reason: 'Left at 10 pm, recorded this morning' }, b.gmNoCode), 403, 'MFA_REQUIRED');   // a night off the bill is a price change: it needs a fresh code
    expect(await adminDb.selectFrom('reservation_history').select('id').where('reservation_id', '=', g.id).where('action', '=', 'CHECK_OUT_DETAILS').execute()).toHaveLength(0);   // nothing happened
    await code(checkOut(b, g, { leftOn: '2026-11-07' }, b.gm), 422, 'REASON_REQUIRED');
    await code(checkOut(b, g, { leftOn: '2026-11-06', reason: 'Left the day before' }, b.gm), 422, 'VALIDATION_FAILED');        // that day is closed
    await code(checkOut(b, g, { leftOn: '2026-11-09', reason: 'Tomorrow' }, b.gm), 422, 'VALIDATION_FAILED');
    const out = await ok(checkOut(b, g, { leftOn: '2026-11-07', reason: 'Left at 10 pm, recorded this morning' }, b.gm));
    expect(out.checkOut).toMatchObject({ earlyDeparture: true, originalDeparture: '2026-11-08', leftOn: '2026-11-07', folio: { closed: true } });
    expect(await details(g)).toMatchObject({ leftOn: '2026-11-07', businessDate: '2026-11-07', nightsTakenOff: 1 });
    expect(await adminDb.selectFrom('audit_log').select('note').where('tenant_id', '=', T.tenantId).where('action', '=', 'frontdesk.check_out').where('resource_id', '=', g.id).execute()).toEqual([{ note: 'Left at 10 pm, recorded this morning' }]);
  });

  it('naming the day it already is needs no permission, and the first night is always charged', async () => {
    const b = await branch(); const g = await guest(b, { paid: '36000' }); await morning(b);
    await ok(checkOut(b, g, { leftOn: '2026-11-08' }));
    const c = await branch(); const h = await guest(c, { departure: '2026-11-06', paid: '12000' }); at('2026-11-06', '09:00');
    expect((await folio(c, h)).projection.rooms[0].leaveChoices).toHaveLength(1);
    await code(checkOut(c, h, { leftOn: '2026-11-05', reason: 'Did not sleep here' }, c.gm), 422, 'VALIDATION_FAILED');
    expect((await ok(checkOut(c, h))).checkOut).toMatchObject({ earlyDeparture: false, folio: { closed: true } });               // a one-night guest: no reason asked
  });

  it('a day reopened because the guest had already left can still take the charged night back', async () => {
    const b = await branch(); const g = await guest(b, { paid: '24000' }); await setBd(b, '2026-11-07'); at('2026-11-07', '23:30');
    await audit(b); expect((await folio(b, g)).folio.balance.amount).toBe('12000.00');
    at('2026-11-08', '08:00'); const plan = await ok(call('GET', u(b, 'night-audit/reopen'), OM));
    const runId = (await adminDb.selectFrom('night_audit_run').select('id').where('property_id', '=', b.pid).where('status', '=', 'COMPLETED').executeTakeFirstOrThrow()).id; expect(plan.canReopen).toBe(true);
    await ok(call('POST', u(b, 'night-audit/reopen'), OM, { runId, reason: 'Guest had left at 9 pm' }));
    expect((await folio(b, g)).projection.rooms[0].leaveChoices.map((x: any) => x.date)).toEqual(['2026-11-08', '2026-11-07']);
    const out = await ok(checkOut(b, g, { leftOn: '2026-11-07', reason: 'Guest had left at 9 pm' }, b.gm));
    expect(out.checkOut.folio).toMatchObject({ closed: true, balance: { amount: '0.00' } });
  });
});

describe('short stays around midnight and on one-night bookings', () => {
  const rule = { shortStayRule: { tiers: [{ upToHours: 3, percent: 30 }, { upToHours: 6, percent: 50 }] } };
  const preview = (b: B, g: G) => ok(call('GET', u(b, `reservations/${g.id}/rooms/${g.line}/check-out-preview`), b.desk));
  it('a one-night booking is charged the share the screen shows', async () => {
    const b = await branch(); await patch(b, rule); const g = await guest(b, { departure: '2026-11-06', paid: '3600' }); at('2026-11-05', '17:00');
    expect((await preview(b, g)).options[0]).toMatchObject({ mode: 'RULE', percent: 30, charge: { amount: '3600.00' } });
    const out = await ok(checkOut(b, g, { shortStay: { mode: 'RULE' }, reason: 'Day use' }));
    expect(out.checkOut).toMatchObject({ earlyDeparture: false, shortStay: { mode: 'RULE', percent: 30, charged: { amount: '3600.00' } }, folio: { closed: true } });
    expect(out.lines[0]).toMatchObject({ departure: '2026-11-06', total: { amount: '3600.00' } });
  });
  it('a few hours across midnight follow the branch’s steps; a night’s sleep is a night', async () => {
    const b = await branch(); await patch(b, rule);
    const few = await guest(b, { departure: '2026-11-06', paid: '6000', time: '22:00' }); at('2026-11-06', '02:00');
    expect(await preview(b, few)).toMatchObject({ eligible: true, hoursStayed: 4 });
    expect((await ok(checkOut(b, few))).checkOut).toMatchObject({ shortStay: { percent: 50 }, folio: { closed: true } });
    const night = await guest(b, { departure: '2026-11-07', room: '102', paid: '12000' }); at('2026-11-06', '09:00');
    expect((await preview(b, night)).eligible).toBe(false);
    await code(checkOut(b, night, { reason: 'Leaving a day early', shortStay: { mode: 'RULE' } }), 422, 'SHORT_STAY_NOT_ELIGIBLE');
    expect((await ok(checkOut(b, night, { reason: 'Leaving a day early' }))).checkOut).toMatchObject({ shortStay: null, earlyDeparture: true, folio: { closed: true } });
  });
});
