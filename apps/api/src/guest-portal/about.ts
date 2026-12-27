import { HttpException, Inject, Injectable } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { Occasion } from '../guests/occasions.js';
import { readGuestInfo } from '../property-setup/guest-info.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2, work package D3, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): what the booking page asks and tells the guest.
 * - Where the branch asks (its guest page settings), the guest says what they like (the business's preference list, which the desk and room choice
 *   use) and the dates they celebrate: it goes straight onto their profile (22.05, 14.10).
 * - From the day before they leave, the page tells them what the branch writes for departure, with the check-out time (14.08).
 */
type Trx = Transaction<DB>;
const err = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const OPEN = ['CONFIRMED', 'OPTION', 'CHECKED_IN'];
const MAX_FROM_GUEST = 5;
export const SaveAbout = z.object({ preferences: z.array(z.string().uuid()).max(30), occasions: z.array(Occasion).max(MAX_FROM_GUEST) }).strict();
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

@Injectable()
export class GuestAboutService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  /** The form on the booking page: null where the branch does not ask, or the booking is over. Dates the desk keeps are not shown: they may be a surprise. */
  async forPage(trx: Trx, r: { property_id: string; guest_id: string; status: string }) {
    const p = await trx.selectFrom('property').select('guest_info').where('id', '=', r.property_id).executeTakeFirstOrThrow();
    if (!readGuestInfo(p.guest_info).askPreferences || !OPEN.includes(r.status)) return null;
    const [options, chosen, occasions] = await Promise.all([
      trx.selectFrom('preference_option').select(['id', 'category', 'name', 'name_ur']).where('active', '=', true).orderBy('sort_order').orderBy('name').execute(),
      trx.selectFrom('guest_preference').select('option_id').where('guest_id', '=', r.guest_id).execute(),
      trx.selectFrom('guest_occasion').select(['id', 'kind', 'month', 'day', 'note']).where('guest_id', '=', r.guest_id).where('source', '=', 'GUEST').orderBy('month').orderBy('day').execute(),
    ]);
    const on = new Set(options.map((o) => o.id));
    return {
      options: options.map((o) => ({ id: o.id, category: o.category, name: o.name, nameUr: o.name_ur })),
      chosen: chosen.map((c) => c.option_id).filter((id) => on.has(id)),
      occasions: occasions.map((o) => ({ id: o.id, kind: o.kind, month: o.month, day: o.day, note: o.note })),
    };
  }

  /** What the branch tells a guest who leaves tomorrow or today: shown from the day before departure while they are in the house. */
  async departureFor(trx: Trx, r: { property_id: string }, lines: Array<{ status: string; departure: string; lateUntil?: string | null }>) {
    const live = lines.filter((l) => ['CHECKED_IN', 'CONFIRMED', 'OPTION'].includes(l.status));
    if (!live.some((l) => l.status === 'CHECKED_IN')) return null;
    const p = await trx.selectFrom('property').select(['business_date', 'check_out_time', 'guest_info']).where('id', '=', r.property_id).executeTakeFirstOrThrow();
    const leaves = live.map((l) => String(l.departure)).sort().slice(-1)[0]!;
    if (leaves > addDays(String(p.business_date), 1)) return null;
    const usual = String(p.check_out_time).slice(0, 5);
    const late = live.filter((l) => l.departure === leaves && l.lateUntil).map((l) => String(l.lateUntil).slice(0, 5)).sort().slice(-1)[0];   // a late check-out they bought (D3 slice 3)
    return { date: leaves, time: late && late > usual ? late : usual, text: readGuestInfo(p.guest_info).departure };
  }

  /** The guest's own answers: the preferences they tick replace those on the profile (they know best); their own dates are kept, added or taken off. */
  async save(reservationId: string, body: unknown) {
    const i = parse(SaveAbout, body);
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select(['property_id', 'guest_id', 'status']).where('id', '=', reservationId).executeTakeFirstOrThrow();
      const g = await trx.selectFrom('guest').select(['id', 'merged_into']).where('id', '=', r.guest_id).forUpdate().executeTakeFirstOrThrow();
      if (!(await this.forPage(trx, r))) throw err(409, 'NOT_OFFERED', 'This booking page does not ask for preferences');
      const ids = [...new Set(i.preferences)];
      if (ids.length) { const found = await trx.selectFrom('preference_option').select('id').where('id', 'in', ids).where('active', '=', true).execute(); if (found.length !== ids.length) throw err(422, 'PREFERENCE_UNKNOWN', 'Choose from the list'); }
      const keys = i.occasions.map((o) => `${o.kind}:${o.month}:${o.day}`);
      if (new Set(keys).size !== keys.length) throw err(422, 'OCCASION_TWICE', 'The same date is there twice');
      const tenant = currentTenant().tenantId;
      const before = (await trx.selectFrom('guest_preference').select('option_id').where('guest_id', '=', g.id).execute()).map((x) => x.option_id);
      const off = before.filter((x) => !ids.includes(x)), on = ids.filter((x) => !before.includes(x));
      if (off.length) await trx.deleteFrom('guest_preference').where('guest_id', '=', g.id).where('option_id', 'in', off).execute();
      if (on.length) await trx.insertInto('guest_preference').values(on.map((o) => ({ tenant_id: tenant, guest_id: g.id, option_id: o, note: null, added_by: null, source: 'GUEST' }))).execute();
      const had = await trx.selectFrom('guest_occasion').select(['id', 'kind', 'month', 'day', 'note', 'source']).where('guest_id', '=', g.id).execute();
      const mine = had.filter((o) => o.source === 'GUEST');
      const gone = mine.filter((o) => !keys.includes(`${o.kind}:${o.month}:${o.day}`));
      if (gone.length) await trx.deleteFrom('guest_occasion').where('id', 'in', gone.map((o) => o.id)).execute();
      let added = 0;
      for (const o of i.occasions) {
        const same = had.find((x) => x.kind === o.kind && x.month === o.month && x.day === o.day);
        if (same?.source === 'GUEST') { if (same.note !== o.note) await trx.updateTable('guest_occasion').set({ note: o.note }).where('id', '=', same.id).execute(); continue; }
        if (same) continue;                                                                     // the desk has it already
        if (had.length - gone.length + added >= 10) break;
        await trx.insertInto('guest_occasion').values({ tenant_id: tenant, guest_id: g.id, kind: o.kind, month: o.month, day: o.day, year: null, note: o.note, source: 'GUEST', added_by: null }).execute();
        added++;
      }
      await this.audit.record(trx, { action: 'guest.about_from_page', resourceType: 'guest', resourceId: g.id, propertyId: r.property_id,
        before: { preferences: before, occasions: mine.map((o) => `${o.kind}:${o.month}:${o.day}`) }, after: { preferences: ids, occasions: keys, reservationId } });
      return (await this.forPage(trx, r))!;
    });
  }
}
