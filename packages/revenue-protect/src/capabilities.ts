/**
 * What each payment provider can do for a hotel, and how sure we are. A capability is used only when it is VERIFIED here and the provider and the hotel's merchant agreement
 * explicitly allow that use. A general e-commerce approval does not cover card guarantees, pre-authorisations or no-show charges.
 *
 * Sources: docs/payfast.md (PayFast's integration guides, its support's answers, sandbox trial of 24 Dec 2026). Every other provider is unbuilt.
 * Change a status only with evidence (a sandbox trial, a written answer from the provider or bank), and record it in docs/revenue-protect/05-provider-capability-matrix.md.
 */
export type Capability =
  | 'HOSTED_CHECKOUT' | 'PAYMENT_LINK' | 'SIGNED_NOTIFICATION' | 'STATUS_QUERY' | 'CARD_3DS' | 'WALLET_JAZZCASH' | 'WALLET_EASYPAISA' | 'BANK_ACCOUNT' | 'RAAST'
  | 'REFUND_API' | 'SETTLEMENT_REPORT_API' | 'TOKENIZATION' | 'PREAUTH_CAPTURE' | 'MOTO' | 'MERCHANT_INITIATED' | 'NO_SHOW_CHARGE' | 'OTA_VIRTUAL_CARD';
export type Evidence = 'VERIFIED_SANDBOX' | 'VERIFIED_LIVE' | 'DOCUMENTED_UNTESTED' | 'MANUAL_IN_PORTAL' | 'NOT_OFFERED' | 'UNKNOWN';
export type Provider = 'PAYFAST' | 'SAFEPAY' | 'ALFALAH' | 'HBL' | 'UBL' | 'STRIPE' | 'PAYPAL';

export const CAPABILITIES: Record<Provider, { built: boolean; notes: string; can: Partial<Record<Capability, Evidence>> }> = {
  PAYFAST: { built: true, notes: 'Hosted checkout and signed IPN, tried in the sandbox. Status query is live-only. Refunds, voids and chargebacks are done in PayFast\'s portal: there is no API.', can: {
    HOSTED_CHECKOUT: 'VERIFIED_SANDBOX', PAYMENT_LINK: 'VERIFIED_SANDBOX', SIGNED_NOTIFICATION: 'VERIFIED_SANDBOX', CARD_3DS: 'VERIFIED_SANDBOX', STATUS_QUERY: 'DOCUMENTED_UNTESTED',
    WALLET_JAZZCASH: 'DOCUMENTED_UNTESTED', WALLET_EASYPAISA: 'DOCUMENTED_UNTESTED', BANK_ACCOUNT: 'DOCUMENTED_UNTESTED', RAAST: 'DOCUMENTED_UNTESTED',
    REFUND_API: 'MANUAL_IN_PORTAL', SETTLEMENT_REPORT_API: 'MANUAL_IN_PORTAL', TOKENIZATION: 'UNKNOWN', PREAUTH_CAPTURE: 'UNKNOWN', MOTO: 'UNKNOWN', MERCHANT_INITIATED: 'UNKNOWN', NO_SHOW_CHARGE: 'UNKNOWN', OTA_VIRTUAL_CARD: 'UNKNOWN' } },
  SAFEPAY: { built: false, notes: 'Not built. Needs Safepay\'s current documentation, sandbox keys and a merchant agreement.', can: {} },
  ALFALAH: { built: false, notes: 'Not built. Bank Alfalah IPG: needs the bank\'s integration pack and agreement.', can: {} },
  HBL: { built: false, notes: 'Not built.', can: {} },
  UBL: { built: false, notes: 'Not built.', can: {} },
  STRIPE: { built: false, notes: 'Not built. Only for properties in markets Stripe serves.', can: {} },
  PAYPAL: { built: false, notes: 'Not built.', can: {} },
};
const USABLE: readonly Evidence[] = ['VERIFIED_SANDBOX', 'VERIFIED_LIVE'];
export function usable(p: Provider, c: Capability): boolean { const x = CAPABILITIES[p]; return x.built && USABLE.includes(x.can[c] ?? 'UNKNOWN'); }
/** The card guarantee methods a branch may put in a policy, given its gateways. None today. */
export function approvedCardMethods(providers: readonly Provider[]): Array<'CARD_GUARANTEE' | 'CARD_PREAUTH'> {
  const out: Array<'CARD_GUARANTEE' | 'CARD_PREAUTH'> = [];
  if (providers.some((p) => usable(p, 'TOKENIZATION') && usable(p, 'MERCHANT_INITIATED') && usable(p, 'NO_SHOW_CHARGE'))) out.push('CARD_GUARANTEE');
  if (providers.some((p) => usable(p, 'PREAUTH_CAPTURE'))) out.push('CARD_PREAUTH');
  return out;
}

/** What a business's subscription lets it use. The plans are bundles of these; prices live in the subscription system, never here. */
export type Feature = 'RP_PAYMENT_LINKS' | 'RP_FOLLOW_UP' | 'RP_POLICIES' | 'RP_RISK' | 'RP_NO_SHOW' | 'RP_OTA_WORKFLOWS' | 'RP_RECONCILIATION' | 'RP_MULTI_PROPERTY' | 'RP_ADVANCED_CAPABILITIES';
export const FEATURES: readonly Feature[] = ['RP_PAYMENT_LINKS', 'RP_FOLLOW_UP', 'RP_POLICIES', 'RP_RISK', 'RP_NO_SHOW', 'RP_OTA_WORKFLOWS', 'RP_RECONCILIATION', 'RP_MULTI_PROPERTY', 'RP_ADVANCED_CAPABILITIES'];
export type Tier = 'BASIC' | 'PROFESSIONAL' | 'ENTERPRISE';
export const TIERS: Record<Tier, readonly Feature[]> = {
  BASIC: ['RP_PAYMENT_LINKS'],
  PROFESSIONAL: ['RP_PAYMENT_LINKS', 'RP_FOLLOW_UP', 'RP_POLICIES', 'RP_RISK', 'RP_NO_SHOW', 'RP_OTA_WORKFLOWS', 'RP_RECONCILIATION'],
  ENTERPRISE: FEATURES,
};
