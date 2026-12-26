# 03 · Software requirements

Each requirement names where it is built and which test shows it. API tests are in `apps/api/test/revenue-protect.test.ts`, database tests in `packages/db/test/revenue-protect.test.ts`, engine tests in `packages/revenue-protect/src/*.test.ts`.

## 1. General

| # | Requirement | Where | Shown by |
|---|---|---|---|
| S-1 | Every table carries `tenant_id` and is under forced row-level security. A business sees only its own rows | migration 0124 | db: *another business sees none of it*; api: *keeps every business's work to itself* |
| S-2 | Every call is limited to one branch (`/v1/properties/:propertyId/revenue-protect/...`) and checked against the caller's rights at that branch | controller | api tests throughout |
| S-3 | Money is `bigint` minor units in the engine and the database. The API takes and gives decimal strings in the branch's currency | engine, `fmt()` | engine tests |
| S-4 | Time comes from the system clock (`CLOCK`). Business dates come from the branch | services | tests move the clock |
| S-5 | Sensitive actions (publish or retire a policy, exception, OTA cancellation approval) ask for a fresh second factor (403 `MFA_REQUIRED`) | `packages/auth/src/roles.ts` | api: *a manager may waive … with a fresh second factor* |
| S-6 | A part outside the business's plan is refused with 403 `NOT_IN_PLAN` | `terms.service.ts` | api: *refuses … policies outside the plan* |
| S-7 | Errors use the existing form: `code` plus `detail`. The staff app translates `code` | `common/validate.ts` | staff-web tests |
| S-8 | Every action a person takes is written to the audit log: policy drafted, edited, discarded, published or retired; settings; OTA terms; call or message logged; task done; exception; case opened; case step. The follow-up job's own work is not audited: its tasks, and the terms written when a booking is made, are themselves kept as records | services (`audit.record`) | code review; no test reads the audit log |

## 2. Payment terms

| # | Requirement |
|---|---|
| T-1 | When a booking is made, the engine decides its terms from: the published policies that apply to the branch (its own and those for all branches), the OTA profile of the source, whether it is a hold that confirms on payment, and the rate plan's deposit rule |
| T-2 | Precedence. Among the published policies whose conditions all hold: highest **priority**, then most **specific** (one point per condition, one more for a branch's own policy), then the larger advance, then the earlier due time, then the most recently published. Two policies equal on priority and specificity are reported as a tie (`POLICY_TIE`) in the reasons and on the policy screen. With no policy, the rate plan's rule (`basis = RATE_PLAN`). Then who collects: a company booking is billed to the company (unless the policy is aimed at companies); a walk-in pays at check-in; where an OTA profile says the OTA collects, nothing is asked; where it does not allow payment requests, the guest pays at the property |
| T-3 | Amounts are worked out per booking line and shared across lines by whole minor units. A booking-wide amount (a fixed amount, a schedule's first instalment) is shared in proportion to the lines' totals, never more than a line's own total; what rounding leaves goes to the lines with the largest remainders that have room for it, so the sum is never off by a rounding unit (`shareFixed`). A schedule's advance is exactly its first instalment. Where nothing is asked of the guest (walk-in, company billed, OTA collects) a schedule keeps no instalments; where a flexible OTA booking waits, no instalment falls due before the first |
| T-4 | Due rules: within N hours of booking (kept as set, at least an hour: no booking is late for it); at the end of free cancellation (plus N hours); N days before arrival. Against the last two, a booking made past or close to the deadline is due within `lateBookingHours` of being made |
| T-5 | A request to pay is not sent before `request_from` (for example, not before free cancellation ends) |
| T-5a | Refundability is read as billing charges a cancellation (rates `cancellationFee`): free while the hours to check-in are at least the rule's free hours, so 0 hours is free until check-in time on the day of arrival. A booking is non-refundable when every room's free cancellation had already ended when it was made |
| T-5b | A company-credit policy applies only to a booking that names a company. Otherwise it is passed over (the next policy or the rate plan's advance applies) and the reasons say so (`CORPORATE_CREDIT_NEEDS_COMPANY`) |
| T-6 | The terms are written to `reservation_payment_terms` as version 1 with the policy id and version, the reasons and who booked it. A change to dates or rooms writes a new version **from the same policy version**, never a newer policy |
| T-7 | Card methods (`CARD_GUARANTEE`, `CARD_PREAUTH`) are refused unless `approvedCardMethods()` allows them. Today it allows none |
| T-8 | A policy that would not change anything (for example 0%) or contradicts itself is refused with the reason (`POLICY_INVALID`) |
| T-9 | Publishing needs a different person from the author (`SAME_PERSON`). Publishing a new version retires the previous one in the same transaction. A published policy cannot be edited (database trigger) |
| T-10 | The simulator runs the same decision without writing anything, optionally with one draft, and lists every candidate policy with which conditions it met |

## 3. Payment status

| # | Requirement |
|---|---|
| A-1 | The status is worked out each time from the booking, its terms, its bill, its payment requests, its exceptions and any open dispute. It is never stored |
| A-2 | The order of checks is fixed (see `assess()` and [10](10-state-diagrams.md)): disputed → under review → refund pending → booking closed → OTA collected → company credit → exception → fully paid → secured → not required → payment in progress (one hour) → overdue → failed → partly paid → link sent → scheduled → deposit pending |
| A-3 | Each status comes with a tone (ok, info, warn, danger, neutral), the amount outstanding and the reason in words |

## 4. Follow-up

| # | Requirement |
|---|---|
| F-1 | Off for a branch until a manager switches it on |
| F-2 | Every five minutes (job `revenue-protect`, off with `REVENUE_PROTECT_SCHEDULER=0`), at branches that switched it on: each booking with an advance outstanding gets its segment (first match of same day, next day, high value, several rooms, long stay, peak, company, later) and the steps of that segment |
| F-3 | A step is due a set time after the guest was asked, or before the deadline. One row per booking and step: a unique key stops a step being made twice. If the round starts late, only the latest due step of each kind is kept |
| F-4 | A reminder goes by email by itself only where the guest has an address, email is set up, the payment link is still open and the guest was not written to within `minGapMinutes`. Everything else becomes a task for the desk |
| F-5 | Tasks close by themselves when the booking is paid, closed, given an exception, the guest arrives, or the step no longer applies (`skip_reason`) |
| F-6 | The deadline step is a **review by a person**. Nothing in follow-up cancels a booking or releases a room |
| F-7 | A logged call with outcome `PAYMENT_PROMISED` or `LATE_ARRIVAL` needs a time in the future. It becomes a task (`PROMISE_DUE`, `LATE_ARRIVAL_DUE`) for that time |

## 5. OTA profiles and cases

| # | Requirement |
|---|---|
| O-1 | Per branch and OTA: `collection` (OTA collects, property collects, virtual card), `off_platform_requests` (allowed, not allowed, unconfirmed), card replacement hours, no-show report hours, and where in the contract this was read |
| O-2 | "Allowed" needs the note and the name of who checked. The database refuses it otherwise |
| O-3 | Where the branch has saved the OTA's profile, payment requests (manual or automatic) are refused for its bookings where the OTA collects (`OTA_COLLECTS`), the contract forbids it (`OTA_FORBIDS_REQUESTS`) or nobody has checked (`OTA_TERMS_UNCONFIRMED`). With no profile saved, they are refused too (`OTA_TERMS_UNCONFIRMED`; decision D-1), and follow-up plans nothing for those bookings; steps already open are closed (`TERMS_CHANGED`) once the terms stop allowing requests. A flexible OTA booking is not asked before its free cancellation ends, worked out from the booking as it is now. The settings screen says so |
| O-4 | Cases follow the fixed steps in `CASE_STEPS`. A step out of order (`NOT_NEXT`), before the wait is over (`WAIT_NOT_OVER`), without the OTA's reference (`REFERENCE_NEEDED`), without an outcome (`OUTCOME_NEEDED`) or a manager's step done by staff (`MANAGER_ONLY`) is refused |
| O-5 | An invalid-card case needs a card failure from a fixed list, how it was found (card terminal, payment provider, the OTA's card tool) and what was seen. The database refuses it otherwise. It cannot be opened where the OTA collects |
| O-6 | A booking is cancelled only by the step that records the OTA's acceptance, with its reference. Rooms are marked available again only after that |
| O-7 | One open case of each kind per booking (`CASE_ALREADY_OPEN`) |

## 6. No-shows

| # | Requirement |
|---|---|
| N-1 | Checks: not checked in; the arrival day has come; the expected time plus grace (or the branch's cut-off) has passed (a cut-off or expected time earlier than check-in time is the night after the arrival day: 00:30 means half past midnight that night); no late arrival promised; guaranteed rooms; OTA report deadline; fee limit |
| N-2 | The most that may be charged is the sum of the lines' no-show fees less what was already posted. The deposit held is shown beside it |
| N-3 | An OTA booking is reported to the OTA (a case step with its reference) before it is marked a no-show (`NOT_YET_A_NO_SHOW` otherwise) |

## 7. Risk

| # | Requirement |
|---|---|
| R-1 | 15 factors, 11 that add points and 4 that take them away. Weights and thresholds per branch. The result is a level, a score and the factors with their points. Failed payment attempts count only while the advance is still owed |
| R-2 | Inputs are only facts about this booking and this guest's history at this branch. No nationality, gender, religion, age or other protected characteristic is an input, and none can be added through settings |
| R-3 | Hidden when the plan does not include risk (`risk: null`) |

## 8. Dashboard

| # | Requirement |
|---|---|
| D-1 | For a period of arrival dates: bookings needing an advance, secured, still open, lost unpaid, OTA collected, holds confirmed or lapsed |
| D-2 | Money: advance required, collected (all methods and online), refunded, held net. **Called advances held, never revenue** |
| D-3 | "Collected after follow-up" counts a payment only when a call, message or follow-up task came before it |
| D-4 | Nights given back by a Revenue Protect cancellation, and how many were sold again. Never more than were given back, counted per room type and night |
| D-5 | What it does not measure is listed (`notMeasured`: gateway fees, chargebacks at the provider) |
