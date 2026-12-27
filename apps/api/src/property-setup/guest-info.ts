import { BadRequestException, Body, Controller, Delete, Get, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Put, Req, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { MediaService } from '../media/media.service.js';

type Trx = Transaction<DB>;
const text = (max: number) => z.string().trim().max(max).transform((v) => v || null).nullable().default(null);

/** What a branch tells its guests on their booking page. Everything is optional; English, as the guest's documents are. */
export const GuestInfo = z.object({
  /** Up to five networks (say, "Rooms" and "Rooftop"). An open network has no password. */
  wifi: z.array(z.object({ label: z.string().trim().max(60).default(''), network: z.string().trim().min(1).max(64), password: z.string().trim().max(64).default('') }).strict()).max(5).default([]),
  whatsapp: z.string().trim().max(40).regex(/^\+?[0-9 ()-]*$/, 'A phone number, like +92 300 1234567').transform((v) => v || null).nullable().default(null),
  mealTimes: text(600), houseRules: text(80_000), parking: text(600), goodToKnow: text(2000),
  /** What a guest should do before leaving (keys, bills, taxis). Shown on the booking page from the day before check-out (14.08). */
  departure: text(2000),
  /** Also email those words the evening before check-out, to guests with an address who have not said no to service emails. */
  departureEmail: z.boolean().default(false),
  /** The booking page asks the guest about their preferences and dates worth celebrating (22.05). */
  askPreferences: z.boolean().default(false),
  /** Guests may check themselves in on their booking page once the desk has checked their details, the room is ready and nothing is left to pay (22.06). */
  selfCheckIn: z.boolean().default(false),
  /** Guests may check themselves out on their booking page on the day they leave, once the bill is settled (06.23). */
  selfCheckOut: z.boolean().default(false),
}).strict();
export type GuestInfoT = z.infer<typeof GuestInfo>;
/** One house rule. `sign` is the picture beside it and `no` whether it forbids something; left out, the page picks both from the words. */
export const HouseRule = z.object({ sign: z.string().regex(/^[a-zA-Z]{2,20}$/).nullable().default(null), no: z.boolean().nullable().default(null), title: z.string().trim().max(120).default(''), text: z.string().trim().max(1200).default('') }).strict()
  .refine((r) => !!(r.title || r.text), 'Write the rule, or take it out');
export type HouseRuleT = z.infer<typeof HouseRule>;
const Rules = z.array(HouseRule).max(60);
const Save = GuestInfo.extend({ rules: Rules.optional() });
const EMPTY: GuestInfoT = { wifi: [], whatsapp: null, mealTimes: null, houseRules: null, parking: null, goodToKnow: null, departure: null, departureEmail: false, askPreferences: false, selfCheckIn: false, selfCheckOut: false };

/** The branch's guest information as stored (older rows and missing fields read as empty). */
export function readGuestInfo(raw: unknown): GuestInfoT {
  const r = GuestInfo.safeParse(raw ?? {});
  return r.success ? r.data : EMPTY;
}
interface RulesRow { guest_info: unknown; house_rules: unknown; registration_rules: string | null; house_rules_file: string | null }
const listOf = (raw: unknown): HouseRuleT[] => { const r = Rules.safeParse(raw ?? []); return r.success ? r.data : []; };
/** The rules in plain words, one a line: for the record of what a guest accepted. */
const inWords = (rules: HouseRuleT[]): string | null => rules.map((r) => (r.title && r.text ? `${r.title}${/[.!?:؟۔]$/.test(r.title) ? '' : ':'} ${r.text.replace(/\s*\n\s*/g, ' ')}` : r.title || r.text)).join('\n') || null;
const ownWords = (p: Pick<RulesRow, 'guest_info' | 'house_rules'>): string | null => inWords(listOf(p.house_rules)) ?? readGuestInfo(p.guest_info).houseRules;
/** The house rules a guest is shown: the branch's list, or what it wrote before there was one, and its document. A branch with neither shows what it prints on its registration card. */
export function rulesForGuests(p: RulesRow) {
  return { list: listOf(p.house_rules), text: ownWords(p) ?? (p.house_rules_file ? null : p.registration_rules), file: p.house_rules_file ? { pdf: p.house_rules_file.endsWith('.pdf') } : null };
}
/** The networks as one line for a message: "Sunset-Guest (password: abc12345); Rooftop (open)". */
export function wifiLine(info: GuestInfoT): string | null {
  if (!info.wifi.length) return null;
  return info.wifi.map((w) => `${w.label ? `${w.label}: ` : ''}${w.network} (${w.password ? `password: ${w.password}` : 'no password'})`).join('; ');
}
/** For the audit trail: what changed, never the passwords themselves. */
const forAudit = (i: GuestInfoT) => ({ ...i, wifi: i.wifi.map((w) => ({ label: w.label, network: w.network, password: w.password ? '••••' : '' })) });

@Injectable()
export class GuestInfoService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(MediaService) private readonly media: MediaService) {}

  private async row(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['id', 'guest_info', 'phone', 'landline', 'address', 'maps_url', 'name', 'city', 'house_rules', 'house_rules_file', 'version', 'terms_text', 'registration_rules', 'check_in_time', 'check_out_time']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }

  async get(propertyId: string) { return this.tdb.tx((trx) => this.view(trx, propertyId)); }
  private async view(trx: Trx, propertyId: string) {
    const p = await this.row(trx, propertyId);
    const [photos, areas, types] = await Promise.all([
      trx.selectFrom('property_media').select('id').where('property_id', '=', propertyId).where('feature_id', 'is', null).where('room_id', 'is', null).limit(1).execute(),
      trx.selectFrom('property_feature').select('id').where('property_id', '=', propertyId).where('shown', '=', true).limit(1).execute(),
      trx.selectFrom('room_type as t').leftJoin('room_type_media as m', (j) => j.onRef('m.room_type_id', '=', 't.id').onRef('m.tenant_id', '=', 't.tenant_id')).select('t.name').where('t.property_id', '=', propertyId).where('t.status', '=', 'ACTIVE').where('m.id', 'is', null).orderBy('t.sort_order').orderBy('t.code').execute(),
    ]);
    // what the guest page already shows from the branch's other settings, so the editor can say where to change it
    return { ...readGuestInfo(p.guest_info), houseRules: ownWords(p), rules: listOf(p.house_rules), terms: p.terms_text, version: p.version,
      page: { photos: photos.length > 0, areas: areas.length > 0, roomTypesWithoutPhotos: types.map((x) => x.name) }, houseRulesFile: p.house_rules_file ? { pdf: p.house_rules_file.endsWith('.pdf') } : null,
      alsoShown: { name: p.name, city: p.city, phone: p.phone, landline: p.landline, address: p.address, terms: !!p.terms_text, registrationRules: !!p.registration_rules, mapsUrl: p.maps_url, checkInTime: String(p.check_in_time).slice(0, 5), checkOutTime: String(p.check_out_time).slice(0, 5) } };
  }

  async save(propertyId: string, { rules: sent, ...given }: z.infer<typeof Save>) {
    return this.tdb.tx(async (trx) => {
      const old = await this.row(trx, propertyId); const before = { ...readGuestInfo(old.guest_info), houseRules: ownWords(old) };
      // a screen opened before there was a list sends the rules as one text: unchanged, the list stays; changed, the text takes its place
      const same = sent === undefined && given.houseRules === before.houseRules; const rules = sent ?? (same ? listOf(old.house_rules) : []);
      const i = { ...given, houseRules: rules.length || sent ? null : given.houseRules };
      await trx.updateTable('property').set({ guest_info: JSON.stringify(i), house_rules: JSON.stringify(rules) } as never).where('id', '=', propertyId).execute();
      const pwChanged = before.wifi.length !== i.wifi.length || before.wifi.some((w, k) => w.password !== i.wifi[k]?.password || w.network !== i.wifi[k]?.network);
      await this.audit.record(trx, { action: 'property.guest_info', resourceType: 'property', resourceId: propertyId, propertyId, before: forAudit(before), after: forAudit({ ...i, houseRules: inWords(rules) ?? i.houseRules }), note: pwChanged ? 'Wi-Fi changed' : undefined });
      return this.view(trx, propertyId);
    });
  }

  /** The house rules as a document (PDF, or a picture of the printed sheet). A new one takes the place of the old. */
  async setRulesFile(propertyId: string, data: Buffer) {
    const stored = await this.media.storePrivate(data, 'house rules');
    try {
      const { old, view } = await this.tdb.tx(async (trx) => {
        const old = (await this.row(trx, propertyId)).house_rules_file;
        await trx.updateTable('property').set({ house_rules_file: stored.fileName } as never).where('id', '=', propertyId).execute();
        await this.audit.record(trx, { action: 'property.house_rules_file', resourceType: 'property', resourceId: propertyId, propertyId, before: { file: !!old }, after: { file: true, type: stored.contentType, size: stored.size } });
        return { old, view: await this.view(trx, propertyId) };
      });
      await this.media.removePrivate(old);
      return view;
    } catch (e) { await this.media.removePrivate(stored.fileName); throw e; }
  }
  async removeRulesFile(propertyId: string) {
    const { old, view } = await this.tdb.tx(async (trx) => {
      const old = (await this.row(trx, propertyId)).house_rules_file;
      await trx.updateTable('property').set({ house_rules_file: null } as never).where('id', '=', propertyId).execute();
      if (old) await this.audit.record(trx, { action: 'property.house_rules_file', resourceType: 'property', resourceId: propertyId, propertyId, before: { file: true }, after: { file: false } });
      return { old, view: await this.view(trx, propertyId) };
    });
    await this.media.removePrivate(old);
    return view;
  }
  async rulesFile(propertyId: string) {
    const p = await this.tdb.tx((trx) => this.row(trx, propertyId));
    if (!p.house_rules_file) throw new NotFoundException({ code: 'NOT_FOUND', message: 'There is no document' });
    return this.media.openPrivate(p.house_rules_file);
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };

@Controller('v1/properties/:propertyId/guest-info')
export class GuestInfoController {
  constructor(@Inject(GuestInfoService) private readonly svc: GuestInfoService) {}
  /** Staff at the branch can read it (the front desk is asked for the Wi-Fi all day). */
  @Get() @RequirePermission('property.view', P)
  get(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.get(pid); }
  @Put() @RequirePermission('property.guest_info', P)
  save(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() body: unknown) { return this.svc.save(pid, parse(Save, body ?? {})); }
  @Get('house-rules') @RequirePermission('property.view', P)
  async rules(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const f = await this.svc.rulesFile(pid);
    reply.header('Content-Type', f.type).header('Content-Disposition', 'inline').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(f.stream());
  }
  @Post('house-rules') @RequirePermission('property.guest_info', P)
  async setRules(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Req() req: FastifyRequest) {
    const part = req.isMultipart() ? await req.file() : undefined;
    if (!part) throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'Send the document as an upload' });
    return this.svc.setRulesFile(pid, await part.toBuffer());
  }
  @Delete('house-rules') @RequirePermission('property.guest_info', P)
  removeRules(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.removeRulesFile(pid); }
}
