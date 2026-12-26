# 05 · Payment provider capability matrix

The matrix is also in code (`packages/revenue-protect/src/capabilities.ts`), and the **Payment capabilities** screen shows it. A capability can be used only when the provider's adapter is built **and** the evidence is a sandbox or live trial. *Documented* is not enough.

**Change a status only with evidence:** a sandbox trial, a live trial, or a written answer from the provider or the acquiring bank. Record the evidence here, with the date, in the same commit.

## Evidence levels

| Level | Means |
|---|---|
| Verified in sandbox | Tried through our adapter in the provider's sandbox |
| Verified live | Tried with a real payment, with approval |
| Documented, not tried | The provider's documents say so; we have not tried it |
| Done in the provider's portal | Exists, but by hand in the provider's portal, with no API |
| Not offered | The provider says it does not have it |
| Unknown | Not asked, or no answer yet |

## Matrix

| Capability | PayFast (Pakistan) | Safepay | Bank Alfalah | HBL | UBL | Stripe | PayPal |
|---|---|---|---|---|---|---|---|
| Adapter built | **Yes** | No | No | No | No | No | No |
| Hosted checkout | Verified in sandbox (24 Dec 2026) | — | — | — | — | — | — |
| Payment link to the guest | Verified in sandbox (our link opens PayFast's checkout) | — | — | — | — | — | — |
| Signed notification (IPN) | Verified in sandbox: the signed answer was accepted and went on the bill. **A message sent by PayFast's own server has not been received yet** | — | — | — | — | — | — |
| Status query | Documented, not tried (live system only) | — | — | — | — | — | — |
| Card with 3-D Secure | Verified in sandbox, on PayFast's page | — | — | — | — | — | — |
| JazzCash, Easypaisa, bank account, Raast | Documented, not tried | — | — | — | — | — | — |
| Refund API | Done in PayFast's portal: no API | — | — | — | — | — | — |
| Settlement report API | Done in PayFast's portal | — | — | — | — | — | — |
| Tokenization (card on file) | Unknown | — | — | — | — | — | — |
| Pre-authorisation and capture | Unknown | — | — | — | — | — | — |
| MOTO (card taken by phone) | Unknown | — | — | — | — | — | — |
| Merchant-initiated charge | Unknown | — | — | — | — | — | — |
| No-show charge | Unknown | — | — | — | — | — | — |
| Charging an OTA virtual card | Unknown | — | — | — | — | — | — |

Sources for PayFast: its *Merchant Integration Guide*, *IPN Integration Guide v1.2* and *Status Check via Basket_ID 1.3*, its support's answers, and our sandbox trials of 24 December 2026. All are recorded in [docs/payfast.md](../payfast.md).

## What this means today

- **Card guarantee, pre-authorisation and no-show charges to a card are off.** `approvedCardMethods()` returns nothing, so a policy cannot use them (the API refuses, and the screen shows them greyed out with the reason).
- Guests pay advances through PayFast's hosted page. PayFast handles 3-D Secure. Stay360 never receives card data.
- Refunds are made in PayFast's portal and recorded in Stay360, as before.

## Safepay: what an adapter needs

Not built. **No current Safepay documentation, sandbox keys or merchant agreement was available while this was built**, and the brief forbids an integration that only looks complete. To build it:

1. Get Safepay's current API documentation and sandbox keys, and a merchant agreement for at least one branch.
2. Write `apps/api/src/online-payments/safepay.ts` that implements `PaymentProvider` (`provider.ts`): `startCheckout` (create the payment and return where to send the browser), `verifyCallback` (check Safepay's signature over the order, amount and currency, and return `null` for anything that cannot be proved), and `checkStatus` if Safepay can be asked about an order.
3. Add tests in the form of `apps/api/test/payfast.test.ts`, using the saved real sandbox messages, never invented ones.
4. Try a payment, a refused payment and a repeated notification in the sandbox. Record the results in this file and set the evidence in `capabilities.ts`.

## Before any card capability is switched on

All of these, in writing, for the provider **and** the acquiring bank:

1. The capability exists for Pakistani merchants, for hotels (MCC 7011), in PKR.
2. The card is held by the provider (a token). Stay360 receives only the token reference.
3. How the guest's consent is captured and shown (the terms text, the stored record).
4. The scheme rules for no-show charges (for example, the guaranteed reservation rules of Visa and Mastercard) and what evidence a dispute needs.
5. Which PCI DSS self-assessment questionnaire then applies to Stay360 and to the hotel ([09](09-security-and-pci.md)).

Then: build it behind the plan feature `RP_ADVANCED_CAPABILITIES`, try it in the sandbox, set the evidence here, and let `approvedCardMethods()` return the method. The questions are in [16](16-gateway-bank-questionnaire.md).
