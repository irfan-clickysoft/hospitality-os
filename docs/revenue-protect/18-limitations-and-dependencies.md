# 18 · Limitations and third-party dependencies

## 1. Not built, or staff-assisted

| # | Limitation | Why | What would change it |
|---|---|---|---|
| L-1 | **No OTA connection.** Every OTA step (invalid card, cancellation, no-show, chargeback) is done by a person in the OTA's extranet and recorded in Stay360 with the OTA's reference | No OTA connectivity approval or channel manager exists ([docs/channel-manager](../channel-manager/00-index.md)) | An approved OTA connection or channel-manager provider |
| L-2 | **No card capabilities**: no tokenization, pre-authorisation, card-on-file, no-show charge to a card, MOTO, or virtual-card charging through a provider | No provider has confirmed them for Pakistani hotels; none tried | Written answers to [16](16-gateway-bank-questionnaire.md), a sandbox, then building behind `RP_ADVANCED_CAPABILITIES` |
| L-3 | **No settlement or reconciliation matching** with PayFast. The existing review of payments that do not fit (wrong amount, paid twice, cancelled booking) is used | PayFast has no settlement report API; the format of its report file is not known | PayFast's report format, or an API |
| L-4 | **Safepay not built**, nor any second provider | No current documentation, sandbox keys or agreement | See [05](05-provider-capability-matrix.md) |
| L-5 | **WhatsApp and SMS are not sent by the system.** Messages wait in the inbox for a person | No WhatsApp Business provider or SMS gateway is set up | A provider, approved message templates |
| L-6 | **The guest page was not changed.** It is the existing private booking page with the PayFast button, unchanged | The existing page already does what the advance needs | — |
| L-7 | **Gateway fees and provider-side chargebacks are not measured** on the dashboard | Not available from PayFast by API | L-3 |
| L-8 | ~~PayFast's own server has not yet sent us a notification.~~ **Done:** PayFast's own message reached the staging server on 25 December 2026 and put the deposit on the bill ([docs/payfast.md](../payfast.md)) | — | — |
| L-9 | **The status query is untested**, because PayFast offers it on the live system only | PayFast | The first live payment ([docs/payfast.md](../payfast.md#the-first-live-payment)) |
| L-10 | **Booking.com's windows were not read from Booking.com's own pages**: `developers.booking.com` could not be reached from the build environment. The system uses what the manager enters | Network | Read the pages from a normal network; confirm the defaults (24 h card replacement, 48 h no-show report) |
| L-11 | **Not load-tested**: concurrency, large chains, gateway or OTA downtime | Not feasible in the build environment | A staging load test |
| L-12 | **The card-number guard covers Revenue Protect inputs only**, not other free text in Stay360 (guest notes, messages) | Scope | Apply `holdsCardNumber` to those inputs |
| L-13 | **Risk weights are a starting point, not learned.** The defaults are judgement, not fitted to data. Since 29 December 2026 the score also uses the branch's own no-show rates by source and by lead time, but a rate counts only once 20 bookings in the last 365 days show it, so a branch with little history gets nothing from it | No history yet | Review after the pilot with measured results |
| L-14 | **"Paid after follow-up" is not proof that follow-up caused the payment.** The screen says so | Correlation only | A comparison group in the pilot ([19](19-sunset-pilot-plan.md)) |
| L-15 | **The resold-nights figure** is computed by one query, reviewed but not covered by a test with resold rooms | Time | Add a test |

## 2. Decisions for the founder

| # | Decision | Default now |
|---|---|---|
| D-1 | Block payment requests (manual and automatic) to an OTA's guests until the branch has saved that OTA's profile? | **Decided 25 December 2026: yes.** Staff, the automatic rule and follow-up all leave such a guest alone until a manager saves the OTA's terms and they allow it. The settings screen and the deposit-rule screen say so. Save every OTA's profile on day one of the pilot |
| D-2 | Which businesses get which plan (Basic, Professional, Enterprise), and the prices (in the subscription system, not in code) | No plan rows: every part on |
| D-3 | Approve the pilot ([19](19-sunset-pilot-plan.md)), including switching follow-up on and sending real payment requests to real guests | **Approved on 26 December 2026 for Creek, Ramna and Boulevard.** Boulevard was added, so no branch is kept as a comparison ([19](19-sunset-pilot-plan.md) § 4). The work is deployed (D-4); nothing is sent to a branch's guests until a manager switches follow-up on there |
| D-4 | Merge and deploy (applies migration 0124 automatically, [17](17-deployment-and-rollback.md)) | **Done 26 December 2026:** merged (#237), deployed to staging, then to the live system with the owner's approval (release 74a8521e58cf); migration 0124 applied then. Later changes, among them risk when booked (#268, 29 December 2026), reached the live system on 31 December 2026 (release 2d8e8dfa16ed) |

## 3. Third-party dependencies

| Party | What we need | Status |
|---|---|---|
| PayFast (APPS) | Live keys per hotel; answers to [16](16-gateway-bank-questionnaire.md) § B–D; settlement report format | Sandbox keys, on staging only: the owner decided on 26 December 2026 to keep PayFast off the live system until its testing is complete. Questions open |
| Acquiring bank | PCI DSS self-assessment to use; card capabilities; MCC 7011 rules | Not asked |
| Booking.com | Each branch's contract (payment model, payment requests outside the platform), extranet access for staff | To be read per branch |
| Agoda, Airbnb, others | Same | To be read per branch |
| Safepay | Documentation, sandbox, agreement | Not started |
| WhatsApp Business provider | Sending messages and templates | Not chosen |
| Email | `MAIL_FROM` and a mail service set up on the server (existing) | Existing |
