import { Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import type { Transaction } from 'kysely';
import { z } from 'zod';
import type { DB } from '@hos/db';
import { Money } from '@hos/domain-types';
import { AuditService } from '../audit/audit.service.js';
import { RequirePermission } from '../authz/decorators.js';
import { parse } from '../common/validate.js';
import { TenantDb } from '../db/tenant-db.js';
import { currentTenant } from '../tenancy/tenant-context.js';

/**
 * Phase 2 D6 slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): the currencies a branch accepts and a daily exchange rate for each. Every amount is
 * kept and billed in the branch's own currency; a foreign currency is shown at the day's rate, on a quote, a quotation and a booking, which keep the rate
 * the guest was told. A day's rate is set by a person with fx.rate_set; setting it again the same day adds a rate with a reason, and the latest counts.
 */
type Trx = Transaction<DB>;
const fail = (status: number, code: string, message: string, extra: Record<string, unknown> = {}) => new HttpException({ code, message, ...extra }, status);
const code3 = z.string().regex(/^[A-Z]{3}$/, 'a currency code such as USD');
const RATE = /^\d{1,9}(\.\d{1,6})?$/;

export const AddCurrency = z.object({ currency: code3, rateSource: z.string().trim().min(2).max(120) }).strict();
export const UpdateCurrency = z.object({ rateSource: z.string().trim().min(2).max(120).optional(), status: z.enum(['ACTIVE', 'OFF']).optional(), version: z.number().int().min(1) }).strict();
export const GuestCurrency = z.object({ currency: code3.nullable() }).strict();
export const SetRate = z.object({
  rate: z.string().regex(RATE, 'a rate such as 278.50').refine((v) => Number(v) > 0, 'the rate must be above zero'),
  reason: z.string().trim().min(3).max(300).optional(),
}).strict();

/** A rate as shown with a price: how many units of the branch's currency one unit of the guest's buys, and on which day. */
export interface Fx { id: string; currency: string; rate: string; date: string; source: string }
const trim = (rate: string) => rate.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');         // "278.500000" → "278.5"

/** The day's rate for a currency the branch accepts, or the reason there is none. */
export async function fxToday(trx: Trx, propertyId: string, currency: string, businessDate: string): Promise<Fx> {
  const c = await trx.selectFrom('property_currency').select(['status']).where('property_id', '=', propertyId).where('currency', '=', currency).executeTakeFirst();
  if (!c || c.status !== 'ACTIVE') throw fail(422, 'CURRENCY_NOT_ACCEPTED', `This branch does not take ${currency}. Add it under Administration, Currencies.`);
  const r = await trx.selectFrom('exchange_rate').select(['id', 'currency', 'rate', 'business_date', 'source']).where('property_id', '=', propertyId).where('currency', '=', currency)
    .where('business_date', '=', businessDate).orderBy('set_at', 'desc').limit(1).executeTakeFirst();
  if (!r) throw fail(422, 'NO_RATE_TODAY', `Today's rate for ${currency} has not been set.`, { currency });
  return { id: r.id, currency: r.currency, rate: trim(r.rate), date: r.business_date, source: r.source };
}

/** A rate kept on a booking or a quotation. */
export async function fxById(trx: Trx, id: string | null): Promise<Fx | null> {
  if (!id) return null;
  const r = await trx.selectFrom('exchange_rate').select(['id', 'currency', 'rate', 'business_date', 'source']).where('id', '=', id).executeTakeFirst();
  return r ? { id: r.id, currency: r.currency, rate: trim(r.rate), date: r.business_date, source: r.source } : null;
}

/** An amount in the branch's currency, shown in the guest's at the rate. */
export const shown = (minor: bigint, base: string, fx: Fx) => Money.ofMinor(minor, base).atRate(fx.currency, fx.rate).toDecimalString();
/** The rate as the guest sees it, with amounts in the guest's currency. */
export const fxOut = (fx: Fx, base: string, amounts: Record<string, bigint>) => ({
  currency: fx.currency, rate: fx.rate, base, date: fx.date, source: fx.source, ...Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, shown(v, base, fx)])),
});

@Injectable()
export class CurrenciesService {
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService) {}

  private async prop(trx: Trx, propertyId: string) {
    const p = await trx.selectFrom('property').select(['currency', 'business_date']).where('id', '=', propertyId).executeTakeFirst();
    if (!p) throw fail(404, 'NOT_FOUND', 'Property not found');
    return p;
  }
  private async names(trx: Trx, ids: string[]) {
    const u = ids.length ? await trx.selectFrom('staff_user').select(['id', 'full_name']).where('id', 'in', [...new Set(ids)]).execute() : [];
    return new Map(u.map((x) => [x.id, x.full_name]));
  }

  /** The branch's currency, the ones it accepts with today's rate (or none yet), and which currencies can be added. */
  list(propertyId: string) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const rows = await trx.selectFrom('property_currency').selectAll().where('property_id', '=', propertyId).orderBy('status').orderBy('currency').execute();
      const today = rows.length ? await trx.selectFrom('exchange_rate').selectAll().where('property_id', '=', propertyId).where('business_date', '=', p.business_date).orderBy('set_at', 'desc').execute() : [];
      const names = await this.names(trx, today.map((r) => r.set_by));
      return {
        base: p.currency, businessDate: p.business_date,
        canAdd: Money.currencies().filter((c) => c !== p.currency && !rows.some((r) => r.currency === c)),
        items: rows.map((r) => {
          const t = today.find((x) => x.currency === r.currency);
          return { currency: r.currency, rateSource: r.rate_source, status: r.status, version: r.version,
            today: t ? { id: t.id, rate: trim(t.rate), date: t.business_date, source: t.source, reason: t.reason, setBy: { id: t.set_by, name: names.get(t.set_by) ?? null }, setAt: t.set_at, times: today.filter((x) => x.currency === r.currency).length } : null };
        }),
      };
    });
  }

  add(propertyId: string, body: unknown) {
    const i = parse(AddCurrency, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const { tenantId, actorId } = currentTenant();
      if (i.currency === p.currency) throw fail(422, 'BASE_CURRENCY', `${i.currency} is this branch's own currency.`);
      if (!Money.currencies().includes(i.currency)) throw fail(422, 'UNSUPPORTED_CURRENCY', `${i.currency} cannot be used yet.`);
      const have = await trx.selectFrom('property_currency').select('currency').where('property_id', '=', propertyId).where('currency', '=', i.currency).executeTakeFirst();
      if (have) throw fail(409, 'CURRENCY_EXISTS', `${i.currency} is already on the list.`);
      await trx.insertInto('property_currency').values({ tenant_id: tenantId, property_id: propertyId, currency: i.currency, rate_source: i.rateSource, created_by: actorId!, updated_by: actorId! }).execute();
      await this.audit.record(trx, { action: 'currency.add', resourceType: 'property_currency', resourceId: propertyId, propertyId, after: { currency: i.currency, rateSource: i.rateSource } });
      return { currency: i.currency, rateSource: i.rateSource, status: 'ACTIVE', version: 1, today: null };
    });
  }

  update(propertyId: string, currency: string, body: unknown) {
    const i = parse(UpdateCurrency, body);
    return this.tdb.tx(async (trx) => {
      const r = await trx.selectFrom('property_currency').selectAll().where('property_id', '=', propertyId).where('currency', '=', currency).forUpdate().executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'This currency is not on the list');
      if (r.version !== i.version) throw fail(409, 'STALE', 'Someone changed this currency. Reload and try again.');
      const after = { rate_source: i.rateSource ?? r.rate_source, status: i.status ?? r.status };
      await trx.updateTable('property_currency').set({ ...after, updated_by: currentTenant().actorId!, updated_at: new Date(), version: r.version + 1 }).where('property_id', '=', propertyId).where('currency', '=', currency).execute();
      await this.audit.record(trx, { action: 'currency.update', resourceType: 'property_currency', resourceId: propertyId, propertyId, before: { currency, rateSource: r.rate_source, status: r.status }, after: { currency, rateSource: after.rate_source, status: after.status } });
      return { currency, rateSource: after.rate_source, status: after.status, version: r.version + 1 };
    });
  }

  /** Sets today's rate. A second rate the same day needs a reason; the latest counts from then on, and earlier bookings keep the rate they were shown. */
  setRate(propertyId: string, currency: string, body: unknown) {
    const i = parse(SetRate, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId); const { tenantId, actorId } = currentTenant();
      const c = await trx.selectFrom('property_currency').selectAll().where('property_id', '=', propertyId).where('currency', '=', currency).forUpdate().executeTakeFirst();
      if (!c) throw fail(404, 'NOT_FOUND', 'This currency is not on the list');
      if (c.status !== 'ACTIVE') throw fail(409, 'CURRENCY_OFF', `${currency} is switched off. Switch it on first.`);
      const before = await trx.selectFrom('exchange_rate').select(['rate']).where('property_id', '=', propertyId).where('currency', '=', currency).where('business_date', '=', p.business_date).orderBy('set_at', 'desc').limit(1).executeTakeFirst();
      if (before && !i.reason) throw fail(422, 'REASON_REQUIRED', `Today's rate for ${currency} is already set. Say why it changes.`);
      const row = await trx.insertInto('exchange_rate').values({ tenant_id: tenantId, property_id: propertyId, currency, business_date: p.business_date, rate: i.rate, source: c.rate_source, reason: before ? i.reason! : (i.reason ?? null), set_by: actorId! })
        .returning(['id', 'rate', 'business_date', 'set_at']).executeTakeFirstOrThrow();
      await this.audit.record(trx, { action: 'exchange_rate.set', resourceType: 'exchange_rate', resourceId: row.id, propertyId, before: before ? { currency, rate: trim(before.rate) } : undefined, after: { currency, rate: trim(row.rate), date: row.business_date, reason: i.reason ?? null } });
      return { id: row.id, currency, rate: trim(row.rate), date: row.business_date, source: c.rate_source, reason: i.reason ?? null, setAt: row.set_at };
    });
  }

  /** Shows a booking in the guest's currency at today's rate, or in the branch's own again (null). The bill does not change. */
  guestCurrency(propertyId: string, reservationId: string, body: unknown) {
    const i = parse(GuestCurrency, body);
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const r = await trx.selectFrom('reservation').select(['id', 'guest_fx_rate_id', 'deposit_required_minor']).where('id', '=', reservationId).where('property_id', '=', propertyId).forUpdate().executeTakeFirst();
      if (!r) throw fail(404, 'NOT_FOUND', 'Booking not found');
      const fx = i.currency && i.currency !== p.currency ? await fxToday(trx, propertyId, i.currency, p.business_date) : null;
      const was = await fxById(trx, r.guest_fx_rate_id);
      await trx.updateTable('reservation').set({ guest_fx_rate_id: fx?.id ?? null } as never).where('id', '=', reservationId).execute();
      await this.audit.record(trx, { action: 'reservation.guest_currency', resourceType: 'reservation', resourceId: reservationId, propertyId,
        before: was ? { currency: was.currency, rate: was.rate, date: was.date } : { currency: p.currency }, after: fx ? { currency: fx.currency, rate: fx.rate, date: fx.date } : { currency: p.currency } });
      return { guestCurrency: fx ? { currency: fx.currency, rate: fx.rate, base: p.currency, date: fx.date, source: fx.source } : null };
    });
  }

  /** The rates set for a currency, newest first, over the last `days` business days. */
  history(propertyId: string, currency: string, days: number) {
    return this.tdb.tx(async (trx) => {
      const p = await this.prop(trx, propertyId);
      const from = new Date(Date.parse(`${p.business_date}T00:00:00Z`) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
      const rows = await trx.selectFrom('exchange_rate').selectAll().where('property_id', '=', propertyId).where('currency', '=', currency).where('business_date', '>=', from)
        .orderBy('business_date', 'desc').orderBy('set_at', 'desc').limit(200).execute();
      const names = await this.names(trx, rows.map((r) => r.set_by));
      return { currency, base: p.currency, items: rows.map((r) => ({ id: r.id, date: r.business_date, rate: trim(r.rate), source: r.source, reason: r.reason, setBy: { id: r.set_by, name: names.get(r.set_by) ?? null }, setAt: r.set_at })) };
    });
  }
}

const P = { scope: (req: { params: Record<string, string> }) => ({ propertyId: req.params.propertyId }) };
const cur = (c: string) => { if (!/^[A-Z]{3}$/.test(c)) throw fail(400, 'VALIDATION_FAILED', 'A currency code such as USD'); return c; };

@Controller('v1/properties/:propertyId/currencies')
export class CurrenciesController {
  constructor(@Inject(CurrenciesService) private readonly svc: CurrenciesService) {}
  @Get() @RequirePermission('property.view', P) list(@Param('propertyId', new ParseUUIDPipe()) pid: string) { return this.svc.list(pid); }
  @Post() @RequirePermission('rate.manage', P) add(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Body() b: unknown) { return this.svc.add(pid, b); }
  @Patch(':currency') @RequirePermission('rate.manage', P) update(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('currency') c: string, @Body() b: unknown) { return this.svc.update(pid, cur(c), b); }
  @Post(':currency/rates') @RequirePermission('fx.rate_set', P) setRate(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('currency') c: string, @Body() b: unknown) { return this.svc.setRate(pid, cur(c), b); }
  @Get(':currency/rates') @RequirePermission('property.view', P) history(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('currency') c: string, @Query('days') d?: string) {
    const days = Math.min(Math.max(Number(d ?? 30) || 30, 1), 366);
    return this.svc.history(pid, cur(c), days);
  }
}

@Controller('v1/properties/:propertyId/reservations/:id/guest-currency')
export class GuestCurrencyController {
  constructor(@Inject(CurrenciesService) private readonly svc: CurrenciesService) {}
  @Post() @HttpCode(200) @RequirePermission('reservation.modify', P) set(@Param('propertyId', new ParseUUIDPipe()) pid: string, @Param('id', new ParseUUIDPipe()) id: string, @Body() b: unknown) { return this.svc.guestCurrency(pid, id, b); }
}
