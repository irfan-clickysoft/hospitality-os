import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { sql, type Selectable } from 'kysely';
import type { DB } from '@hos/db';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { FinanceScope } from '../finance/scope.js';
import { OutboxService } from '../outbox/outbox.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { correctionNo, loadBillCorrections } from './bill-correction-view.js';
import { FolioService, type Trx } from './folio.service.js';
import { money } from './schemas.js';

const err = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const ANY = { anyScope: true } as const;
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const id = () => new ParseUUIDPipe();

const AskIn = z.object({ reason: z.string().trim().min(3, 'Say what is wrong').max(300), /** the right amount before tax; leave it out when the line should not be on the bill at all */ rightAmount: money.optional() });
const NoteIn = z.object({ note: z.string().trim().max(500).optional() });
const RejectIn = z.object({ note: z.string().trim().min(3, 'Say why it is turned down').max(500) });
const ListQ = z.object({ status: z.enum(['open', 'closed']).default('open') });

/**
 * Wrong lines on a guest's bill. The desk may add a charge but not take one off, so it asks: take this line off, or put this amount in its place.
 * Whoever approves refunds and cancelled payments approves it (never the person who asked), and the bill changes at once.
 */
@Injectable()
export class BillCorrectionsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb,
    @Inject(FolioService) private readonly folios: FolioService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(FinanceScope) private readonly scope: FinanceScope,
    @Inject(CLOCK) private readonly clock: ClockLike,
  ) {}

  private async one(trx: Trx, requestId: string, userId: string) {
    const v = (await loadBillCorrections(trx, sql`AND q.id = ${requestId}`, userId, 1))[0];
    if (!v) throw err(404, 'NOT_FOUND', 'Request not found');
    return v;
  }
  /** The request, locked. Its bill is locked first, in the order everything else on a bill takes: the bill, then what hangs on it. */
  private async lock(trx: Trx, requestId: string) {
    const at = await trx.selectFrom('bill_correction').select(['folio_id', 'property_id']).where('id', '=', requestId).executeTakeFirst();
    if (!at) throw err(404, 'NOT_FOUND', 'Request not found');
    await this.folios.folioRow(trx, at.property_id, at.folio_id, true);
    const r = await trx.selectFrom('bill_correction').selectAll().where('id', '=', requestId).forUpdate().executeTakeFirstOrThrow();
    return r;
  }

  /**
   * Lines that have their own way off the bill, with its own right to decide it: a correction, which whoever approves refunds approves, is not that way.
   * A line moved to another bill window is judged by the line it began as.
   */
  private async askable(trx: Trx, line: Selectable<DB['folio_posting']>) {
    if (line.posting_type === 'TAX') throw err(422, 'ASK_FOR_THE_CHARGE', 'Tax goes with its charge. Ask for the charge it belongs to.');
    const o = await this.folios.originOf(trx, line);
    if (o.source_type === 'PENALTY') throw err(422, 'USE_WAIVE', 'A cancellation or no-show charge is waived by a manager, on the booking.');
    if (o.source_type === 'TIMING_FEE') throw err(422, 'USE_TIMING_FEE', 'An early check-in or late check-out fee is decided by a manager, who may waive it. A manager takes a wrong one off the bill.');
    if (o.source_type === 'DAMAGE') throw err(422, 'USE_DAMAGE_CASE', 'A damage charge is decided on its damage case. A manager takes a wrong one off the bill.');
  }

  async ask(propertyId: string, folioId: string, postingId: string, userId: string, i: z.infer<typeof AskIn>) {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId);
      const { f, orig, right } = await this.folios.wrongLineIn(trx, propertyId, folioId, postingId, i.rightAmount);      // everything that would stop the correction is said now, not after approval
      await this.askable(trx, orig);
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`bill_correction:${currentTenant().tenantId}`}, 0))`.execute(trx);      // two desks asking in the same moment get two numbers
      const open = await trx.selectFrom('bill_correction').select('seq').where('posting_id', '=', postingId).where('status', '=', 'REQUESTED').executeTakeFirst();
      if (open) throw err(409, 'CORRECTION_OPEN', `${correctionNo(open.seq)} is already open for this line`, { no: correctionNo(open.seq) });
      const seq = Number((await trx.selectFrom('bill_correction').select((e) => e.fn.max('seq').as('m')).executeTakeFirst())?.m ?? 0) + 1;
      const row = await trx.insertInto('bill_correction').values({ tenant_id: currentTenant().tenantId, seq, property_id: propertyId, folio_id: f.id, posting_id: postingId, right_minor: right?.toString() ?? null, reason: i.reason,
        requested_by: userId, requested_at: new Date(this.clock.now()) }).returning('id').executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'folio.correction_requested', resourceType: 'folio', resourceId: f.id, propertyId, before: { postingId, txnCode: orig.txn_code, amount: orig.amount_minor }, after: { request: correctionNo(seq), amount: right?.toString() ?? '0' }, note: i.reason });
      await this.outbox.publish(trx, { aggregateType: 'bill_correction', aggregateId: row.id, eventType: 'BillCorrectionRequested', propertyId, businessDate: p.business_date, payload: { requestId: row.id, no: correctionNo(seq), folioId: f.id, postingId, reservationId: f.reservation_id } });
      return this.one(trx, row.id, userId);
    });
  }

  async list(userId: string, q: z.infer<typeof ListQ>) {
    const sc = await this.scope.of('refund.approve');
    return this.tdb.tx(async (trx) => ({ items: await loadBillCorrections(trx, sql`${q.status === 'open' ? sql`AND q.status = 'REQUESTED'` : sql`AND q.status <> 'REQUESTED'`} ${this.scope.filter(sc, 'q.property_id')}`, userId, q.status === 'open' ? 500 : 100) }));
  }

  async approve(userId: string, requestId: string, i: z.infer<typeof NoteIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      await this.scope.assert('refund.approve', [r.property_id]);
      if (r.status !== 'REQUESTED') throw err(409, 'REQUEST_DECIDED', 'This request is not waiting for approval');
      if (r.requested_by === userId) throw err(403, 'OWN_REQUEST', 'Someone else must approve a request you made');
      await this.askable(trx, await trx.selectFrom('folio_posting').selectAll().where('id', '=', r.posting_id).executeTakeFirstOrThrow());      // asked for before these lines were kept out
      const f = await this.folios.folioRow(trx, r.property_id, r.folio_id);
      const done = await this.folios.correctIn(trx, { propertyId: r.property_id, folioId: r.folio_id, postingId: r.posting_id, userId, reason: `${r.reason} (${correctionNo(r.seq)})`, rightAmount: r.right_minor === null ? null : Money.ofMinor(BigInt(r.right_minor), f.currency).toDecimalString(), requestId: r.id });
      await trx.updateTable('bill_correction').set({ status: 'DONE', decided_by: userId, decided_at: new Date(this.clock.now()), decision_note: i.note || null, new_posting_id: done.postingId }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'folio.correction_approved', resourceType: 'folio', resourceId: r.folio_id, propertyId: r.property_id, after: { request: correctionNo(r.seq), postingId: r.posting_id }, note: i.note });
      return this.one(trx, r.id, userId);
    });
  }
  async reject(userId: string, requestId: string, i: z.infer<typeof RejectIn>) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      await this.scope.assert('refund.approve', [r.property_id]);
      if (r.status !== 'REQUESTED') throw err(409, 'REQUEST_CLOSED', 'This request is already closed');
      if (r.requested_by === userId) throw err(403, 'OWN_REQUEST', 'Withdraw your own request instead');
      await trx.updateTable('bill_correction').set({ status: 'REJECTED', decided_by: userId, decided_at: new Date(this.clock.now()), decision_note: i.note }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'folio.correction_rejected', resourceType: 'folio', resourceId: r.folio_id, propertyId: r.property_id, after: { request: correctionNo(r.seq), postingId: r.posting_id }, note: i.note });
      return this.one(trx, r.id, userId);
    });
  }
  async withdraw(userId: string, requestId: string) {
    return this.tdb.tx(async (trx) => {
      const r = await this.lock(trx, requestId);
      if (r.requested_by !== userId) throw err(403, 'NOT_YOURS', 'Only the person who asked can withdraw it. A manager or finance can turn it down.');
      if (r.status !== 'REQUESTED') throw err(409, 'REQUEST_CLOSED', 'This request is already closed');
      await trx.updateTable('bill_correction').set({ status: 'CANCELLED', decided_by: userId, decided_at: new Date(this.clock.now()) }).where('id', '=', r.id).execute();
      await this.audit.record(trx, { action: 'folio.correction_withdrawn', resourceType: 'folio', resourceId: r.folio_id, propertyId: r.property_id, after: { request: correctionNo(r.seq), postingId: r.posting_id } });
      return this.one(trx, r.id, userId);
    });
  }
}

@Controller('v1/properties/:propertyId/folios/:folioId/postings/:postingId/corrections')
export class LineCorrectionsController {
  constructor(@Inject(BillCorrectionsService) private readonly svc: BillCorrectionsService) {}
  @Post() @RequirePermission('folio.post', P)
  ask(@Param('propertyId', id()) pid: string, @Param('folioId', id()) fid: string, @Param('postingId', id()) x: string, @Body() b: unknown) { return this.svc.ask(pid, fid, x, currentTenant().actorId!, parse(AskIn, b)); }
}

@Controller('v1/bill-corrections')
export class BillCorrectionsController {
  constructor(@Inject(BillCorrectionsService) private readonly svc: BillCorrectionsService) {}
  private me() { return currentTenant().actorId!; }
  @Get() @RequirePermission('refund.approve', ANY) list(@Query() q: unknown) { return this.svc.list(this.me(), parse(ListQ, q)); }
  @Post(':id/approve') @HttpCode(200) @RequirePermission('refund.approve', ANY) approve(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.approve(this.me(), x, parse(NoteIn, b ?? {})); }
  @Post(':id/reject') @HttpCode(200) @RequirePermission('refund.approve', ANY) reject(@Param('id', id()) x: string, @Body() b: unknown) { return this.svc.reject(this.me(), x, parse(RejectIn, b)); }
  @Post(':id/withdraw') @HttpCode(200) @RequirePermission('folio.post', ANY) withdraw(@Param('id', id()) x: string) { return this.svc.withdraw(this.me(), x); }
}
