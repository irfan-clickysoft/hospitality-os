# Online deposits through PayFast

PayFast **Pakistan** (gopayfast.com, run by APPS). Not PayFast South Africa: most SDKs and search results are about that one, and its signing rules are different.

**Where it stands:** the connection is written (`apps/api/src/online-payments/payfast.ts`) from PayFast's *Merchant Integration Guide*, *IPN Integration Guide v1.2*, *Status Check via Basket_ID 1.3* and its support's answers, and was tried in PayFast's sandbox on 24 and 25 December 2026 (see *What the sandbox showed*). PayFast's own message reached the staging server on 25 December 2026 and put the deposit on the bill. **Not tried yet:**

- A finished payment by bank account, wallet, Raast, QR code or 1-Click. The sandbox has test details for cards only (see *Ways to pay*).
- Asking PayFast about an order. PayFast has this for the live system only (see *The first live payment*). It can now be tried there, and no result is recorded here yet.

A branch sees nothing of this until its PayFast keys are entered. A live system takes no keys until whoever runs its server opens online payment (`ONLINE_PAYMENT_LIVE=1`). **The live system (Sunset BnB) has been open since 2 January 2027**: the owner had it opened, entered the live keys, and the first deposit paid there came onto the bill. Staging stays on PayFast's sandbox.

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
- **Lost messages:** PayFast sends a message up to ten times in ten minutes. For what is lost after that, the live system asks PayFast itself: every five minutes the server looks for payments that were begun and not heard of, for up to three days (`ONLINE_PAYMENT_SCHEDULER=0` switches this off), and staff can press **Ask PayFast now** on the Bill tab. On a test system, or when PayFast does not answer, the Bill tab shows the order number to look up in [PayFast's portal](https://partner-business.apps.net.pk/) instead.
- **Money that does not fit** (wrong amount or currency, paid twice, booking cancelled, bill closed) is never dropped and never put on the bill by itself. It waits on the booking's Bill tab, the Cashier screen and the inbox until someone who verifies payments says what was done. The guest is told that money has arrived and not to pay again.
- **PayFast's live system takes no payment without an email address and a mobile number.** Where the booking lacks one, the guest is asked for it before paying. It is passed to PayFast and not kept: anyone holding the link could have typed it, and the hotel would later write to it.
- **A deposit paid online can be refunded, never cancelled.** "Cancel entry" is for payments typed by mistake. Here the guest's money is with PayFast, and cancelling would only take it off the bill.
- **Test and live keys cannot be mixed up.** A real business accepts only live keys. A test copy (`HOS_TEST_COPY=1`), a developer's machine, or a staging server with `ONLINE_PAYMENT_SANDBOX=1` accepts only sandbox keys. Never set `ONLINE_PAYMENT_SANDBOX` on the real system: test cards would then guarantee real bookings.

- **A live system is locked until it is opened.** Without `ONLINE_PAYMENT_LIVE=1` on the server (nothing but `1` counts), it takes no PayFast keys, and keys that were saved before are not used: staff cannot ask, guests cannot pay, and nobody is asked automatically. A release alone never opens it. Locking again later is safe: a payment that is already under way is still recorded. Test systems have no such lock.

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
3. **Message (IPN).** PayFast posts a form to our address, which is sent with every payment as `CHECKOUT_URL` and needs no registration. Paid and refused payments are both announced. One guide says parameters in the address instead; those are read too, and checked in the same way.
   - 2xx and most 4xx answers mean *do not send again*; 5xx means *try again*. So whatever may be better in a minute is answered 503, and only a message we do not believe gets 403.
   - `err_code` `000` or `00` is paid. `002` and `801`, `803`, `804`, `805` are not final. Everything else is a failure.
   - The messages come from `119.160.105.10`, `119.160.105.101` and `119.160.124.14`. Our server is open to everyone and trusts only the signature, so nothing has to be set. If a firewall is ever put in front of it, let these three through.
4. **The signature** (`validation_hash`) is SHA-256 of `order number|secured key|merchant ID|err_code`. Payments by a fixed Raast QR code also carry `validation_data`, which covers PayFast's number and the amount.
5. **Asking about an order** (live only): `GET https://partner-api.apps.net.pk:8445/api/transaction/view/basket/id/?basket_id=…`. The server must be able to reach port **8445**. PayFast's guide does not say how to sign in. We use the merchant ID and the secured key, because the example PayFast sent has a merchant ID and a password of the same form. A payment that PayFast says was refunded never goes on the bill: a person looks at it.

**What the signature leaves out.** `validation_hash` does not cover the amount or PayFast's transaction number, and the guest's own browser sees it on the way back. Three things make up for that:

- The token is given for one order and one amount. PayFast refuses a form in which either was changed. We saw this in the sandbox, and PayFast confirms it for the live system.
- A message whose amount or currency differs from what was asked goes to a person, not on the bill.
- A second message about the same order with another number or amount also goes to a person, who must find the payment on PayFast's website first.
- Once an order has waited for a person, it never goes on the bill by itself again, also after the person has said what they did. Saying it closes the request if it was still open; if the guest still owes money, they are asked again with a new request.

## What the sandbox showed

Tried on 24 December 2026 with PayFast's test merchant and test card, through the real adapter and in a real browser.

| Tried | Result |
|---|---|
| Token with the right key; a wrong key; an unknown merchant | Given; refused (`003`); refused (`004`) |
| Amount or order number changed in the browser after the token was given | Refused: *Token could not be verified* |
| No email, no phone, neither, a foreign phone, an amount with paisa | The payment page opens. The live system needs both email and phone |
| A card payment, from the guest's booking page and back | Paid. The answer in the return address has a genuine `validation_hash`, the amount (`transaction_amount`) and the currency |
| That same answer handed to our `/v1/hooks/payfast` | The deposit went on the bill with a receipt, and the guest's page said so |
| A payment the bank refused | The browser comes back **without any parameters**. Our return address does not need them |
| The same order number again after a refusal | Works |
| The same order number again after it was **paid** | PayFast takes the money a second time. Our page no longer offers payment then, and a second payment waits for a person. PayFast says the live system accepts only one successful payment for an order |

On 25 December 2026 a guest's booking page was taken through PayFast's sandbox again, in 27 cases (33 payments opened). PayFast's server cannot reach a developer's computer, so its signed answer from the return address was handed to `/v1/hooks/payfast` in place of its message; failure messages were signed the same way by the test.

| Tried | Result |
|---|---|
| Paid by card: on a computer, on a phone with the page in Urdu, PKR 1, an amount with paisa, the usual deposit, the whole bill, a guest without an email address, a guest with a foreign phone | On the bill once, with the right amount and a receipt, and never before PayFast's message. The guest is thanked |
| Refused: each of the six other answers of the bank's test page; a declined card, an expired card, a bank that times out | Nothing on the bill. The guest is told and can try again |
| Refused once or twice, then paid | Paid with the same order number. A failure message that comes late changes nothing |
| The guest leaves PayFast's page, comes back and pays | Asked whether they paid; then paid once |
| Staff withdraw the request while the guest is paying | PayFast still takes the money. It goes on the bill |
| The booking is cancelled while the guest is paying | PayFast still takes the money. It waits for a person (`BOOKING_CLOSED`) |
| The same deposit paid in two tabs | One is on the bill, the other waits for a person (`PAID_TWICE`) |
| Forged messages; the same message ten times at once; a changed amount afterwards | Turned away (403); one payment; nothing changes |
| JazzCash, a bank account or the QR code first, then a card | See *Ways to pay*. The card payment works afterwards |

Twice, PayFast's page said *Payment Successful* and then did not send the browser back within 90 seconds. It did not happen again in 18 more payments, and the reason is not known. The deposit does not depend on the browser: PayFast's message brings it. A guest who opens their booking again is asked whether they paid until then.

### Ways to pay

The guest chooses on PayFast's page. We add nothing for each way: our code sends one order and gets one message back, whichever is used. Which ones a hotel's guests see depends on what PayFast has switched on for its merchant account.

| On PayFast's page | In the sandbox |
|---|---|
| Credit and debit card | Works with PayFast's test card |
| Mobile wallet (JazzCash, EasyPaisa, UPaisa, Zindigi and others) | JazzCash asks the guest to approve on their phone, which needs a real or test wallet. Cancelling there brings the guest back to their booking, with nothing on the bill |
| Bank account (Demo Bank, HBL, Habib Metro, Bank Al Habib, JS Bank and others) | *Connectivity failed* with made-up account details, on PayFast's page |
| Raast (Raast ID, bank or wallet, IBAN) and 1-Click Checkout | Not tried: they need an account that is registered |
| QR code | *QR Code Generation Failed* |

There is no way to pay called *PayFast balance*. The nearest is 1-Click Checkout, for guests who are registered with PayFast.

## Still to ask PayFast

| Question | Why it matters here |
|---|---|
| Is the login for the status check the merchant ID with the secured key, or something else? | We assume so. If not, *Ask PayFast now* says that PayFast did not answer, and the server's log says *no status (HTTP 401)* |
| Which `status_code` and `response_code` does it give for a refused, unfinished and unknown order? With several tries for one order, which one does it show? | The guide shows only a success. We call a payment paid only when both say so |
| Test details for a bank account (account number, CNIC, code), a wallet and Raast. Why does the QR code fail for the test merchant? | These ways to pay have not been finished once. The message for them should differ only in `PaymentName` |
| Which ways to pay are switched on for the live account? | The guest sees only those |
| Fees and payout days | For reconciling the gateway account. The settlement report itself is in the portal |

Settled: discounts exist only for merchants who switch them on. Refunds, voids and chargebacks are made in PayFast's portal; there is no API for them. A refund made there is recorded here like any wallet or card refund.

One merchant account for all branches or one each: either works. A gateway account can belong to one branch or serve several.

## Trying it

1. Use a public test copy (`HOS_TEST_COPY=1`, or a staging server with `ONLINE_PAYMENT_SANDBOX=1`) with `PUBLIC_BASE_URL` set to its https address.
2. Enter PayFast's sandbox merchant ID and secured key in the form described below. The keys and the test card are in PayFast's email. **Never put them in this repository.**
3. Ask for a deposit on a test booking, open the guest's link and pay. The deposit should be on the bill within a minute.
4. Then try a refused payment (choose *Not Authenticated* on the bank's test page), a second try after it, and a payment while the test copy is stopped for two minutes (PayFast should send the message again).
5. Look at the saved messages (`online_payment_event.payload`) and compare them with the tests in `apps/api/test/payfast.test.ts`.

The contract every gateway follows is in `provider.ts`, beside the adapter.

## The first live payment

For Sunset BnB, steps 1 to 3 were done on 2 January 2027. Steps 4 and 5 are not recorded as done yet. The steps are the same for any other live system.

1. Open online payment on the live server: set `ONLINE_PAYMENT_LIVE=1` for the API and its worker, and start both again. On AWS it goes into the production settings of the `clickysoft-platform` repository, and takes effect with the next live release.
2. Enter the live merchant ID and secured key, and ask for a small deposit on a booking of your own.
3. Pay it. It should be on the bill within a minute.
4. Ask for another, open the payment page but do not pay, and press **Ask PayFast now**. *PayFast has no payment for this request* means that asking works. *The payment company did not answer* means that it does not: look for `no status` in the server's log.
5. Refund the payment in PayFast's portal, and record the refund here.
6. Make one small payment with each other way to pay that the live page shows, before guests are told about it.

**To stop online payment:** open the gateway account, untick *Guests can pay online into this account* and save. New payments stop at once, and one already under way is still recorded. To close the whole system instead, take `ONLINE_PAYMENT_LIVE` out of the production settings; that takes effect with the next live release.

## Setting it up for a hotel

1. Administration → Accounts: add an account of kind **Gateway**. One added on that screen serves every branch; one branch's own account is made with `propertyId` through `POST /v1/payment-accounts`.
2. Open it again and fill in **PayFast keys** (needs the right to manage payment accounts, and the second factor). The form says whether this system takes test or live keys, and shows the address to give PayFast for its messages. The secured key is stored encrypted and is never shown again.
3. `PUBLIC_BASE_URL` must be the public https address of the system, and a live system needs `ONLINE_PAYMENT_LIVE=1`. While it is locked, the form says so and takes nothing.

## Calls

| | |
|---|---|
| `GET` / `PUT /v1/payment-accounts/:id/gateway` | The merchant keys (the secured key is never returned), which kind this system takes, whether it is still `locked` (409 `NOT_OPEN_YET` on saving), and the address for PayFast's messages |
| `GET` / `POST /v1/properties/:p/reservations/:r/online-payments` | Whether it is available (and why not), whether the gateway can be asked from this system (`canCheck`), the requests so far; ask for a deposit (`amount`, `expiresInHours`, both optional) |
| `POST /v1/properties/:p/online-payments/:id/cancel`, `.../check` | Withdraw a request; ask the gateway now (409 `CANNOT_ASK` on a test system) |
| `POST /v1/properties/:p/online-payments/:id/told` | The guest was sent the message, or the reminder: how (`EMAIL`, `WHATSAPP`, `OTHER`) |
| `GET` / `PUT /v1/properties/:p/online-payments/rule` | The branch's rule for asking automatically |
| `GET /v1/properties/:p/online-payments/review`, `POST .../:id/reviewed` | Money waiting for a person; say what was done |
| `POST` / `GET /v1/hooks/payfast` | PayFast's messages. Public; nothing is believed unless the signature holds |
| `POST /v1/guest/booking/:token/online-payment` | The guest pays: where to send the browser. Takes `email` and `phone` where the booking has none (422 `CONTACT_NEEDED` without them). The booking page's own answer has `onlinePayment`: `DUE` with what to pay and what is `missing`, `CHECKING` when money has arrived and is being looked at, or nothing |
| `POST /v1/properties/:p/messages/compose` with `DEPOSIT_REQUEST` or `DEPOSIT_REMINDER` | The message for the guest, while a request is open |

## When PayFast pays out

PayFast pays what guests paid online into the hotel's bank account a few days later, as one sum less its fee. Finance records each payout under **Finance → Card settlements**: choose the PayFast account, tick the payments the payout covers (its settlement report lists them), choose the bank account and enter what arrived. The rest is the fee.

- PayFast's agreed fees are set on the PayFast account (Administration → Accounts, or "Fees the bank keeps" on the settlements screen): a percentage for cards and one for wallets, bank accounts and Raast (the online payments recorded as wallet payments), each with an amount per payment if PayFast charges one. Each payout is checked against them, and a payout short by a rupee or more is shown.
- In the ledger (once posting is on) the payout is one voucher: the bank receives what arrived, the fee goes to Bank & Payment Gateway Charges (5130, changeable under Finance → PMS posting as "Fees the bank or gateway keeps"), and the gateway's payments waiting for the bank are cleared, branch by branch. A payout covering several branches is one line per branch, and bank reconciliation matches the one statement line to all of them.
- A payment that is in a payout cannot be cancelled at the desk: it is refunded instead. A wrong payout is undone with a reason (after unmatching it from the bank statement), and its payments wait to be settled again.
- Card machines and wallet accounts are settled the same way.

| Call | What it does |
|---|---|
| `GET /v1/card-settlements` | Each card, gateway and wallet account: what is waiting for the bank and since when, its fees, the bank accounts money can arrive in |
| `GET /v1/card-settlements/open?accountId=` | The account's payments not paid out yet, each with the fee its rates give |
| `POST /v1/card-settlements` | A payout arrived: `accountId`, `bankAccountId`, `date`, `received`, `lines` (`source`, `id`), `reference`, `note` |
| `POST /v1/card-settlements/:id/undo` | Undo with a `reason` |
| `GET /v1/card-settlements/history`, `GET /v1/card-settlements/:id` | Payouts recorded, and one with its branches and payments |
| `GET` / `PUT /v1/card-settlements/fees/:accountId` | The agreed fees: `card` and `wallet`, each `{ pct, fixed }` or null (setting them needs finance setup) |

## Not built yet

- Reading PayFast's settlement report automatically: the payments a payout covers are ticked by hand. Refunds cannot be built: PayFast has no API for them.
