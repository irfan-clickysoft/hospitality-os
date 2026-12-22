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
  mealTimes: text(600), houseRules: text(3000), parking: text(600), goodToKnow: text(2000),
}).strict();
export type GuestInfoT = z.infer<typeof GuestInfo>;
const EMPTY: GuestInfoT = { wifi: [], whatsapp: null, mealTimes: null, houseRules: null, parking: null, goodToKnow: null };

/** The branch's guest information as stored (older rows and missing fields read as empty). */
export function readGuestInfo(raw: unknown): GuestInfoT {
  const r = GuestInfo.safeParse(raw ?? {});
  return r.success ? r.data : EMPTY;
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
    const p = await trx.selectFrom('property').select(['id', 'guest_info', 'phone', 'landline', 'address', 'maps_url', 'name', 'city', 'house_rules_file', 'terms_text', 'registration_rules', 'check_in_time', 'check_out_time']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }

  async get(propertyId: string) { return this.tdb.tx((trx) => this.view(trx, propertyId)); }
  private async view(trx: Trx, propertyId: string) {
    const p = await this.row(trx, propertyId);
    // what the guest page already shows from the branch's other settings, so the editor can say where to change it
    return { ...readGuestInfo(p.guest_info), houseRulesFile: p.house_rules_file ? { pdf: p.house_rules_file.endsWith('.pdf') } : null,
      alsoShown: { name: p.name, city: p.city, phone: p.phone, landline: p.landline, address: p.address, terms: !!p.terms_text, registrationRules: !!p.registration_rules, mapsUrl: p.maps_url, checkInTime: String(p.check_in_time).slice(0, 5), checkOutTime: String(p.check_out_time).slice(0, 5) } };
  }

  async save(propertyId: string, i: GuestInfoT) {
    return this.tdb.tx(async (trx) => {
      const before = readGuestInfo((await this.row(trx, propertyId)).guest_info);
      await trx.updateTable('property').set({ guest_info: JSON.stringify(i) } as never).where('id', '=', propertyId).execute();
      const pwChanged = before.wifi.length !== i.wifi.length || before.wifi.some((w, k) => w.password !== i.wifi[k]?.password || w.network !== i.wifi[k]?.network);
      await this.audit.record(trx, { action: 'property.guest_info', resourceType: 'property', resourceId: propertyId, propertyId, before: forAudit(before), after: forAudit(i), note: pwChanged ? 'Wi-Fi changed' : undefined });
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
  save(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() body: unknown) { return this.svc.save(pid, parse(GuestInfo, body ?? {})); }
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
