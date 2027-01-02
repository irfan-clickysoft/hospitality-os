import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql } from 'kysely';
import type { z } from 'zod';
import { approvedCardMethods, decideTerms, overlapping, resolvePolicy, validatePolicy, type PaymentPolicy, type PolicyConditions, type PolicyRequirement } from '@hos/revenue-protect';
import { noShowFee, type CancellationRule } from '@hos/rates';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { TenantDb } from '../db/tenant-db.js';
import { RatesService } from '../rates/rates.service.js';
import { sourceParents } from '../reservations/sources.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { RevenueProtectService } from './revenue-protect.service.js';
import type * as S from './schemas.js';
import { TermsService, toPolicy } from './terms.service.js';

const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);

/**
 * Payment policies: drafted by one person, published by another (as with tax rates), never changed once published. A change is a new version;
 * bookings keep the version they were made under.
 */
@Injectable()
export class PoliciesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(TermsService) private readonly terms: TermsService, @Inject(RevenueProtectService) private readonly rp: RevenueProtectService,
    @Inject(RatesService) private readonly rates: RatesService, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  /** Policies for the whole business need the right across the whole business, not only at this branch. */
  private async mayAllBranches(userId: string, permission: string) {
    if ((await this.authz.check(userId, { permission, scope: {} })).effect !== 'ALLOW') throw fail(403, 'PERMISSION_DENIED', 'A policy for every branch needs this right for the whole business');
  }
  private problems(p: { conditions: PolicyConditions; requirement: PolicyRequirement }) {
    const found = validatePolicy(p, approvedCardMethods(['PAYFAST']));      // the only gateway a branch can set up today (online-payments/schemas.ts)
    if (found.length) throw fail(422, 'POLICY_INVALID', found[0]!.message, { problems: found });
  }

  async list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      await this.rp.prop(trx, propertyId);
      const rows = await trx.selectFrom('payment_policy').selectAll().where((w) => w.or([w('property_id', '=', propertyId), w('property_id', 'is', null)])).orderBy('policy_key').orderBy('version', 'desc').execute();
      const ids = [...new Set(rows.flatMap((r) => [r.created_by, r.published_by, r.retired_by, ...r.edited_by]).filter((x): x is string => !!x))];
      const staff = ids.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', ids).execute() : [];
      const who = (id: string | null) => (id ? staff.find((s) => s.id === id)?.full_name ?? null : null);
      const used = rows.length ? await trx.selectFrom('reservation_payment_terms').select(['policy_id', sql<number>`count(DISTINCT reservation_id)::int`.as('n')]).where('policy_id', 'in', rows.map((r) => r.id)).groupBy('policy_id').execute() : [];
      const features = await this.terms.features(trx);
      return { active: features.has('RP_POLICIES'), items: rows.map((r) => ({ id: r.id, key: r.policy_key, version: r.version, allBranches: r.property_id === null, name: r.name, priority: r.priority, conditions: r.conditions, requirement: r.requirement,
        status: r.status, note: r.note, createdBy: who(r.created_by), createdAt: r.created_at, publishedBy: who(r.published_by), publishedAt: r.published_at, retiredBy: who(r.retired_by), retiredAt: r.retired_at, editedBy: r.edited_by.map(who).filter((x): x is string => !!x), mine: r.created_by === currentTenant().actorId || r.edited_by.includes(currentTenant().actorId ?? ''),
        bookings: used.find((u) => u.policy_id === r.id)?.n ?? 0 })) };
    });
  }

  /** A new draft: a new policy, or the next version of one (the published version stays in force until the new one is published). */
  async draft(propertyId: string, userId: string, i: z.infer<typeof S.Policy>) {
    this.problems(i as never);
    if (i.allBranches) await this.mayAllBranches(userId, 'revenue_protect.manage');
    return this.tdb.tx(async (trx) => {
      await this.rp.prop(trx, propertyId);
      await this.terms.requireFeature(trx, 'RP_POLICIES');
      if (i.allBranches) await this.terms.requireFeature(trx, 'RP_MULTI_PROPERTY');
      await sql`SELECT pg_advisory_xact_lock(hashtext(${`payment_policy:${i.key}`}))`.execute(trx);
      const prior = await trx.selectFrom('payment_policy').select(['id', 'version', 'status', 'property_id']).where('policy_key', '=', i.key).orderBy('version', 'desc').execute();
      const scope = i.allBranches ? null : propertyId;
      if (prior.length && prior[0]!.property_id !== scope) throw fail(409, 'KEY_TAKEN', 'This name is used by a policy for ' + (prior[0]!.property_id ? 'another branch' : 'every branch'));
      if (prior.some((p) => p.status === 'DRAFT')) throw fail(409, 'DRAFT_EXISTS', 'This policy already has a draft: change that one', { id: prior.find((p) => p.status === 'DRAFT')!.id });
      const row = await trx.insertInto('payment_policy').values({ tenant_id: currentTenant().tenantId, policy_key: i.key, version: (prior[0]?.version ?? 0) + 1, property_id: scope, name: i.name, priority: i.priority,
        conditions: JSON.stringify(i.conditions), requirement: JSON.stringify(i.requirement), note: i.note ?? null, created_by: userId }).returning(['id', 'version']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'revenue_protect.policy_draft', resourceType: 'payment_policy', resourceId: row.id, propertyId, after: { key: i.key, version: row.version, allBranches: i.allBranches, requirement: i.requirement, conditions: i.conditions } });
      return { id: row.id, version: row.version, overlaps: await this.overlaps(trx, propertyId, { key: i.key, priority: i.priority, conditions: i.conditions as PolicyConditions, propertyId: scope }) };
    });
  }
  private async overlaps(trx: Parameters<TermsService['publishedPolicies']>[0], propertyId: string, p: Pick<PaymentPolicy, 'key' | 'priority' | 'conditions' | 'propertyId'>) {
    return overlapping(p, await this.terms.publishedPolicies(trx, propertyId)).map((o) => ({ id: o.id, key: o.key, name: o.name }));
  }
  private async own(trx: Parameters<TermsService['publishedPolicies']>[0], propertyId: string, id: string) {
    const r = await trx.selectFrom('payment_policy').selectAll().where('id', '=', id).where((w) => w.or([w('property_id', '=', propertyId), w('property_id', 'is', null)])).forUpdate().executeTakeFirst();
    if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Policy not found' });
    return r;
  }

  async edit(propertyId: string, id: string, userId: string, i: z.infer<typeof S.PolicyEdit>) {
    this.problems(i as never);
    return this.tdb.tx(async (trx) => {
      const r = await this.own(trx, propertyId, id);
      if (r.status !== 'DRAFT') throw fail(409, 'NOT_A_DRAFT', 'A published policy is never changed: draft a new version');
      if (r.property_id === null) await this.mayAllBranches(userId, 'revenue_protect.manage');
      await trx.updateTable('payment_policy').set({ name: i.name, priority: i.priority, conditions: JSON.stringify(i.conditions), requirement: JSON.stringify(i.requirement), note: i.note ?? null,
        edited_by: r.edited_by.includes(userId) ? r.edited_by : [...r.edited_by, userId] }).where('id', '=', id).execute();     // whoever changes a draft is one of its makers: they may not publish it
      await this.audit.record(trx, { action: 'revenue_protect.policy_edit', resourceType: 'payment_policy', resourceId: id, propertyId, before: { name: r.name, priority: r.priority, conditions: r.conditions, requirement: r.requirement }, after: i });
      return { id, overlaps: await this.overlaps(trx, propertyId, { key: r.policy_key, priority: i.priority, conditions: i.conditions as PolicyConditions, propertyId: r.property_id }) };
    });
  }
  async discard(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.own(trx, propertyId, id);
      if (r.status !== 'DRAFT') throw fail(409, 'NOT_A_DRAFT', 'Only a draft can be thrown away: retire a published policy instead');
      if (r.property_id === null) await this.mayAllBranches(userId, 'revenue_protect.manage');
      await trx.deleteFrom('payment_policy').where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'revenue_protect.policy_discard', resourceType: 'payment_policy', resourceId: id, propertyId, before: { key: r.policy_key, version: r.version } });
      return { ok: true };
    });
  }
  /** Puts a draft in force for new bookings, replacing the version before it. Someone who neither drafted nor changed it must do it. */
  async publish(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      await this.terms.requireFeature(trx, 'RP_POLICIES');
      const r = await this.own(trx, propertyId, id);
      if (r.status !== 'DRAFT') throw fail(409, 'NOT_A_DRAFT', 'This version is already published or retired');
      if (r.created_by === userId || r.edited_by.includes(userId)) throw fail(403, 'SAME_PERSON', 'Someone who neither drafted nor changed this policy must publish it');
      if (r.property_id === null) await this.mayAllBranches(userId, 'revenue_protect.policy_publish');
      this.problems({ conditions: r.conditions as PolicyConditions, requirement: r.requirement as unknown as PolicyRequirement });
      const now = new Date(this.clock.now());
      const before = await trx.selectFrom('payment_policy').select(['id', 'version']).where('policy_key', '=', r.policy_key).where('status', '=', 'PUBLISHED').forUpdate().executeTakeFirst();
      if (before) await trx.updateTable('payment_policy').set({ status: 'RETIRED', retired_by: userId, retired_at: now }).where('id', '=', before.id).execute();
      await trx.updateTable('payment_policy').set({ status: 'PUBLISHED', published_by: userId, published_at: now }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'revenue_protect.policy_publish', resourceType: 'payment_policy', resourceId: id, propertyId, before: before ? { replaced: before.id, version: before.version } : undefined, after: { key: r.policy_key, version: r.version } });
      return { ok: true, replaced: before?.id ?? null };
    });
  }
  async retire(propertyId: string, id: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.own(trx, propertyId, id);
      if (r.status !== 'PUBLISHED') throw fail(409, 'NOT_PUBLISHED', 'Only a policy in force can be retired');
      if (r.property_id === null) await this.mayAllBranches(userId, 'revenue_protect.policy_publish');
      await trx.updateTable('payment_policy').set({ status: 'RETIRED', retired_by: userId, retired_at: new Date(this.clock.now()) }).where('id', '=', id).execute();
      await this.audit.record(trx, { action: 'revenue_protect.policy_retire', resourceType: 'payment_policy', resourceId: id, propertyId, before: { key: r.policy_key, version: r.version } });
      return { ok: true };
    });
  }

  /**
   * What a booking like this would be asked to pay, and why: priced exactly as a booking would be, then put through the published policies (and a draft, if given)
   * and the OTA's payment profile. Nothing is saved.
   */
  async simulate(propertyId: string, userId: string, i: z.infer<typeof S.Simulate>) {
    if (i.companyId) await this.authz.requireCompanyChoice(userId);       // a company's rates are its own: priced for it only by someone who may see companies
    return this.tdb.tx(async (trx) => {
      const p = await this.rp.prop(trx, propertyId);
      if (i.departure <= i.arrival) throw fail(422, 'DATES_INVALID', 'The departure must be after the arrival');
      const { quote } = await this.rates.priceOne(trx, propertyId, i.ratePlanId, { roomTypeId: i.roomTypeId, arrival: i.arrival, departure: i.departure, adults: i.adults, children: 0, extraBeds: 0, channel: i.channel, residency: i.residency, companyId: i.companyId ?? null });
      if (!quote.sellable) throw fail(409, 'NOT_SELLABLE', 'This rate is not available for these dates', { reasons: quote.reasons });
      const line = { roomTypeId: i.roomTypeId, ratePlanId: i.ratePlanId, arrival: i.arrival, departure: i.departure, grossNights: quote.nights.map((n) => n.totalMinor), nightCuts: null, discountMinor: 0n,
        rateDepositMinor: quote.depositDueMinor, rateDueWithinHours: quote.policy.depositRule?.dueWithinHours ?? null, cancellation: (quote.policy.cancellationRule as CancellationRule | null) ?? null,
        noShowFeeMinor: noShowFee({ nights: quote.nights, subtotalMinor: quote.subtotalMinor, policy: quote.policy }) };
      const facts = this.terms.facts(p, { propertyId, source: i.source, channel: i.channel, companyId: i.companyId ?? null, guestClasses: i.guestClasses, bookedAtMs: this.clock.now() }, Array.from({ length: i.rooms }, () => line));
      facts.reportsAs = (await sourceParents(trx)).get(i.source);
      const features = await this.terms.features(trx);
      // the risk such a booking would carry: its guest's record as the classes say, with the branch's own no-show rates for its source and lead time
      if (features.has('RP_RISK')) facts.risk = await this.terms.bookingRisk(trx, p, { propertyId, source: i.source, leadDays: facts.leadDays, overlapping: 0,
        record: { stays: i.guestClasses.includes('RETURNING') ? 1 : 0, noShows: i.guestClasses.includes('PRIOR_NO_SHOW') ? 1 : 0 } });
      let policies = features.has('RP_POLICIES') ? await this.terms.publishedPolicies(trx, propertyId) : [];
      if (i.draftId) {
        const d = await this.own(trx, propertyId, i.draftId);
        if (d.status !== 'DRAFT') throw fail(409, 'NOT_A_DRAFT', 'Only a draft can be tried');
        policies = [...policies.filter((x) => x.key !== d.policy_key), toPolicy({ ...d, published_at: new Date(this.clock.now()) })];
      }
      const channel = await this.terms.profile(trx, propertyId, i.source);
      const terms = decideTerms({ facts, policies, channel, hold: false });
      const resolution = resolvePolicy(policies, facts);
      return { currency: p.currency, stayTotal: facts.lines.reduce((a, l) => a + l.totalMinor, 0n).toString(), terms, candidates: resolution.candidates.map((c) => ({ id: c.policy.id, key: c.policy.key, version: c.policy.version, name: c.policy.name, priority: c.policy.priority, matched: c.matched, failed: c.failed,
          amountMinor: c.amountMinor.toString(), winner: resolution.winner?.policy.id === c.policy.id, draft: c.policy.id === i.draftId })),
        conflict: resolution.conflict.map((c) => ({ id: c.policy.id, key: c.policy.key, name: c.policy.name })), channel };
    });
  }
}
