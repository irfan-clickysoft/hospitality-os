import { Controller, Delete, Get, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Put, Res, StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { homeCountry } from '../common/home-country.js';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { SecretBox } from '../common/secret-box.js';
import { parse } from '../common/validate.js';
import { rulesForGuests } from '../property-setup/guest-info.js';
import { TenantDb } from '../db/tenant-db.js';
import { last4, maskId, normaliseIdNumber, type IdType } from '../front-desk/id-documents.js';
import { MediaService } from '../media/media.service.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { businessDate } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const ID_TYPES = ['CNIC', 'NICOP', 'PASSPORT', 'DRIVING_LICENSE', 'STATE_ID', 'OTHER'] as const;
const MAX_FILES = 12, MAX_EDITS = 30;

/** One person the guest says is coming. The ID number is optional for children and for family members covered by another's card. */
const PreGuest = z.object({
  fullName: z.string().trim().min(2).max(160),
  ageGroup: z.enum(['ADULT', 'CHILD']).default('ADULT'),
  nationality: z.string().regex(/^[A-Za-z]{2}$/, 'two-letter country code like PK').transform((v) => v.toUpperCase()).nullish(),
  idType: z.enum(ID_TYPES).nullish(),
  idNumber: z.string().trim().max(40).nullish(),
  /** Keep the ID number already sent for the person in this position (the page shows it masked, so it is not typed again). */
  keepId: z.boolean().default(false),
  idExpiry: businessDate.nullish(),
  relationship: z.string().trim().max(40).nullish(),
}).strict();
export const PreCheckinBody = z.object({
  guests: z.array(PreGuest).min(1).max(12),
  arrivalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time like 14:30').nullish(),
  purposeOfVisit: z.string().trim().max(80).nullish(),
  note: z.string().trim().max(500).nullish(),
  /** The guest confirms the details are right and accepts the house rules. */
  agree: z.literal(true, { error: 'Please confirm the details and accept the house rules' }),
}).strict();
const FileFields = z.object({ guestIndex: z.coerce.number().int().min(0).max(11).optional(), side: z.enum(['FRONT', 'BACK', 'PAGE', 'OTHER']).default('FRONT') });

/** What is kept for one person: the ID number only sealed, plus its last characters to show it masked. */
export interface StoredGuest { fullName: string; ageGroup: 'ADULT' | 'CHILD'; nationality: string | null; idType: IdType | null; idSealed: string | null; idLast4: string | null; idExpiry: string | null; relationship: string | null }
/** The sealed ID numbers are bound to the business and the booking: a copied value opens nowhere else. */
export const preAad = (reservationId: string) => `${currentTenant().tenantId}:precheckin:${reservationId}`;
const masked = (g: StoredGuest) => (g.idType && g.idLast4 ? maskId(g.idType, g.idLast4) : null);
const publicGuest = (g: StoredGuest) => ({ fullName: g.fullName, ageGroup: g.ageGroup, nationality: g.nationality, idType: g.idType, idMasked: masked(g), idExpiry: g.idExpiry, relationship: g.relationship });

@Injectable()
export class PreCheckinService {
  private readonly box = SecretBox.fromEnv();
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(MediaService) private readonly media: MediaService) {}

  /** Whether the guest may still send or change it: a live booking nobody on it has checked in to yet. */
  private async openFor(trx: Trx, reservationId: string, lock = false) {
    let q = trx.selectFrom('reservation').select(['id', 'property_id', 'status', 'residency', 'confirmation_no']).where('id', '=', reservationId);
    if (lock) q = q.forUpdate();
    const r = await q.executeTakeFirstOrThrow();
    const lines = await trx.selectFrom('reservation_room').select(['status', 'adults', 'children']).where('reservation_id', '=', reservationId).execute();
    const live = lines.filter((l) => l.status === 'CONFIRMED' || l.status === 'OPTION');
    const arrived = lines.some((l) => l.status === 'CHECKED_IN' || l.status === 'CHECKED_OUT');
    return { r, open: live.length > 0 && !arrived, arrived, adults: live.reduce((a, l) => a + l.adults, 0), people: live.reduce((a, l) => a + l.adults + l.children, 0) };
  }
  private row(trx: Trx, reservationId: string) { return trx.selectFrom('pre_checkin').selectAll().where('reservation_id', '=', reservationId).executeTakeFirst(); }
  private files(trx: Trx, preId: string) { return trx.selectFrom('pre_checkin_file').select(['id', 'guest_index', 'side', 'content_type', 'size_bytes', 'created_at']).where('pre_checkin_id', '=', preId).orderBy('created_at').execute(); }

  /** For the guest's booking page: whether they can send it, and what they sent, with ID numbers masked. ID photos are listed but never served back over the link. */
  async forGuest(trx: Trx, reservationId: string) {
    const s = await this.openFor(trx, reservationId);
    const row = await this.row(trx, reservationId);
    const files = row ? await this.files(trx, row.id) : [];
    return {
      home: await homeCountry(trx), canSend: s.open, checkedIn: s.arrived, maxGuests: s.people, maxFiles: MAX_FILES,
      sent: row ? { at: row.updated_at, agreedAt: row.agreed_at, guests: (row.guests as StoredGuest[]).map(publicGuest), arrivalTime: row.arrival_time ? String(row.arrival_time).slice(0, 5) : null, purposeOfVisit: row.purpose_of_visit, note: row.note } : null,
      files: files.map((f) => ({ id: f.id, guestIndex: f.guest_index, side: f.side, kind: f.content_type === 'application/pdf' ? 'PDF' : 'IMAGE' })),
    };
  }

  /** The guest sends (or changes) who is coming. Replaces what was sent before; an ID already sent can be kept without typing it again. */
  async save(reservationId: string, i: z.infer<typeof PreCheckinBody>) {
    return this.tdb.tx(async (trx) => {
      const s = await this.openFor(trx, reservationId, true);
      if (!s.open) throw fail(409, 'PRE_CHECKIN_CLOSED', s.arrived ? 'You have already checked in.' : 'This booking is no longer open. Please call the hotel.');
      const before = await this.row(trx, reservationId);
      if (before && before.edits >= MAX_EDITS) throw fail(409, 'TOO_MANY_REQUESTS', 'Your details have been changed many times already. Please tell the front desk when you arrive.');
      const prev = (before?.guests as StoredGuest[] | undefined) ?? [];
      const adults = i.guests.filter((g) => g.ageGroup === 'ADULT').length;
      if (i.guests[0]!.ageGroup !== 'ADULT') throw fail(422, 'MAIN_GUEST_ADULT', 'The first person must be the adult the booking is for.', { field: 'guests.0.ageGroup' });
      if (i.guests.length > s.people || adults > s.adults) throw fail(422, 'TOO_MANY_GUESTS', `This booking is for ${s.adults} adult(s) and ${s.people - s.adults} child(ren). Ask the hotel to change the booking for more people.`, { field: 'guests' });
      const seen = new Set<string>();
      const guests: StoredGuest[] = i.guests.map((g, k) => {
        let idType: IdType | null = g.idType ?? null, idSealed: string | null = null, idLast4: string | null = null;
        if (g.keepId) {
          const old = prev[k];
          if (!old?.idSealed || !old.idType || (g.idType && g.idType !== old.idType)) throw fail(422, 'ID_NOT_KEPT', `${g.fullName}: enter the ID number again.`, { field: `guests.${k}.idNumber` });
          idType = old.idType; idSealed = old.idSealed; idLast4 = old.idLast4;
          seen.add(`${idType}:${old.idLast4}:${k}`);
        } else if (g.idNumber) {
          if (!g.idType) throw fail(422, 'VALIDATION_FAILED', `${g.fullName}: choose the kind of ID.`, { field: `guests.${k}.idType` });
          let canonical: string;
          try { canonical = normaliseIdNumber(g.idType, g.idNumber); } catch (e) { throw fail(422, 'ID_INVALID', `${g.fullName}: ${(e as { response?: { message?: string } }).response?.message ?? 'the ID number is not valid'}`, { field: `guests.${k}.idNumber` }); }
          const key = `${g.idType}:${canonical}`;
          if (seen.has(key)) throw fail(422, 'ID_INVALID', 'The same ID number is entered twice.', { field: `guests.${k}.idNumber` });
          seen.add(key);
          idSealed = this.box.seal(canonical, preAad(reservationId)); idLast4 = last4(canonical);
        } else idType = null;
        return { fullName: g.fullName, ageGroup: g.ageGroup, nationality: g.nationality ?? null, idType, idSealed, idLast4, idExpiry: g.idExpiry ?? null, relationship: k === 0 ? null : (g.relationship?.trim() || null) };
      });
      if (!guests[0]!.idSealed) throw fail(422, 'ID_REQUIRED', 'Please give the ID number of the person the booking is for.', { field: 'guests.0.idNumber' });
      if (s.r.residency === 'NON_RESIDENT' && guests[0]!.idType !== 'PASSPORT') throw fail(422, 'PASSPORT_REQUIRED', 'Guests from abroad are registered with their passport.', { field: 'guests.0.idType' });
      const now = new Date();
      const shown = await trx.selectFrom('property').select(['guest_info', 'registration_rules', 'terms_text', 'house_rules', 'house_rules_file']).where('id', '=', s.r.property_id).executeTakeFirstOrThrow();
      const agreed = { houseRules: rulesForGuests(shown).text, terms: shown.terms_text, document: !!shown.house_rules_file };          // what they accepted, in the words of that day
      const values = { agreed_text: JSON.stringify(agreed), guests: JSON.stringify(guests), arrival_time: i.arrivalTime ?? null, purpose_of_visit: i.purposeOfVisit || null, note: i.note || null, agreed_at: now, updated_at: now };
      if (before) await trx.updateTable('pre_checkin').set({ ...values, edits: before.edits + 1, checked_by: null, checked_at: null } as never).where('id', '=', before.id).execute();   // changed details are checked again
      else await trx.insertInto('pre_checkin').values({ tenant_id: currentTenant().tenantId, property_id: s.r.property_id, reservation_id: reservationId, ...values } as never).execute();
      if (i.arrivalTime) await trx.updateTable('reservation').set({ expected_arrival: i.arrivalTime } as never).where('id', '=', reservationId).execute();
      await this.audit.record(trx, { action: before ? 'pre_checkin.update' : 'pre_checkin.submit', resourceType: 'reservation', resourceId: reservationId, propertyId: s.r.property_id,
        after: { guests: guests.length, withId: guests.filter((g) => g.idSealed).length, arrivalTime: i.arrivalTime ?? null } });
      await this.outbox.publish(trx, { aggregateType: 'reservation', aggregateId: reservationId, eventType: 'PreCheckinSubmitted', propertyId: s.r.property_id, payload: { reservationId, confirmationNo: s.r.confirmation_no, guests: guests.length } });
      return this.forGuest(trx, reservationId);
    });
  }

  /** A photo (or PDF) of an ID card, after the details are sent. Checked by its bytes; kept in the private folder, never served on the guest's link. */
  async addFile(reservationId: string, data: Buffer, fields: Record<string, string>) {
    const f = parse(FileFields, fields);
    return this.tdb.tx(async (trx) => {
      const s = await this.openFor(trx, reservationId, true);
      if (!s.open) throw fail(409, 'PRE_CHECKIN_CLOSED', s.arrived ? 'You have already checked in.' : 'This booking is no longer open. Please call the hotel.');
      const row = await this.row(trx, reservationId);
      if (!row) throw fail(409, 'PRE_CHECKIN_FIRST', 'Send your details first, then add the photos.');
      if (f.guestIndex !== undefined && f.guestIndex >= (row.guests as StoredGuest[]).length) throw fail(422, 'VALIDATION_FAILED', 'That person is not on the list.', { field: 'guestIndex' });
      const n = (await this.files(trx, row.id)).length;
      if (n >= MAX_FILES) throw fail(409, 'TOO_MANY_FILES', `Up to ${MAX_FILES} photos can be sent. Remove one first.`);
      const stored = await this.media.storePrivate(data, 'ID card');
      const ins = await trx.insertInto('pre_checkin_file').values({ tenant_id: currentTenant().tenantId, pre_checkin_id: row.id, guest_index: f.guestIndex ?? null, side: f.side, file_name: stored.fileName, content_type: stored.contentType, size_bytes: stored.size } as never).returning('id').executeTakeFirstOrThrow();
      await trx.updateTable('pre_checkin').set({ checked_by: null, checked_at: null }).where('id', '=', row.id).execute();                       // a new photo is looked at again
      await this.audit.record(trx, { action: 'pre_checkin.add_id_copy', resourceType: 'reservation', resourceId: reservationId, propertyId: s.r.property_id, after: { fileId: ins.id, guestIndex: f.guestIndex ?? null, side: f.side } });
      return this.forGuest(trx, reservationId);
    });
  }

  async removeFile(reservationId: string, fileId: string) {
    const name = await this.tdb.tx(async (trx) => {
      const s = await this.openFor(trx, reservationId, true);
      if (!s.open) throw fail(409, 'PRE_CHECKIN_CLOSED', 'This can no longer be changed. Please tell the front desk.');
      const row = await this.row(trx, reservationId);
      const f = row ? await trx.selectFrom('pre_checkin_file').select(['id', 'file_name']).where('id', '=', fileId).where('pre_checkin_id', '=', row.id).executeTakeFirst() : undefined;
      if (!f) throw new NotFoundException({ code: 'NOT_FOUND', message: 'That photo is not on this booking' });
      await trx.deleteFrom('pre_checkin_file').where('id', '=', f.id).execute();
      await trx.updateTable('pre_checkin').set({ checked_by: null, checked_at: null }).where('id', '=', row!.id).execute();
      await this.audit.record(trx, { action: 'pre_checkin.remove_id_copy', resourceType: 'reservation', resourceId: reservationId, propertyId: s.r.property_id, after: { fileId } });
      return f.file_name;
    });
    await this.media.removePrivate(name);
    return this.tdb.tx((trx) => this.forGuest(trx, reservationId));
  }

  // ───────────── the desk ─────────────
  /** What the guest sent, for the person checking them in: ID numbers masked (the check-in fills the real one in on the server), and the ID photos to compare with the card. */
  async forDesk(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select('id').where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
      const row = await this.row(trx, reservationId);
      if (!row) return { sent: false as const };
      const files = await this.files(trx, row.id);
      const checker = row.checked_by ? await trx.selectFrom('staff_user').select('full_name').where('id', '=', row.checked_by).executeTakeFirst() : undefined;
      return { sent: true as const, at: row.updated_at, firstAt: row.submitted_at, usedAt: row.used_at, checked: row.checked_at ? { at: row.checked_at, by: checker?.full_name ?? null } : null, guests: (row.guests as StoredGuest[]).map((g, k) => ({ index: k, ...publicGuest(g), hasId: !!g.idSealed })),
        arrivalTime: row.arrival_time ? String(row.arrival_time).slice(0, 5) : null, purposeOfVisit: row.purpose_of_visit, note: row.note,
        files: files.map((f) => ({ id: f.id, guestIndex: f.guest_index, side: f.side, contentType: f.content_type, size: f.size_bytes, at: f.created_at })) };
    });
  }

  /**
   * Someone at the desk has looked at the details and ID photos and they agree (D3 slice 2): where the branch offers it, the guest may now check
   * themselves in on their booking page. `on: false` takes the mark off. New details or photos from the guest take it off too.
   */
  async setChecked(propertyId: string, reservationId: string, on: boolean) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select('id').where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
      const row = await this.row(trx, reservationId);
      if (!row) throw fail(409, 'PRE_CHECKIN_NOT_FOUND', 'The guest has not sent their details for this booking.');
      if (on && !(row.guests as StoredGuest[])[0]?.idSealed) throw fail(422, 'PRE_CHECKIN_NO_ID', 'The guest did not send the main guest\'s ID number.');
      await trx.updateTable('pre_checkin').set(on ? { checked_by: currentTenant().actorId!, checked_at: new Date() } : { checked_by: null, checked_at: null }).where('id', '=', row.id).execute();
      await this.audit.record(trx, { action: on ? 'pre_checkin.checked' : 'pre_checkin.unchecked', resourceType: 'reservation', resourceId: reservationId, propertyId });
      return { ok: true };
    }).then(() => this.forDesk(propertyId, reservationId));
  }

  /** One ID photo, for staff who check guests in. Every opening is on the audit trail (sensitive-data access). */
  async fileForDesk(propertyId: string, reservationId: string, fileId: string) {
    const f = await this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation').select('id').where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!r) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Reservation not found' });
      const row = await this.row(trx, reservationId);
      const x = row ? await trx.selectFrom('pre_checkin_file').select(['id', 'file_name', 'content_type']).where('id', '=', fileId).where('pre_checkin_id', '=', row.id).executeTakeFirst() : undefined;
      if (!x) throw new NotFoundException({ code: 'NOT_FOUND', message: 'File not found' });
      await this.audit.record(trx, { action: 'pre_checkin.view_id_copy', resourceType: 'reservation', resourceId: reservationId, propertyId, after: { fileId } });
      return x;
    });
    return this.media.openPrivate(f.file_name);
  }

  /** At check-in: the ID numbers the guest sent, for the people the desk took from the pre-check-in. Marks the pre-check-in as used. */
  async idsForCheckIn(trx: Trx, reservationId: string, indexes: number[], userId: string | null): Promise<Map<number, { idType: IdType; idNumber: string; nationality: string | null; idExpiry: string | null }>> {
    const out = new Map<number, { idType: IdType; idNumber: string; nationality: string | null; idExpiry: string | null }>();
    if (!indexes.length) return out;
    const row = await trx.selectFrom('pre_checkin').selectAll().where('reservation_id', '=', reservationId).forUpdate().executeTakeFirst();
    if (!row) throw fail(422, 'PRE_CHECKIN_NOT_FOUND', 'The guest has not sent their details for this booking. Enter the ID.');
    const guests = row.guests as StoredGuest[];
    for (const k of indexes) {
      const g = guests[k];
      if (!g?.idSealed || !g.idType) throw fail(422, 'PRE_CHECKIN_NO_ID', 'The guest did not send an ID number for this person. Enter the ID.');
      out.set(k, { idType: g.idType, idNumber: this.box.open(g.idSealed, preAad(reservationId)), nationality: g.nationality, idExpiry: g.idExpiry });
    }
    await trx.updateTable('pre_checkin').set({ used_at: new Date(), used_by: userId } as never).where('id', '=', row.id).execute();
    return out;
  }
}

const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();

/** The desk's side: what the guest sent, and their ID photos. */
@Controller('v1/properties/:propertyId/reservations/:reservationId/pre-checkin')
export class DeskPreCheckinController {
  constructor(@Inject(PreCheckinService) private readonly svc: PreCheckinService) {}
  @Get() @RequirePermission('reservation.view', P)
  get(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.forDesk(p, r); }
  /** The details and ID photos are checked: the guest may check in on their booking page where the branch offers it. */
  @Put('checked') @RequirePermission('frontdesk.check_in', P)
  checked(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.setChecked(p, r, true); }
  @Delete('checked') @RequirePermission('frontdesk.check_in', P)
  unchecked(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string) { return this.svc.setChecked(p, r, false); }
  @Get('files/:fileId') @RequirePermission('frontdesk.check_in', P)
  async file(@Param('propertyId', uuid()) p: string, @Param('reservationId', uuid()) r: string, @Param('fileId', uuid()) f: string, @Res({ passthrough: true }) reply: FastifyReply) {
    const x = await this.svc.fileForDesk(p, r, f);
    reply.header('Content-Type', x.type).header('Content-Disposition', 'inline').header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(x.stream());
  }
}
