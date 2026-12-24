# Online deposits through PayFast

PayFast **Pakistan** (gopayfast.com, run by APPS). Not PayFast South Africa: most SDKs and search results are about that one, and its signing rules are different.

**Where it stands:** the connection is written (`apps/api/src/online-payments/payfast.ts`) from PayFast's *Merchant Integration Guide* and *IPN Integration Guide v1.2*, and was tried in PayFast's sandbox on 24 December 2026 (see *What the sandbox showed*). **Not tried yet:** a message PayFast itself sends to our server. That needs a public test copy with the sandbox keys (see *Trying it*). Do that before entering live keys.

A branch sees nothing of this until its PayFast keys are entered.

## How it works

1. Staff press **Ask to pay online** on a booking (beside *Not guaranteed yet*, or on its Bill tab). The amount is what the booking still needs, and the time limit is the booking's own deposit deadline; both can be changed. The message with the guest's link is then ready to send by WhatsApp or email. Its wording is the hotel's to change, like the other messages.
2. The guest opens their private booking page and pays. Our server opens the payment at PayFast and the guest's browser goes there.
3. PayFast tells our server the result (`/v1/hooks/payfast`). The message is saved word for word, then its signature, order number, amount and currency are checked.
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

- **A returning browser proves nothing.** Only PayFast's signed message to our server counts.
- **Lost messages:** PayFast sends a message up to ten times in ten minutes. After that it is lost: neither guide has a way to ask PayFast what became of an order. So if a guest says they have paid and nothing shows after ten minutes, staff look the order number up on PayFast's website. The Bill tab says so and shows the number. (A gateway that can be asked is asked by itself every five minutes, and staff get a button. All of that is built and tested, and starts working for PayFast once `fetchStatus` is written in the adapter.)
- **Money that does not fit** (wrong amount or currency, paid twice, booking cancelled, bill closed) is never dropped and never put on the bill by itself. It waits on the booking's Bill tab, the Cashier screen and the inbox until someone who verifies payments says what was done. The guest is told that money has arrived and not to pay again.
- **A deposit paid online can be refunded, never cancelled.** "Cancel entry" is for payments typed by mistake. Here the guest's money is with PayFast, and cancelling would only take it off the bill.
- **Test and live keys cannot be mixed up.** A real business accepts only live keys. A test copy (`HOS_TEST_COPY=1`), a developer's machine, or a staging server with `ONLINE_PAYMENT_SANDBOX=1` accepts only sandbox keys. Never set `ONLINE_PAYMENT_SANDBOX` on the real system: test cards would then guarantee real bookings.

## What people see

- **Nothing, until it works.** With no gateway account, neither staff nor guests see any sign of online payment. Only the keys form is there.
- **The guest's page** says only what our own records say: pay; *Have you paid?* while we wait for PayFast; that the last try did not go through; thank you, once the money is on the bill. It looks for the answer every ten seconds while waiting.
- **Time limits** are on the hotel's clock everywhere, and the guest is told so.
- **A mistake a manager can fix** (keys of the wrong kind, two gateway accounts for one branch, no public address) is shown to managers on the Bill tab, not to the desk.

To see the screens without PayFast, run the API with the stand-in gateway the tests use (`apps/api/test/serve-fake-gateway.ts` says how). `apps/staff-web/e2e/onlinedeposit.mjs` goes through all of it in a browser, and `depositrule.mjs` through the automatic requests.

## How PayFast works

| | Sandbox | Live |
|---|---|---|
| Address | `https://ipguat.apps.net.pk` | `https://ipg1.apps.net.pk` |

1. **Token.** Our server posts the merchant ID, secured key, order number, amount and currency to `/Ecommerce/api/Transaction/GetAccessToken`. A refusal also comes as HTTP 200, with an `errorCode` and no token.
2. **Payment page.** The guest's browser posts a form with that token to `/Ecommerce/api/Transaction/PostTransaction`, and PayFast sends it on to its other addresses under `apps.net.pk`. Browsers allow this only because `form-action` in `deploy/Caddyfile` names `https://*.apps.net.pk`. A test copy on another web server needs the same rule.
3. **Message (IPN).** PayFast calls our address, which is sent with every payment as `CHECKOUT_URL`. One guide says a posted form, the other and PayFast's support say parameters in the address. Both are read, and checked in the same way.
   - 2xx and most 4xx answers mean *do not send again*; 5xx means *try again*. So whatever may be better in a minute is answered 503, and only a message we do not believe gets 403.
   - `err_code` `000` or `00` is paid. `002` and `801`, `803`, `804`, `805` are not final. Everything else is a failure.
4. **The signature** (`validation_hash`) is SHA-256 of `order number|secured key|merchant ID|err_code`. Payments by a fixed Raast QR code also carry `validation_data`, which covers PayFast's number and the amount.

**What the signature leaves out.** `validation_hash` does not cover the amount or PayFast's transaction number, and the guest's own browser sees it on the way back. Three things make up for that:

- The token is given for one order and one amount. PayFast refuses a form in which either was changed.
- A message whose amount or currency differs from what was asked goes to a person, not on the bill.
- A second message about the same order with another number or amount also goes to a person, who must find the payment on PayFast's website first.

## What the sandbox showed

Tried on 24 December 2026 with PayFast's test merchant and test card, through the real adapter and in a real browser.

| Tried | Result |
|---|---|
| Token with the right key; a wrong key; an unknown merchant | Given; refused (`003`); refused (`004`) |
| Amount or order number changed in the browser after the token was given | Refused: *Token could not be verified* |
| No email, no phone, neither, a foreign phone, an amount with paisa | The payment page opens |
| A card payment, from the guest's booking page and back | Paid. The answer in the return address has a genuine `validation_hash`, the amount (`transaction_amount`) and the currency |
| That same answer handed to our `/v1/hooks/payfast` | The deposit went on the bill with a receipt, and the guest's page said so |
| A payment the bank refused | The browser comes back **without any parameters**. Our return address does not need them |
| The same order number again after a refusal | Works |
| The same order number again after it was **paid** | PayFast takes the money a second time. Our page no longer offers payment then, and a second payment waits for a person |

**Not tried:** a message sent by PayFast's own server, whether a refused payment is announced at all, Raast, wallets and bank accounts.

## Still to ask PayFast

| Question | Why it matters here |
|---|---|
| Is there a call to ask for the status of an order by our own order number? | The most important one. Without it a message lost for ten minutes has to be looked up by hand |
| Is the message a posted form or parameters in the address? Is a refused payment announced too? | We read both forms. An unannounced refusal leaves the guest's page at *Have you paid?*, from where they can pay again |
| Can an order number be closed once it is paid? | PayFast took a second payment for the same one |
| Which addresses do the messages come from? | For an allow-list, on top of the signature |
| Is the email or phone ever required on the live system? What is `discounted_amount`, and who bears the discount? | The guide calls email and phone mandatory, but the sandbox takes them empty. A discount counts as less money received, so it goes to a person |
| Can refunds and voids be made by API? | Today a refund is made in PayFast's portal and recorded here like any wallet or card refund |
| Settlement report, fees, payout days | For reconciling the gateway account |

One merchant account for all branches or one each: either works. A gateway account can belong to one branch or serve several.

## Trying it

1. Use a public test copy (`HOS_TEST_COPY=1`, or a staging server with `ONLINE_PAYMENT_SANDBOX=1`) with `PUBLIC_BASE_URL` set to its https address.
2. Enter PayFast's sandbox merchant ID and secured key in the form described below. The keys and the test card are in PayFast's email. **Never put them in this repository.**
3. Ask for a deposit on a test booking, open the guest's link and pay. The deposit should be on the bill within a minute.
4. Then try a refused payment (choose *Not Authenticated* on the bank's test page), a second try after it, and a payment while the test copy is stopped for two minutes (PayFast should send the message again).
5. Look at the saved messages (`online_payment_event.payload`) and compare them with the tests in `apps/api/test/payfast.test.ts`.

The contract every gateway follows is in `provider.ts`, beside the adapter.

## Setting it up for a hotel

1. Administration → Accounts: add an account of kind **Gateway**. One added on that screen serves every branch; one branch's own account is made with `propertyId` through `POST /v1/payment-accounts`.
2. Open it again and fill in **PayFast keys** (needs the right to manage payment accounts, and the second factor). The form says whether this system takes test or live keys, and shows the address to give PayFast for its messages. The secured key is stored encrypted and is never shown again.
3. `PUBLIC_BASE_URL` must be the public https address of the system.

## Calls

| | |
|---|---|
| `GET` / `PUT /v1/payment-accounts/:id/gateway` | The merchant keys (the secured key is never returned), which kind this system takes, and the address for PayFast's messages |
| `GET` / `POST /v1/properties/:p/reservations/:r/online-payments` | Whether it is available (and why not), whether the gateway can be asked (`canCheck`), the requests so far; ask for a deposit (`amount`, `expiresInHours`, both optional) |
| `POST /v1/properties/:p/online-payments/:id/cancel`, `.../check` | Withdraw a request; ask the gateway now (409 `CANNOT_ASK` for PayFast) |
| `POST /v1/properties/:p/online-payments/:id/told` | The guest was sent the message, or the reminder: how (`EMAIL`, `WHATSAPP`, `OTHER`) |
| `GET` / `PUT /v1/properties/:p/online-payments/rule` | The branch's rule for asking automatically |
| `GET /v1/properties/:p/online-payments/review`, `POST .../:id/reviewed` | Money waiting for a person; say what was done |
| `POST` / `GET /v1/hooks/payfast` | PayFast's messages. Public; nothing is believed unless the signature holds |
| `POST /v1/guest/booking/:token/online-payment` | The guest pays: where to send the browser. The booking page's own answer has `onlinePayment`: `DUE` with what to pay, `CHECKING` when money has arrived and is being looked at, or nothing |
| `POST /v1/properties/:p/messages/compose` with `DEPOSIT_REQUEST` or `DEPOSIT_REMINDER` | The message for the guest, while a request is open |

## Not built yet

- Refunds through PayFast, and matching its settlement report.
