import { Body, Controller, Get, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';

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
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async row(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['id', 'guest_info', 'phone', 'address', 'maps_url', 'check_in_time', 'check_out_time']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Property not found' });
    return p;
  }

  async get(propertyId: string) { return this.tdb.tx((trx) => this.view(trx, propertyId)); }
  private async view(trx: Trx, propertyId: string) {
    const p = await this.row(trx, propertyId);
    // what the guest page already shows from the branch's other settings, so the editor can say where to change it
    return { ...readGuestInfo(p.guest_info), alsoShown: { phone: p.phone, address: p.address, mapsUrl: p.maps_url, checkInTime: String(p.check_in_time).slice(0, 5), checkOutTime: String(p.check_out_time).slice(0, 5) } };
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
}
