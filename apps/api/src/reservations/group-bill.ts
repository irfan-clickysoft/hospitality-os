import { Body, Controller, Get, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FolioService, fmt, type Trx } from '../folio/folio.service.js';
import { money } from '../folio/schemas.js';
import { currentTenant } from '../tenancy/tenant-context.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const Move = z.object({ reservationId: z.string().uuid(), amount: money.optional() }).strict();
const Undo = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const code = (seq: number) => `GRP-${String(seq).padStart(4, '0')}`;

/** One bill for the whole group: a master folio onto which each guest's bill (all of it or part) can be moved, paid for once by whoever pays for the group. Guests keep paying their own extras on their own bills. */
@Injectable()
export class GroupBillService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(AuditService) private readonly audit: AuditService) {}

  private async group(trx: Trx, propertyId: string, id: string) {
    const g = await trx.selectFrom('reservation_group').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst(); if (!g) throw fail(404, 'NOT_FOUND', 'No such group'); return g;
  }
  private async master(trx: Trx, groupId: string) { return trx.selectFrom('folio').selectAll().where('group_id', '=', groupId).where('status', '<>', 'VOID').executeTakeFirst(); }
  private async ensureMaster(trx: Trx, propertyId: string, g: Awaited<ReturnType<GroupBillService['group']>>) {
    const have = await this.master(trx, g.id); if (have) return have;
    if (g.status !== 'OPEN') throw fail(409, 'GROUP_CLOSED', 'This group is cancelled');
    const p = await this.folios.property(trx, propertyId);
    const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, 'folio', 1)
      ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
    return trx.insertInto('folio').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, folio_no: `${p.code}-F${seq.padStart(6, '0')}`, folio_type: 'MASTER', group_id: g.id, company_id: g.company_id, currency: p.currency } as never).returningAll().executeTakeFirstOrThrow();
  }
  async create(propertyId: string, groupId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const g = await this.group(trx, propertyId, groupId); const had = await this.master(trx, groupId); const f = await this.ensureMaster(trx, propertyId, g);
      if (!had) await this.audit.record(trx, { action: 'group.bill.open', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { folioId: f.id, by: userId } });
      return { folioId: f.id, folioNo: f.folio_no };
    });
  }

  async view(propertyId: string, groupId: string) {
    return this.tdb.tx(async (trx) => {
      const g = await this.group(trx, propertyId, groupId); const f = await this.master(trx, groupId); const cur = (await this.folios.property(trx, propertyId)).currency;
      const members = await sql<{ rid: string; conf: string; guest: string; status: string; folio_id: string | null; balance: string | null }>`
        SELECT r.id AS rid, r.confirmation_no AS conf, gu.full_name AS guest, r.status, fo.id AS folio_id, fo.balance_minor::text AS balance
        FROM reservation r JOIN guest gu ON gu.tenant_id = r.tenant_id AND gu.id = r.guest_id
        LEFT JOIN folio fo ON fo.tenant_id = r.tenant_id AND fo.reservation_id = r.id AND fo.folio_type = 'GUEST' AND fo.status <> 'VOID'
        WHERE r.tenant_id = ${currentTenant().tenantId} AND r.group_id = ${groupId} AND r.status <> 'CANCELLED' ORDER BY r.created_at`.execute(trx);
      const tr = f ? await sql<{ id: string; rid: string; conf: string; guest: string; amount: string; at: string; reversed: string | null }>`
        SELECT t.id, t.reservation_id AS rid, r.confirmation_no AS conf, gu.full_name AS guest, t.amount_minor::text AS amount, t.created_at::text AS at, t.reversed_at::text AS reversed
        FROM group_transfer t JOIN reservation r ON r.tenant_id = t.tenant_id AND r.id = t.reservation_id JOIN guest gu ON gu.tenant_id = r.tenant_id AND gu.id = r.guest_id
        WHERE t.tenant_id = ${currentTenant().tenantId} AND t.group_id = ${groupId} ORDER BY t.created_at DESC`.execute(trx) : { rows: [] };
      const pays = f ? await trx.selectFrom('payment').select(['id', 'receipt_no', 'kind', 'method', 'status', 'amount_minor', 'created_at']).where('folio_id', '=', f.id).orderBy('created_at', 'desc').execute() : [];
      const moved = tr.rows.filter((x) => !x.reversed).reduce((s, x) => s + BigInt(x.amount), 0n);
      return { group: { id: g.id, code: code(g.seq), name: g.name, status: g.status },
        folio: f ? { id: f.id, folioNo: f.folio_no, status: f.status, balance: fmt(f.balance_minor, cur).amount, moved: fmt(moved, cur).amount } : null,
        members: members.rows.map((m) => ({ reservationId: m.rid, confirmationNo: m.conf, guest: m.guest, status: m.status, folioId: m.folio_id, owes: BigInt(m.balance ?? '0') > 0n ? fmt(m.balance!, cur).amount : '0.00' })),
        transfers: tr.rows.map((x) => ({ id: x.id, reservationId: x.rid, confirmationNo: x.conf, guest: x.guest, amount: fmt(x.amount, cur).amount, at: x.at, reversed: !!x.reversed })),
        payments: pays.map((p) => ({ id: p.id, receiptNo: p.receipt_no, kind: p.kind, method: p.method, status: p.status, amount: fmt(p.amount_minor, cur).amount, at: p.created_at })) };
    });
  }

  /** Moves a guest's bill (all of what they owe, or part of it) onto the group bill. */
  async move(propertyId: string, groupId: string, userId: string, i: z.infer<typeof Move>) {
    return this.tdb.tx(async (trx) => {
      const g = await this.group(trx, propertyId, groupId); const mf = await this.ensureMaster(trx, propertyId, g); const p = await this.folios.property(trx, propertyId);
      const res = await trx.selectFrom('reservation').select(['id', 'confirmation_no', 'group_id']).where('id', '=', i.reservationId).where('property_id', '=', propertyId).executeTakeFirst();
      if (!res || res.group_id !== groupId) throw fail(404, 'NOT_FOUND', 'That booking is not part of this group');
      const gf = await this.folios.ensureGuestFolio(trx, propertyId, res.id);
      const master = await this.folios.folioRow(trx, propertyId, mf.id, true); const guest = await this.folios.folioRow(trx, propertyId, gf.id, true);
      if (master.status !== 'OPEN') throw fail(409, 'GROUP_BILL_CLOSED', 'The group bill is closed'); if (guest.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This guest’s bill is closed');
      const owes = BigInt(guest.balance_minor); if (owes <= 0n) throw fail(409, 'NOTHING_TO_MOVE', 'This guest owes nothing on their bill');
      const amount = i.amount ? Money.parse(i.amount, p.currency).minor : owes; if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero'); if (amount > owes) throw fail(409, 'MOVE_EXCEEDS_OWED', 'The guest owes less than that');
      const tid = (await sql<{ id: string }>`SELECT gen_random_uuid()::text AS id`.execute(trx)).rows[0]!.id;
      const out = await this.folios.post(trx, { folioId: gf.id, propertyId, currency: p.currency, type: 'PAYMENT', txnCode: 'GROUP_TRANSFER', amount: -amount, businessDate: p.business_date, sourceType: 'GROUP_TRANSFER', sourceRef: tid, idempotencyKey: `grp:${tid}:out`, description: `Moved to the group bill ${code(g.seq)}`, userId });
      const inn = await this.folios.post(trx, { folioId: mf.id, propertyId, currency: p.currency, type: 'ADJUSTMENT', txnCode: 'GROUP_TRANSFER_IN', amount, businessDate: p.business_date, sourceType: 'GROUP_TRANSFER', sourceRef: tid, idempotencyKey: `grp:${tid}:in`, description: `From ${res.confirmation_no}`, userId });
      await trx.insertInto('group_transfer').values({ tenant_id: currentTenant().tenantId, id: tid, property_id: propertyId, group_id: groupId, reservation_id: res.id, from_folio_id: gf.id, to_folio_id: mf.id, amount_minor: amount.toString(), from_posting_id: out, to_posting_id: inn, created_by: userId } as never).execute();
      await this.audit.record(trx, { action: 'group.bill.move', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { reservationId: res.id, amount: amount.toString() } });
      return { id: tid, groupBalance: fmt((await this.folios.folioRow(trx, propertyId, mf.id)).balance_minor, p.currency).amount, guestBalance: fmt((await this.folios.folioRow(trx, propertyId, gf.id)).balance_minor, p.currency).amount };
    });
  }
  /** Gives a moved amount back to the guest's own bill — only while the group bill is open and has not been paid down below it. */
  async undo(propertyId: string, groupId: string, transferId: string, userId: string, reason: string) {
    return this.tdb.tx(async (trx) => {
      await this.group(trx, propertyId, groupId); const p = await this.folios.property(trx, propertyId);
      const t = await trx.selectFrom('group_transfer').selectAll().where('id', '=', transferId).where('group_id', '=', groupId).forUpdate().executeTakeFirst(); if (!t) throw fail(404, 'NOT_FOUND', 'No such move');
      if (t.reversed_at) throw fail(409, 'TRANSFER_REVERSED', 'This move was already taken back');
      const master = await this.folios.folioRow(trx, propertyId, t.to_folio_id, true); const guest = await this.folios.folioRow(trx, propertyId, t.from_folio_id, true); const amount = BigInt(t.amount_minor);
      if (master.status !== 'OPEN') throw fail(409, 'GROUP_BILL_CLOSED', 'The group bill is closed'); if (guest.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This guest’s bill is closed');
      if (BigInt(master.balance_minor) < amount) throw fail(409, 'GROUP_BILL_PAID', 'The group has already paid some of this; it cannot be taken back');
      await this.folios.post(trx, { folioId: master.id, propertyId, currency: p.currency, type: 'ADJUSTMENT', txnCode: 'GROUP_TRANSFER_OUT', amount: -amount, businessDate: p.business_date, sourceType: 'GROUP_TRANSFER', sourceRef: transferId, idempotencyKey: `grp:${transferId}:undo-out`, description: `Taken back: ${reason}`, userId });
      await this.folios.post(trx, { folioId: guest.id, propertyId, currency: p.currency, type: 'ADJUSTMENT', txnCode: 'GROUP_TRANSFER_BACK', amount, businessDate: p.business_date, sourceType: 'GROUP_TRANSFER', sourceRef: transferId, idempotencyKey: `grp:${transferId}:undo-back`, description: `Taken back from the group bill: ${reason}`, userId });
      await trx.updateTable('group_transfer').set({ reversed_at: new Date().toISOString(), reversed_by: userId, reverse_reason: reason } as never).where('id', '=', transferId).execute();
      await this.audit.record(trx, { action: 'group.bill.undo', resourceType: 'reservation_group', resourceId: groupId, propertyId, after: { transferId, reason } });
      return { undone: true };
    });
  }
}

@Controller('v1/properties/:propertyId/groups/:id/bill')
export class GroupBillController {
  constructor(@Inject(GroupBillService) private readonly svc: GroupBillService) {}
  @Get() @RequirePermission('folio.view', P) view(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.view(pid, id); }
  @Post() @RequirePermission('folio.post', P) create(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.create(pid, id, me()); }
  @Post('transfers') @RequirePermission('folio.post', P) move(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Body() b: unknown) { return this.svc.move(pid, id, me(), parse(Move, b)); }
  @Post('transfers/:transferId/undo') @RequirePermission('folio.post', P) undo(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Param('transferId', uuid()) tid: string, @Body() b: unknown) { return this.svc.undo(pid, id, tid, me(), parse(Undo, b).reason); }
}
