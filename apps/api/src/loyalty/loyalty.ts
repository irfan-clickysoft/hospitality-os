import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { sql, type Selectable, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { hasQualification, money, monthsBefore, programmeCurrency, programmeToday, qualifies, qualifyingStats, type Stats } from './earning.js';
import { Money } from '@hos/domain-types';

/**
 * The loyalty programme (Phase 2 D9, docs/opera-gap-analysis/03-phase-2-plan.md#d9). One programme per business, shared by every branch and run
 * centrally: a guest is a member everywhere, with one number, one tier and one points balance. It ships switched off; while it is off nobody joins
 * and staff and guests see nothing of it.
 *
 * Points move only by lines added to the member's history (loyalty_points), never by changing one: the balance is their sum and may not go below
 * zero. Here points move by hand (a manager, with a reason) and when two profiles of the same person are merged; they are earned in earning.ts and
 * spent, on rewards or on the bill, in redemption.ts.
 */

type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const uuid = () => new ParseUUIDPipe();
const ANY = { anyScope: true } as const;
const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const me = () => currentTenant().actorId ?? null;

/** The check digit on a member number (Luhn), so a mistyped number is caught at the desk. */
export function checkDigit(digits: string): number {
  let sum = 0; let double = true;
  for (let i = digits.length - 1; i >= 0; i--) { let d = Number(digits[i]); if (double) { d *= 2; if (d > 9) d -= 9; } sum += d; double = !double; }
  return (10 - (sum % 10)) % 10;
}
export const memberNumber = (prefix: string, n: number) => { const six = String(n).padStart(6, '0'); return `${prefix}${six}${checkDigit(six)}`; };
export const isMemberNumber = (s: string) => /^[A-Z]{1,4}[0-9]{7}$/.test(s) && checkDigit(s.slice(-7, -1)) === Number(s.slice(-1));

const text = (min: number, max: number) => z.string().trim().min(min).max(max);
const optUr = (max: number) => z.string().trim().max(max).nullish().transform((x) => x || null);
const Benefit = z.object({ en: text(2, 120), ur: optUr(120) }).strict();
export const SaveProgramme = z.object({
  name: text(2, 60), nameUr: optUr(60), active: z.boolean(), numberPrefix: z.string().trim().toUpperCase().regex(/^[A-Z]{1,4}$/, 'One to four letters'),
  guestPageJoin: z.boolean(), terms: z.string().trim().max(2000).nullish().transform((x) => x || null), termsUr: z.string().trim().max(2000).nullish().transform((x) => x || null),
  qualifyMonths: z.number().int().min(1).max(36).optional(), version: z.number().int().positive().optional(),
  /** What one point is worth when it pays a bill (slice 3); none: points do not pay bills. */
  pointValue: z.string().trim().regex(/^\d{1,4}(\.\d{1,2})?$/, 'An amount like 1 or 0.50').refine((x) => Number(x) >= 0.01, 'At least 0.01').nullish(),
}).strict();
const amount = z.string().trim().regex(/^\d{1,9}(\.\d{1,2})?$/, 'An amount like 50000 or 50000.50').refine((x) => Number(x) >= 1, 'At least 1');
/** What it takes to reach a tier over the look-back: any one of these. None: the tier is given by hand only. */
const Qualify = z.object({ nights: z.number().int().min(1).max(366).nullish(), stays: z.number().int().min(1).max(366).nullish(), spend: amount.nullish() }).strict();
export const AddTier = z.object({ name: text(2, 40), nameUr: optUr(40), rank: z.number().int().min(1).max(9), benefits: z.array(Benefit).max(8).default([]), qualify: Qualify.optional() }).strict();
export const EditTier = z.object({ name: text(2, 40).optional(), nameUr: optUr(40), rank: z.number().int().min(1).max(9).optional(), benefits: z.array(Benefit).max(8).optional(), qualify: Qualify.optional(), active: z.boolean().optional(), version: z.number().int().positive() }).strict();
export const Join = z.object({ guestId: z.string().uuid() }).strict();
export const Adjust = z.object({ points: z.number().int().min(-1_000_000).max(1_000_000).refine((x) => x !== 0, 'Not zero'), note: text(3, 300) }).strict();
export const ChangeMember = z.object({ tierId: z.string().uuid().optional(), status: z.enum(['ACTIVE', 'CLOSED']).optional(), reason: text(3, 300), version: z.number().int().positive() }).strict()
  .refine((x) => x.tierId !== undefined || x.status !== undefined, 'Change the tier or the status');
export const JoinOnPage = z.object({ acceptTerms: z.literal(true) }).strict();

/** The tiers a new programme starts with: the owner renames them and writes their benefits. */
const STARTER_TIERS = [
  { code: 'MEMBER', name: 'Member', name_ur: 'ممبر', rank: 1 },
  { code: 'SILVER', name: 'Silver', name_ur: 'سلور', rank: 2 },
  { code: 'GOLD', name: 'Gold', name_ur: 'گولڈ', rank: 3 },
];

type TierRow = { id: string; code: string; name: string; name_ur: string | null; rank: number; benefits: unknown; active: boolean; version: number; qualify_nights: number | null; qualify_stays: number | null; qualify_spend_minor: string | null };
const tierView = (t: TierRow, cur: string) =>
  ({ id: t.id, code: t.code, name: t.name, nameUr: t.name_ur, rank: t.rank, benefits: (t.benefits as { en: string; ur?: string | null }[]).map((b) => ({ en: b.en, ur: b.ur ?? null })), active: t.active, version: t.version,
    qualify: hasQualification(t) ? { nights: t.qualify_nights, stays: t.qualify_stays, spend: t.qualify_spend_minor !== null ? money(t.qualify_spend_minor, cur) : null } : null });
/** The qualification columns from what the owner sent; the tier ranked 1 needs none, since every member starts there. */
function qualifyColumns(q: z.infer<typeof Qualify> | undefined, rank: number, cur: string) {
  if (!q) return {};
  const cols = { qualify_nights: q.nights ?? null, qualify_stays: q.stays ?? null, qualify_spend_minor: q.spend ? Money.parse(q.spend, cur).minor.toString() : null };
  if (rank === 1 && hasQualification(cols)) throw err(422, 'ENTRY_TIER_FREE', 'Every member starts in the tier ranked 1: it needs no qualification');
  return cols;
}
export type TierView = ReturnType<typeof tierView>;

const codeOf = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'T_$1').slice(0, 30) || 'TIER';
const uniqueViolation = (e: unknown) => (e as { code?: string })?.code === '23505';

async function balanceOf(trx: Trx, memberId: string): Promise<number> {
  const r = await trx.selectFrom('loyalty_points').select(sql<string>`coalesce(sum(points), 0)`.as('b')).where('member_id', '=', memberId).executeTakeFirstOrThrow();
  return Number(r.b);
}
async function businessDate(trx: Trx, propertyId: string): Promise<string> {
  return String((await trx.selectFrom('property').select('business_date').where('id', '=', propertyId).executeTakeFirstOrThrow()).business_date);
}
async function takeNumber(trx: Trx): Promise<string> {
  const r = await trx.updateTable('loyalty_programme').set({ last_number: sql`last_number + 1` } as never).where('last_number', '<', 999999).returning(['last_number', 'number_prefix']).executeTakeFirst();
  if (!r) throw err(409, 'NUMBERS_USED_UP', 'Every member number for this prefix is used: choose another prefix');
  return memberNumber(r.number_prefix, r.last_number);
}

/**
 * When two profiles of the same person are merged (A4): the membership follows the kept profile. Where both were members, the points of the one
 * merged away move across as a line on each history, the kept membership takes the better tier, and the other is closed.
 */
export async function moveMembership(trx: Trx, goneGuestId: string, keepGuestId: string, actorId: string): Promise<number> {
  const gone = await trx.selectFrom('loyalty_member').selectAll().where('guest_id', '=', goneGuestId).forUpdate().executeTakeFirst();
  if (!gone) return 0;
  const keep = await trx.selectFrom('loyalty_member').selectAll().where('guest_id', '=', keepGuestId).forUpdate().executeTakeFirst();
  if (!keep) { await trx.updateTable('loyalty_member').set({ guest_id: keepGuestId, version: sql`version + 1` } as never).where('id', '=', gone.id).execute(); return 1; }
  const tenant = currentTenant().tenantId;
  const points = await balanceOf(trx, gone.id);
  if (points !== 0) {
    await trx.insertInto('loyalty_points').values([
      { tenant_id: tenant, member_id: gone.id, kind: 'MERGE', points: -points, note: `Moved to ${keep.member_no}`, from_member_id: keep.id, created_by: actorId },
      { tenant_id: tenant, member_id: keep.id, kind: 'MERGE', points, note: `From ${gone.member_no}`, from_member_id: gone.id, created_by: actorId },
    ]).execute();
  }
  if (keep.status === 'ACTIVE' || gone.status === 'ACTIVE') {
    const tiers = await trx.selectFrom('loyalty_tier').select(['id', 'rank']).where('id', 'in', [gone.tier_id, keep.tier_id]).execute();
    const rank = (id: string) => tiers.find((t) => t.id === id)?.rank ?? 0;
    const m: Record<string, unknown> = { version: sql`version + 1` };
    if (gone.joined_on < keep.joined_on) m.joined_on = gone.joined_on;          // their stays earn from when they first joined
    if (rank(gone.tier_id) > rank(keep.tier_id)) {
      m.tier_id = gone.tier_id; m.tier_since = gone.tier_since;
      await trx.insertInto('loyalty_tier_change').values({ tenant_id: tenant, member_id: keep.id, from_tier_id: keep.tier_id, to_tier_id: gone.tier_id, source: 'MERGED', reason: `Tier of ${gone.member_no}`, changed_by: actorId }).execute();
    }
    if (keep.status === 'CLOSED' && gone.status === 'ACTIVE') Object.assign(m, { status: 'ACTIVE', closed_at: null, closed_by: null, closed_reason: null });
    await trx.updateTable('loyalty_member').set(m as never).where('id', '=', keep.id).execute();
  }
  // its counted stays, and those of memberships merged into it before, now count for the kept one
  await trx.updateTable('loyalty_member').set({ merged_into: keep.id } as never).where('merged_into', '=', gone.id).execute();
  await trx.updateTable('loyalty_member').set({ merged_into: keep.id, version: sql`version + 1`,
    ...(gone.status === 'ACTIVE' ? { status: 'CLOSED', closed_at: new Date(), closed_by: actorId, closed_reason: `Merged into ${keep.member_no}` } : {}) } as never).where('id', '=', gone.id).execute();
  return 1;
}

@Injectable()
export class LoyaltyService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike) {}

  private programmeRow = (trx: Trx) => trx.selectFrom('loyalty_programme').selectAll().executeTakeFirst();
  private async active(trx: Trx) {
    const p = await this.programmeRow(trx);
    if (!p?.active) throw err(409, 'PROGRAMME_OFF', 'The loyalty programme is switched off');
    return p;
  }

  // ───────────── the programme and its tiers ─────────────
  programme() {
    return this.tdb.tx(async (trx) => {
      const p = await this.programmeRow(trx);
      const by = p ? await trx.selectFrom('staff_user').select('full_name').where('id', '=', p.updated_by).executeTakeFirst() : undefined;
      const cur = await programmeCurrency(trx);
      const tiers = (await trx.selectFrom('loyalty_tier').selectAll().orderBy('active', 'desc').orderBy('rank').execute()).map((t) => tierView(t, cur));
      const counts = await trx.selectFrom('loyalty_member').select(['tier_id', 'status', sql<string>`count(*)`.as('n')]).groupBy(['tier_id', 'status']).execute();
      return {
        programme: p ? { name: p.name, nameUr: p.name_ur, active: p.active, numberPrefix: p.number_prefix, guestPageJoin: p.guest_page_join, terms: p.terms, termsUr: p.terms_ur, version: p.version, updatedAt: p.updated_at, updatedBy: by?.full_name ?? null,
          qualifyMonths: p.qualify_months, earnFrom: p.earn_from, lastRun: p.last_run_at ? { at: p.last_run_at, ...(p.last_run as object) } : null, currency: cur,
          pointValue: p.point_value_minor ? money(p.point_value_minor, cur) : null } : null,
        tiers: tiers.map((t) => ({ ...t, members: counts.filter((c) => c.tier_id === t.id && c.status === 'ACTIVE').reduce((a, c) => a + Number(c.n), 0) })),
        members: { active: counts.filter((c) => c.status === 'ACTIVE').reduce((a, c) => a + Number(c.n), 0), closed: counts.filter((c) => c.status === 'CLOSED').reduce((a, c) => a + Number(c.n), 0) },
      };
    });
  }

  async saveProgramme(body: unknown) {
    const i = parse(SaveProgramme, body);
    await this.tdb.tx(async (trx) => {
      const tenant = currentTenant().tenantId;
      const before = await trx.selectFrom('loyalty_programme').selectAll().forUpdate().executeTakeFirst();
      const values: Record<string, unknown> = { name: i.name, name_ur: i.nameUr, active: i.active, number_prefix: i.numberPrefix, guest_page_join: i.guestPageJoin, terms: i.terms, terms_ur: i.termsUr, updated_by: me()!, updated_at: new Date() };
      if (i.qualifyMonths !== undefined) values.qualify_months = i.qualifyMonths;
      if (i.pointValue !== undefined) values.point_value_minor = i.pointValue === null ? null : Money.parse(i.pointValue, await programmeCurrency(trx)).minor.toString();
      if (i.active && !before?.active) values.earn_from = await programmeToday(trx, this.clock.now());   // stays that end from today earn
      if (!before) {
        await trx.insertInto('loyalty_programme').values({ tenant_id: tenant, ...values } as never).execute();
        if (!(await trx.selectFrom('loyalty_tier').select('id').executeTakeFirst())) await trx.insertInto('loyalty_tier').values(STARTER_TIERS.map((t) => ({ tenant_id: tenant, ...t }))).execute();
      } else {
        if (i.version !== undefined && i.version !== before.version) throw err(409, 'VERSION_CONFLICT', 'Someone else changed the programme: reload and try again');
        await trx.updateTable('loyalty_programme').set({ ...values, version: sql`version + 1` } as never).execute();
      }
      if (i.active && !(await trx.selectFrom('loyalty_tier').select('id').where('active', '=', true).where('rank', '=', 1).executeTakeFirst())) {
        throw err(409, 'ENTRY_TIER_NEEDED', 'The programme needs a tier ranked 1, where every member starts, before it is switched on');
      }
      await this.audit.record(trx, { action: before ? (before.active !== i.active ? (i.active ? 'loyalty.programme.switch_on' : 'loyalty.programme.switch_off') : 'loyalty.programme.update') : 'loyalty.programme.create',
        resourceType: 'loyalty_programme', before: before ? { name: before.name, active: before.active, numberPrefix: before.number_prefix, guestPageJoin: before.guest_page_join } : undefined,
        after: { name: i.name, active: i.active, numberPrefix: i.numberPrefix, guestPageJoin: i.guestPageJoin, qualifyMonths: i.qualifyMonths ?? before?.qualify_months ?? 12, pointValue: i.pointValue === undefined ? before?.point_value_minor ?? null : i.pointValue } });
    });
    return this.programme();
  }

  async addTier(body: unknown) {
    const i = parse(AddTier, body);
    const out = await this.tdb.tx(async (trx) => {
      if (!(await this.programmeRow(trx))) throw err(409, 'NO_PROGRAMME', 'Set up the programme first');
      const c = codeOf(i.name);
      if (await trx.selectFrom('loyalty_tier').select('id').where((e) => e.or([e('code', '=', c), e(sql`lower(name)`, '=', i.name.toLowerCase())])).executeTakeFirst()) throw err(409, 'TIER_EXISTS', 'There is already a tier with this name');
      if (await trx.selectFrom('loyalty_tier').select('id').where('active', '=', true).where('rank', '=', i.rank).executeTakeFirst()) throw err(409, 'RANK_TAKEN', 'Another tier has this rank');
      const cur = await programmeCurrency(trx);
      const t = await trx.insertInto('loyalty_tier').values({ tenant_id: currentTenant().tenantId, code: c, name: i.name, name_ur: i.nameUr, rank: i.rank, benefits: JSON.stringify(i.benefits), ...qualifyColumns(i.qualify, i.rank, cur) }).returningAll().executeTakeFirstOrThrow()
        .catch((e) => { throw uniqueViolation(e) ? err(409, 'RANK_TAKEN', 'Another tier has this rank') : e; });
      await this.audit.record(trx, { action: 'loyalty.tier.add', resourceType: 'loyalty_tier', resourceId: t.id, after: tierView(t, cur) });
      return tierView(t, cur);
    });
    return out;
  }

  editTier(id: string, body: unknown) {
    const i = parse(EditTier, body);
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('loyalty_tier').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!before) throw err(404, 'NOT_FOUND', 'No such tier');
      if (before.version !== i.version) throw err(409, 'VERSION_CONFLICT', 'Someone else changed this tier: reload and try again');
      const rank = i.rank ?? before.rank; const active = i.active ?? before.active;
      if (before.active && (!active || rank !== before.rank)) {
        const members = await trx.selectFrom('loyalty_member').select(sql<string>`count(*)`.as('n')).where('tier_id', '=', id).where('status', '=', 'ACTIVE').executeTakeFirstOrThrow();
        if (!active && Number(members.n) > 0) throw err(409, 'TIER_IN_USE', 'Members are in this tier: move them to another tier first');
        const p = await this.programmeRow(trx);
        if (p?.active && before.rank === 1) throw err(409, 'ENTRY_TIER_NEEDED', 'While the programme is on, the tier ranked 1 stays: every member starts there');
      }
      if (active && (rank !== before.rank || !before.active) && await trx.selectFrom('loyalty_tier').select('id').where('active', '=', true).where('rank', '=', rank).where('id', '<>', id).executeTakeFirst()) throw err(409, 'RANK_TAKEN', 'Another tier has this rank');
      if (i.name && i.name.toLowerCase() !== before.name.toLowerCase() && await trx.selectFrom('loyalty_tier').select('id').where(sql`lower(name)`, '=', i.name.toLowerCase()).where('id', '<>', id).executeTakeFirst()) throw err(409, 'TIER_EXISTS', 'There is already a tier with this name');
      const cur = await programmeCurrency(trx);
      const m: Record<string, unknown> = { version: sql`version + 1`, rank, active, ...qualifyColumns(i.qualify, rank, cur) };
      if (rank === 1 && !i.qualify && hasQualification(before)) Object.assign(m, { qualify_nights: null, qualify_stays: null, qualify_spend_minor: null });   // moved to rank 1: where everyone starts
      if (i.name !== undefined) m.name = i.name; if (i.nameUr !== undefined) m.name_ur = i.nameUr; if (i.benefits !== undefined) m.benefits = JSON.stringify(i.benefits);
      const t = await trx.updateTable('loyalty_tier').set(m as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow()
        .catch((e) => { throw uniqueViolation(e) ? err(409, 'RANK_TAKEN', 'Another tier has this rank') : e; });
      await this.audit.record(trx, { action: 'loyalty.tier.update', resourceType: 'loyalty_tier', resourceId: id, before: tierView(before, cur), after: tierView(t, cur) });
      return tierView(t, cur);
    });
  }

  // ───────────── members ─────────────
  private async memberView(trx: Trx, m: Selectable<DB['loyalty_member']>) {
    const [tier, branch, points, cur, p] = await Promise.all([
      trx.selectFrom('loyalty_tier').selectAll().where('id', '=', m.tier_id).executeTakeFirstOrThrow(),
      trx.selectFrom('property').select('name').where('id', '=', m.joined_property_id).executeTakeFirstOrThrow(),
      balanceOf(trx, m.id), programmeCurrency(trx), this.programmeRow(trx),
    ]);
    return { id: m.id, guestId: m.guest_id, memberNo: m.member_no, status: m.status, tier: tierView(tier, cur), tierSince: String(m.tier_since), points,
      worth: p?.point_value_minor && points > 0 ? money(BigInt(p.point_value_minor) * BigInt(points), cur) : null, joinedAt: m.joined_at, joinedOn: m.joined_on, joinedVia: m.joined_via, joinedBranch: branch.name,
      closedReason: m.closed_reason, version: m.version, progress: m.status === 'ACTIVE' ? await this.progress(trx, m, tier, cur) : null };
  }

  /**
   * Where a member stands for qualification: what they stayed and spent over the look-back, what is left to reach the next tier that has a
   * qualification, and, for a tier they qualified for, until when they hold it without qualifying again. None while no tier above the first has one.
   */
  private async progress(trx: Trx, m: Selectable<DB['loyalty_member']>, tier: Selectable<DB['loyalty_tier']>, cur: string) {
    const p = await this.programmeRow(trx);
    const tiers = await trx.selectFrom('loyalty_tier').selectAll().where('active', '=', true).orderBy('rank').execute();
    if (!p || !tiers.some((t) => t.rank > tiers[0]!.rank && hasQualification(t))) return null;
    const today = await programmeToday(trx, this.clock.now()); const from = monthsBefore(today, p.qualify_months);
    const s: Stats = (await qualifyingStats(trx, from, cur, m.id)).get(m.id) ?? { stays: 0, nights: 0, spend: 0n };
    const next = tiers.find((t) => t.rank > tier.rank && hasQualification(t));
    const left = (need: number | null, have: number) => (need === null ? null : Math.max(0, need - have));
    return {
      months: p.qualify_months, from, stays: s.stays, nights: s.nights, spend: money(s.spend, cur),
      next: next ? { name: next.name, nameUr: next.name_ur, reached: qualifies(next, s),
        left: { nights: left(next.qualify_nights, s.nights), stays: left(next.qualify_stays, s.stays), spend: next.qualify_spend_minor !== null ? money(BigInt(next.qualify_spend_minor) > s.spend ? BigInt(next.qualify_spend_minor) - s.spend : 0n, cur) : null } } : null,
      hold: hasQualification(tier) && tier.rank > tiers[0]!.rank ? { reached: qualifies(tier, s), until: monthsBefore(String(m.tier_since), -p.qualify_months) } : null,
    };
  }

  /** A guest's membership, for their profile and their booking at any branch. */
  card(guestId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.programmeRow(trx);
      const m = await trx.selectFrom('loyalty_member').selectAll().where('guest_id', '=', guestId).executeTakeFirst();
      return { programme: p ? { name: p.name, nameUr: p.name_ur, active: p.active } : null, member: m ? await this.memberView(trx, m) : null };
    });
  }

  members(q: { q?: string; tierId?: string; status?: string }) {
    return this.tdb.tx(async (trx) => {
      const text = (q.q ?? '').trim();
      let s = trx.selectFrom('loyalty_member as m').innerJoin('guest as g', 'g.id', 'm.guest_id').innerJoin('loyalty_tier as t', 't.id', 'm.tier_id').innerJoin('property as p', 'p.id', 'm.joined_property_id')
        .select(['m.id', 'm.guest_id', 'm.member_no', 'm.status', 'm.joined_at', 'm.joined_via', 'g.full_name', 'g.phone', 't.id as tier_id', 't.name as tier_name', 't.name_ur as tier_name_ur', 't.rank', 'p.name as branch',
          sql<string>`(SELECT coalesce(sum(x.points), 0) FROM loyalty_points x WHERE x.tenant_id = m.tenant_id AND x.member_id = m.id)`.as('points')]);
      if (q.status === 'ACTIVE' || q.status === 'CLOSED') s = s.where('m.status', '=', q.status);
      if (q.tierId && /^[0-9a-f-]{36}$/i.test(q.tierId)) s = s.where('m.tier_id', '=', q.tierId);
      if (text) {
        const digits = text.replace(/\D/g, '');
        s = s.where((e) => e.or([e('m.member_no', 'like', `${text.toUpperCase().replace(/[^A-Z0-9]/g, '')}%`), e('g.full_name', 'ilike', `%${text.replace(/[%_]/g, '')}%`), ...(digits.length >= 6 ? [e('g.phone_norm', 'like', `%${digits.slice(-10)}%`)] : [])]));
      }
      const rows = await s.orderBy('m.joined_at', 'desc').limit(200).execute();
      return { items: rows.map((r) => ({ id: r.id, guestId: r.guest_id, memberNo: r.member_no, guestName: r.full_name, phone: r.phone, status: r.status, tier: { id: r.tier_id, name: r.tier_name, nameUr: r.tier_name_ur, rank: r.rank }, points: Number(r.points), joinedAt: r.joined_at, joinedVia: r.joined_via, branch: r.branch })) };
    });
  }

  private async newMember(trx: Trx, o: { guestId: string; propertyId: string; via: 'DESK' | 'GUEST_PAGE'; reservationId?: string }) {
    const tenant = currentTenant().tenantId;
    const g = await trx.selectFrom('guest').select(['id', 'merged_into', 'full_name']).where('id', '=', o.guestId).executeTakeFirst();
    if (!g) throw err(404, 'NOT_FOUND', 'Guest not found');
    if (g.merged_into) throw err(409, 'GUEST_MERGED', 'This profile was merged into another one');
    const had = await trx.selectFrom('loyalty_member').select(['status', 'member_no']).where('guest_id', '=', o.guestId).executeTakeFirst();
    if (had?.status === 'ACTIVE') throw err(409, 'ALREADY_MEMBER', `Already a member: ${had.member_no}`);
    if (had) throw err(409, 'MEMBERSHIP_CLOSED', 'This membership was closed; a manager can reopen it');
    const entry = await trx.selectFrom('loyalty_tier').selectAll().where('active', '=', true).orderBy('rank').limit(1).executeTakeFirst();
    if (!entry) throw err(409, 'ENTRY_TIER_NEEDED', 'The programme has no tier to start in');
    const memberNo = await takeNumber(trx);
    const by = o.via === 'DESK' ? me() : null;
    const day = await businessDate(trx, o.propertyId);
    const m = await trx.insertInto('loyalty_member').values({ tenant_id: tenant, guest_id: o.guestId, member_no: memberNo, tier_id: entry.id, tier_since: day, joined_on: day, joined_via: o.via, joined_by: by,
      joined_property_id: o.propertyId, joined_reservation_id: o.reservationId ?? null }).returningAll().executeTakeFirstOrThrow()
      .catch((e) => { throw uniqueViolation(e) ? err(409, 'ALREADY_MEMBER', 'Already a member') : e; });
    await trx.insertInto('loyalty_tier_change').values({ tenant_id: tenant, member_id: m.id, from_tier_id: null, to_tier_id: entry.id, source: 'JOINED', changed_by: by }).execute();
    await this.audit.record(trx, { action: 'loyalty.member.join', resourceType: 'guest', resourceId: o.guestId, propertyId: o.propertyId, after: { memberNo, tier: entry.code, via: o.via, reservationId: o.reservationId ?? null } });
    return m;
  }

  /** Joining at the desk, at the branch the guest is at. */
  join(propertyId: string, body: unknown) {
    const i = parse(Join, body);
    return this.tdb.tx(async (trx) => {
      await this.active(trx);
      const m = await this.newMember(trx, { guestId: i.guestId, propertyId, via: 'DESK' });
      return this.memberView(trx, m);
    });
  }

  private async member(trx: Trx, id: string, lock = false) {
    let s = trx.selectFrom('loyalty_member').selectAll().where('id', '=', id);
    if (lock) s = s.forUpdate();
    const m = await s.executeTakeFirst();
    if (!m) throw err(404, 'NOT_FOUND', 'No such member');
    return m;
  }

  /** Every movement of a member's points, newest first with the balance after each, and every change of their tier. */
  history(id: string) {
    return this.tdb.tx(async (trx) => {
      const m = await this.member(trx, id);
      const pts = await trx.selectFrom('loyalty_points as x').leftJoin('property as p', 'p.id', 'x.property_id').leftJoin('reservation as r', 'r.id', 'x.reservation_id').leftJoin('staff_user as s', 's.id', 'x.created_by')
        .leftJoin('loyalty_member as o', 'o.id', 'x.from_member_id').leftJoin('loyalty_earn_rule as e', 'e.id', 'x.rule_id')
        .leftJoin('loyalty_reward as w', 'w.id', 'x.reward_id').leftJoin('folio_posting as fp', 'fp.id', 'x.posting_id').leftJoin('folio as f', 'f.id', 'fp.folio_id').leftJoin('loyalty_points as back', 'back.reverses_id', 'x.id')
        .select(['x.id', 'x.kind', 'x.points', 'x.note', 'x.created_at', 'x.property_id', 'x.reverses_id', 'p.name as branch', 'r.id as reservation_id', 'r.confirmation_no', 's.full_name as by', 'o.member_no as other', 'e.name as rule_name', 'e.name_ur as rule_ur',
          'w.name as reward_name', 'w.name_ur as reward_ur', 'f.folio_no', 'fp.amount_minor as bill_minor', 'fp.currency as bill_cur', 'back.id as back_id'])
        .where('x.member_id', '=', id).orderBy('x.created_at').orderBy('x.id').execute();
      let run = 0;
      const points = pts.map((x) => { run += x.points; return { id: x.id, at: x.created_at, kind: x.kind, points: x.points, balance: run, note: x.note, branch: x.branch, booking: x.reservation_id ? { id: x.reservation_id, confirmationNo: x.confirmation_no } : null, by: x.by, otherMember: x.other, rule: x.rule_name ? { name: x.rule_name, nameUr: x.rule_ur } : null,
        reward: x.reward_name ? { name: x.reward_name, nameUr: x.reward_ur } : null, bill: x.folio_no ? { folioNo: x.folio_no, amount: money(BigInt(x.bill_minor!) < 0n ? -BigInt(x.bill_minor!) : BigInt(x.bill_minor!), x.bill_cur!) } : null,
        branchId: x.property_id, givesBack: x.reverses_id, givenBack: !!x.back_id }; }).reverse();
      const tiers = await trx.selectFrom('loyalty_tier_change as c').leftJoin('loyalty_tier as f', 'f.id', 'c.from_tier_id').innerJoin('loyalty_tier as t', 't.id', 'c.to_tier_id').leftJoin('staff_user as s', 's.id', 'c.changed_by')
        .select(['c.id', 'c.source', 'c.reason', 'c.basis', 'c.changed_at', 'f.name as from_name', 'f.name_ur as from_ur', 't.name as to_name', 't.name_ur as to_ur', 's.full_name as by'])
        .where('c.member_id', '=', id).orderBy('c.changed_at', 'desc').orderBy('c.id').execute();
      return {
        member: await this.memberView(trx, m), points,
        tiers: tiers.map((c) => ({ id: c.id, at: c.changed_at, source: c.source, reason: c.reason, basis: c.basis ?? null, from: c.from_name ? { name: c.from_name, nameUr: c.from_ur } : null, to: { name: c.to_name, nameUr: c.to_ur }, by: c.by })),
      };
    });
  }

  adjust(id: string, body: unknown) {
    const i = parse(Adjust, body);
    return this.tdb.tx(async (trx) => {
      const m = await this.member(trx, id, true);
      if (m.status !== 'ACTIVE') throw err(409, 'MEMBERSHIP_CLOSED', 'This membership is closed');
      const before = await balanceOf(trx, id);
      if (before + i.points < 0) throw err(409, 'POINTS_BELOW_ZERO', `The member has ${before} points`);
      await trx.insertInto('loyalty_points').values({ tenant_id: currentTenant().tenantId, member_id: id, kind: 'ADJUST', points: i.points, note: i.note, created_by: me() }).execute();
      await this.audit.record(trx, { action: 'loyalty.points.adjust', resourceType: 'loyalty_member', resourceId: id, before: { points: before }, after: { points: before + i.points, change: i.points, note: i.note } });
      return this.memberView(trx, m);
    });
  }

  /** A manager moves a member to another tier, or closes or reopens the membership, always with a reason. */
  change(id: string, body: unknown) {
    const i = parse(ChangeMember, body);
    return this.tdb.tx(async (trx) => {
      const m = await this.member(trx, id, true);
      if (m.version !== i.version) throw err(409, 'VERSION_CONFLICT', 'Someone else changed this membership: reload and try again');
      const set: Record<string, unknown> = { version: sql`version + 1` };
      if (i.tierId && i.tierId !== m.tier_id) {
        const t = await trx.selectFrom('loyalty_tier').select(['id', 'active']).where('id', '=', i.tierId).executeTakeFirst();
        if (!t?.active) throw err(422, 'TIER_NOT_ACTIVE', 'Choose a tier that is in use');
        set.tier_id = t.id; set.tier_since = await businessDate(trx, m.joined_property_id);
        await trx.insertInto('loyalty_tier_change').values({ tenant_id: currentTenant().tenantId, member_id: id, from_tier_id: m.tier_id, to_tier_id: t.id, source: 'BY_HAND', reason: i.reason, changed_by: me() }).execute();
      }
      if (i.status && i.status !== m.status) {
        if (i.status === 'CLOSED') Object.assign(set, { status: 'CLOSED', closed_at: new Date(), closed_by: me(), closed_reason: i.reason });
        else {
          const g = await trx.selectFrom('guest').select('merged_into').where('id', '=', m.guest_id).executeTakeFirstOrThrow();
          if (g.merged_into) throw err(409, 'GUEST_MERGED', 'This profile was merged into another one');
          Object.assign(set, { status: 'ACTIVE', closed_at: null, closed_by: null, closed_reason: null });
        }
      }
      const after = await trx.updateTable('loyalty_member').set(set as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'loyalty.member.change', resourceType: 'loyalty_member', resourceId: id, before: { tierId: m.tier_id, status: m.status }, after: { tierId: after.tier_id, status: after.status, reason: i.reason } });
      return this.memberView(trx, after);
    });
  }

  // ───────────── the guest's booking page ─────────────
  /** What the booking page shows: the guest's membership, or the way to join where the business offers it there. Nothing while the programme is off. */
  async forGuest(trx: Trx, r: { guest_id: string; status: string; property_id: string }) {
    const p = await this.programmeRow(trx);
    if (!p?.active) return null;
    const m = await trx.selectFrom('loyalty_member as m').innerJoin('loyalty_tier as t', 't.id', 'm.tier_id').select(['m.id', 'm.member_no', 'm.status', 't.name', 't.name_ur', 't.benefits']).where('m.guest_id', '=', r.guest_id).executeTakeFirst();
    if (!m && !p.guest_page_join) return null;
    const open = !['CANCELLED', 'NO_SHOW'].includes(r.status);
    return {
      name: p.name, nameUr: p.name_ur,
      member: m && m.status === 'ACTIVE' ? { memberNo: m.member_no, tier: { name: m.name, nameUr: m.name_ur, benefits: (m.benefits as { en: string; ur?: string | null }[]).map((b) => ({ en: b.en, ur: b.ur ?? null })) }, points: await balanceOf(trx, m.id) } : null,
      canJoin: !m && p.guest_page_join && open, terms: p.terms, termsUr: p.terms_ur,
      earn: (await trx.selectFrom('loyalty_earn_rule').select(['name', 'name_ur']).where('active', '=', true).where((e) => e.or([e('property_id', 'is', null), e('property_id', '=', r.property_id)])).orderBy('created_at').execute())
        .map((x) => ({ name: x.name, nameUr: x.name_ur })),                                     // how points are earned at this branch
      rewards: (await trx.selectFrom('loyalty_reward').select(['name', 'name_ur', 'description', 'description_ur', 'points']).where('active', '=', true).where((e) => e.or([e('property_id', 'is', null), e('property_id', '=', r.property_id)])).orderBy('points').orderBy('name').execute())
        .map((x) => ({ name: x.name, nameUr: x.name_ur, description: x.description, descriptionUr: x.description_ur, points: x.points })),   // what points can be spent on here
    };
  }

  joinOnPage(reservationId: string, body: unknown) {
    parse(JoinOnPage, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.active(trx);
      if (!p.guest_page_join) throw err(409, 'JOIN_NOT_OFFERED', 'Joining is not offered on the booking page');
      const r = await trx.selectFrom('reservation').select(['id', 'guest_id', 'property_id', 'status']).where('id', '=', reservationId).executeTakeFirstOrThrow();
      if (['CANCELLED', 'NO_SHOW'].includes(r.status)) throw err(409, 'BOOKING_CLOSED', 'This booking is closed');
      await this.newMember(trx, { guestId: r.guest_id, propertyId: r.property_id, via: 'GUEST_PAGE', reservationId: r.id });
      return this.forGuest(trx, r);
    });
  }
}

@Controller('v1')
export class LoyaltyController {
  constructor(@Inject(LoyaltyService) private readonly svc: LoyaltyService) {}
  @Get('loyalty') @RequirePermission('guest.view', ANY) programme() { return this.svc.programme(); }
  @Put('loyalty') @RequirePermission('loyalty.manage') save(@Body() b: unknown) { return this.svc.saveProgramme(b); }
  @Post('loyalty/tiers') @RequirePermission('loyalty.manage') addTier(@Body() b: unknown) { return this.svc.addTier(b); }
  @Patch('loyalty/tiers/:id') @RequirePermission('loyalty.manage') editTier(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.editTier(id, b); }
  @Get('loyalty/members') @RequirePermission('guest.view', ANY) members(@Query('q') q?: string, @Query('tierId') tierId?: string, @Query('status') status?: string) { return this.svc.members({ q, tierId, status }); }
  @Get('loyalty/members/:id') @RequirePermission('guest.view', ANY) history(@Param('id', uuid()) id: string) { return this.svc.history(id); }
  @Post('loyalty/members/:id/points') @RequirePermission('loyalty.adjust') adjust(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.adjust(id, b); }
  @Patch('loyalty/members/:id') @RequirePermission('loyalty.manage') change(@Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.change(id, b); }
  @Get('guests/:id/loyalty') @RequirePermission('guest.view', ANY) card(@Param('id', uuid()) id: string) { return this.svc.card(id); }
  @Post('properties/:propertyId/loyalty/members') @RequirePermission('guest.manage', P) join(@Param('propertyId', uuid()) pid: string, @Body() b: unknown) { return this.svc.join(pid, b); }
}
