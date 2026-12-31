import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import { addDays, civilDateIn, hoursBeforeArrival } from '@hos/domain-types';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { fmt } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { openFood } from '../fnb/open-food.js';
import { openLaundry } from '../housekeeping/guest-laundry.js';
import { FrontDeskService } from '../front-desk/front-desk.service.js';
import { CheckOut, Occupants } from '../front-desk/schemas.js';
import { readGuestInfo } from '../property-setup/guest-info.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import type { StoredGuest } from './pre-checkin.js';
import { GuestPricing } from './pricing.js';

/**
 * Phase 2, work package D3, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the guest checks in and out on their booking page, where the
 * branch offers it (Guest information).
 *
 * Check-in (22.06): on the arrival day, from the check-in time, for a booking of one room that the guest pays for themselves, once the desk has
 * checked the details and ID photos they sent, nothing is left to pay and the room given to them is clean. Guests from abroad register at the
 * desk (the Foreigners Act record), as does anything the check-in itself refuses: a compliance rule, an incomplete registration card. The
 * desk gets a task to hand over the key.
 *
 * Check-out (06.23, 22.10): on the day they leave, once nothing is left to pay; the room is marked for cleaning and the desk gets a task to
 * collect the key. Anything the check-out refuses (food not on the bill, a late check-out fee) sends them to the desk.
 */
type Trx = Transaction<DB>;
type Why = 'NOT_YET' | 'DETAILS' | 'DETAILS_CHECK' | 'ROOM' | 'PAY' | 'DESK';
export interface Ready { ready: boolean; why: Why | null; on?: string; from?: string; owed?: { amount: string; currency: string } }
type Prop = { id: string; business_date: unknown; timezone: string; check_in_time: unknown; check_out_time: unknown; guest_info: unknown };
type Line = Selectable<DB['reservation_room']>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const LIVE = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];
const READY_ROOM = ['CLEAN', 'INSPECTED'];
const IN_WORDS: Record<Why, string> = {
  NOT_YET: 'Check-in opens on the day you arrive, at the check-in time.', DETAILS: 'Send your details and ID first.', DETAILS_CHECK: 'The hotel is still checking the details you sent.',
  ROOM: 'Your room is being got ready.', PAY: 'Please pay what is left on your booking first.', DESK: 'Please check in at the front desk.',
};
const OUT_WORDS: Record<Why, string> = {
  NOT_YET: 'Check-out opens on the day you leave.', DETAILS: '', DETAILS_CHECK: '', ROOM: '', PAY: 'Please pay what is left on your bill first.', DESK: 'Please check out at the front desk.',
};

@Injectable()
export class GuestSelfService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CLOCK) private readonly clock: ClockLike, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(FrontDeskService) private readonly desk: FrontDeskService, @Inject(GuestPricing) private readonly pricing: GuestPricing) {}

  private prop(trx: Trx, id: string) {
    return trx.selectFrom('property').select(['id', 'business_date', 'timezone', 'check_in_time', 'check_out_time', 'guest_info']).where('id', '=', id).executeTakeFirstOrThrow();
  }

  /** For the booking page: whether the guest can check in or out now and, if not yet, why. Null where the branch does not offer it or it does not apply. */
  async forPage(trx: Trx, r: Selectable<DB['reservation']>, lines: Line[]) {
    const p = await this.prop(trx, r.property_id);
    const info = readGuestInfo(p.guest_info);
    if (!info.selfCheckIn && !info.selfCheckOut) return null;
    const checkIn = info.selfCheckIn ? await this.inReady(trx, r, lines, p) : null;
    const checkOut = info.selfCheckOut ? await this.outReady(trx, r, lines, p) : null;
    return checkIn || checkOut ? { checkIn, checkOut } : null;
  }

  private async inReady(trx: Trx, r: Selectable<DB['reservation']>, lines: Line[], p: Prop): Promise<Ready | null> {
    if (r.status !== 'CONFIRMED') return null;
    const live = lines.filter((l) => LIVE.includes(l.status));
    if (!live.length || live.some((l) => l.status === 'CHECKED_IN')) return null;
    const bd = String(p.business_date); const arrival = live.map((l) => String(l.arrival)).sort()[0]!; const from = String(p.check_in_time).slice(0, 5);
    if (arrival > addDays(bd, 1)) return null;                                                // shown from the day before arrival
    const no = (why: Why, x: Partial<Ready> = {}): Ready => ({ ready: false, why, ...x });
    if (arrival > bd) return no('NOT_YET', { on: arrival, from });
    if (arrival < bd || live.length !== 1 || live[0]!.status !== 'CONFIRMED' || r.company_id || r.residency === 'NON_RESIDENT') return no('DESK');
    if (hoursBeforeArrival(arrival, from, p.timezone, this.clock.now()) > 0) return no('NOT_YET', { on: arrival, from });
    const pre = await trx.selectFrom('pre_checkin').select(['guests', 'checked_at']).where('reservation_id', '=', r.id).executeTakeFirst();
    if (!pre) return no('DETAILS');
    const home = await homeCountry(trx);
    if ((pre.guests as StoredGuest[]).some((g) => g.nationality && g.nationality !== home)) return no('DESK');          // registered at the desk under the Foreigners Act
    if (!pre.checked_at) return no('DETAILS_CHECK');
    const money = await this.pricing.money(trx, r, live);
    if (money.balance > 0n) return no('PAY', { owed: fmt(money.balance, r.currency) });
    const room = await trx.selectFrom('room_assignment as a').innerJoin('room as rm', 'rm.id', 'a.room_id').select(['rm.id', 'rm.hk_status', 'rm.status'])
      .where('a.assignment_ref', '=', live[0]!.id).where('a.status', '=', 'ASSIGNED').executeTakeFirst();
    if (!room || room.status !== 'ACTIVE' || !READY_ROOM.includes(room.hk_status)) return no('ROOM');
    const taken = await trx.selectFrom('room_assignment').select('id').where('room_id', '=', room.id).where('status', '=', 'IN_HOUSE').executeTakeFirst();
    if (taken) return no('ROOM');                                                             // the last guest has not left it yet
    return { ready: true, why: null };
  }

  private async outReady(trx: Trx, r: Selectable<DB['reservation']>, lines: Line[], p: Prop): Promise<Ready | null> {
    const live = lines.filter((l) => LIVE.includes(l.status));
    const inHouse = live.filter((l) => l.status === 'CHECKED_IN');
    if (!inHouse.length) return null;
    const bd = String(p.business_date); const leaves = inHouse.map((l) => String(l.departure)).sort().slice(-1)[0]!;
    if (leaves > addDays(bd, 1)) return null;                                                 // shown from the day before, like the departure instructions
    const no = (why: Why, x: Partial<Ready> = {}): Ready => ({ ready: false, why, ...x });
    const today = civilDateIn(p.timezone, this.clock.now());                                  // the night audit may not have run yet on the morning they leave
    if (today < leaves) return no('NOT_YET', { on: leaves });
    if (today > leaves || live.length !== inHouse.length || r.company_id) return no('DESK');
    const money = await this.pricing.money(trx, r, live);
    if (money.balance > 0n) return no('PAY', { owed: fmt(money.balance, r.currency) });
    if (money.balance < 0n) return no('DESK');                                                // money to give back: the desk does that
    const food = await openFood(trx, r.id, null);
    if (food.toApprove.length || food.open.length) return no('DESK');
    for (const l of inHouse) if ((await openLaundry(trx, l.id)).length) return no('DESK');     // a bag that is not back is not on the bill: the desk hands it over or cancels it
    return { ready: true, why: null };
  }

  /** The guest checks in: the people and IDs they sent become the registration card, and the desk is asked to hand over the key. */
  async checkIn(reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').selectAll().where('id', '=', reservationId).forUpdate().executeTakeFirstOrThrow();
      const p = await this.prop(trx, r.property_id);
      if (!readGuestInfo(p.guest_info).selfCheckIn) throw fail(409, 'SELF_SERVICE_OFF', 'Please check in at the front desk.');
      const lines = await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute();
      const st = await this.inReady(trx, r, lines, p);
      if (!st?.ready) throw fail(409, 'NOT_READY', IN_WORDS[st?.why ?? 'DESK'], { why: st?.why ?? 'DESK' });
      const line = lines.find((l) => l.status === 'CONFIRMED')!;
      const pre = await trx.selectFrom('pre_checkin').select(['guests', 'purpose_of_visit']).where('reservation_id', '=', reservationId).executeTakeFirstOrThrow();
      const occupants = parse(Occupants, (pre.guests as StoredGuest[]).map((g, k) => ({
        fullName: g.fullName, isPrimary: k === 0, ageGroup: g.ageGroup, ...(g.nationality ? { nationality: g.nationality } : {}), ...(k > 0 && g.relationship ? { relationship: g.relationship } : {}), ...(g.idSealed ? { fromPreCheckin: k } : {}),
      })));
      let done: Awaited<ReturnType<FrontDeskService['checkInIn']>>;
      try {
        done = await this.desk.checkInIn(trx, r.property_id, r.id, line.id, null, { occupants, purposeOfVisit: pre.purpose_of_visit, allowNotReady: false });
      } catch (e) {
        if (e instanceof HttpException && e.getStatus() < 500) throw fail(409, 'SEE_DESK', 'Please check in at the front desk: they will finish it with you.', { why: 'DESK', reason: (e.getResponse() as { code?: string }).code ?? null });
        throw e;
      }
      const bd = String(p.business_date);
      await trx.insertInto('trace').values({ tenant_id: currentTenant().tenantId, property_id: r.property_id, reservation_id: r.id, department: 'FRONT_DESK', due_date: bd, created_by: null,
        message: `Checked in on their booking page: hand over the key to room ${done.room.number}` }).execute();
      await this.audit.record(trx, { action: 'guest.self_check_in', resourceType: 'reservation', resourceId: r.id, propertyId: r.property_id, after: { room: done.room.number, occupants: done.occupants } });
      return { room: done.room.number };
    });
  }

  /** The guest checks out: every room on the booking, once nothing is left to pay; the desk is asked to collect the key. */
  async checkOut(reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').selectAll().where('id', '=', reservationId).forUpdate().executeTakeFirstOrThrow();
      const p = await this.prop(trx, r.property_id);
      if (!readGuestInfo(p.guest_info).selfCheckOut) throw fail(409, 'SELF_SERVICE_OFF', 'Please check out at the front desk.');
      const lines = await trx.selectFrom('reservation_room').selectAll().where('reservation_id', '=', reservationId).orderBy('line_no').execute();
      const st = await this.outReady(trx, r, lines, p);
      if (!st?.ready) throw fail(409, 'NOT_READY', OUT_WORDS[st?.why ?? 'DESK'] || OUT_WORDS.DESK, { why: st?.why ?? 'DESK', ...(st?.owed ? { owed: st.owed } : {}) });
      const inHouse = lines.filter((l) => l.status === 'CHECKED_IN');
      const rooms = (await sql<{ number: string }>`SELECT rm.number FROM room_assignment a JOIN room rm ON rm.tenant_id = a.tenant_id AND rm.id = a.room_id
        WHERE a.tenant_id = ${currentTenant().tenantId} AND a.assignment_ref IN (${sql.join(inHouse.map((l) => l.id))}) AND a.status = 'IN_HOUSE' ORDER BY rm.number`.execute(trx)).rows.map((x) => x.number);
      for (const l of inHouse) {
        try {
          await this.desk.checkOutTx(trx, r.property_id, r.id, l.id, null, parse(CheckOut, {}));
        } catch (e) {
          const code = e instanceof HttpException ? (e.getResponse() as { code?: string }).code : undefined;
          if (code === 'BALANCE_DUE' || code === 'WINDOW_BALANCE_DUE') throw fail(409, 'NOT_READY', OUT_WORDS.PAY, { why: 'PAY' });
          if (e instanceof HttpException && e.getStatus() < 500) throw fail(409, 'SEE_DESK', 'Please check out at the front desk: they will finish it with you.', { why: 'DESK', reason: code ?? null });
          throw e;
        }
      }
      const bd = String((await this.prop(trx, r.property_id)).business_date);
      await trx.insertInto('trace').values({ tenant_id: currentTenant().tenantId, property_id: r.property_id, reservation_id: r.id, department: 'FRONT_DESK', due_date: bd, created_by: null,
        message: `Checked out on their booking page: collect the key${rooms.length > 1 ? 's' : ''} of room${rooms.length > 1 ? 's' : ''} ${rooms.join(', ')}` }).execute();
      await this.audit.record(trx, { action: 'guest.self_check_out', resourceType: 'reservation', resourceId: r.id, propertyId: r.property_id, after: { rooms } });
      return { rooms };
    });
  }
}
