import { Body, Controller, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { depositFor, type DepositRule } from '@hos/rates';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { applyCompanyBilling } from '../companies/billing.js';
import { CompaniesService } from '../companies/companies.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService } from '../folio/folio.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { planPackageSnaps } from '../rates/packages.js';
import { RatesService } from '../rates/rates.service.js';
import { TermsService } from '../revenue-protect/terms.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { agentIdOn } from './agents.js';
import { PreviewDone, ReservationsService } from './reservations.service.js';
import { SegmentsService, defaultSegment } from './segments.js';

/**
 * US review, step 2.4 (docs/us-review/01-profiles-and-walk-in.md): the company of a booking is added, changed or taken off after it was made, also while
 * the guest is in the house. The nights still to be charged go on the company's rate and the company's billing instructions are applied. Nights already
 * on a bill, and everything else on it, stay as they are.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const fmt = (m: bigint | string | number, cur: string) => ({ amount: Money.ofMinor(BigInt(m), cur).toDecimalString(), currency: cur });

const ChangeCompany = z.object({
  companyId: z.string().uuid().nullable(),
  /** false: only the company and its billing change; every night keeps its price. */
  reprice: z.boolean().default(true),
  reason: z.string().trim().min(3).max(300),
  version: z.number().int().min(1),
}).strict();
type ChangeCompany = z.infer<typeof ChangeCompany>;

/** The guest is here already: rules about booking ahead, days of arrival and the shortest stay say nothing about the nights that are left. */
const MET_IN_HOUSE = ['BOOK_TOO_LATE', 'BOOK_TOO_EARLY', 'CLOSED_TO_ARRIVAL', 'MIN_LOS'] as const;

@Injectable()
export class CompanyChangeService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(ReservationsService) private readonly res: ReservationsService, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(FolioService) private readonly folios: FolioService, @Inject(CompaniesService) private readonly companies: CompaniesService, @Inject(SegmentsService) private readonly segments: SegmentsService,
    @Inject(TermsService) private readonly terms: TermsService, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  /** What the change would do, worked out by doing it and taking it back. */
  async preview(propertyId: string, id: string, userId: string, i: ChangeCompany) {
    await this.authz.requireCompanyChoice(userId);
    try { await this.tdb.tx(async (trx) => { throw new PreviewDone(await this.changeIn(trx, propertyId, id, userId, i)); }); }
    catch (e) { if (e instanceof PreviewDone) return e.result; throw e; }
    return null;
  }
  async change(propertyId: string, id: string, userId: string, i: ChangeCompany) {
    await this.authz.requireCompanyChoice(userId);
    return this.tdb.tx(async (trx) => { const change = await this.changeIn(trx, propertyId, id, userId, i); return { change, reservation: await this.res.detail(trx, propertyId, id) }; });
  }

  private async changeIn(trx: Trx, propertyId: string, id: string, userId: string, i: ChangeCompany) {
    const p = await this.res.prop(trx, propertyId);
    const { res, lines } = await this.res.load(trx, propertyId, id, true);
    if (res.version !== i.version) throw fail(412, 'VERSION_CONFLICT', 'This reservation was changed by someone else. Reload and try again.');
    if (!['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(res.status)) throw fail(409, 'BOOKING_CANCELLED', 'This booking is no longer open, so its company stays as it is.');
    if (res.group_id) throw fail(422, 'GROUP_BOOKING', 'A booking of a group is its group\'s company\'s. Change the company on the group.');
    if ((res.company_id ?? null) === i.companyId) throw fail(422, 'NO_CHANGE', 'The booking has that company already');
    if (i.companyId) await this.companies.assertBookable(trx, i.companyId);
    const nameOf = async (c: string | null) => (c ? (await trx.selectFrom('company').select(['id', 'name']).where('id', '=', c).executeTakeFirst()) ?? null : null);
    const was = await nameOf(res.company_id), now = await nameOf(i.companyId);
    const agentId = await agentIdOn(trx, id);
    const live = lines.filter((l) => ['OPTION', 'CONFIRMED', 'CHECKED_IN'].includes(l.status));
    if (live.some((l) => l.status === 'CHECKED_IN')) { const f = await this.folios.ensureGuestFolio(trx, propertyId, id); await this.folios.folioRow(trx, propertyId, f.id, true); }   // the night audit waits while the prices change

    const rooms: Array<{ lineId: string; roomType: string; plan: { before: string; after: string }; mealPlan: { before: string; after: string }; nightsRepriced: number; nightsCharged: number; discountRemoved: { amount: string; currency: string } | null; previousTotal: { amount: string; currency: string }; newTotal: { amount: string; currency: string } }> = [];
    let noCompanyRate = false;
    for (const line of live) {
      const plan = await trx.selectFrom('rate_plan').select(['id', 'name', 'audience', 'company_ids', 'meal_plan']).where('id', '=', line.rate_plan_id).executeTakeFirstOrThrow();
      const type = await trx.selectFrom('room_type').select('name').where('id', '=', line.room_type_id).executeTakeFirstOrThrow();
      const nights = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', line.id).orderBy('business_date').execute();
      const charged = new Set((await trx.selectFrom('folio_posting').select('source_ref').where('source_type', '=', 'ROOM_NIGHT').where('reservation_room_id', '=', line.id).execute()).map((x) => x.source_ref!.split(':')[1]!));
      const here = line.status === 'CHECKED_IN';
      const open = nights.filter((n) => !charged.has(n.business_date) && (!here || n.business_date >= p.business_date));
      const contracted = plan.audience === 'CORPORATE' || plan.audience === 'AGENT';
      const stillTheirs = contracted && [i.companyId, agentId].some((x) => x && plan.company_ids.includes(x));
      const lost = contracted && !stillTheirs;                                 // the room is on a rate the booking no longer has a claim to
      let next: Awaited<ReturnType<RatesService['firstPlan']>> = null;
      if (open.length && !stillTheirs && !line.day_use_from) {
        if (!i.reprice && lost) throw fail(409, 'RATE_NEEDS_COMPANY', `A room is on ${plan.name}, a rate for its contracted company only, so its nights have to be priced again.`, { plan: plan.name });
        if (i.reprice) {
          const ask = (arrival: string) => ({ roomTypeId: line.room_type_id, arrival, departure: line.departure, adults: line.adults, children: line.children, extraBeds: line.extra_beds, channel: res.channel, residency: res.residency, companyId: i.companyId, agentId, guestId: res.guest_id, exceptLineId: line.id, sell: { line: line.id } });
          // the whole stay first, since a rule can look at how long it is; then the nights that are left, for a contract that began after the guest arrived
          const from = [...new Set([line.arrival, open[0]!.business_date])];
          const find = async (kind: 'COMPANY' | 'PUBLIC') => { for (const a of from) { const x = await this.rates.firstPlan(trx, propertyId, kind, ask(a), { meal: plan.meal_plan, ignore: here ? MET_IN_HOUSE : [] }); if (x) return x; } return null; };
          if (i.companyId) { next = await find('COMPANY'); noCompanyRate ||= !next; }
          if (!next && lost) { next = await find('PUBLIC'); if (!next) throw fail(409, 'NO_RATE_PLAN', `The room is on ${plan.name}, which is no longer this booking's rate, and no other rate can be sold for these nights.`); }
        }
      }
      if (!next) { rooms.push({ lineId: line.id, roomType: type.name, plan: { before: plan.name, after: plan.name }, mealPlan: { before: plan.meal_plan, after: plan.meal_plan }, nightsRepriced: 0, nightsCharged: charged.size, discountRemoved: null, previousTotal: fmt(line.total_minor, res.currency), newTotal: fmt(line.total_minor, res.currency) }); continue; }

      const price = new Map(next.quote.nights.map((n) => [n.date, n]));
      let cut = 0n;
      for (const n of open) {
        const q = price.get(n.business_date)!;
        cut += BigInt(n.discount_minor);
        // the contract's price takes the place of whatever was agreed for the night before
        await trx.updateTable('stay_night').set({ source: q.source, room_minor: q.roomMinor.toString(), extras_minor: (q.totalMinor - q.roomMinor).toString(), discount_minor: '0', total_minor: q.totalMinor.toString() }).where('reservation_room_id', '=', line.id).where('business_date', '=', n.business_date).execute();
      }
      const all = await trx.selectFrom('stay_night').selectAll().where('reservation_room_id', '=', line.id).orderBy('business_date').execute();
      const gross = all.reduce((a, n) => a + BigInt(n.room_minor) + BigInt(n.extras_minor), 0n), disc = all.reduce((a, n) => a + BigInt(n.discount_minor), 0n), total = gross - disc;
      const snap = (await planPackageSnaps(trx, [next.id], p.business_date)).get(next.id);
      const rule = (line.policy as { depositRule?: DepositRule | null }).depositRule ?? null;      // the terms the guest agreed to stay as booked; the advance follows the new price
      const due = here ? line.deposit_due_minor : depositFor(rule, all.map((n) => ({ date: n.business_date, source: n.source, roomMinor: BigInt(n.room_minor), totalMinor: BigInt(n.room_minor) + BigInt(n.extras_minor) })) as never, total).toString();
      await trx.updateTable('reservation_room').set({ rate_plan_id: next.id, package_parts: snap ? JSON.stringify(snap) : null, subtotal_minor: gross.toString(), discount_minor: disc.toString(), total_minor: total.toString(), deposit_due_minor: due,
        discount_pct: String(gross > 0n ? Number((disc * 10000n) / gross) / 100 : 0),
        ...(disc === 0n ? { discount_code: null, discount_note: null, discount_given_by: null, discount_approved_by: null, discount_approved_at: null, discount_approval_id: null } : {}), version: sql`version + 1` as never } as never).where('id', '=', line.id).execute();
      rooms.push({ lineId: line.id, roomType: type.name, plan: { before: plan.name, after: next.name }, mealPlan: { before: plan.meal_plan, after: next.mealPlan }, nightsRepriced: open.length, nightsCharged: charged.size, discountRemoved: cut > 0n ? fmt(cut, res.currency) : null, previousTotal: fmt(line.total_minor, res.currency), newTotal: fmt(total, res.currency) });
    }

    // a market segment nobody chose follows the company, as it does on a new booking
    const auto = (c: string | null) => defaultSegment({ source: res.source, companyId: c });
    const segment = res.market_segment === auto(res.company_id) ? await this.segments.resolveIn(trx, null, { source: res.source, companyId: i.companyId }) : res.market_segment;
    await trx.updateTable('reservation').set({ company_id: i.companyId, market_segment: segment, version: sql`version + 1` as never }).where('id', '=', id).execute();
    if (live.some((l) => l.status !== 'CHECKED_IN')) { await this.terms.afterChange(trx, propertyId, id, userId); await this.res.syncDeposit(trx, res); }

    // the billing: nothing more goes to the old company's window; what is on it stays there
    let leftOnOld = 0n;
    if (res.company_id) {
      const old = (await this.folios.stayFolios(trx, id)).filter((b) => b.folio_type === 'WINDOW' && b.company_id === res.company_id);
      if (old.length) await trx.deleteFrom('folio_route').where('reservation_id', '=', id).where('folio_id', 'in', old.map((b) => b.id)).execute();
      leftOnOld = old.filter((b) => b.status === 'OPEN').reduce((a, b) => a + BigInt(b.balance_minor), 0n);
    }
    const billing = i.companyId ? await applyCompanyBilling(trx, this.folios, propertyId, id) : null;

    const sum = (k: 'previousTotal' | 'newTotal') => rooms.reduce((a, r) => a + Money.parse(r[k].amount, res.currency).minor, 0n);
    const before = { company: was?.name ?? null, companyId: was?.id ?? null, total: fmt(sum('previousTotal'), res.currency).amount, plans: rooms.map((r) => r.plan.before) };
    const after = { company: now?.name ?? null, companyId: now?.id ?? null, total: fmt(sum('newTotal'), res.currency).amount, plans: rooms.map((r) => r.plan.after) };
    await this.res.history(trx, propertyId, id, { action: 'COMPANY_CHANGED', reason: i.reason, details: { before, after, reprice: i.reprice, nights: rooms.reduce((a, r) => a + r.nightsRepriced, 0) } });
    await this.audit.record(trx, { action: 'reservation.company_change', resourceType: 'reservation', resourceId: id, propertyId, before, after, note: i.reason });
    await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: id, eventType: 'ReservationModified', propertyId, businessDate: p.business_date, payload: { reservationId: id, before, after } });
    return { previousCompany: was, company: now, previousTotal: fmt(sum('previousTotal'), res.currency), newTotal: fmt(sum('newTotal'), res.currency), difference: fmt(sum('newTotal') - sum('previousTotal'), res.currency), rooms,
      /** The company has no rate that can be sold for these nights. */
      noCompanyRate, billing: billing ? { window: billing.window.no, pays: billing.routed, note: billing.note } : null, leftOnOldBill: leftOnOld !== 0n ? fmt(leftOnOld, res.currency) : null };
  }
}

@Controller('v1/properties/:propertyId/reservations/:id/company')
export class CompanyChangeController {
  constructor(@Inject(CompanyChangeService) private readonly svc: CompanyChangeService) {}
  @Post('preview') @HttpCode(200) @RequirePermission('reservation.modify', P)
  preview(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.preview(pid, id, me(), parse(ChangeCompany, b)); }
  @Put() @RequirePermission('reservation.modify', P)
  change(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.change(pid, id, me(), parse(ChangeCompany, b)); }
}
