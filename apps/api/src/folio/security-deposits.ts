import { randomUUID } from 'node:crypto';
import { BadRequestException, Body, Controller, Get, Headers, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { sql } from 'kysely';
import { z } from 'zod';
import type { PaymentMethod } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { PmsPostingService } from '../finance/pms-posting.js';
import { IdempotencyService, hashRequest } from '../idempotency/idempotency.service.js';
import { PaymentAccountsService } from '../payment-accounts/payment-accounts.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { FolioService, fmt, type Trx } from './folio.service.js';
import { money } from './schemas.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const P = { scope: (req: any) => ({ propertyId: req.params.propertyId }) };
const uuid = () => new ParseUUIDPipe();
const me = () => currentTenant().actorId!;
const method = z.enum(['CASH', 'BANK_TRANSFER', 'CARD_SLIP', 'WALLET']);
const reason = z.string().trim().min(3).max(300);
const Collect = z.object({ amount: money, method, reference: z.string().trim().min(3).max(80).nullish(), note: z.string().trim().max(300).nullish(), paymentAccountId: z.string().uuid().nullish() }).strict();
const Refund = z.object({ amount: money, reason, method: method.optional(), reference: z.string().trim().max(80).nullish(), paymentAccountId: z.string().uuid().nullish() }).strict();
const Apply = z.object({ amount: money, reason }).strict();
const ListQ = z.object({ status: z.enum(['HELD', 'SETTLED']).optional() });

/** A security deposit is a guarantee the guest leaves, not payment for the stay. It is held as a liability, and then handed back or applied to what the guest owes. It never reduces the folio until it is applied. */
@Injectable()
export class SecurityDepositsService {
  constructor(
    @Inject(TenantDb) private readonly tdb: TenantDb, @Inject(FolioService) private readonly folios: FolioService, @Inject(IdempotencyService) private readonly idem: IdempotencyService,
    @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService, @Inject(PaymentAccountsService) private readonly accounts: PaymentAccountsService,
    @Inject(PmsPostingService) private readonly pms: PmsPostingService,
  ) {}

  private async need(userId: string, permission: string, propertyId: string, amount?: bigint) {
    const d = await this.authz.check(userId, { permission, scope: { propertyId }, ...(amount !== undefined ? { amountMinor: amount } : {}) });
    if (d.effect !== 'ALLOW') throw fail(403, amount !== undefined ? 'APPROVAL_REQUIRED' : 'PERMISSION_DENIED', amount !== undefined ? 'This amount is above your limit and needs a manager' : `This needs the "${permission}" permission`);
  }
  // held while the deposit is recorded in it, as for a payment: a close waits, or this finds no open drawer (D-111)
  private async session(trx: Trx, propertyId: string, userId: string) { return trx.selectFrom('cashier_session').select('id').where('property_id', '=', propertyId).where('user_id', '=', userId).where('status', '=', 'OPEN').forShare().executeTakeFirst(); }
  private needs(m: PaymentMethod, reference: string | null | undefined) {
    if ((m === 'BANK_TRANSFER' || m === 'CARD_SLIP' || m === 'WALLET') && !reference) throw fail(422, 'REFERENCE_REQUIRED', 'Enter the reference (transfer, slip or wallet id)');
  }
  private number(seq: number) { return `SD-${String(seq).padStart(4, '0')}`; }
  private async rows(trx: Trx, where: { reservationId?: string; propertyId?: string; id?: string }) {
    let q = trx.selectFrom('security_deposit as d').innerJoin('reservation as r', (j) => j.onRef('r.id', '=', 'd.reservation_id').onRef('r.tenant_id', '=', 'd.tenant_id')).innerJoin('guest as g', (j) => j.onRef('g.id', '=', 'r.guest_id').onRef('g.tenant_id', '=', 'r.tenant_id'))
      .select(['d.id', 'd.property_id', 'd.reservation_id', 'd.seq', 'd.currency', 'd.amount_minor', 'd.method', 'd.reference', 'd.note', 'd.business_date', 'd.created_at', 'r.confirmation_no', 'g.full_name as guest', 'r.status as res_status',
        sql<string>`(SELECT coalesce(sum(e.amount_minor) FILTER (WHERE e.kind = 'REFUND'), 0) FROM security_deposit_event e WHERE e.tenant_id = d.tenant_id AND e.deposit_id = d.id)::text`.as('refunded'),
        sql<string>`(SELECT coalesce(sum(e.amount_minor) FILTER (WHERE e.kind = 'APPLY'), 0) FROM security_deposit_event e WHERE e.tenant_id = d.tenant_id AND e.deposit_id = d.id)::text`.as('applied')]);
    if (where.reservationId) q = q.where('d.reservation_id', '=', where.reservationId); if (where.propertyId) q = q.where('d.property_id', '=', where.propertyId); if (where.id) q = q.where('d.id', '=', where.id);
    return q.orderBy('d.seq', 'desc').execute();
  }
  private view(r: Awaited<ReturnType<SecurityDepositsService['rows']>>[number], today: string) {
    const total = BigInt(r.amount_minor), refunded = BigInt(r.refunded), applied = BigInt(r.applied), held = total - refunded - applied;
    const days = Math.max(0, Math.round((Date.parse(today) - Date.parse(String(r.business_date).slice(0, 10))) / 86_400_000));
    return { id: r.id, number: this.number(r.seq), reservationId: r.reservation_id, confirmationNo: r.confirmation_no, guest: r.guest, reservationStatus: r.res_status, method: r.method, reference: r.reference, note: r.note, takenOn: String(r.business_date).slice(0, 10), daysHeld: days,
      amount: fmt(total, r.currency).amount, refunded: fmt(refunded, r.currency).amount, applied: fmt(applied, r.currency).amount, held: fmt(held, r.currency).amount, status: held === 0n ? 'SETTLED' : 'HELD' };
  }
  async listFor(propertyId: string, reservationId: string) {
    return this.tdb.tx(async (trx) => { const p = await this.folios.property(trx, propertyId); return { items: (await this.rows(trx, { reservationId, propertyId })).map((r) => this.view(r, p.business_date)) }; });
  }
  async list(propertyId: string, status?: 'HELD' | 'SETTLED') {
    return this.tdb.tx(async (trx) => {
      const p = await this.folios.property(trx, propertyId); const items = (await this.rows(trx, { propertyId })).map((r) => this.view(r, p.business_date)).filter((x) => !status || x.status === status);
      const heldTotal = items.filter((x) => x.status === 'HELD').reduce((s, x) => s + Money.parse(x.held, p.currency).minor, 0n);
      return { items, heldTotal: fmt(heldTotal, p.currency).amount };
    });
  }

  async collect(propertyId: string, reservationId: string, userId: string, key: string, i: z.infer<typeof Collect>) {
    const hash = hashRequest('POST', `/v1/properties/${propertyId}/reservations/${reservationId}/security-deposits`, i);
    return this.tdb.tx(async (trx) => { const r = await this.idem.run(trx, key, hash, async () => ({ statusCode: 201, body: await this.collectIn(trx, propertyId, reservationId, userId, i) })); return { ...r.body, replayed: r.replayed }; });
  }
  private async collectIn(trx: Trx, propertyId: string, reservationId: string, userId: string, i: z.infer<typeof Collect>) {
    const p = await this.folios.property(trx, propertyId);
    const res = await trx.selectFrom('reservation').select(['id', 'status', 'currency']).where('id', '=', reservationId).where('property_id', '=', propertyId).executeTakeFirst(); if (!res) throw fail(404, 'NOT_FOUND', 'No such reservation');
    if (res.status !== 'CONFIRMED' && res.status !== 'CHECKED_IN') throw fail(409, 'DEPOSIT_RESERVATION_STATE', 'A security deposit can be taken for a confirmed or in-house booking');
    const amount = Money.parse(i.amount, res.currency).minor; if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
    await this.need(userId, 'payment.take', propertyId, amount); this.needs(i.method, i.reference);
    const session = await this.session(trx, propertyId, userId); if (i.method === 'CASH' && !session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session before taking cash');
    const accountId = await this.accounts.resolve(trx, propertyId, i.method, i.paymentAccountId, res.currency);
    const seq = Number((await trx.selectFrom('security_deposit').select((e) => e.fn.max('seq').as('m')).where('property_id', '=', propertyId).executeTakeFirst())?.m ?? 0) + 1;
    const d = await trx.insertInto('security_deposit').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, reservation_id: reservationId, seq, currency: res.currency, amount_minor: amount.toString(), method: i.method, payment_account_id: accountId, reference: i.reference ?? null, note: i.note ?? null,
      cashier_session_id: session?.id ?? null, business_date: p.business_date, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
    await this.pms.onSecurityDeposit(trx, { propertyId, eventId: d.id, direction: 'IN', amount, date: p.business_date, method: i.method, paymentAccountId: accountId, reference: i.reference ?? null, description: `Security deposit ${this.number(seq)}` });
    await this.audit.record(trx, { action: 'deposit.collect', resourceType: 'security_deposit', resourceId: d.id, propertyId, after: { reservationId, amount: amount.toString(), method: i.method } });
    return { id: d.id, number: this.number(seq) };
  }

  private async lock(trx: Trx, propertyId: string, id: string) {
    const d = await trx.selectFrom('security_deposit').selectAll().where('id', '=', id).where('property_id', '=', propertyId).executeTakeFirst(); if (!d) throw fail(404, 'NOT_FOUND', 'No such deposit');
    await trx.selectFrom('reservation').select('id').where('id', '=', d.reservation_id).forUpdate().executeTakeFirst();       // one hand-back at a time per stay (deposits themselves are never edited)
    const r = (await this.rows(trx, { id }))[0]!; return { d, held: BigInt(r.amount_minor) - BigInt(r.refunded) - BigInt(r.applied) };
  }
  async refund(propertyId: string, id: string, userId: string, i: z.infer<typeof Refund>) {
    return this.tdb.tx(async (trx) => {
      const { d, held } = await this.lock(trx, propertyId, id); const p = await this.folios.property(trx, propertyId);
      const amount = Money.parse(i.amount, d.currency).minor; if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (amount > held) throw fail(409, 'DEPOSIT_EXCEEDS_HELD', 'That is more than is being held');
      await this.need(userId, 'payment.refund', propertyId); const m = (i.method ?? d.method) as PaymentMethod; this.needs(m, i.reference);
      const session = await this.session(trx, propertyId, userId); if (m === 'CASH' && !session) throw fail(409, 'NO_OPEN_SESSION', 'Open your cashier session before handing cash back');
      const accountId = i.paymentAccountId ? await this.accounts.resolve(trx, propertyId, m, i.paymentAccountId, d.currency) : m === d.method ? d.payment_account_id : await this.accounts.resolve(trx, propertyId, m, null, d.currency);
      const e = await trx.insertInto('security_deposit_event').values({ tenant_id: currentTenant().tenantId, deposit_id: id, property_id: propertyId, kind: 'REFUND', amount_minor: amount.toString(), method: m, payment_account_id: accountId, reference: i.reference ?? null, reason: i.reason,
        cashier_session_id: session?.id ?? null, business_date: p.business_date, created_by: userId } as never).returning('id').executeTakeFirstOrThrow();
      await this.pms.onSecurityDeposit(trx, { propertyId, eventId: e.id, direction: 'OUT', amount, date: p.business_date, method: m, paymentAccountId: accountId, reference: i.reference ?? null, description: `Security deposit ${this.number(d.seq)} returned` });
      await this.audit.record(trx, { action: 'deposit.refund', resourceType: 'security_deposit', resourceId: id, propertyId, after: { amount: amount.toString(), method: m } });
      return { held: fmt(held - amount, d.currency).amount };
    });
  }
  /** The deposit pays part of what the guest owes: the folio is credited and the liability is cleared. */
  async apply(propertyId: string, id: string, userId: string, i: z.infer<typeof Apply>) {
    return this.tdb.tx(async (trx) => {
      const { d, held } = await this.lock(trx, propertyId, id); const p = await this.folios.property(trx, propertyId);
      const amount = Money.parse(i.amount, d.currency).minor; if (amount <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      if (amount > held) throw fail(409, 'DEPOSIT_EXCEEDS_HELD', 'That is more than is being held');
      await this.need(userId, 'folio.post', propertyId);
      const folio = await this.folios.ensureGuestFolio(trx, propertyId, d.reservation_id); const f = await this.folios.folioRow(trx, propertyId, folio.id, true);
      if (f.status !== 'OPEN') throw fail(409, 'FOLIO_NOT_OPEN', 'This folio is closed');
      if (BigInt(f.balance_minor) < amount) throw fail(409, 'DEPOSIT_EXCEEDS_OWED', 'The guest owes less than that on the bill');
      const eventId = randomUUID();
      const posting = await this.folios.post(trx, { folioId: folio.id, propertyId, currency: d.currency, type: 'PAYMENT', txnCode: 'DEPOSIT_APPLIED', amount: -amount, businessDate: p.business_date, sourceType: 'SECURITY_DEPOSIT', sourceRef: eventId, idempotencyKey: `secdep:${eventId}`,
        description: `Security deposit ${this.number(d.seq)} applied`, note: i.reason, userId });
      await trx.insertInto('security_deposit_event').values({ tenant_id: currentTenant().tenantId, id: eventId, deposit_id: id, property_id: propertyId, kind: 'APPLY', amount_minor: amount.toString(), reason: i.reason, folio_posting_id: posting, business_date: p.business_date, created_by: userId } as never).execute();
      await this.audit.record(trx, { action: 'deposit.apply', resourceType: 'security_deposit', resourceId: id, propertyId, after: { amount: amount.toString(), folioId: folio.id } });
      return { held: fmt(held - amount, d.currency).amount, balance: fmt((await this.folios.folioRow(trx, propertyId, folio.id)).balance_minor, d.currency) };
    });
  }
}

@Controller('v1/properties/:propertyId')
export class SecurityDepositsController {
  constructor(@Inject(SecurityDepositsService) private readonly svc: SecurityDepositsService) {}
  @Get('security-deposits') @RequirePermission('folio.view', P)
  list(@Param('propertyId', uuid()) pid: string, @Query() q: unknown) { return this.svc.list(pid, parse(ListQ, q).status); }
  @Get('reservations/:id/security-deposits') @RequirePermission('folio.view', P)
  forStay(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string) { return this.svc.listFor(pid, id); }
  @Post('reservations/:id/security-deposits') @RequirePermission('payment.take', P)
  async collect(@Param('propertyId', uuid()) pid: string, @Param('id', uuid()) id: string, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) reply: FastifyReply) {
    if (!key) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED', message: 'Send an Idempotency-Key header (8–200 characters) with every money request' });
    const r = await this.svc.collect(pid, id, me(), key, parse(Collect, body)); reply.status(r.replayed ? 200 : 201); return r;
  }
  @Post('security-deposits/:depositId/refund') @RequirePermission('payment.refund', P)
  refund(@Param('propertyId', uuid()) pid: string, @Param('depositId', uuid()) id: string, @Body() body: unknown) { return this.svc.refund(pid, id, me(), parse(Refund, body)); }
  @Post('security-deposits/:depositId/apply') @RequirePermission('folio.post', P)
  apply(@Param('propertyId', uuid()) pid: string, @Param('depositId', uuid()) id: string, @Body() body: unknown) { return this.svc.apply(pid, id, me(), parse(Apply, body)); }
}
