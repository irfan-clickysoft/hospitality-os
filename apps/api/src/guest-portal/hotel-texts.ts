import { createHash } from 'node:crypto';
import { Body, Controller, Get, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { readGuestInfo, rulesForGuests } from '../property-setup/guest-info.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { readyUrdu } from './phrases.js';

type Trx = Transaction<DB>;
/** The part of the guest page a text stands in, in the order the page has them. */
export const PARTS = ['rooms', 'price', 'find', 'stay', 'hotel', 'rules', 'terms', 'footer', 'menu'] as const;
export type Part = (typeof PARTS)[number];
interface Line { part: Part; line: string }

// Cut the same way as apps/staff-web/src/lib/own-words.ts: a line without its number or dash, with single spaces.
const MARK = /^\s*(?:(?:[-–—•*·▪●]|(?:\d{1,2}|[۰-۹٠-٩]{1,2})(?:\.\d{1,2})*[.)۔]|[a-zA-Z][.)])\s+)?/;
export const linesOf = (text: string | null | undefined): string[] => (text ?? '').split(/\r?\n/).map((row) => row.replace(MARK, '').trim().replace(/\s+/g, ' ')).filter((x) => /[A-Za-z]{2}/.test(x) && !/[\u0600-\u06ff]/.test(x));
/** What stands before a line when many are translated at once, so that each finds its way back whatever happens to the list in between. */
export const codeOf = (line: string): string => createHash('md5').update(line).digest('hex').slice(0, 6);

/** Every text of the branch's own that a guest can read on the booking page, line by line, each once, where it is met first. What has its own Urdu name already is left out. */
export async function guestLines(trx: Trx, propertyId: string): Promise<Line[]> {
  const p = await trx.selectFrom('property').select(['terms_text', 'registration_rules', 'guest_info', 'house_rules', 'house_rules_file', 'receipt_footer', 'address', 'tax_jurisdiction']).where('id', '=', propertyId).executeTakeFirst();
  if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
  const own = trx.selectFrom('room').innerJoin('room_type', 'room_type.id', 'room.room_type_id');
  const [types, amenities, rooms, floors, typeMedia, media, features, plans, taxes, outlets] = await Promise.all([
    trx.selectFrom('room_type').select(['id', 'name', 'description', 'bed_config']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('code').execute(),
    trx.selectFrom('room_type_amenity as x').innerJoin('amenity as a', 'a.id', 'x.amenity_id').innerJoin('room_type as t', 't.id', 'x.room_type_id').select('a.name_en').distinct().where('t.property_id', '=', propertyId).where('t.status', '=', 'ACTIVE').where('a.name_ur', 'is', null).orderBy('a.name_en').execute(),
    own.select(['room.description', 'room.bed_config']).where('room.property_id', '=', propertyId).where('room.status', '=', 'ACTIVE').orderBy('room.number').execute(),
    trx.selectFrom('floor').select('name').where('property_id', '=', propertyId).orderBy('sort_order').execute(),
    trx.selectFrom('room_type_media').select('caption').where('property_id', '=', propertyId).where('caption', 'is not', null).orderBy('sort_order').execute(),
    trx.selectFrom('property_media').select('caption').where('property_id', '=', propertyId).where('caption', 'is not', null).orderBy('sort_order').execute(),
    trx.selectFrom('property_feature').select(['name', 'name_ur', 'description', 'hours']).where('property_id', '=', propertyId).where('shown', '=', true).orderBy('sort_order').orderBy('created_at').execute(),
    trx.selectFrom('rate_plan').select('name').where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('name').execute(),
    trx.selectFrom('tax_code').select('name').where('jurisdiction', '=', p.tax_jurisdiction ?? '').orderBy('name').execute(),
    trx.selectFrom('outlet').select(['id', 'name', 'description', 'opening_note']).where('property_id', '=', propertyId).where('guest_orders', '=', true).where('status', '=', 'ACTIVE').orderBy('sort_order').orderBy('name').execute(),
  ]);
  const offers = await trx.selectFrom('offer').select(['name', 'description']).where('property_id', '=', propertyId).where('status', '=', 'ACTIVE').orderBy('kind').orderBy('name').execute();   // D3 slice 3
  const info = readGuestInfo(p.guest_info); const rules = rulesForGuests(p);
  const all: Array<[Part, Array<string | null | undefined>]> = [
    ['rooms', [...types.flatMap((t) => [t.name, t.bed_config, t.description]), ...rooms.flatMap((r) => [r.bed_config, r.description]), ...floors.map((f) => f.name), ...amenities.map((a) => a.name_en), ...typeMedia.map((m) => m.caption)]],
    ['price', [...[...plans, ...taxes].map((x) => x.name), ...offers.flatMap((o) => [o.name, o.description])]], ['find', [p.address]], ['stay', [info.mealTimes, info.parking, info.goodToKnow, info.departure, ...info.wifi.map((w) => w.label)]],
    ['hotel', [...features.flatMap((f) => [f.name_ur ? null : f.name, f.hours, f.description]), ...media.map((m) => m.caption)]],
    ['rules', rules.list.length ? rules.list.flatMap((r) => [r.title, r.text]) : [rules.text]], ['terms', [p.terms_text]], ['footer', [p.receipt_footer]], ['menu', outlets.length ? await menuTexts(trx, outlets) : []],
  ];
  const seen = new Set<string>(); const out: Line[] = [];
  for (const [part, texts] of all) for (const text of texts) for (const line of linesOf(text)) if (!seen.has(line)) { seen.add(line); out.push({ part, line }); }
  return out;
}
/** The menu a guest can order from: outlets and menus, then each part of the menu with its dishes, their sizes and extras. */
async function menuTexts(trx: Trx, outlets: Array<{ id: string; name: string; description: string | null; opening_note: string | null }>): Promise<Array<string | null>> {
  const menus = await trx.selectFrom('menu').select(['id', 'name']).where('outlet_id', 'in', outlets.map((o) => o.id)).where('status', '=', 'ACTIVE').orderBy('sort_order').execute(); const head = [...outlets.flatMap((o) => [o.name, o.description, o.opening_note]), ...menus.map((m) => m.name)];
  if (!menus.length) return head;
  const cats = await trx.selectFrom('menu_category').select(['id', 'name', 'name_ur']).where('menu_id', 'in', menus.map((m) => m.id)).orderBy('sort_order').execute(); if (!cats.length) return head;
  const items = await trx.selectFrom('menu_item').select(['id', 'category_id', 'name', 'name_ur', 'short_description', 'description', 'removable_ingredients']).where('category_id', 'in', cats.map((c) => c.id)).where('active', '=', true).orderBy('sort_order').orderBy('name').execute(); const ids = items.map((i) => i.id);
  const [sizes, groups, extras] = ids.length ? await Promise.all([
    trx.selectFrom('menu_item_variant').select('name').where('item_id', 'in', ids).where('active', '=', true).orderBy('sort_order').execute(),
    trx.selectFrom('menu_item_modifier_group as x').innerJoin('modifier_group as g', 'g.id', 'x.group_id').select('g.name').where('x.item_id', 'in', ids).where('g.active', '=', true).orderBy('x.sort_order').execute(),
    trx.selectFrom('menu_item_modifier_group as x').innerJoin('modifier_option as o', 'o.group_id', 'x.group_id').select('o.name').where('x.item_id', 'in', ids).where('o.active', '=', true).orderBy('o.sort_order').execute(),
  ]) : [[], [], []];
  return [...head, ...cats.flatMap((c) => [c.name_ur ? null : c.name, ...items.filter((i) => i.category_id === c.id).flatMap((i) => [i.name_ur ? null : i.name, i.short_description, i.description, ...i.removable_ingredients])]), ...[...sizes, ...groups, ...extras].map((x) => x.name)];
}

const Save = z.object({ items: z.array(z.object({ text: z.string().min(1).max(20_000), urdu: z.string().trim().max(20_000).transform((v) => v || null).nullable() }).strict()).min(1).max(1000) }).strict();

@Injectable()
export class HotelTextsService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async saved(trx: Trx): Promise<Map<string, string>> { return new Map((await trx.selectFrom('guest_text_urdu').select(['english', 'urdu']).execute()).map((x) => [x.english, x.urdu])); }
  private async view(trx: Trx, propertyId: string) {
    const [lines, saved] = await Promise.all([guestLines(trx, propertyId), this.saved(trx)]);
    return { items: lines.map(({ part, line }) => ({ code: codeOf(line), part, text: line, urdu: saved.get(line) ?? null, ready: readyUrdu(line) })) };
  }
  list(propertyId: string) { return this.tdb.tx((trx) => this.view(trx, propertyId)); }

  /** For the guest's page: each line that has Urdu, the hotel's own before the ready-made. */
  async forBooking(reservationId: string): Promise<{ words: Record<string, string> }> {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select('property_id').where('id', '=', reservationId).executeTakeFirstOrThrow();
      return { words: Object.fromEntries((await this.view(trx, r.property_id)).items.flatMap((x) => { const ur = x.urdu ?? x.ready; return ur ? [[x.text, ur]] : []; })) };
    });
  }

  /** Saves the Urdu for lines the branch's page has now. Empty takes the hotel's own Urdu away: the ready-made one shows again, or the English. */
  async save(propertyId: string, { items }: z.infer<typeof Save>) {
    return this.tdb.tx(async (trx) => {
      const { tenantId, actorId } = currentTenant(); const now = new Set((await guestLines(trx, propertyId)).map((x) => x.line)); const saved = await this.saved(trx);
      const changed = [...new Map(items.map((x) => [x.text, x.urdu])).entries()].filter(([text, urdu]) => now.has(text) && (saved.get(text) ?? null) !== urdu);        // a line rewritten by a colleague meanwhile has no place for this Urdu any more
      for (const [english, urdu] of changed) {
        if (urdu === null) await trx.deleteFrom('guest_text_urdu').where('english_md5', '=', createHash('md5').update(english).digest('hex')).execute();
        else await trx.insertInto('guest_text_urdu').values({ tenant_id: tenantId, english, urdu, updated_by: actorId! }).onConflict((c) => c.columns(['tenant_id', 'english_md5']).doUpdateSet({ urdu, updated_by: actorId!, updated_at: new Date() })).execute();
      }
      if (changed.length) await this.audit.record(trx, { action: 'property.guest_urdu', resourceType: 'property', resourceId: propertyId, propertyId, before: Object.fromEntries(changed.slice(0, 50).map(([k]) => [k.slice(0, 80), saved.get(k) ?? null])), after: { ...Object.fromEntries(changed.slice(0, 50).map(([k, v]) => [k.slice(0, 80), v])), changed: changed.length } });
      return { ...(await this.view(trx, propertyId)), changed: changed.length, gone: items.filter((x) => !now.has(x.text)).length };
    });
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
/** The branch's guest page in Urdu: every text a guest reads, with the Urdu it has. */
@Controller('v1/properties/:propertyId/guest-urdu')
export class HotelTextsController {
  constructor(@Inject(HotelTextsService) private readonly svc: HotelTextsService) {}
  @Get() @RequirePermission('property.guest_info', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.list(pid); }
  @Put() @RequirePermission('property.guest_info', P)
  save(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() body: unknown) { return this.svc.save(pid, parse(Save, body ?? {})); }
}
