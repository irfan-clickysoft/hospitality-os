import { Body, Controller, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { addDays, Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { parseRule, percentFor, share } from './short-stay.js';

/**
 * Phase 2, work package D4, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): day use (04.08).
 * A one-night booking becomes a day-use booking with the hours the guest will have the room. It costs the share of the night that the branch's short-stay
 * steps give for that many hours (the same steps a guest who leaves early on the day of arrival is charged by), or a price a manager sets. The room is held
 * for the date like any booking; once the guest has checked out the night can be sold again, as for any early departure. Changing the booking's dates
 * or room waits until day use is taken off, so a day price never ends up on a night's stay. A guest who is still in the room at the night audit is on its
 * list: taking day use off before the audit charges the full night. Once the night is on the bill, day use can no longer be set or taken off.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId!;
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use HH:MM');
const MONEY = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/);

export const SetDayUse = z.union([
  z.object({ from: HHMM, to: HHMM, amount: MONEY.optional() }).strict()
    .refine((x) => x.to > x.from, { message: 'The room is left after it is taken', path: ['to'] })
    .refine((x) => minutes(x.to) - minutes(x.from) >= 60, { message: 'A day use is at least an hour', path: ['to'] }),
  z.object({ off: z.literal(true) }).strict(),
]);
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

@Injectable()
export class DayUseService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ReservationsService) private readonly res: ReservationsService) {}

  async set(propertyId: string, id: string, lineId: string, body: unknown) {
    const i = parse(SetDayUse, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.res.prop(trx, propertyId);
      const { res, lines } = await this.res.load(trx, propertyId, id, true);
      const line = lines.find((l) => l.id === lineId);
      if (!line) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Room line not found on this reservation' });
      const arrival = String(line.arrival);
      if (!['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(line.status)) throw fail(409, 'DAY_USE_TOO_LATE', 'This stay is over');
      if (String(line.departure) !== addDays(arrival, 1)) throw fail(422, 'DAY_USE_ONE_NIGHT', 'Day use is for a booking of one night: the date the guest uses the room');
      if (arrival < String(p.business_date)) throw fail(409, 'DAY_USE_TOO_LATE', 'This date has passed');
      if (await trx.selectFrom('folio_posting').select('id').where('source_type', '=', 'ROOM_NIGHT').where('source_ref', '=', `${lineId}:${arrival}`).executeTakeFirst())
        throw fail(409, 'NIGHT_ALREADY_CHARGED', `The night of ${arrival} is already on the bill`);
      const night = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', lineId).where('business_date', '=', arrival).executeTakeFirst();
      if (!night) throw fail(409, 'NOT_LIVE', 'This booking has no night to price');
      const before = line.day_use_from ? { from: String(line.day_use_from).slice(0, 5), to: String(line.day_use_to).slice(0, 5) } : null;
      // first put back what an earlier day use took off: the night as booked
      const oldCut = BigInt(line.day_use_cut_minor ?? 0);
      const full = BigInt(night.total_minor) + oldCut, fullDiscount = BigInt(night.discount_minor) - oldCut;
      let cut = 0n, percent: number | null = null, set: { day_use_from: string | null; day_use_to: string | null; day_use_cut_minor: string | null };
      if ('off' in i) {
        if (!before) return { lineId, dayUse: null, total: fmt(line.total_minor, res.currency) };
        set = { day_use_from: null, day_use_to: null, day_use_cut_minor: null };
      } else {
        let target: bigint;
        if (i.amount !== undefined) {
          await this.res.requirePermission(me(), 'reservation.override_rate', propertyId);
          target = Money.parse(i.amount, res.currency).minor;
          if (target > full) throw fail(422, 'VALIDATION_FAILED', 'The day price cannot be more than the night', { field: 'amount' });
        } else {
          const prop = await trx.selectFrom('property').select('short_stay_rule').where('id', '=', propertyId).executeTakeFirstOrThrow();
          const rule = parseRule(prop.short_stay_rule);
          if (!rule) throw fail(422, 'DAY_USE_NO_RULE', 'This branch has no short-stay steps, so there is no day price. Set them in the property settings, or give the price.');
          percent = percentFor(rule, (minutes(i.to) - minutes(i.from)) / 60);
          if (percent >= 100) throw fail(422, 'DAY_USE_FULL_NIGHT', 'For that many hours the branch charges the full night. Choose fewer hours, or give the price.');
          target = share(full, percent);
        }
        cut = full - target;
        set = { day_use_from: i.from, day_use_to: i.to, day_use_cut_minor: cut.toString() };
      }
      await trx.updateTable('stay_night').set({ discount_minor: (fullDiscount + cut).toString(), total_minor: (full - cut).toString() })
        .where('reservation_room_id', '=', lineId).where('business_date', '=', arrival).execute();
      const s = (await sql<{ gross: string; disc: string; total: string }>`SELECT coalesce(sum(room_minor + extras_minor),0)::text AS gross, coalesce(sum(discount_minor),0)::text AS disc,
        coalesce(sum(total_minor),0)::text AS total FROM stay_night WHERE reservation_room_id = ${lineId}`.execute(trx)).rows[0]!;
      const deposit = BigInt(line.deposit_due_minor ?? 0), total = BigInt(s.total);
      await trx.updateTable('reservation_room').set({ ...set, subtotal_minor: s.gross, discount_minor: s.disc, total_minor: s.total,
        ...(deposit > total ? { deposit_due_minor: s.total } : {}), version: sql`version + 1` } as never).where('id', '=', lineId).execute();
      const after = set.day_use_from ? { from: set.day_use_from, to: set.day_use_to, percent, price: fmt(full - cut, res.currency).amount } : null;
      await this.res.history(trx, propertyId, id, { lineId, action: 'DAY_USE', details: { before, after } });
      await this.audit.record(trx, { action: 'reservation.day_use', resourceType: 'reservation', resourceId: id, propertyId, before: { dayUse: before, total: fmt(line.total_minor, res.currency).amount }, after: { dayUse: after, total: fmt(total, res.currency).amount } });
      return { lineId, dayUse: after ? { from: after.from, to: after.to, percent, price: fmt(full - cut, res.currency) } : null, total: fmt(total, res.currency) };
    });
  }
}

const fmt = (minor: string | number | bigint, currency: string) => ({ amount: Money.ofMinor(BigInt(minor), currency).toDecimalString(), currency });

@Controller('v1/properties/:propertyId')
export class DayUseController {
  constructor(@Inject(DayUseService) private readonly svc: DayUseService) {}
  @Put('reservations/:id/rooms/:lineId/day-use') @RequirePermission('reservation.modify', P)
  set(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Param('lineId', new ParseUUIDPipe()) lineId: string, @Body() b: unknown) {
    return this.svc.set(pid, id, lineId, b);
  }
}
