# 14 · Test plan and measured results

All results below come from runs on **25 December 2026** in the build environment (Linux, Node 22, PostgreSQL 16), against the local test and demo databases. **No real guest, real card or live payment was used.** What was not run is listed in § 4, with the reason.

## 1. Test levels

| Level | Where | What it proves |
|---|---|---|
| Engine | `packages/revenue-protect/src/engine.test.ts` | The rules, alone: terms, precedence, amounts and rounding, due times, payment status, risk, follow-up steps and segments, no-show review, case steps, capabilities, card-number guard |
| Database | `packages/db/test/revenue-protect.test.ts` | Isolation between businesses, append-only records, the policy trigger, checks on cases and OTA profiles, the plan table, the undo script |
| API | `apps/api/test/revenue-protect.test.ts`, `revenue-protect-email.test.ts`, and one test in `deposit-rule.test.ts` | Every call, against a real database, with the clock moved: rights, second factor, plan parts, OTA guard, follow-up job, emails, cases, no-shows, dashboard |
| Regression | Every test of every package (`pnpm test`, as CI runs it) | Nothing else broke |
| Staff app | `apps/staff-web` tests | Texts in English and Urdu (same keys, real translations, same placeholders), no screen uses the browser's date, help paths |
| Browser | `apps/staff-web/e2e/revenueprotect.mjs` | The screens against the running API and demo data, on desktop and phone, in English and Urdu, with axe accessibility checks |
| Scenarios | `apps/staff-web/e2e/rp-scenarios.mjs` | What the simulator answers for representative bookings at Creek, Ramna and Boulevard ([19](19-sunset-pilot-plan.md) § 2) |

## 2. Results

| Run | Result |
|---|---|
| `pnpm install --frozen-lockfile` | Lockfile unchanged |
| `pnpm typecheck` (every package) | 12 of 12 tasks passed |
| `pnpm test` (every package, as CI runs it) | 12 of 12 tasks passed |
| · engine `@hos/revenue-protect` | 1 file, **33 tests passed** |
| · database `@hos/db` | 7 files, 28 tests passed (Revenue Protect: 7) |
| · API `@hos/api` | **143 files, 860 tests passed**, 318 s |
| · staff app `@hos/staff-web` | 21 files, 88 tests passed |
| · rates, domain types, auth | 29, 17 and 24 tests passed |
| API, the two Revenue Protect files in both orders (shuffled with fixed seeds) | 20 tests passed each time |
| Staff app production build (`vite build`) | Built |
| Browser test `e2e/revenueprotect.mjs` | **36 checks passed, 0 failed**, two runs in a row on the final code (with decision D-1) |
| Scenarios `e2e/rp-scenarios.mjs` | Ran at Creek, Ramna and Boulevard on the final code (26 December 2026); results in [19](19-sunset-pilot-plan.md) § 2 |
| Pilot query `pilot/baseline.sql` | Ran on the demo data at all three branches (again on 26 December 2026) |

The typecheck, test, build and browser figures are from the final code, which includes decision D-1 (25 December 2026). The lockfile check was run earlier the same day and not repeated: no dependency changed. The scenarios and the pilot query were run again on 26 December 2026, at all three branches. The full run made just before it had one failure, fixed as defect 11 below. Before D-1 was built, the same suite measured 142 files and 857 tests passed.

What the API tests cover, in short (precedence, ties, amounts, segments and risk weights are tested in the engine): payment terms kept with each booking and versioned; policies from draft to published by a second person, never edited once published; the simulator; payment status; the queue, most at risk first; calls with every outcome; follow-up off until switched on, steps falling due, no duplicates, the gap, a late start keeping only the latest step, payment closing the work, the deadline as a review by a person, and nothing cancelled by the job; automatic reminder emails (only with an address and an open link, outside the gap, once); exceptions with a second factor; OTA profiles and the refusal to ask where the OTA collects, forbids, is unchecked or has no terms saved (decision D-1), by staff, the automatic rule and follow-up; once the terms are saved as allowed, a flexible booking made before still waits for its free cancellation to end, follow-up counts its steps from then, and closes them when the terms forbid it; the hold that confirms itself on payment; each OTA case kind with its required evidence and references, including the nine-step invalid-card case; no-shows; the dashboard; the capability page; plan parts refused with `NOT_IN_PLAN`; refusals for the wrong role, a missing second factor and the same person publishing; one business never seeing another's work; card numbers refused in every text.

## 3. Defects found and fixed during testing

| # | Found by | Defect | Fix |
|---|---|---|---|
| 1 | Staff-app test | A screen took today's date from the browser clock | Uses the branch's business date |
| 2 | Review of the plan parts | Policies across branches, no-show review and risk were listed as plan parts but not enforced | Enforced by the API; tested |
| 3 | Review of the brief's rules | Staff could type a card number into notes, evidence or references, and it would be stored | Refused everywhere in Revenue Protect (`CARD_NUMBER_IN_TEXT`); tested at three levels |
| 4 | Review of the brief | Peak periods could be set only through the API | Editor on the settings screen; browser test |
| 5 | Review of the code against the screen text | The OTA settings said requests stay off until confirmed, which is true only once a profile is saved | Text corrected in English and Urdu; decision D-1 raised |
| 6 | Review of the screens | *Not asked before* was shown for times already past | Shown only while still ahead |
| 7 | Review of test coverage | Automatic reminder emails had no test | `revenue-protect-email.test.ts` |
| 8 | Pilot query run | The baseline query used a cancel reason that does not exist for expired holds | Uses the room line's `OPTION_EXPIRED` code |
| 9 | Building decision D-1 | A flexible OTA booking made before the OTA's terms were saved would have been asked during its free cancellation once they were: the wait was worked out only when the booking was made | Worked out from the booking as it is now, before every request and in follow-up |
| 10 | Building decision D-1 | A test comment said the test hotel's rate plan allows free cancellation until 72 hours before arrival; it has no cancellation rule (free until arrival) | Comment corrected. The new follow-up test sets a real 72-hour rule and checks the exact time |
| 11 | Full test run | The email test file left follow-up switched on, so another file's check that no branch had it on failed when the files ran in that order | The file switches it off when done. Both orders were run and pass |

## 4. Not tested, and why

| Area from the brief | Why not | What is needed |
|---|---|---|
| A notification sent by PayFast's own server | The build environment has no public address | The public test copy ([docs/payfast.md § Trying it](../payfast.md#trying-it)) |
| Live payment, refunds through PayFast | Not authorised; refunds are made in PayFast's portal | The first live payment, with approval |
| Status query | PayFast offers it only on the live system | Same |
| Any OTA API | No OTA connection exists; OTA steps are staff-assisted | An approved connection |
| Card tokenization, pre-authorisation, no-show charge to a card | Not built; no provider approved | [16](16-gateway-bank-questionnaire.md) |
| Booking.com's exact windows | `developers.booking.com` unreachable from the build environment | Read from a normal network |
| Load: concurrent bookings and callbacks, large chains, high volumes | No load environment | A staging load test |
| Gateway and OTA downtime, job retries | Partly: the existing online-payment tests cover a gateway that is down; the Revenue Protect job was not tested failing mid-round | A fault-injection test |
| Tablet size; accounts of reception, reservations manager, accountant and owner in the browser | The browser test uses the manager account at desktop and phone size. Rights for the other roles are tested at the API level (front desk, cashier, general manager) | Extend the browser test |
| Real Sunset data | Only the demo seed is available here | The pilot's baseline ([19](19-sunset-pilot-plan.md)) |
| Security review, penetration test | Not in scope of a build | An independent review |

## 5. How to run

```bash
pnpm install --frozen-lockfile && pnpm typecheck && pnpm test
```

```bash
cd apps/api && npx vitest run revenue-protect
```

```bash
# with the API and staff app running on the Sunset demo data (pnpm dev in apps/api and apps/staff-web)
node apps/staff-web/e2e/revenueprotect.mjs <folder for screenshots>
node apps/staff-web/e2e/rp-scenarios.mjs
```

The browser scripts need Playwright and Chromium, which the repository does not install; they make test bookings in the demo data only.
