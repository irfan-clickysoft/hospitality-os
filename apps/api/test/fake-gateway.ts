import { createHmac } from 'node:crypto';
import type { CheckoutRequest, Contact, GatewayCredentials, PaymentProvider, PaymentResult } from '../src/online-payments/provider.js';

/** A gateway for tests: signs its messages with the merchant's key, and remembers what it was asked. Its field names are its own on purpose. */
export const KEY = 'the-secured-key';
export const sign = (b: Record<string, string>, key = KEY) => createHmac('sha256', key).update(['order', 'txn', 'result', 'amount', 'cur'].map((k) => b[k] ?? '').join('|')).digest('hex');
export class FakeGateway implements PaymentProvider {
  name = 'PayFast'; ready = true; opened: Array<{ c: GatewayCredentials; r: CheckoutRequest }> = []; status = new Map<string, PaymentResult>(); asked: string[] = []; down = false; needs?: readonly Contact[];
  async startCheckout(c: GatewayCredentials, r: CheckoutRequest) { if (this.down) throw new Error('down'); this.opened.push({ c, r }); return { url: 'https://gateway.test/pay', method: 'POST' as const, fields: { order: r.ref } }; }
  async verifyCallback(c: GatewayCredentials, body: unknown): Promise<PaymentResult | null> {
    if (this.down) throw new Error('down');
    const b = body as Record<string, string>; if (b.sig !== sign(b, c.securedKey)) return null;
    return b.result === 'ok' ? { ref: b.order!, state: 'PAID', providerRef: b.txn!, amountMinor: BigInt(b.amount!), currency: b.cur!, instrument: b.how === 'card' ? 'CARD' : 'WALLET' } : { ref: b.order!, state: 'FAILED', providerRef: b.txn };
  }
  async fetchStatus(_c: GatewayCredentials, ref: string) { this.asked.push(ref); if (this.down) throw new Error('down'); return this.status.get(ref) ?? null; }
}
/** What this gateway says about an order, signed. */
export const message = (order: string, o: Partial<Record<'txn' | 'result' | 'amount' | 'cur' | 'how', string>> = {}, key = KEY) => { const b = { order, txn: `PF-${order.slice(-6)}`, result: 'ok', amount: '1000000', cur: 'PKR', how: 'wallet', ...o }; return { ...b, sig: sign(b, key) }; };
