# 20 · Implementation and release readiness

Written 25 December 2026, brought up to date 31 December 2026 · merged into main on 26 December 2026 (#237) · **on the live system since 26 December 2026**; latest release there 2d8e8dfa16ed (31 December 2026), which includes risk when booked (29 December 2026).

## 1. Verdict

**Built, deployed, and ready for the pilot's week-0 steps; not yet used with guests.** D-1 was decided on 25 December 2026, the pilot (D-3) approved on 26 December 2026, and merge and deploy (D-4) done on 26 December 2026; D-2 (plans and prices) is still open, and until it is decided every part is on ([18](18-limitations-and-dependencies.md) § 2). Follow-up is off at a branch until a manager switches it on there, and PayFast stays on staging until the owner says its testing is complete (§ 5). The code is complete for what it claims, tested (measured results in [14](14-qa-test-plan-and-results.md) and § 2a below), and changes nothing for existing bookings or branches until a manager uses it.

## 2. What works, and how it was shown

| Part | State | Shown by |
|---|---|---|
| Payment terms kept with each booking, versioned; same policy version on a change | Working | API, database tests |
| Policies: conditions, requirements, due rules, priority, drafts published by a second person, never changed once published | Working | engine, API, database tests |
| Simulator | Working | API and browser tests; scenarios for Creek, Ramna and Boulevard ([19](19-sunset-pilot-plan.md) § 2) |
| Payment status (17 values, in words) apart from booking status | Working | engine, API tests |
| Queue, booking view, calls with 8 outcomes, follow-up tasks | Working | API and browser tests |
| Follow-up job (9 groups, no duplicates, closes itself, deadline is a person's review). The ninth, *High risk when booked* (29 December 2026), follows up High and Critical bookings sooner | Working; off at a branch until a manager switches it on | API tests with the clock moved |
| Automatic email reminders | Built; **not tested end to end** (tests run with email off) | code review |
| Manager exceptions with second factor | Working | API tests |
| OTA profiles; payment requests refused where the OTA collects (itself, or by virtual card since 29 December 2026), forbids or is unchecked, or where no profile is saved (D-1); a flexible OTA booking waits for its free cancellation to end | Working | engine and API tests |
| Hold that confirms itself when paid | Working | API test |
| Staff-assisted OTA cases (invalid card in nine steps, cancellation, no-show, chargeback) | Working; **staff-assisted, no OTA connection** | API, database tests |
| No-show review | Working | engine, API tests |
| Risk, explained, with branch weights; no protected characteristics | Working | engine, API tests |
| Risk when booked (29 December 2026): from the guest's record at the branch (an earlier no-show, earlier stays), their other bookings for the same dates, and the branch's own no-show rates by source and by lead time. Kept with the booking's terms. It chooses the terms and the follow-up; it never refuses or cancels a booking | Working | engine and API tests (CI on #268); browser test `risk-d8.mjs` (§ 2a) |
| Policies aimed at risk when booked (Medium, High, Critical); the simulator shows the risk and why | Working | API and browser tests |
| *No-shows at this branch* on Settings: bookings, no-shows and rate by source and by days booked ahead; a rate counts only from 20 bookings | Working | browser test `risk-d8.mjs` |
| Dashboard (advances apart from revenue; refunds off; follow-up only where it came first) | Working | API test |
| Capability page | Working | API and browser tests |
| Plan parts (Basic, Professional, Enterprise), no prices in code | Working | API, database tests |
| Card-number guard on every Revenue Protect input (since 29 December 2026, only numbers with a card network's leading digits and length) | Working | engine, API and browser tests |
| English and Urdu, phone, accessibility | Working | staff-app tests; browser test with axe |

## 2a. Checked on 31 December 2026

On a local copy of main at 10b9c86 with the demo data (no payment of any kind, nothing sent to anyone):

| Check | Result |
|---|---|
| `pnpm build` | All 7 tasks built |
| Browser test `apps/staff-web/e2e/risk-d8.mjs` | 24 of 24 checks passed |
| Browser test `apps/staff-web/e2e/revenueprotect.mjs` | 33 of 36 on the first run. The 3 that failed all save a promised payment: the copy's business day (28 December) was three days behind the clock, so the promise time the test typed was already past and was refused (`PROMISE_IN_PAST`). With the promise moved to the next real day, 36 of 36 passed. A test-data effect, not a fault in the product |

The continuous-integration checks (`test`, `browser`, `booking-page`) passed on #268 and on #227, the two pull requests of 29 December 2026. The production release of 31 December 2026 passed its smoke checks (`/healthz` 200). No run against staging is recorded here.

## 3. What does not exist (see [18](18-limitations-and-dependencies.md))

- OTA connection (all OTA steps are by a person in the extranet).
- Card tokenization, pre-authorisation and charges to a card (no provider approved).
- Settlement and reconciliation matching.
- Safepay or any second provider.
- WhatsApp or SMS sending by the system.

None of these is shown as working anywhere in the product. The capability page says *off* and why.

## 4. Rules kept

| Rule from the brief | How |
|---|---|
| No raw card data stored or logged | No column for it; free text refused if it holds a card number |
| Never bypass 3-D Secure | Card entry only on PayFast's page |
| No PCI DSS claim | None made ([09](09-security-and-pci.md)) |
| No real charges in testing | None. This work made no payment of any kind. (The earlier PayFast work used PayFast's sandbox and test card on 24 December 2026: [docs/payfast.md](../payfast.md#what-the-sandbox-showed)) |
| No invented results | Every figure here comes from a run: on 25 December 2026, and on 31 December 2026 for § 2a. What was not run is listed |
| No card falsely reported invalid; unpaid link is not a failure | Required evidence, manager, OTA references, audit |
| No release of rooms on an expired link; reminders never grounds to cancel | Nothing in Revenue Protect cancels or releases by itself |
| Never charge what the OTA collected | No advance where the profile says the OTA collects, itself or by virtual card; a virtual card is charged at the hotel's terminal, outside Stay360 |
| Credentials encrypted, per business and branch | Existing gateway accounts |
| No central fund collection | Money goes to each hotel's merchant account |
| No hardcoded pricing | Tiers in the database; prices elsewhere |
| No discriminatory criteria | Risk inputs are booking and payment facts, the guest's own record at this branch, and this branch's own no-show rates by source and lead time. Never nationality or any other personal characteristic. Risk chooses terms and follow-up; it never refuses or cancels a booking |
| No irreversible production migration without approval | Migration 0124 was applied on the live system on 26 December 2026 by a release the owner approved; it only adds, and has an undo script ([17](17-deployment-and-rollback.md)). The risk changes of 29 December 2026 added no migration |

## 5. What is left

Done:

- Merged on 26 December 2026 (#237) and deployed to staging and, with the owner's approval, to the live system the same day (D-4).
- PayFast's own message reached the staging server on 25 December 2026 ([docs/payfast.md](../payfast.md)).
- Risk when booked merged on 29 December 2026 (#268, with fixes in #227); on staging since 29 December and on the live system since 31 December 2026.

Still to do:

1. The founder decides D-2 (which business gets which plan, and the prices). Until then every part is on.
2. Read `developers.booking.com` from a normal network and confirm the Booking.com defaults ([06](06-channel-compliance-matrix.md)).
3. Per branch: OTA profiles saved, no-show cut-off and grace set, staff trained on staging ([15](15-staff-sops.md)).
4. Live PayFast keys per branch only once the owner says PayFast's testing is complete. The owner decided on 26 December 2026 to keep PayFast on staging until then, because the live system holds real hotel data. Until then guests cannot pay online on the live system.
5. Pilot at Creek, Ramna and Boulevard (approved, D-3; [19](19-sunset-pilot-plan.md)), with the baseline taken first.
6. Send the questionnaire ([16](16-gateway-bank-questionnaire.md)) to PayFast and the banks; any card capability waits for their written answers.
