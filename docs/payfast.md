# Online deposits through PayFast

PayFast **Pakistan** (gopayfast.com, run by APPS). Not PayFast South Africa: most SDKs and search results are about that one, and its signing rules are different.

**Where it stands:** everything around PayFast, the screens included, is built and tested against a stand-in gateway. The PayFast part itself is a stub (`apps/api/src/online-payments/payfast.ts`) waiting for PayFast's merchant integration guide and sandbox keys. Until it is filled in, no request can be made and no guest is sent to it.

## How it works

1. Staff press **Ask to pay online** on a booking (beside *Not guaranteed yet*, or on its Bill tab). The amount is what the booking still needs, and the time limit is the booking's own deposit deadline; both can be changed. The message with the guest's link is then ready to send by WhatsApp or email. Its wording is the hotel's to change, like the other messages.
2. The guest opens their private booking page and pays. Our server opens the payment at PayFast and the guest's browser goes there.
3. PayFast tells our server the result (`POST /v1/hooks/payfast`). The message is saved word for word, then its signature, order number, amount and currency are checked.
4. The deposit goes on the bill as a payment into the PayFast gateway account, with a receipt number, and the booking stops being *at risk*.

## Asking automatically

A manager can have a branch ask for deposits without anyone at the desk doing it: Administration → Properties → the branch → **Ask for deposits automatically**. It is off until switched on, and the setting is not there at all while guests cannot pay online at that branch.

- **When:** 10 to 15 minutes after a booking comes in without the deposit it needs. That leaves the desk time to take the money or finish the booking. The amount and the deadline are the booking's own, from its rate.
- **Which bookings:** the sources ticked (phone, WhatsApp and website to begin with), and only bookings made after the source was ticked. **Never:** walk-ins, company and group bookings, guests who arrive the same day, bookings with a payment (also one still waiting for verification), bookings with less than half an hour left, and bookings that already had a request, even one a person withdrew.
- **Booking sites (Booking.com, Airbnb, Agoda, others)** stay off until the manager confirms having read that site's terms. This is recorded in the audit log. Some sites forbid asking their guests for a payment directly (founder decision N-14).
- **How the guest hears of it:** by email, if the booking has an address, the system can send email and the branch wants it. Otherwise the message waits in the inbox (*Send … the link to pay the deposit*) until someone sends it on WhatsApp: the server cannot send WhatsApp messages by itself. An email that fails or bounces also goes to the inbox and is not tried again.
- **The reminder:** once, so many hours before the deadline (6 to begin with), the same way as the request. Not to a guest who was never told, has just opened the payment page, or has paid in another way.
- **The request follows the booking.** Deposit taken at the desk, guest arrived: it is closed. Another amount needed: it is replaced by one with the same deadline, and the guest is told again. A guest who is on the payment page is left alone for an hour. What a person asked for is never changed. A cancelled booking closes every open request.

## Rules that always hold

- **A returning browser proves nothing.** Only PayFast's signed message counts, or asking PayFast ourselves.
- **Lost messages:** every five minutes the server looks for payments that were begun and not heard of, and asks PayFast about them, for up to three days (`ONLINE_PAYMENT_SCHEDULER=0` switches this off). Staff can also ask at once.
- **Money that does not fit** (wrong amount or currency, paid twice, booking cancelled, bill closed) is never dropped and never put on the bill by itself. It waits on the booking's Bill tab, the Cashier screen and the inbox until someone who verifies payments says what was done. The guest is told that money has arrived and not to pay again.
- **A deposit paid online can be refunded, never cancelled.** "Cancel entry" is for payments typed by mistake. Here the guest's money is with PayFast, and cancelling would only take it off the bill.
- **Test and live keys cannot be mixed up.** A real business accepts only live keys. A test copy (`HOS_TEST_COPY=1`), a developer's machine, or a staging server with `ONLINE_PAYMENT_SANDBOX=1` accepts only sandbox keys. Never set `ONLINE_PAYMENT_SANDBOX` on the real system: test cards would then guarantee real bookings.

## What people see

- **Nothing, until it works.** With no gateway account, or while the PayFast part is a stub, neither staff nor guests see any sign of online payment. Only the keys form is there.
- **The guest's page** says only what our own records say: pay; *Have you paid?* while we wait for PayFast; that the last try did not go through; thank you, once the money is on the bill. It looks for the answer every ten seconds while waiting.
- **Time limits** are on the hotel's clock everywhere, and the guest is told so.
- **A mistake a manager can fix** (keys of the wrong kind, two gateway accounts for one branch, no public address) is shown to managers on the Bill tab, not to the desk.

To see the screens before PayFast is connected, run the API with the stand-in gateway the tests use (`apps/api/test/serve-fake-gateway.ts` says how). `apps/staff-web/e2e/onlinedeposit.mjs` goes through all of it in a browser, and `depositrule.mjs` through the automatic requests.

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
6. Add a topic to the staff help guide (`apps/staff-web/src/lib/help-content.ts`). There is none yet, because it would describe buttons nobody can see.

Third-party code for PayFast Pakistan mentions a token call at `/Ecommerce/api/Transaction/GetAccessToken` and a sandbox at `ipguat.apps.net.pk`. **Neither is confirmed.** That is why they are here and not in the code.

## Setting it up for a hotel

1. Administration → Accounts: add an account of kind **Gateway**. One added on that screen serves every branch; one branch's own account is made with `propertyId` through `POST /v1/payment-accounts`.
2. Open it again and fill in **PayFast keys** (needs the right to manage payment accounts, and the second factor). The form says whether this system takes test or live keys, and shows the address to give PayFast for its messages. The secured key is stored encrypted and is never shown again.
3. `PUBLIC_BASE_URL` must be the public https address of the system.

## Calls

| | |
|---|---|
| `GET` / `PUT /v1/payment-accounts/:id/gateway` | The merchant keys (the secured key is never returned), which kind this system takes, and the address for PayFast's messages |
| `GET` / `POST /v1/properties/:p/reservations/:r/online-payments` | Whether it is available (and why not), the requests so far; ask for a deposit (`amount`, `expiresInHours`, both optional) |
| `POST /v1/properties/:p/online-payments/:id/cancel`, `.../check` | Withdraw a request; ask PayFast now |
| `POST /v1/properties/:p/online-payments/:id/told` | The guest was sent the message, or the reminder: how (`EMAIL`, `WHATSAPP`, `OTHER`) |
| `GET` / `PUT /v1/properties/:p/online-payments/rule` | The branch's rule for asking automatically |
| `GET /v1/properties/:p/online-payments/review`, `POST .../:id/reviewed` | Money waiting for a person; say what was done |
| `POST /v1/guest/booking/:token/online-payment` | The guest pays: where to send the browser. The booking page's own answer has `onlinePayment`: `DUE` with what to pay, `CHECKING` when money has arrived and is being looked at, or nothing |
| `POST /v1/properties/:p/messages/compose` with `DEPOSIT_REQUEST` or `DEPOSIT_REMINDER` | The message for the guest, while a request is open |

## Not built yet

- Refunds through PayFast, and matching its settlement report.
