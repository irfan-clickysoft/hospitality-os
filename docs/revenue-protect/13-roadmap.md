# 13 · Development plan and roadmap

## 1. The plan that was followed

Made after the audit ([01](01-audit-report.md)), on 24 December 2026. Each step was finished, tested and committed before the next.

| # | Step | Commit | State |
|---|---|---|---|
| 1 | Rules engine as pure functions: terms, payment status, risk, follow-up, no-show review, OTA case steps, provider capabilities, plan parts. Unit tests | `b4eacc4` | Done |
| 2 | Migration 0124 with its undo script, database types, rights and role templates. Database tests (isolation, append-only, triggers, undo) | `065ddb5` | Done |
| 3 | API: terms on every booking, the OTA guard on payment requests, hold confirmed by payment, queue, booking view, calls, tasks, exceptions, OTA cases, no-shows, dashboard, capabilities, settings, policies and simulator, follow-up job | `c41f30a` | Done |
| 4 | Staff app section with 8 tabs, English and Urdu. API tests. Plan parts enforced | `44530db` | Done |
| 5 | Card-number guard on typed text; peak periods on screen; browser test; pilot scenarios; documents | this commit | Done |

## 2. Phases from the brief

The brief asks for four phases behind feature flags. The flags are the plan parts (`RP_*`). A business with no plan row has all of them.

| Phase | Content | Flag | State |
|---|---|---|---|
| **1 · Foundation** | Terms on bookings, payment status, queue, calls, exceptions, payment links (existing PayFast), dashboard, capabilities | `RP_PAYMENT_LINKS` | **Built** |
| **2 · Automation** | Policies and simulator, follow-up job, risk, no-show review, OTA profiles and staff-assisted OTA cases, hold confirmed by payment | `RP_POLICIES`, `RP_FOLLOW_UP`, `RP_RISK`, `RP_NO_SHOW`, `RP_OTA_WORKFLOWS` | **Built.** OTA steps are staff-assisted: no OTA connection exists |
| **3 · Finance** | Matching PayFast's settlement report; reconciliation exceptions; gateway fees | `RP_RECONCILIATION` | **Not built.** Needs PayFast's settlement report format, or an API (PayFast has none today) |
| **4 · Advanced** | Card tokenization, pre-authorisation, no-show charges to a card, OTA virtual cards through a provider; policies across branches | `RP_ADVANCED_CAPABILITIES`, `RP_MULTI_PROPERTY` | **Policies across branches built.** Card capabilities not built: no provider is approved ([05](05-provider-capability-matrix.md)) |

## 3. What comes next, in order

| # | Work | Needs first | Size (estimate) |
|---|---|---|---|
| 1 | Merge and deploy to staging; try the screens with Sunset BnB managers | Founder's review of this branch | 1 day |
| 2 | Receive one real notification from PayFast's own server (sandbox, on the public test copy) | Test copy with `PUBLIC_BASE_URL` | 0.5 day |
| 3 | Pilot at Creek, Ramna and Boulevard ([19](19-sunset-pilot-plan.md)) | Founder's approval (given 26 December 2026); deployed; OTA profiles saved; follow-up switched on | 6–8 weeks |
| 4 | ~~Decision D-1: block requests to an OTA's guests until its profile is saved~~ Decided (yes) and built, 25 December 2026 | — | Done |
| 5 | Card-number guard for the rest of Stay360's free text | — | 1 day |
| 6 | Settlement report matching (phase 3) | PayFast's report format and fees | 3–5 days |
| 7 | Safepay adapter | Safepay documents, sandbox keys, agreement | 3–5 days |
| 8 | WhatsApp sending through an approved provider | A WhatsApp Business provider and template approval | 3–5 days |
| 9 | OTA connection (instead of staff-assisted steps) | The channel-manager decisions ([docs/channel-manager](../channel-manager/00-index.md)) | Large |
| 10 | Card capabilities (phase 4) | Written answers to [16](16-gateway-bank-questionnaire.md) | Large |

The estimates are for one engineer who knows the codebase, and include tests. They are not commitments.
