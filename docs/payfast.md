# Online deposits through PayFast

PayFast **Pakistan** (gopayfast.com, run by APPS). Not PayFast South Africa: most SDKs and search results are about that one, and its signing rules are different.

**Where it stands:** everything around PayFast is built and tested against a stand-in gateway. The PayFast part itself is a stub (`apps/api/src/online-payments/payfast.ts`) waiting for PayFast's merchant integration guide and sandbox keys. Until it is filled in, no request can be made and no guest is sent to it.

## How it works

1. Staff ask for the deposit on a booking. The amount is what the booking still needs, and the time limit is the booking's own deposit deadline; both can be set by hand.
2. The guest opens their private booking page and pays. Our server opens the payment at PayFast and the guest's browser goes there.
3. PayFast tells our server the result (`POST /v1/hooks/payfast`). The message is saved word for word, then its signature, order number, amount and currency are checked.
4. The deposit goes on the bill as a payment into the PayFast gateway account, with a receipt number, and the booking stops being *at risk*.

- **A returning browser proves nothing.** Only PayFast's signed message counts, or asking PayFast ourselves.
- **Lost messages:** every five minutes the server looks for payments that were begun and not heard of, and asks PayFast about them, for up to three days (`ONLINE_PAYMENT_SCHEDULER=0` switches this off). Staff can also ask at once.
- **Money that does not fit** (wrong amount or currency, paid twice, booking cancelled, bill closed) is never dropped and never put on the bill by itself. It waits in a review list until someone who verifies payments says what was done.
- **Test and live keys cannot be mixed up.** A real business accepts only live keys. A test copy (`HOS_TEST_COPY=1`), a developer's machine, or a staging server with `ONLINE_PAYMENT_SANDBOX=1` accepts only sandbox keys. Never set `ONLINE_PAYMENT_SANDBOX` on the real system: test cards would then guarantee real bookings.

## What to ask PayFast

| Question | Why it matters here |
|---|---|
| How is a payment opened, with which addresses for sandbox and live? | `startCheckout` |
| How is the message to our server signed, over which fields, in what order? Is it a form or JSON? What answer do they expect? | `verifyCallback`. The most important one |
| Does the message carry the amount, the currency and their own transaction number? | A payment is not accepted without all three |
| Is the callback address sent with each payment, or registered once? | Ours is `https://stay360.sunsetbb.com/v1/hooks/payfast` |
| How do we ask for the status of an order by our own order number? | `fetchStatus`, for lost messages |
| May the same order number be tried again after a failed payment? How long may it be? | We send one number per request, 20 letters and digits, and use it again when the guest retries |
| Which addresses do their messages come from? Do they need our server's fixed address? | Allow-lists on both sides |
| Can refunds and voids be made by API? | Today a refund is made in PayFast's portal and recorded here like any wallet or card refund |
| Can an invoice or payment link with a PayFast number be created by API? | It would let the link go straight to PayFast. Not needed for the flow above |
| Settlement report, fees, payout days | For reconciling the gateway account |
| One merchant account for all three branches, or one each? | Either works: a gateway account can belong to one branch or serve several |

## Filling in the adapter

Only `apps/api/src/online-payments/payfast.ts` changes. The contract and what each method must return is in `provider.ts` beside it.

1. Write the three methods from PayFast's guide. Give every call to PayFast a time limit. Compare signatures with `safeEqual` (`identity/tokens.ts`). Return amounts in paisa.
2. Add tests with PayFast's own sample messages: a genuine one, one with the amount changed, one signed with another key.
3. Set `ready = true`.
4. **If a payment is opened by posting a form**, add PayFast's address to `form-action` in `deploy/Caddyfile`. It is `'self'` now, so browsers would refuse to leave for PayFast. A test copy on another web server needs the same.
5. Try it against the sandbox on a public test copy: a payment, a failed one, one with the callback blocked (the regular round must find it), and the same message sent twice.

Third-party code for PayFast Pakistan mentions a token call at `/Ecommerce/api/Transaction/GetAccessToken` and a sandbox at `ipguat.apps.net.pk`. **Neither is confirmed.** That is why they are here and not in the code.

## Setting it up for a hotel

1. Administration → Accounts: add an account of kind **Gateway**, for the branch or for all.
2. Save the keys on it (needs the right to manage payment accounts). There is no screen for this yet. The secured key is stored encrypted and is never shown again:
   `PUT /v1/payment-accounts/<id>/gateway` with `{ "environment": "SANDBOX", "merchantId": "...", "securedKey": "..." }`
3. `PUBLIC_BASE_URL` must be the public https address of the system.

## Calls

| | |
|---|---|
| `GET` / `PUT /v1/payment-accounts/:id/gateway` | The merchant keys (the secured key is never returned) |
| `GET` / `POST /v1/properties/:p/reservations/:r/online-payments` | Whether it is available (and why not), the requests so far; ask for a deposit (`amount`, `expiresInHours`, both optional) |
| `POST /v1/properties/:p/online-payments/:id/cancel`, `.../check` | Withdraw a request; ask PayFast now |
| `GET /v1/properties/:p/online-payments/review`, `POST .../:id/reviewed` | Money waiting for a person; say what was done |
| `POST /v1/guest/booking/:token/online-payment` | The guest pays: where to send the browser. The booking page's own answer has `onlinePayment` when there is something to pay |

## Not built yet

- The screens: the button on the booking, the Pay button on the guest's page, the form for the keys, the review list.
- Asking by itself when an unpaid booking comes in, and reminders before the deadline.
- Refunds through PayFast, and matching its settlement report.
