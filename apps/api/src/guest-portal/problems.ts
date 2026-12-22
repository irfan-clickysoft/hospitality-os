import { HttpException, Inject, Injectable } from '@nestjs/common';
import { sql, type Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { CaseService, GUEST_PHOTOS, GUEST_PROBLEMS, type GuestProblem } from '../cases/case.service.js';
import { TenantDb } from '../db/tenant-db.js';
import { uuid } from '../property-setup/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
/** How many of a booking's reports can be waiting at once, and how many it can send in a day. */
export const OPEN_REPORTS = 5, REPORTS_PER_DAY = 10;

export const ProblemBody = z.object({
  kind: z.enum(Object.keys(GUEST_PROBLEMS) as [GuestProblem, ...GuestProblem[]]),
  description: z.string().trim().min(3, 'Tell us a little about the problem').max(1000),
  urgent: z.boolean().default(false),
  /** Which room, when more than one room on the booking is checked in. */
  reservationRoomId: uuid.optional(),
}).strict();
export const StillWrong = z.object({ note: z.string().trim().min(3, 'Tell us what is still wrong').max(500) }).strict();

const LABEL_TO_KIND = new Map<string, GuestProblem>(Object.entries(GUEST_PROBLEMS).map(([k, v]) => [v.label, k as GuestProblem]));

/**
 * "Something not right?" on the guest's booking link. While someone on the booking is checked in, the guest reports a problem; it goes to the
 * complaints register like a report taken at the desk, and the inbox tells staff until someone takes it on. The guest sees where it stands and
 * the hotel's message about it, and can say it is still not right once it has been marked resolved. Only reports made on the link are shown:
 * what staff log about a guest stays with staff.
 */
@Injectable()
export class GuestProblemService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(CaseService) private readonly cases: CaseService) {}

  private async inHouse(trx: Trx, reservationId: string) {
    return (await sql<{ id: string; room_id: string; room: string }>`SELECT l.id, rm.id AS room_id, rm.number AS room FROM reservation_room l JOIN room_assignment a ON a.assignment_ref = l.id AND a.status = 'IN_HOUSE' JOIN room rm ON rm.id = a.room_id
      WHERE l.tenant_id = ${currentTenant().tenantId} AND l.reservation_id = ${reservationId} AND l.status = 'CHECKED_IN' ORDER BY l.line_no`.execute(trx)).rows;
  }
  private async list(trx: Trx, reservationId: string, canReport: boolean) {
    const rows = await trx.selectFrom('case_record as c').leftJoin('room as rm', 'rm.id', 'c.room_id')
      .select(['c.id', 'c.ref', 'c.category', 'c.severity', 'c.status', 'c.description', 'c.reported_at', 'c.resolved_at', 'c.guest_message', 'c.guest_message_at', 'rm.number as room'])
      .where('c.reservation_id', '=', reservationId).where('c.channel', '=', 'GUEST_LINK').where('c.confidentiality', '=', 'NORMAL').orderBy('c.reported_at', 'desc').limit(20).execute();
    const pics = rows.length ? await trx.selectFrom('case_media').select(['id', 'case_id']).where('case_id', 'in', rows.map((r) => r.id)).where('by_guest', '=', true).orderBy('created_at').execute() : [];
    return rows.map((r) => ({
      id: r.id, ref: r.ref, kind: LABEL_TO_KIND.get(r.category ?? '') ?? 'OTHER', room: r.room, description: r.description, urgent: r.severity === 'CRITICAL',
      status: r.status === 'CLOSED' ? 'RESOLVED' : r.status, reportedAt: r.reported_at, resolvedAt: r.resolved_at, message: r.guest_message, messageAt: r.guest_message_at,
      canSayStillWrong: canReport && r.status === 'RESOLVED',
      photos: pics.filter((p) => p.case_id === r.id).map((p) => ({ id: p.id })),
      canAddPhoto: canReport && ['OPEN', 'IN_PROGRESS'].includes(r.status) && pics.filter((p) => p.case_id === r.id).length < GUEST_PHOTOS,
    }));
  }

  /** For the booking page: nothing until someone on the booking has checked in and no report has been made; else whether they can report now, and their reports. */
  async forPage(trx: Trx, reservationId: string) {
    const rooms = await this.inHouse(trx, reservationId);
    const items = await this.list(trx, reservationId, rooms.length > 0);
    if (!rooms.length && !items.length) return null;
    return { canReport: rooms.length > 0, rooms: rooms.map((r) => ({ id: r.id, roomNumber: r.room })), items };
  }
  async mine(reservationId: string) {
    return this.tdb.tx(async (trx) => { const rooms = await this.inHouse(trx, reservationId); return { items: await this.list(trx, reservationId, rooms.length > 0) }; });
  }

  async report(reservationId: string, i: z.infer<typeof ProblemBody>) {
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('reservation as r').innerJoin('guest as g', 'g.id', 'r.guest_id').select(['r.id', 'r.property_id', 'r.guest_id', 'g.full_name'])
        .where('r.id', '=', reservationId).forUpdate('r').executeTakeFirstOrThrow();                // one report at a time per booking, so the limits hold
      const rooms = await this.inHouse(trx, reservationId);
      if (!rooms.length) throw fail(409, 'NOT_IN_HOUSE', 'You can report a problem here once you have checked in. Until then, please call the hotel.');
      const room = i.reservationRoomId ? rooms.find((x) => x.id === i.reservationRoomId) : rooms.length === 1 ? rooms[0] : undefined;
      if (!room) throw fail(422, 'ROOM_REQUIRED', i.reservationRoomId ? 'That room is not checked in on this booking' : 'Choose the room the problem is in');
      const n = (await sql<{ open: number; day: number }>`SELECT count(*) FILTER (WHERE status IN ('OPEN','IN_PROGRESS'))::int AS open, count(*) FILTER (WHERE reported_at > now() - interval '1 day')::int AS day
        FROM case_record WHERE tenant_id = ${currentTenant().tenantId} AND reservation_id = ${reservationId} AND channel = 'GUEST_LINK'`.execute(trx)).rows[0]!;
      if (n.open >= OPEN_REPORTS) throw fail(409, 'TOO_MANY_OPEN', 'We are already working on several of your reports. For anything else, please call the front desk.');
      if (n.day >= REPORTS_PER_DAY) throw fail(409, 'TOO_MANY_REPORTS', 'You have sent several reports today. Please call the front desk.');
      const c = await this.cases.reportFromGuest(trx, { propertyId: r.property_id, reservationId, roomId: room.room_id, guestId: r.guest_id, guestName: r.full_name, kind: i.kind, description: i.description, urgent: i.urgent });
      return { ref: c.ref, items: await this.list(trx, reservationId, true) };
    });
  }

  /** A picture of the problem, while the guest is staying. Returns the reports with it. */
  async addPhoto(reservationId: string, caseId: string, data: Buffer) {
    if (!(await this.tdb.tx((trx) => this.inHouse(trx, reservationId))).length) throw fail(409, 'NOT_IN_HOUSE', 'Your stay has ended. Please tell us about it in your feedback, or call the hotel.');
    await this.cases.addGuestPhoto(reservationId, caseId, data);
    return this.mine(reservationId);
  }
  photo(reservationId: string, caseId: string, photoId: string) { return this.cases.guestPhotoFile(reservationId, caseId, photoId); }

  async stillWrong(reservationId: string, caseId: string, note: string) {
    return this.tdb.tx(async (trx) => {
      if (!(await this.inHouse(trx, reservationId)).length) throw fail(409, 'NOT_IN_HOUSE', 'Your stay has ended. Please tell us about it in your feedback, or call the hotel.');
      await this.cases.reopenByGuest(trx, reservationId, caseId, note);
      return { items: await this.list(trx, reservationId, true) };
    });
  }
}
