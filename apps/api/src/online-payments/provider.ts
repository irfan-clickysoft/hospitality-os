import { randomBytes } from 'node:crypto';

/** The hotel's keys at the gateway, opened only for the moment they are used. */
export interface GatewayCredentials { environment: Environment; merchantId: string; securedKey: string }
export type Environment = 'SANDBOX' | 'LIVE';
export type Contact = 'email' | 'phone';

export interface CheckoutRequest {
  /** Our order number. The gateway must send it back with every answer. */
  ref: string; amountMinor: bigint; currency: string; description: string;
  /** The branch's name, as the guest knows it. */
  hotel: string;
  guest: { name: string; phone: string | null; email: string | null };
  /** Where the gateway tells our server what happened. */
  notifyUrl: string;
  /** Where the guest's browser comes back to. Proves nothing about the payment. */
  returnUrl: string;
}
/** Where to send the guest's browser: a plain address, or a form it posts. */
export interface Checkout { url: string; method: 'GET' | 'POST'; fields: Record<string, string> }

/** What became of a payment, as the gateway itself says. A payment counts only with the gateway's own number, the amount and the currency. */
export type PaymentResult =
  | { ref: string; state: 'PAID'; providerRef: string; amountMinor: bigint; currency: string; instrument: 'CARD' | 'WALLET' | 'BANK' | null }
  | { ref: string; state: 'FAILED' | 'PENDING'; providerRef?: string | null };

/** One payment gateway. The rest of the system never sees a gateway's own field names, addresses or signing rules. */
export interface PaymentProvider {
  readonly name: string;
  /** False while a part is not built: no request can then be made and no guest is sent to it. */
  readonly ready: boolean;
  /** What it refuses to take a payment without. Where the booking has none, the guest is asked for it before they pay. */
  readonly needs?: readonly Contact[];
  /** Opens a payment at the gateway. */
  startCheckout(c: GatewayCredentials, r: CheckoutRequest): Promise<Checkout>;
  /** Reads what the gateway sent us. Null when it cannot be proved to come from the gateway: nothing in it is then believed. */
  verifyCallback(c: GatewayCredentials, body: unknown, headers: Record<string, string | string[] | undefined>): Promise<PaymentResult | null>;
  /** The answer the gateway likes to get to a message that was believed. Left out: a plain one. */
  acknowledge?(c: GatewayCredentials, body: unknown, at: Date): Record<string, unknown>;
  /** Asks the gateway what became of an order, for when its message never arrives. Null when it does not know the order. Left out where a gateway has no such thing: nobody is then offered to ask it. */
  fetchStatus?(c: GatewayCredentials, ref: string): Promise<PaymentResult | null>;
  /** Its test system cannot be asked, only the live one. */
  readonly statusOnlyLive?: boolean;
}

export const PAYMENT_PROVIDERS = Symbol('PAYMENT_PROVIDERS');
export type PaymentProviders = Record<'PAYFAST', PaymentProvider>;

/** The gateway's system this installation may use. A real business takes real money only; a test copy, a staging server (ONLINE_PAYMENT_SANDBOX=1) or a developer's machine never does. */
export const expectedEnvironment = (env: NodeJS.ProcessEnv = process.env): Environment => (env.NODE_ENV === 'production' && env.HOS_TEST_COPY !== '1' && env.ONLINE_PAYMENT_SANDBOX !== '1' ? 'LIVE' : 'SANDBOX');
/** A real business takes no money online until whoever runs its server says so with ONLINE_PAYMENT_LIVE=1. Closed unless it is said, so a release alone never opens it. Test money needs no such word. */
export const onlinePaymentLocked = (env: NodeJS.ProcessEnv = process.env): boolean => expectedEnvironment(env) === 'LIVE' && env.ONLINE_PAYMENT_LIVE !== '1';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';                       // 32 characters, none easily mistaken for another
const REF = /^HOS[0-9A-Z]{17}$/;
export const newRef = () => `HOS${[...randomBytes(17)].map((b) => ALPHABET[b & 31]).join('')}`;
/** Finds our order number in a message from a gateway, whatever its field is called. It only says whose keys to check the message with; nothing is believed because of it. */
export function findRef(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  for (const v of Object.values(body)) if (typeof v === 'string' && REF.test(v)) return v;
  return null;
}
