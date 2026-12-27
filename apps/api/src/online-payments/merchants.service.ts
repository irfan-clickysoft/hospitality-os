import { HttpException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { CLOCK, type ClockLike } from '../common/clock.js';
import { SecretBox } from '../common/secret-box.js';
import { TenantDb } from '../db/tenant-db.js';
import type { Trx } from '../folio/folio.service.js';
import { usableAt } from '../payment-accounts/payment-accounts.service.js';
import { currentTenant } from '../tenancy/tenant-context.js';
import { expectedEnvironment, onlinePaymentLocked, PAYMENT_PROVIDERS, type Contact, type GatewayCredentials, type PaymentProvider, type PaymentProviders } from './provider.js';
import type * as S from './schemas.js';

const fail = (status: number, code: string, message: string) => new HttpException({ code, message }, status);
const wrongEnvironment = () => expectedEnvironment() === 'LIVE' ? 'These are test keys. A real business needs the live keys.' : 'These are live keys. A test copy may only use test (sandbox) keys, so it can never take real money.';
type Why = 'NOT_OPEN_YET' | 'NOT_SET_UP' | 'SEVERAL_ACCOUNTS' | 'WRONG_ENVIRONMENT' | 'NOT_BUILT' | 'NO_PUBLIC_ADDRESS';
/** The sealed key only opens for the business and account it was saved for. */
const aad = (accountId: string) => `gateway:${currentTenant().tenantId}:${accountId}`;

/** The hotel's merchant keys with the payment gateway, kept with the payment account the money lands in. The secured key goes in and never comes out. */
@Injectable()
export class GatewayMerchantsService {
  private readonly box = SecretBox.fromEnv();
  constructor(@Inject(TenantDb) private readonly tdb: TenantDb, @Inject(AuditService) private readonly audit: AuditService, @Inject(CLOCK) private readonly clock: ClockLike, @Inject(PAYMENT_PROVIDERS) private readonly providers: PaymentProviders) {}

  async get(accountId: string) {
    return this.tdb.tx(async (trx) => {
      await this.account(trx, accountId);
      const m = await trx.selectFrom('gateway_merchant').selectAll().where('payment_account_id', '=', accountId).executeTakeFirst();
      return { expectedEnvironment: expectedEnvironment(), locked: onlinePaymentLocked(), callbackUrl: callbackUrl(), merchant: m ? { provider: m.provider, environment: m.environment, merchantId: m.merchant_id, hasKey: true, active: m.status === 'ACTIVE', ready: this.providers[m.provider].ready } : null };
    });
  }
  async save(accountId: string, userId: string, i: z.infer<typeof S.SaveMerchant>) {
    if (onlinePaymentLocked()) throw fail(409, 'NOT_OPEN_YET', 'Online payment is not open on this system yet, so no keys can be saved. Whoever runs the server opens it.');
    if (i.environment !== expectedEnvironment()) throw fail(422, 'WRONG_ENVIRONMENT', wrongEnvironment());
    await this.tdb.tx(async (trx) => {
      const acc = await this.account(trx, accountId, true);
      if (acc.status !== 'ACTIVE') throw fail(409, 'ACCOUNT_CLOSED', 'This account is closed');
      const cur = await trx.selectFrom('gateway_merchant').selectAll().where('payment_account_id', '=', accountId).executeTakeFirst();
      if (!i.securedKey && !cur) throw fail(422, 'KEY_REQUIRED', 'Enter the secured key');
      // a key belongs to one merchant account: another merchant id, or another system, with the old key would fail at the guest's first payment
      if (!i.securedKey && cur && (cur.merchant_id !== i.merchantId || cur.environment !== i.environment)) throw fail(422, 'KEY_REQUIRED', 'Enter the secured key that belongs to this merchant id');
      const set = { provider: i.provider, environment: i.environment, merchant_id: i.merchantId, status: i.active ? 'ACTIVE' as const : 'OFF' as const, ...(i.securedKey ? { secured_key_sealed: this.box.seal(i.securedKey, aad(accountId)) } : {}) };
      if (cur) await trx.updateTable('gateway_merchant').set({ ...set, updated_by: userId, updated_at: new Date(this.clock.now()) }).where('id', '=', cur.id).execute();
      else await trx.insertInto('gateway_merchant').values({ tenant_id: currentTenant().tenantId, payment_account_id: accountId, created_by: userId, ...set } as never).execute();
      const view = (m: { provider: string; environment: string; merchant_id: string; status: string }) => ({ provider: m.provider, environment: m.environment, merchantId: m.merchant_id, status: m.status });
      await this.audit.record(trx, { action: 'gateway_merchant.save', resourceType: 'payment_account', resourceId: accountId, before: cur ? view(cur) : undefined, after: { ...view(set), keyChanged: !!i.securedKey } });
    });
    return this.get(accountId);
  }
  private async account(trx: Trx, id: string, lock = false) {
    let q = trx.selectFrom('payment_account').select(['id', 'kind', 'status']).where('id', '=', id); if (lock) q = q.forUpdate();
    const a = await q.executeTakeFirst();
    if (!a) throw new NotFoundException({ code: 'NOT_FOUND', message: 'Payment account not found' });
    if (a.kind !== 'GATEWAY') throw fail(422, 'NOT_A_GATEWAY', 'Only a gateway account has merchant keys');
    return a;
  }

  /** Whether a guest of this property can pay online now, and if not, why. The account is never guessed: two that could both take the money is a setup to put right. */
  async forProperty(trx: Trx, propertyId: string, currency: string): Promise<{ id: string; via: string; needs: readonly Contact[]; canCheck: boolean; why: null } | { id: null; via: null; canCheck: boolean; why: Why }> {
    const no = (why: Why) => ({ id: null, via: null, canCheck: this.askable().length > 0, why });
    if (onlinePaymentLocked()) return no('NOT_OPEN_YET');                                    // also where keys were saved before: nobody new is sent to pay
    const rows = await trx.selectFrom('payment_account').innerJoin('gateway_merchant as m', 'm.payment_account_id', 'payment_account.id').select(['m.id', 'm.environment', 'm.provider'])
      .where('payment_account.kind', '=', 'GATEWAY').where('payment_account.status', '=', 'ACTIVE').where('payment_account.currency', '=', currency).where('m.status', '=', 'ACTIVE').where(usableAt(propertyId)).execute();
    if (!rows.length) return no('NOT_SET_UP');
    if (rows.length > 1) return no('SEVERAL_ACCOUNTS');
    if (rows[0]!.environment !== expectedEnvironment()) return no('WRONG_ENVIRONMENT');       // e.g. a copy of the real database started as a test system
    if (!this.providers[rows[0]!.provider].ready) return no('NOT_BUILT');
    if (!publicBase()) return no('NO_PUBLIC_ADDRESS');
    const gw = this.providers[rows[0]!.provider];
    return { id: rows[0]!.id, via: gw.name, needs: gw.needs ?? [], canCheck: this.canAsk(gw), why: null };
  }
  /** Whether this gateway can be asked, from this installation, what became of a payment. */
  canAsk(p: PaymentProvider) { return !!p.fetchStatus && (!p.statusOnlyLive || expectedEnvironment() === 'LIVE'); }
  askable() { return (Object.keys(this.providers) as Array<keyof PaymentProviders>).filter((k) => this.canAsk(this.providers[k])); }
  /** The gateway and the opened keys. Also for a merchant account that was switched off since: a payment already under way must still be checked. For the same reason a locked system opens them too. */
  async open(trx: Trx, id: string) {
    const m = await trx.selectFrom('gateway_merchant').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
    if (m.environment !== expectedEnvironment()) throw fail(409, 'WRONG_ENVIRONMENT', wrongEnvironment());
    const credentials: GatewayCredentials = { environment: m.environment, merchantId: m.merchant_id, securedKey: this.box.open(m.secured_key_sealed, aad(m.payment_account_id)) };
    return { provider: this.providers[m.provider], credentials, accountId: m.payment_account_id };
  }
}

/** The address the gateway and the guest's browser reach us at. */
export const publicBase = () => (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '') || null;
/** Where the gateway tells us what became of a payment. */
export const callbackUrl = () => { const b = publicBase(); return b && `${b}/v1/hooks/payfast`; };
