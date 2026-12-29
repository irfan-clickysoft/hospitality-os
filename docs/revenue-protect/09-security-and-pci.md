# 09 · Security, card data and threat model

**No PCI DSS certification or compliance is claimed** for Stay360 or for any hotel using it. Which PCI DSS self-assessment applies, and whether it is met, is for the hotel's acquiring bank and, where required, a Qualified Security Assessor to decide, on evidence. This page describes how the design keeps card data out of Stay360, and what is still open.

## 1. Card data

| Data | Where it goes | In Stay360? |
|---|---|---|
| Card number, expiry, security code | Typed by the guest on PayFast's hosted page | **Never.** No table has a column for it; no API takes it |
| 3-D Secure, OTP, issuer authentication | Between the guest, PayFast and the issuer | **Never.** Stay360 cannot see it or skip it |
| Payment result | PayFast's signed notification: order number, amount, currency, PayFast's transaction number, status | Yes, saved word for word (`online_payment_event`) |
| OTA virtual card | Charged at the hotel's card terminal, by the hotel's own process | **Never** |
| Typed by staff by mistake | Notes, evidence, references | **Refused.** Every Revenue Protect write is checked: digits that start as a card network's numbers do, at a length that network issues (Visa 16 or 19, Mastercard 16, American Express 15, the others such as UnionPay, Discover, JCB, Diners, Maestro, Mir, Troy and PayPak 14 to 19), and pass the Luhn check, written together or in printed card groups (with spaces, dashes, dots, slashes or line breaks between them, Urdu digits included), are refused with 422 `CARD_NUMBER_IN_TEXT` and nothing is saved. Each run of groups is tried on its own, so an expiry date, a security code or a short number written next to the card does not hide it; numbers and keys are checked as well as text. Not caught: other groupings (8-8, 6-10), 13-digit cards (left out so CNICs are not refused), and a grouped card written straight after another four-digit number. Lists read as lists: three or more four-digit numbers on one floor (the same first two digits) or all round (ending in 00) are never taken for a card, and neither are years (a printed card has that shape about once in a million). Four unrelated four-digit numbers in a row, such as rooms on different floors, are still refused about 1 time in 20; commas between them avoid it, and the message says so (`holdsCardNumber`, `apps/api/src/revenue-protect/revenue-protect.controller.ts`). The invalid-card form says not to type it |

What the hosted checkout gives: the card is entered on PayFast's domain, and Stay360's pages only send the browser there with a token for one order and one amount. This is the design that usually allows the smallest self-assessment. **The acquirer must confirm which one applies.**

Not covered by the guard: free text in other parts of Stay360 (guest notes, messages, the inbox). See [18](18-limitations-and-dependencies.md) L-12.

## 2. Merchant credentials

- Stored per gateway account, encrypted with the installation's key (`APP_ENCRYPTION_KEY`), and decrypted only while a request to the gateway is made. The secured key is never returned by the API.
- A gateway account belongs to one business, and to one branch or several. Row-level security keeps businesses apart.
- Entering keys needs the right to manage payment accounts and a fresh second factor.
- A live business takes live keys only; test copies take sandbox keys only.
- Keys are never in the repository, in logs or in tests. Sandbox keys come from PayFast's email to the account holder.

## 3. Who may do what

| Right | Role templates that hold it | Second factor |
|---|---|---|
| `revenue_protect.view` | Most roles, including front desk, cashier, night auditor, accountant, read-only | — |
| `revenue_protect.follow_up` | Front desk, night auditor, managers | — |
| `revenue_protect.ota_case` | Front desk, managers | — (recording an OTA no-show also needs `reservation.cancel`, as marking any no-show does) |
| `revenue_protect.report` | Accountants, managers, owners, read-only | — |
| `revenue_protect.manage` | Branch admin, general manager, group owner | — |
| `revenue_protect.policy_publish` | Same | **Yes** |
| `revenue_protect.exception` | Same | **Yes** |
| `revenue_protect.ota_approve` | Same | **Yes** |

Separation of duties: a policy is published by somebody other than its author (enforced by the database), and an OTA cancellation needs a manager besides the staff member who records it.

## 4. Threat model

| # | Threat | Control | Tested |
|---|---|---|---|
| T1 | One business reads or changes another's data | Forced row-level security on every table; every foreign key includes `tenant_id`; every call scoped to a branch the caller has rights at | db and api tests |
| T2 | A forged or replayed payment notification | Only PayFast's signature counts; order number, amount and currency must match; a repeated or different message goes to a person | existing `payfast.test.ts` |
| T3 | The guest changes the amount in the browser | PayFast's token is for one order and one amount (seen in the sandbox) | sandbox trial, 24 Dec 2026 |
| T4 | A returning browser claims payment | It proves nothing; only the signed notification posts money | existing tests |
| T5 | Staff mark a card invalid to get rid of a booking | A real failure, how it was found and what was seen are required (database check); every step is audited under the person's name; the manager approves; the OTA's own reference is needed | api, db |
| T6 | Staff waive advances for friends | Exception right is sensitive (second factor), needs a reason code and a note, is append-only and on the dashboard | api |
| T7 | Someone publishes a lax policy alone | Author cannot publish (database trigger); publishing needs a second factor; versions are never changed | db, api |
| T8 | Old bookings changed by a new policy | Each booking keeps its terms and policy version; changes re-apply the same version | api |
| T9 | Records rewritten after the fact | Terms, calls, exceptions and case steps are append-only (triggers, also against truncate) | db, api |
| T10 | Card data typed into a note | Refused (see § 1) | engine, api |
| T11 | Asking an OTA guest to pay against the contract | Blocked unless the branch has saved the OTA's profile and a manager entered that the contract allows it and where it says so; with no profile saved, blocked too (decision D-1). Applies to staff, the automatic rule and follow-up | api |
| T12 | Charging what the OTA collected | No advance and no request where the profile says the OTA collects; no invalid-card case there. With no profile saved, no request either (D-1); the advance shown still follows the rate plan until the profile says the OTA collects | api |
| T13 | Cross-site request forgery | The existing CSRF token on every write | existing |
| T14 | Guest page link guessed | Existing private random token per booking | existing |
| T15 | Background job overload or loop | One job every 5 minutes; per business in turn; unique steps; can be switched off (`REVENUE_PROTECT_SCHEDULER=0`) | api |
| T16 | Discrimination in risk | Inputs are only booking and payment facts and this guest's history at the branch; no protected characteristic exists as an input | engine (inputs are typed) |
| T17 | Plan bypassed | Parts outside the plan refused by the API (`NOT_IN_PLAN`); the business cannot write its own plan row | api, db |

## 5. Logs and messages

- The audit log records actions with before and after values. No card data can be in them (see § 1).
- Payment notifications are saved word for word. PayFast's notification carries no card number.
- Emails to guests carry the link to their own booking page, never card data.

## 6. Still open

| Item | Owner |
|---|---|
| The acquirer's confirmation of the PCI DSS self-assessment for hosted checkout | Hotel, with PayFast and the bank |
| A security review or penetration test of the deployed system | Stay360, before wider sale |
| A card-number guard for the rest of Stay360's free text | Stay360 engineering |
| Data protection: where guest data is stored (founder decision N-15 in the channel-manager decisions) | Founder |
