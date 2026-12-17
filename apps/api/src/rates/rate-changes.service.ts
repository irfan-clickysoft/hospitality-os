import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { RatesService } from './rates.service.js';
import type * as S from './schemas.js';

type Trx = Transaction<DB>;
type Kind = 'SEASON_ADD' | 'SEASON_DELETE' | 'OVERRIDE' | 'RESTRICTION_ADD' | 'RESTRICTION_DELETE';
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const short = (d: string) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${d}T00:00:00Z`));
const num = (a: string) => Number(a).toLocaleString('en-US', { maximumFractionDigits: 2 });

/**
 * Seasons, single-date prices and restrictions go live only when a person other than the one who proposed them approves.
 * A proposal changes nothing: the price book the quotes read is touched only when the approval is given, by the same code that always made the change.
 */
@Injectable()
export class RateChangesService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(RatesService) private readonly rates: RatesService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  private async plan(trx: Trx, propertyId: string, planId: string) {
    const p = await trx.selectFrom('rate_plan').select(['id', 'name', 'kind']).where('id', '=', planId).where('property_id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Rate plan not found' });
    return p;
  }
  private async typeNames(trx: Trx, propertyId: string) {
    return new Map((await trx.selectFrom('room_type').select(['id', 'name']).where('property_id', '=', propertyId).execute()).map((t) => [t.id, t.name]));
  }

  /** Save a change for approval. Returns what it would do; nothing is live yet. */
  async propose(userId: string, propertyId: string, planId: string, kind: Kind, payload: unknown) {
    const built = await this.build(propertyId, planId, kind, payload);
    return this.tdb.tx(async (trx) => {
      const row = await trx.insertInto('rate_change').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, rate_plan_id: planId, kind, payload: JSON.stringify(payload) as never, summary: built.summary.slice(0, 400), detail: JSON.stringify(built.detail) as never, created_by: userId } as never).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'rate.change_propose', resourceType: 'rate_change', resourceId: row.id, propertyId, after: { kind, summary: built.summary } });
      await this.outbox.publish(trx, { aggregateType: 'rate_change', aggregateId: row.id, eventType: 'RateChangeProposed', propertyId, payload: { changeId: row.id, planId, kind } });
      return { live: false, change: await this.view(trx, row.id) };
    });
  }

  /** Words and before/after figures for the approver. Also checks the change makes sense now, so a proposal that could never be applied is refused at once. */
  private async build(propertyId: string, planId: string, kind: Kind, payload: any): Promise<{ summary: string; detail: Array<Record<string, unknown>> }> {
    return this.tdb.tx(async (trx) => {
      const plan = await this.plan(trx, propertyId, planId); const types = await this.typeNames(trx, propertyId);
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      if (kind === 'SEASON_ADD') {
        const i = payload as z.infer<typeof S.CreateSeason>;
        if (plan.kind !== 'BASE') throw fail(422, 'DERIVED_PLAN', 'Derived plans take their prices from the parent plan; edit the parent');
        const base = await trx.selectFrom('rate_base').select(['room_type_id', 'amount_minor', 'weekend_amount_minor']).where('rate_plan_id', '=', planId).execute();
        const detail = i.values.map((v) => { const b = base.find((x) => x.room_type_id === v.roomTypeId); return { roomType: types.get(v.roomTypeId) ?? '?', normal: b ? num(Money.ofMinor(BigInt(b.amount_minor), cur).toDecimalString()) : null, now: num(v.amount), weekend: v.weekendAmount ? num(v.weekendAmount) : null }; });
        return { summary: `New season "${i.name}" on ${plan.name}, ${short(i.startDate)} to ${short(i.endDate)} (priority ${i.priority}): ${detail.map((d) => `${d.roomType} ${d.now}`).join(', ')}`, detail };
      }
      if (kind === 'SEASON_DELETE') {
        const s = await trx.selectFrom('rate_season').select(['id', 'name', 'start_date', 'end_date']).where('id', '=', payload.seasonId).where('rate_plan_id', '=', planId).executeTakeFirst();
        if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Season not found' });
        return { summary: `Remove season "${s.name}" from ${plan.name} (${short(s.start_date)} to ${short(s.end_date)}); those dates go back to the normal prices`, detail: [{ season: s.name }] };
      }
      if (kind === 'OVERRIDE') {
        const i = payload as z.infer<typeof S.SetOverrides>;
        const pv = await this.rates.setOverrides(propertyId, planId, { ...i, dryRun: true } as never) as { nights: number; preview: Array<{ date: string; current: string | null; new: string }>; warnings: unknown[]; warningCount: number };
        if (pv.warningCount > 0 && !i.confirmWarnings) throw fail(409, 'CONFIRMATION_REQUIRED', `${pv.warningCount} night(s) change by more than 30%. Review and confirm.`, { warnings: pv.warnings });
        return { summary: `${types.get(i.roomTypeId) ?? '?'} on ${plan.name}: ${num(i.amount)} a night from ${short(i.from)} to ${short(new Date(Date.parse(`${i.to}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10))} (${pv.nights} night${pv.nights === 1 ? '' : 's'})`,
          detail: pv.preview.slice(0, 31).map((r) => ({ date: r.date, normal: r.current === null ? null : num(r.current), now: num(r.new) })) };
      }
      if (kind === 'RESTRICTION_ADD') {
        const i = payload as z.infer<typeof S.CreateRestriction>;
        const what = [i.stopSell && 'stop sell', i.closedToArrival && 'closed to arrival', i.closedToDeparture && 'closed to departure', i.minLos && `minimum stay ${i.minLos}`, i.maxLos && `maximum stay ${i.maxLos}`].filter(Boolean).join(', ') || 'restriction';
        return { summary: `${what} on ${plan.name}, ${short(i.startDate)} to ${short(i.endDate)}${i.roomTypeId ? ` (${types.get(i.roomTypeId) ?? '?'})` : ' (all room types)'}`, detail: [] };
      }
      const r = await trx.selectFrom('rate_restriction').selectAll().where('id', '=', payload.restrictionId).where('rate_plan_id', '=', planId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Restriction not found' });
      return { summary: `Remove the restriction on ${plan.name}, ${short(r.start_date)} to ${short(r.end_date)}`, detail: [] };
    });
  }

  private async view(trx: Trx, id: string) {
    const r = await trx.selectFrom('rate_change as c').innerJoin('rate_plan as p', (j) => j.onRef('p.id', '=', 'c.rate_plan_id').onRef('p.tenant_id', '=', 'c.tenant_id'))
      .leftJoin('staff_user as a', (j) => j.onRef('a.id', '=', 'c.created_by').onRef('a.tenant_id', '=', 'c.tenant_id')).leftJoin('staff_user as d', (j) => j.onRef('d.id', '=', 'c.decided_by').onRef('d.tenant_id', '=', 'c.tenant_id'))
      .select(['c.id', 'c.property_id', 'c.rate_plan_id', 'p.name as plan', 'c.kind', 'c.summary', 'c.detail', 'c.status', 'c.created_by', 'a.full_name as author', 'c.created_at', 'c.decided_by', 'd.full_name as decider', 'c.decided_at', 'c.decision_note']).where('c.id', '=', id).executeTakeFirstOrThrow();
    return { id: r.id, propertyId: r.property_id, planId: r.rate_plan_id, plan: r.plan, kind: r.kind, summary: r.summary, detail: r.detail, status: r.status, createdBy: r.created_by, author: r.author, createdAt: r.created_at, decidedBy: r.decided_by, decider: r.decider, decidedAt: r.decided_at, decisionNote: r.decision_note };
  }

  async list(propertyId: string, status?: string) {
    return this.tdb.tx(async (trx) => {
      let q = trx.selectFrom('rate_change').select('id').where('property_id', '=', propertyId).orderBy('created_at', 'desc').limit(100);
      if (status === 'PENDING') q = q.where('status', '=', 'PENDING');
      const ids = await q.execute();
      return { items: await Promise.all(ids.map((x) => this.view(trx, x.id))) };
    });
  }

  async decide(userId: string, propertyId: string, id: string, approve: boolean, note?: string) {
    // claim it first so two approvers cannot apply it twice
    const claimed = await this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('rate_change').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!c) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Rate change not found' });
      if (c.status !== 'PENDING') throw fail(409, 'NOT_PENDING', 'This change has already been decided');
      if (c.created_by === userId) throw fail(403, 'SELF_APPROVAL', 'A different person must approve this change');
      if (!approve && !note?.trim()) throw fail(422, 'NOTE_REQUIRED', 'Say why the change is rejected');
      await trx.updateTable('rate_change').set({ status: approve ? 'APPROVED' : 'REJECTED', decided_by: userId, decided_at: new Date(), decision_note: note?.trim() || null } as never).where('id', '=', id).execute();
      return c;
    });
    if (approve) {
      try { await this.apply(propertyId, claimed.rate_plan_id, claimed.kind as Kind, claimed.payload); }
      catch (e) {
        await this.tdb.tx((trx) => trx.updateTable('rate_change').set({ status: 'FAILED', decision_note: ((e as { message?: string }).message ?? 'It could not be applied').slice(0, 500) } as never).where('id', '=', id).execute());
        throw e;
      }
    }
    return this.tdb.tx(async (trx) => {
      await this.audit.record(trx, { action: approve ? 'rate.change_approve' : 'rate.change_reject', resourceType: 'rate_change', resourceId: id, propertyId, after: { kind: claimed.kind, summary: claimed.summary }, note: note?.trim() || undefined });
      await this.outbox.publish(trx, { aggregateType: 'rate_change', aggregateId: id, eventType: 'RateChangeDecided', propertyId, payload: { changeId: id, approved: approve } });
      return { change: await this.view(trx, id) };
    });
  }

  private async apply(propertyId: string, planId: string, kind: Kind, payload: any) {
    switch (kind) {
      case 'SEASON_ADD': return this.rates.createSeason(propertyId, planId, payload);
      case 'SEASON_DELETE': return this.rates.deleteSeason(propertyId, planId, payload.seasonId);
      case 'OVERRIDE': return this.rates.setOverrides(propertyId, planId, { ...payload, dryRun: false, confirmWarnings: true });
      case 'RESTRICTION_ADD': return this.rates.createRestriction(propertyId, planId, payload);
      case 'RESTRICTION_DELETE': return this.rates.deleteRestriction(propertyId, planId, payload.restrictionId);
    }
  }

  async cancel(userId: string, propertyId: string, id: string) {
    return this.tdb.tx(async (trx) => {
      const c = await trx.selectFrom('rate_change').selectAll().where('id', '=', id).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!c) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Rate change not found' });
      if (c.status !== 'PENDING') throw fail(409, 'NOT_PENDING', 'This change has already been decided');
      if (c.created_by !== userId) throw fail(403, 'NOT_YOURS', 'Only the person who proposed a change can withdraw it');
      await trx.updateTable('rate_change').set({ status: 'CANCELLED', decided_by: userId, decided_at: new Date() } as never).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'rate.change_cancel', resourceType: 'rate_change', resourceId: id, propertyId, after: { summary: c.summary } });
      return { change: await this.view(trx, id) };
    });
  }
}
void sql;
