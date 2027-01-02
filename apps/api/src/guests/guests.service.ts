import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import type { DB } from '@hos/db';
import type { z } from 'zod';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { idSearchHashes } from '../front-desk/id-documents.js';
import { normalizePhone } from './phone.js';
import { residencyOf, type Address, type CreateGuest, type UpdateGuest } from './schemas.js';

/** The address as one object, null when none of it is known. */
const addressOf = (g: any) => (g.address_line || g.address_city || g.address_region || g.address_postal_code || g.address_country ? { line: g.address_line ?? null, city: g.address_city ?? null, region: g.address_region ?? null, postalCode: g.address_postal_code ?? null, country: g.address_country ?? null } : null);
const addressColumns = (a: z.infer<typeof Address> | null) => ({ address_line: a?.line || null, address_city: a?.city || null, address_region: a?.region || null, address_postal_code: a?.postalCode || null, address_country: a?.country || null });
const dto = (g: any) => ({ id: g.id, fullName: g.full_name, phone: g.phone, email: g.email, nationality: g.nationality, residency: g.residency, vip: g.vip, doNotRent: g.do_not_rent, notes: g.notes, version: g.version, vipLevelId: g.vip_level_id ?? null, mergedInto: g.merged_into ?? null, companyId: g.company_id ?? null, designation: g.designation ?? null, address: addressOf(g) });

@Injectable()
export class GuestsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  async create(i: z.infer<typeof CreateGuest>) { return this.tdb.tx((trx) => this.createIn(trx, i)); }

  /** Same as create, inside the caller's transaction (a booking creates its guest atomically). */
  async createIn(trx: Transaction<DB>, i: z.infer<typeof CreateGuest>) {
    {
      const home = await homeCountry(trx); const norm = normalizePhone(i.phone, home);
      if (!i.allowDuplicate && (norm || i.email)) {
        const dup = await trx.selectFrom('guest').selectAll().where('merged_into', 'is', null).where((eb) => eb.or([...(norm ? [eb('phone_norm', '=', norm)] : []), ...(i.email ? [eb('email', '=', i.email)] : [])])).limit(5).execute();
        if (dup.length) throw new HttpException({ code: 'DUPLICATE_GUEST', message: 'A guest with this phone number or email already exists. Use the existing profile or confirm it is a different person.', candidates: dup.map(dto) }, 409);
      }
      if (i.companyId) await this.companyInUse(trx, i.companyId);
      const g = await trx.insertInto('guest').values({ tenant_id: currentTenant().tenantId, full_name: i.fullName.trim(), phone: i.phone ?? null, phone_norm: norm, email: i.email ?? null,
        nationality: i.nationality ?? null, residency: residencyOf(i.nationality, home), vip: i.vip, notes: i.notes ?? null, company_id: i.companyId ?? null, designation: i.designation ?? null, ...addressColumns(i.address ?? null) }).returningAll().executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'guest.create', resourceType: 'guest', resourceId: g.id, after: { fullName: g.full_name, nationality: g.nationality, vip: g.vip } });
      return dto(g);
    }
  }

  /** Where the guest lives, as they said at check-in; inside the caller's transaction. Nothing is written when it is what the profile has. */
  async setAddressIn(trx: Transaction<DB>, id: string, address: z.infer<typeof Address>) {
    const before = await trx.selectFrom('guest').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
    const cols = addressColumns(address);
    if (Object.entries(cols).every(([k, v]) => ((before as Record<string, unknown>)[k] ?? null) === v)) return;
    const after = await trx.updateTable('guest').set({ ...cols, version: sql`version + 1` } as never).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
    await this.audit.record(trx, { action: 'guest.update', resourceType: 'guest', resourceId: id, before: dto(before), after: dto(after) });
  }

  private async companyInUse(trx: Transaction<DB>, id: string) {
    const c = await trx.selectFrom('company').select('status').where('id', '=', id).executeTakeFirst();
    if (!c || c.status === 'ARCHIVED') throw new HttpException({ code: 'COMPANY_UNKNOWN', message: 'Choose a company that is in use' }, 422);
  }

  async get(id: string) {
    const g = await this.tdb.tx((trx) => trx.selectFrom('guest').selectAll().where('id', '=', id).executeTakeFirst());
    if (!g) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Guest not found' });
    return dto(g);
  }

  /**
   * Find a returning guest from whatever the desk has: any part of the name in any order, a phone number in any format, an email, or an ID number (CNIC or passport).
   * An ID is matched through its keyed hash: the number itself is never readable here. Each result says how many stays the guest has had and when the last was.
   */
  async search(q: string, limit = 20) {
    const text = q.trim();
    if (text.length < 2) return [];
    const tokens = text.split(/\s+/).map((t) => t.replace(/[%_]/g, '')).filter((t) => t.length >= 2).slice(0, 5);
    const hashes = idSearchHashes(text);
    const out = await this.tdb.tx(async (trx) => {
      const norm = normalizePhone(text, await homeCountry(trx));
      const rows = await trx.selectFrom('guest').selectAll().where('merged_into', 'is', null).where((eb) => eb.or([
        sql<boolean>`full_name % ${text}`,
        ...(tokens.length ? [eb.and(tokens.map((t) => sql<boolean>`full_name ILIKE ${'%' + t + '%'}`))] : []),
        ...(norm ? [eb('phone_norm', 'like', `%${norm.slice(-9)}`)] : []), eb('email', '=', text),
        ...(/^[A-Za-z]{1,4}[0-9]{7}$/.test(text) ? [eb('id', 'in', eb.selectFrom('loyalty_member').select('guest_id').where('member_no', '=', text.toUpperCase()))] : []),   // a loyalty member number (D9)
        ...(hashes.length ? [eb('id', 'in', eb.selectFrom('stay_guest as sg').innerJoin('reservation_room as rr', 'rr.id', 'sg.reservation_room_id').innerJoin('reservation as r', 'r.id', 'rr.reservation_id').select('r.guest_id').where('sg.id_hash', 'in', hashes))] : []),
      ])).orderBy(sql`similarity(full_name, ${text})`, 'desc').limit(Math.min(limit, 50)).execute();
      if (!rows.length) return [];
      const ids = rows.map((g) => g.id);
      const stays = await trx.selectFrom('reservation as r').innerJoin('reservation_room as rr', 'rr.reservation_id', 'r.id').select(['r.guest_id', sql<number>`count(distinct r.id)::int`.as('n'), sql<string>`max(rr.arrival)`.as('last')])
        .where('r.guest_id', 'in', ids).where('rr.status', 'in', ['CHECKED_IN', 'CHECKED_OUT']).groupBy('r.guest_id').execute();
      const byId = hashes.length ? new Set((await trx.selectFrom('stay_guest as sg').innerJoin('reservation_room as rr', 'rr.id', 'sg.reservation_room_id').innerJoin('reservation as r', 'r.id', 'rr.reservation_id').select('r.guest_id').where('sg.id_hash', 'in', hashes).where('r.guest_id', 'in', ids).execute()).map((x) => x.guest_id)) : new Set<string>();
      return rows.map((g) => { const st = stays.find((x) => x.guest_id === g.id); return { ...dto(g), stays: st?.n ?? 0, lastStay: st?.last ?? null, matchedById: byId.has(g.id) }; });
    });
    return out;
  }

  async update(id: string, i: z.infer<typeof UpdateGuest>) {
    return this.tdb.tx(async (trx) => {
      const before = await trx.selectFrom('guest').selectAll().where('id', '=', id).executeTakeFirst();
      if (!before) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Guest not found' });
      const m: Record<string, unknown> = { version: sql`version + 1` };
      if (i.fullName !== undefined) m.full_name = i.fullName.trim();
      if (i.phone !== undefined) { m.phone = i.phone; m.phone_norm = normalizePhone(i.phone, await homeCountry(trx)); }
      if (i.email !== undefined) m.email = i.email;
      if (i.nationality !== undefined) { m.nationality = i.nationality; m.residency = residencyOf(i.nationality, await homeCountry(trx)); }
      if (i.vip !== undefined) m.vip = i.vip;
      if (i.doNotRent !== undefined) m.do_not_rent = i.doNotRent;
      if (i.notes !== undefined) m.notes = i.notes;
      if (i.address !== undefined) Object.assign(m, addressColumns(i.address));
      if (i.designation !== undefined) m.designation = i.designation;
      if (i.companyId !== undefined) {
        if (i.companyId && i.companyId !== before.company_id) await this.companyInUse(trx, i.companyId);
        m.company_id = i.companyId;
      }
      const after = await trx.updateTable('guest').set(m as never).where('id', '=', id).where('version', '=', i.version).returningAll().executeTakeFirst();
      if (!after) throw new HttpException({ code: 'VERSION_CONFLICT', message: 'This guest was changed by someone else. Reload and try again.' }, 412);
      await this.audit.record(trx, { action: 'guest.update', resourceType: 'guest', resourceId: id, before: dto(before), after: dto(after) });
      return dto(after);
    });
  }
}
