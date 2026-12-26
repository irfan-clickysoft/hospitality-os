# 20 · Implementation and release readiness

25 December 2026 · branch `claude/festive-mendel-2bebrb` · **not merged, not deployed.**

## 1. Verdict

**Ready for review and for staging. Not ready for production use with guests** until the founder decides D-2 and D-4 (D-1 was decided on 25 December 2026; the pilot, D-3, was approved on 26 December 2026) ([18](18-limitations-and-dependencies.md) § 2) and the steps in § 5 below are done. The code is complete for what it claims, tested (measured results in [14](14-qa-test-plan-and-results.md)), and changes nothing for existing bookings or branches until a manager uses it.

## 2. What works, and how it was shown

| Part | State | Shown by |
|---|---|---|
| Payment terms kept with each booking, versioned; same policy version on a change | Working | API, database tests |
| Policies: conditions, requirements, due rules, priority, drafts published by a second person, never changed once published | Working | engine, API, database tests |
| Simulator | Working | API and browser tests; scenarios for Creek, Ramna and Boulevard ([19](19-sunset-pilot-plan.md) § 2) |
| Payment status (17 values, in words) apart from booking status | Working | engine, API tests |
| Queue, booking view, calls with 8 outcomes, follow-up tasks | Working | API and browser tests |
| Follow-up job (8 groups, no duplicates, closes itself, deadline is a person's review) | Working; off by default | API tests with the clock moved |
| Automatic email reminders | Built; **not tested end to end** (tests run with email off) | code review |
| Manager exceptions with second factor | Working | API tests |
| OTA profiles; payment requests refused where the OTA collects, forbids or is unchecked, or where no profile is saved (D-1); a flexible OTA booking waits for its free cancellation to end | Working | engine and API tests |
| Hold that confirms itself when paid | Working | API test |
| Staff-assisted OTA cases (invalid card in nine steps, cancellation, no-show, chargeback) | Working; **staff-assisted, no OTA connection** | API, database tests |
| No-show review | Working | engine, API tests |
| Risk, explained, with branch weights; no protected characteristics | Working | engine, API tests |
| Dashboard (advances apart from revenue; refunds off; follow-up only where it came first) | Working | API test |
| Capability page | Working | API and browser tests |
| Plan parts (Basic, Professional, Enterprise), no prices in code | Working | API, database tests |
| Card-number guard on every Revenue Protect input | Working | engine, API and browser tests |
| English and Urdu, phone, accessibility | Working | staff-app tests; browser test with axe |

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
| No invented results | Every figure here comes from a run on 25 December 2026; what was not run is listed |
| No card falsely reported invalid; unpaid link is not a failure | Required evidence, manager, OTA references, audit |
| No release of rooms on an expired link; reminders never grounds to cancel | Nothing in Revenue Protect cancels or releases by itself |
| Never charge what the OTA collected | No advance where the profile says the OTA collects |
| Credentials encrypted, per business and branch | Existing gateway accounts |
| No central fund collection | Money goes to each hotel's merchant account |
| No hardcoded pricing | Tiers in the database; prices elsewhere |
| No discriminatory criteria | Risk inputs are booking and payment facts only |
| No irreversible production migration without approval | Not merged or deployed. Deploying applies 0124 automatically; it only adds, and has an undo script ([17](17-deployment-and-rollback.md)) |

## 5. To go live

1. Founder reviews this branch and decides D-2 and D-4.
2. Merge; deploy to staging; run the browser test there.
3. Receive one notification from PayFast's own server on the test copy ([docs/payfast.md § Trying it](../payfast.md#trying-it)).
4. Read `developers.booking.com` from a normal network and confirm the Booking.com defaults ([06](06-channel-compliance-matrix.md)).
5. Back up production; deploy with the owner's approval code.
6. Per branch: live PayFast keys, OTA profiles, no-show cut-off; train staff ([15](15-staff-sops.md)).
7. Pilot at Creek, Ramna and Boulevard (approved, D-3; [19](19-sunset-pilot-plan.md)), with the baseline taken first.
8. Send the questionnaire ([16](16-gateway-bank-questionnaire.md)) to PayFast and the banks; any card capability waits for their written answers.
