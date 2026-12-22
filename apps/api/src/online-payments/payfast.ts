import { Injectable } from '@nestjs/common';
import { GatewayNotReady, type Checkout, type CheckoutRequest, type GatewayCredentials, type PaymentProvider, type PaymentResult } from './provider.js';

/**
 * PayFast Pakistan (gopayfast.com, run by APPS). Not PayFast South Africa, whose signing rules are different.
 *
 * A STUB. The three methods wait for PayFast's own merchant integration guide: what to fill in, and what to ask PayFast, is in docs/payfast.md.
 * They are not guessed, because a wrong guess in `verifyCallback` would either turn real payments away or let a forged one through.
 * Once all three work against PayFast's sandbox, set `ready` to true; nothing outside this file has to change.
 */
@Injectable()
export class PayFastProvider implements PaymentProvider {
  readonly name = 'PayFast';
  readonly ready: boolean = false;

  async startCheckout(_c: GatewayCredentials, _r: CheckoutRequest): Promise<Checkout> { throw new GatewayNotReady('opening a PayFast payment is not built'); }
  async verifyCallback(_c: GatewayCredentials, _body: unknown, _headers: Record<string, string | string[] | undefined>): Promise<PaymentResult | null> { throw new GatewayNotReady('checking PayFast’s messages is not built'); }
  async fetchStatus(_c: GatewayCredentials, _ref: string): Promise<PaymentResult | null> { throw new GatewayNotReady('asking PayFast about a payment is not built'); }
}
