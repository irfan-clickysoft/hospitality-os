# 08 · API

All calls are under `/v1/properties/:propertyId/revenue-protect`, use the staff session (cookie, with the CSRF header for writes), and are checked against the caller's rights **at that branch**. Inputs are checked with zod; a bad input gets 400 `VALIDATION_FAILED` with the reason in `detail`. Money is a decimal string in the branch's currency. Times are ISO 8601.

## Calls

| Method and path | Right | Does |
|---|---|---|
| `GET attention` | view | The queue: bookings with an advance outstanding, follow-up due or an OTA case open. Each with its payment status, risk (null without the risk part), amounts, deadline, last contact. Plus counts |
| `GET bookings/:reservationId` | view | One booking in full: status and reasons, risk and factors, every version of its terms, follow-up tasks, calls, exceptions, cases, no-show review |
| `POST bookings/:reservationId/contacts` | follow_up | Log a call or message: `how`, `outcome`, `promisedAt` (with `PAYMENT_PROMISED`), `arrivalAt` (with `LATE_ARRIVAL`), `note` |
| `POST tasks/:taskId/done` | follow_up | Mark a follow-up task done: `how` (or `NOT_NEEDED`), `note` |
| `POST bookings/:reservationId/exceptions` | exception, **second factor** | `kind` WAIVE / EXTEND (with `untilAt`) / REVOKE, `reasonCode`, `note` |
| `GET no-shows` | view, plan part *no-show* | Bookings due to arrive that have not, with the review for each |
| `GET cases` | view | Open and recent OTA cases |
| `POST bookings/:reservationId/cases` | ota_case | Open a case: `kind`; for an invalid card also `cardFailure`, `validatedVia`, `evidence` |
| `POST cases/:caseId/steps` | ota_case (manager steps: ota_approve, **second factor**) | Record the next step: `step`, `outcome`, `reference`, `note` |
| `GET dashboard?from&to` | report | Results for arrivals in the period |
| `GET capabilities` | view | The provider matrix, the branch's gateways, the plan |
| `GET settings` | view | Follow-up, risk and no-show settings, the OTA profiles, and the defaults |
| `PUT settings` | manage | Change any of `followUp`, `risk`, `noShow` |
| `PUT channels/:source` | manage | One OTA's profile at this branch |
| `GET policies` | view | Policies of the branch and of all branches, every version |
| `POST policies` | manage | Draft a policy (or a new version of a key) |
| `PUT policies/:id` | manage | Change a draft |
| `DELETE policies/:id` | manage | Delete a draft |
| `POST policies/:id/publish` | policy_publish, **second factor** | Publish a draft written by somebody else. Retires the previous version |
| `POST policies/:id/retire` | policy_publish, **second factor** | Retire a published policy |
| `POST policies/simulate` | view | What a booking would get, and why. Saves nothing |

The existing online-payment calls ([docs/payfast.md § Calls](../payfast.md#calls)) now also refuse a request with 409 `OTA_COLLECTS`, `OTA_FORBIDS_REQUESTS`, `OTA_TERMS_UNCONFIRMED` (nobody has checked the contract, or the branch has not saved that OTA's terms at all) or `NOT_BEFORE_FREE_CANCEL_END` (with `from`, worked out from the booking as it is now). Bookings take `confirmOnPayment: true` on a hold.

## Errors

| Code | HTTP | Means |
|---|---|---|
| `NOT_IN_PLAN` | 403 | The business's plan does not include this part |
| `MFA_REQUIRED` | 403 | Confirm the second factor again |
| `POLICY_INVALID` | 422 | The policy contradicts itself, changes nothing or uses a card method no provider supports |
| `KEY_TAKEN`, `DRAFT_EXISTS` | 409 | The short name is used by another policy; a draft for this key already exists |
| `NOT_A_DRAFT`, `NOT_PUBLISHED` | 409 | Only drafts can be changed, deleted or published; only published policies retired |
| `SAME_PERSON` | 403 | The author cannot publish their own draft |
| `PROMISE_IN_PAST`, `UNTIL_IN_PAST`, `UNTIL_AFTER_ARRIVAL` | 422 | A time that has passed, or more time beyond the arrival |
| `NOTHING_TO_REVOKE` | 409 | No exception stands |
| `INVALID_STEPS` | 422 | A follow-up step list that cannot work (duplicate keys, a step with no time) |
| `CASE_ALREADY_OPEN`, `CASE_CLOSED` | 409 | |
| `NOT_NEXT`, `WAIT_NOT_OVER`, `REFERENCE_NEEDED`, `OUTCOME_NEEDED`, `MANAGER_ONLY` | 409 / 422 / 403 | A case step out of order, too early, without the OTA's reference or outcome, or done by the wrong person |
| `OTA_REFERENCE_MISSING`, `NOT_AN_OTA_BOOKING` | 422 | The booking has no OTA reference, or is not from an OTA |
| `AMOUNT_NOT_PAID` | 422 | A chargeback case for more than was paid |
| `NOT_YET_A_NO_SHOW` | 409 | The checks for a no-show do not hold yet, or the OTA has not been told |
| `CONFIRM_ON_PAYMENT_NEEDS_HOLD`, `NO_ADVANCE_NEEDED` | 422 | A self-confirming booking must be a hold that needs an advance |

## Example

```http
POST /v1/properties/7a1…/revenue-protect/policies/simulate
{ "roomTypeId": "…", "ratePlanId": "…", "arrival": "2027-01-04", "departure": "2027-01-10",
  "source": "PHONE", "channel": "PHONE", "draftId": "…" }
```

Measured answer on the demo data (25 December 2026), shortened:

```json
{ "stayTotal": "7200000",
  "terms": { "basis": "POLICY", "requiredMinor": "3600000", "responsibility": "GUEST_PAYS_PROPERTY",
             "explanation": [{ "code": "POLICY_APPLIED", "params": { "name": "Long stays pay half", "version": 1, "priority": 0 } }] },
  "candidates": [{ "name": "Long stays pay half", "draft": true, "matched": true, "winner": true, "failed": [] }] }
```
