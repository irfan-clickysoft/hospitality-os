import { createHash, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { safeEqual } from '../identity/tokens.js';
import type { Checkout, CheckoutRequest, Environment, GatewayCredentials, PaymentProvider, PaymentResult } from './provider.js';

/**
 * PayFast Pakistan (gopayfast.com, run by APPS). Not PayFast South Africa, whose signing rules are different.
 * Written from PayFast's "Merchant Integration Guide" 2.3, "IPN Integration Guide" 1.2, "Status Check via Basket_ID" 1.3 and its support's answers; docs/payfast.md says what they leave open.
 */
const HOST: Record<Environment, string> = { SANDBOX: 'https://ipguat.apps.net.pk', LIVE: 'https://ipg1.apps.net.pk' };
const PATH = '/Ecommerce/api/Transaction';
const STATUS = 'https://partner-api.apps.net.pk:8445/api/transaction/view/basket/id/';          // there is none for the sandbox
const PATIENCE_MS = 15_000;                                                          // the guest is looking at a button that says "opening"
const PAID = new Set(['000', '00']);
/** Not an ending: a time-out can still turn out to be paid, and the others are steps of the one-time password. The guest must not be told that it failed. */
const NOT_OVER = new Set(['002', '801', '803', '804', '805']);
const sha256 = (...parts: string[]) => createHash('sha256').update(parts.join('|')).digest('hex');

@Injectable()
export class PayFastProvider implements PaymentProvider {
  readonly name = 'PayFast';
  readonly ready: boolean = true;
  readonly needs = ['email', 'phone'] as const;                                     // the live system opens no payment without both; the sandbox does
  readonly statusOnlyLive = true;

  /** Two steps: our server gets a token for this order and amount with the secured key, and the guest's browser then posts a form that carries the token but never the key. */
  async startCheckout(c: GatewayCredentials, r: CheckoutRequest): Promise<Checkout> {
    const order = { MERCHANT_ID: c.merchantId, BASKET_ID: r.ref, TXNAMT: rupees(r.amountMinor), CURRENCY_CODE: r.currency };      // the same, to the letter, in both steps
    const TOKEN = await this.token(c, order);
    return {
      url: `${HOST[c.environment]}${PATH}/PostTransaction`, method: 'POST',
      fields: {
        ...order, TOKEN, MERCHANT_NAME: r.hotel, TXNDESC: r.description, ORDER_DATE: inPakistan(new Date()).slice(0, 10),
        CUSTOMER_EMAIL_ADDRESS: r.guest.email ?? '', CUSTOMER_MOBILE_NO: localPhone(r.guest.phone),
        SUCCESS_URL: r.returnUrl, FAILURE_URL: r.returnUrl, CHECKOUT_URL: r.notifyUrl,
        PROCCODE: '00', TRAN_TYPE: 'ECOMM_PURCHASE', VERSION: 'MERCHANTCART-0.1', SIGNATURE: randomBytes(12).toString('hex'),          // "a random string value", says the guide: it proves nothing
      },
    };
  }
  private async token(c: GatewayCredentials, order: Record<string, string>): Promise<string> {
    const res = await fetch(`${HOST[c.environment]}${PATH}/GetAccessToken`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'Stay360' },           // PayFast turns away a caller without a user agent
      body: new URLSearchParams({ ...order, SECURED_KEY: c.securedKey }), redirect: 'error', signal: AbortSignal.timeout(PATIENCE_MS),              // the key is in it: it goes to PayFast and is not forwarded
    });
    const text = await res.text(); let token: unknown;
    try { token = (JSON.parse(text) as Record<string, unknown> | null)?.ACCESS_TOKEN; } catch { /* a page instead of an answer */ }
    if (!res.ok || typeof token !== 'string' || !token) throw new Error(`no token (HTTP ${res.status}): ${text.replaceAll(c.securedKey, '[key]').replace(/\s+/g, ' ').slice(0, 200)}`);
    return token;
  }

  /**
   * `validation_hash` proves the order and its result, and nothing else: not the amount, not PayFast's transaction number (two payments of one order have the same hash).
   * What holds the amount is the token, given for this order and this amount only: PayFast refused a form with either of them changed ("Token could not be verified", tried in the sandbox).
   * So an amount that differs from the one asked for is never put right here; `settle` sends it to a person, and so does a second number for the same order.
   */
  async verifyCallback(c: GatewayCredentials, body: unknown): Promise<PaymentResult | null> {
    const f = fields(body); const ref = f('basket_id'), code = f('err_code'), txn = f('transaction_id');
    if (!ref || !code || !safeEqual(f('validation_hash').toLowerCase(), sha256(ref, c.securedKey, c.merchantId, code))) return null;
    // A printed QR code can be paid any number of times, so PayFast signs each payment's number and amount too, exactly as written in the message. We print none; if one comes all the same, it has to be right.
    if (f('qr_type').toUpperCase() === 'STATIC' && !safeEqual(f('validation_data').toLowerCase(), sha256(ref, c.securedKey, c.merchantId, code, txn, f('transaction_amount')))) return null;
    if (!PAID.has(code)) return { ref, state: NOT_OVER.has(code) ? 'PENDING' : 'FAILED', providerRef: txn || null };
    return paid(ref, txn, f('transaction_currency'), [f('amount'), f('transaction_amount')], f('discounted_amount'), f('PaymentName'));
  }

  /**
   * "Status Check via Basket_ID". The guide leaves out how to sign in; PayFast's own example does it with a merchant ID and a password that looks like a secured key, so these are taken to be the hotel's own two.
   * Nothing depends on that being right: an answer we cannot read is an error, never a verdict, and staff are then told which order number to look up.
   */
  async fetchStatus(c: GatewayCredentials, ref: string): Promise<PaymentResult | null> {
    const res = await fetch(`${STATUS}?basket_id=${encodeURIComponent(ref)}`, {
      headers: { authorization: `Basic ${Buffer.from(`${c.merchantId}:${c.securedKey}`).toString('base64')}`, accept: 'application/json', 'user-agent': 'Stay360' }, redirect: 'error', signal: AbortSignal.timeout(PATIENCE_MS),
    });
    const text = await res.text(); let a: Record<string, unknown> | null = null;
    try { a = JSON.parse(text) as Record<string, unknown> | null; } catch { /* a page instead of an answer */ }
    const code = Number(a?.code ?? res.status);
    if (a && (code === 404 || (res.ok && code === 200 && 'data' in a && !a.data))) return null;                                          // no such order, in PayFast's own words: a bare 404 may only be a wrong address
    const f = fields(a?.data);
    // only PayFast's own word for what went wrong is logged: the rest of an answer is about the guest and their card
    if (!res.ok || code !== 200 || f('basket_id') !== ref) throw new Error(`no status (HTTP ${res.status}): ${fields(a)('message').replaceAll(c.securedKey, '[key]').replace(/\s+/g, ' ').slice(0, 200)}`);
    const said = f('response_code'), txn = f('transaction_id');
    if (f('status_code') !== 'S' || !PAID.has(said)) return { ref, state: !said || PAID.has(said) || NOT_OVER.has(said) ? 'PENDING' : 'FAILED', providerRef: txn || null };
    // Already sent back to the guest, and PayFast still calls it a success. It is not money for the bill: as zero rupees a person looks it up.
    return paid(ref, txn, f('currency_code'), [f('is_refunded') === 'true' ? '0' : f('transaction_amount')], f('discounted_amount'), f('instrument'));
  }
  acknowledge(c: GatewayCredentials, body: unknown, at: Date) {
    const f = fields(body);
    return { timestamp: `${inPakistan(at)}+05:00`, 'x-request-id': f('x_request_id'), merchant_id: c.merchantId, basket_id: f('basket_id') };
  }
}

/** What PayFast says was paid. */
function paid(ref: string, txn: string, cur: string, stated: string[], discount: string, how: string): PaymentResult {
  const currency = cur.toUpperCase(); const instrument = instrumentOf(how);
  const amounts = stated.filter(Boolean).map(paisa); const off = discount ? paisa(discount) : 0n;
  // PayFast says it is paid but not how much, in what, or under which number: money may have come, so it is not dropped. As zero rupees it fits no request and a person looks it up.
  if (!txn || !/^[A-Z]{3}$/.test(currency) || !amounts.length || off === null || amounts.includes(null)) return { ref, state: 'PAID', providerRef: txn || 'no number', amountMinor: 0n, currency: 'PKR', instrument };
  // Two amounts that differ, or a discount: the lower one, so that a person looks and the bill never shows money that may not have come.
  const least = (amounts as bigint[]).reduce((a, b) => (b < a ? b : a));
  return { ref, state: 'PAID', providerRef: txn, amountMinor: least > off ? least - off : 0n, currency, instrument };
}
/** A field's text, as it came: a message has only text, a status answer also numbers and yes or no. Empty when it is missing or sent twice. */
const fields = (body: unknown) => (k: string): string => { const v = (body as Record<string, unknown> | null | undefined)?.[k]; return typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : ''; };
/** PayFast counts in rupees, "5" or "5.50"; we count in paisa. */
const rupees = (minor: bigint) => (minor % 100n ? `${minor / 100n}.${String(minor % 100n).padStart(2, '0')}` : `${minor / 100n}`);
/** Null when it is not an amount, or finer than a paisa. */
const paisa = (s: string) => { const m = /^(\d{1,12})(?:\.(\d{1,2})0*)?$/.exec(s.trim()); return m ? BigInt(m[1]!) * 100n + BigInt((m[2] ?? '').padEnd(2, '0')) : null; };
/** The clock in Pakistan, five hours ahead all year: 2026-11-26T14:49:26. */
const inPakistan = (d: Date) => new Date(d.getTime() + 5 * 3_600_000).toISOString().slice(0, 19);
/** As people in Pakistan write it: 03001234567. A foreign number keeps its country code. */
const localPhone = (p: string | null) => (p ?? '').replace(/\D/g, '').replace(/^92(?=\d{10}$)/, '0');
/** "card", "wallet", "account" or "RAAST QR": a wording, not a code. */
const instrumentOf = (name: string) => (/card/i.test(name) ? 'CARD' as const : /wallet/i.test(name) ? 'WALLET' as const : /account|bank|raast/i.test(name) ? 'BANK' as const : null);
