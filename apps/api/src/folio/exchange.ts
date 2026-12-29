import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { sql } from 'kysely';
import { z } from 'zod';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authz/authorization.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { fxToday } from '../rates/currencies.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { drawerFigures } from './drawer.js';
import { fmt, type Trx } from './folio.service.js';

const fail = (status: number, code: string, message: string, extra: object = {}) => new HttpException({ code, message, ...extra }, status);
const Exchange = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/), amount: z.string().regex(/^\d{1,9}(\.\d{1,3})?$/, 'amount like 100 or 100.50'), rateId: z.string().uuid(),
  customer: z.string().trim().min(2).max(120), reservationId: z.string().uuid().nullish(),
}).strict();
const Cancel = z.object({ reason: z.string().trim().min(3).max(300) }).strict();

/**
 * Foreign cash bought at the cashier (D6): a guest hands over dollars and is paid rupees from the drawer at the day's rate. Each exchange is kept with
 * its rate and never changed; one made by mistake is cancelled with a reason while the drawer is still open. The drawer then holds the foreign cash,
 * which is counted at the close (see drawer.ts and the cashier's close).
 */
@Injectable()
export class CurrencyExchangeService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(AuthorizationService) private readonly authz: AuthorizationService) {}

  private async session(trx: Trx, propertyId: string, id: string, lock = false) {
    let q = trx.selectFrom('cashier_session').selectAll().where('id', '=', id).where('property_id', '=', propertyId);
    if (lock) q = q.forUpdate();
    const s = await q.executeTakeFirst();
    if (!s) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Cashier session not found' });
    return s;
  }
  private async mine(trx: Trx, propertyId: string, id: string, userId: string) {
    const s = await this.session(trx, propertyId, id, true);
    if (s.user_id !== userId) throw fail(403, 'NOT_YOUR_SESSION', 'Only the cashier who owns this drawer can change money from it');
    if (s.status !== 'OPEN') throw fail(409, 'SESSION_NOT_OPEN', 'This drawer is closed');
    return s;
  }

  async list(propertyId: string, sessionId: string, userId: string) {
    return this.tdb.tx(async (trx) => {
      const s = await this.session(trx, propertyId, sessionId);
      if (s.user_id !== userId && (await this.authz.check(userId, { permission: 'cashier.review', scope: { propertyId } })).effect !== 'ALLOW') throw fail(403, 'PERMISSION_DENIED', 'You can only see your own drawer');
      const cur = (await trx.selectFrom('property').select('currency').where('id', '=', propertyId).executeTakeFirstOrThrow()).currency;
      const rows = await trx.selectFrom('currency_exchange as e').leftJoin('currency_exchange_cancel as c', 'c.exchange_id', 'e.id').leftJoin('staff_user as u', 'u.id', 'c.cancelled_by')
        .select(['e.id', 'e.slip_no', 'e.currency', 'e.foreign_minor', 'e.base_minor', 'e.fx_rate', 'e.customer', 'e.reservation_id', 'e.created_at', 'c.reason', 'c.cancelled_at', 'u.full_name as cancelled_by'])
        .where('e.cashier_session_id', '=', sessionId).orderBy('e.created_at', 'desc').execute();
      return { items: rows.map((r) => ({ id: r.id, slipNo: r.slip_no, currency: r.currency, amount: fmt(r.foreign_minor, r.currency), paid: fmt(r.base_minor, cur), rate: rateText(r.fx_rate), customer: r.customer,
        reservationId: r.reservation_id, at: r.created_at, cancelled: r.cancelled_at ? { reason: r.reason, at: r.cancelled_at, by: r.cancelled_by } : null })) };
    });
  }

  async create(propertyId: string, sessionId: string, userId: string, i: z.infer<typeof Exchange>) {
    return this.tdb.tx(async (trx) => {
      const p = await trx.selectFrom('property').select(['code', 'currency', 'business_date']).where('id', '=', propertyId).executeTakeFirstOrThrow();
      const s = await this.mine(trx, propertyId, sessionId, userId);
      if (i.currency === p.currency) throw fail(422, 'CURRENCY_NOT_ACCEPTED', 'That is the branch\'s own currency.');
      const fx = await fxToday(trx, propertyId, i.currency, p.business_date);
      let foreign: Money;
      try { foreign = Money.parse(i.amount, fx.currency); } catch { throw fail(422, 'AMOUNT_INVALID', `That is not an amount in ${fx.currency}.`); }
      if (foreign.minor <= 0n) throw fail(422, 'AMOUNT_INVALID', 'The amount must be more than zero');
      const paid = foreign.byRate(p.currency, fx.rate).minor;
      if (fx.id !== i.rateId) throw fail(409, 'RATE_CHANGED', `Today's rate for ${fx.currency} changed after it was shown: it is now ${fx.rate}. Tell the guest the new amount first.`, { rate: fx.rate, rateId: fx.id, paid: fmt(paid, p.currency) });
      if (paid <= 0n) throw fail(422, 'AMOUNT_INVALID', 'That is too little to change.');
      const f = await drawerFigures(trx, s.id, s.opening_float_minor);
      if (paid > f.expected) throw fail(422, 'NOT_ENOUGH_CASH', 'There is not that much in the drawer to pay out.', { inDrawer: fmt(f.expected, p.currency) });
      if (i.reservationId && !(await trx.selectFrom('reservation').select('id').where('id', '=', i.reservationId).where('property_id', '=', propertyId).executeTakeFirst())) throw fail(404, 'NOT_FOUND', 'Booking not found');
      const seq = (await sql<{ v: string }>`INSERT INTO property_counter (tenant_id, property_id, name, value) VALUES (${currentTenant().tenantId}, ${propertyId}, ${`exchange-${p.business_date.slice(0, 4)}`}, 1)
        ON CONFLICT (tenant_id, property_id, name) DO UPDATE SET value = property_counter.value + 1 RETURNING value::text AS v`.execute(trx)).rows[0]!.v;
      const slipNo = `EXC-${p.code}-${p.business_date.slice(2, 4)}-${seq.padStart(5, '0')}`;
      const e = await trx.insertInto('currency_exchange').values({ tenant_id: currentTenant().tenantId, property_id: propertyId, cashier_session_id: s.id, slip_no: slipNo, currency: fx.currency, foreign_minor: foreign.minor.toString(),
        base_minor: paid.toString(), fx_rate_id: fx.id, fx_rate: fx.rate, customer: i.customer, reservation_id: i.reservationId ?? null, business_date: p.business_date, created_by: userId } as never).returning(['id', 'created_at']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'cashier.exchange', resourceType: 'currency_exchange', resourceId: e.id, propertyId, after: { slipNo, currency: fx.currency, foreign: foreign.minor.toString(), paid: paid.toString(), rate: fx.rate, rateId: fx.id, sessionId: s.id, customer: i.customer } });
      return { id: e.id, slipNo, currency: fx.currency, amount: fmt(foreign.minor, fx.currency), paid: fmt(paid, p.currency), rate: fx.rate, date: fx.date, source: fx.source, customer: i.customer, at: e.created_at };
    });
  }

  async cancel(propertyId: string, sessionId: string, id: string, userId: string, i: z.infer<typeof Cancel>) {
    return this.tdb.tx(async (trx) => {
      await this.mine(trx, propertyId, sessionId, userId);
      const e = await trx.selectFrom('currency_exchange').selectAll().where('id', '=', id).where('cashier_session_id', '=', sessionId).executeTakeFirst();
      if (!e) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Exchange not found' });
      if (await trx.selectFrom('currency_exchange_cancel').select('exchange_id').where('exchange_id', '=', id).executeTakeFirst()) throw fail(409, 'ALREADY_CANCELLED', 'This exchange is already cancelled');
      await trx.insertInto('currency_exchange_cancel').values({ tenant_id: currentTenant().tenantId, exchange_id: id, reason: i.reason, cancelled_by: userId } as never).execute();
      await this.audit.record(trx, { action: 'cashier.exchange_cancel', resourceType: 'currency_exchange', resourceId: id, propertyId, before: { slipNo: e.slip_no, currency: e.currency, foreign: e.foreign_minor, paid: e.base_minor }, note: i.reason });
      return { id, slipNo: e.slip_no, cancelled: true };
    });
  }
}
const rateText = (r: string) => (r.includes('.') ? r.replace(/0+$/, '').replace(/\.$/, '') : r);

const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
@Controller('v1/properties/:propertyId/cashier/sessions/:sessionId/exchanges')
export class CurrencyExchangeController {
  constructor(@Inject(CurrencyExchangeService) private readonly svc: CurrencyExchangeService) {}
  @Get() @RequirePermission('cashier.operate', P)
  list(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('sessionId', new ParseUUIDPipe()) sid: string) { return this.svc.list(pid, sid, currentTenant().actorId!); }
  @Post() @RequirePermission('cashier.operate', P)
  create(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('sessionId', new ParseUUIDPipe()) sid: string, @Body() b: unknown) { return this.svc.create(pid, sid, currentTenant().actorId!, parse(Exchange, b)); }
  @Post(':id/cancel') @HttpCode(200) @RequirePermission('cashier.operate', P)
  cancel(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('sessionId', new ParseUUIDPipe()) sid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.cancel(pid, sid, id, currentTenant().actorId!, parse(Cancel, b)); }
}
