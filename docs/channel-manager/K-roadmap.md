# Deliverable K — Implementation Roadmap

Six phases, as the brief defines them. **Nothing in Phases 1–5 starts before the founder approves the architecture (F) and the decisions marked "before Phase 1" in N.**

---

## K.1 Summary

| Phase | Result for the hotel | Hours | With 20% reserve |
|---|---|---:|---:|
| **0** Research and decisions | A signed provider and a proven technical route | 164 | 197 |
| **1** Core and direct bookings | Guests book on the hotel's own page; holds expire on time | 1,180 | 1,416 |
| **2** Channel foundation | Everything needed to connect an OTA, tested against a simulator | 2,202 | 2,642 |
| **3** Priority OTAs | Agoda, Airbnb, Expedia live, then Booking.com | 1,074 | 1,289 |
| **4** Advanced distribution | Google, allotments, more channels, packages, second provider | 1,172 | 1,406 |
| **5** Enterprise | Direct Agoda and Expedia, price suggestions, self-service | 1,776 | 2,131 |
| **Total** | | **7,568** | **9,081** |

**To four live OTAs (Phases 0–3): 4,620 hours, or 5,544 with reserve.** Without Booking.com it is 4,556, or 5,467 with reserve: leaving it out saves only its own 64 hours (P3-05), because all four OTAs use the same foundation and the same provider.

**Hotels with 50–200 rooms (N-19) come on top, in a separate track (§K.11):** 614 hours with reserve before the first such hotel, and up to 739 more on request. They are not in the table above.

### Assumptions behind every number

1. Working hours of **experienced engineers who already know this codebase**. Someone new needs 3–4 weeks first.
2. Each task includes its own automated tests and code review.
3. **Not included:** waiting for OTAs, the provider, PayFast, lawyers or banks; translation by a professional; hotel staff time beyond the tasks named; a move of the hosting region if N-15 calls for one.
4. Accuracy: ±30% for Phases 0–2, ±50% for Phases 3–4. **Phase 5 is an order of magnitude only.** Re-estimate at the start of each phase.
5. The hours are judgements from the task list below, not measurements.

### From hours to money

No hourly rates were given, so none are assumed. **Every USD 10 of average hourly cost adds about USD 55,000 for Phases 0–3** (5,544 hours) and USD 91,000 for all six. Multiply by your own rate.

### From hours to weeks

Assumed team: **2 backend, 1 frontend, 1 tester, half a designer, half a DevOps/security engineer, 1 product owner** (also covers hotel and finance), each with 30 productive hours a week. That is about six people. Phase 0 planned three to five.

| Order of work | Direct booking page | First OTA live at one hotel |
|---|---|---|
| **Recommended:** fix the core, build the page, then the channel engine while the page is finished | about week 17 | **about week 36** |
| Strictly one phase after another | about week 17 | about week 41 |
| Channels first, page started once the first OTA is live | about week 43 | about week 32 |
| Recommended order **plus** one backend engineer and one tester, and about 300 hours of Phase 2 screens moved after the first OTA | about week 17 | **about week 28** |
| Recommended order with only 1 backend, 1 frontend, half a tester | about week 22 | about week 62 |

The weeks count from the start of Phase 0 and include two weeks of stabilising per phase. They exclude outside waiting time. All four OTAs are live 8 to 11 weeks after the first.

---

## K.2 Order and dependencies

```mermaid
flowchart LR
  P0[Phase 0<br/>decisions, trial, contract] --> G[Core fixes<br/>P1-01 … P1-05]
  G --> D[Booking page<br/>P1-06 … P1-13]
  G --> E[Channel engine<br/>Phase 2]
  D -.shared: holds, prices.-> E
  E --> C{Provider<br/>certification}
  C --> A[Agoda<br/>one hotel]
  A --> A3[three hotels] --> X[Airbnb, Expedia] --> B[Booking.com<br/>through the provider]
  B --> P4[Phase 4] --> P5[Phase 5]
  D --> GO[Google free links]
  P0 --> AP[Agoda and Expedia<br/>applications] -.no promised date.-> P5
  P0 --> L[Local sites:<br/>one conversation each] -.only if one agrees.-> P4
```

**Hard gates.** No channel goes live before the five core fixes (P1-01 to P1-05: 272 hours) are in production and stable for two weeks. They also improve the hotel's daily work without any channel.

---

## K.3 Phase 0 — Research, access and decisions

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P0-01** Decisions N-01 to N-06 approved; provider quotes requested | – | – | – | – | – | 24 | 24 |
| **P0-02** Two-week technical trial on the provider's free test system: create a hotel, send 365 nights, receive, change, cancel and acknowledge a booking, measure limits | 40 | – | 8 | – | 4 | – | 52 |
| **P0-03** Provider contract and data-processing terms (C Q1–Q4) | – | – | – | – | 4 | 32 | 36 |
| **P0-04** Each Sunset property: extranet access, payment and payout settings, existing channel manager, contract terms (C Q6–Q8) | – | – | – | – | – | 16 | 16 |
| **P0-05** Open and re-read every ◆ source in C; update C | – | – | – | – | – | 8 | 8 |
| **P0-06** Baseline: OTA bookings, duplicates, oversells, cancellations and minutes of manual work per week | 8 | – | – | – | – | 12 | 20 |
| **P0-07** Send partner applications to Agoda and Expedia; ask PKWORLD, Bookme, Sastaticket and Trips.pk whether a hotel system can connect | – | – | – | – | – | 8 | 8 |
| **Total** | **48** | **0** | **8** | **0** | **8** | **100** | **164** |

| | |
|---|---|
| **Depends on** | Founder's approval of this package; hotel's extranet access |
| **Vendor cost** | None expected: Channex's test system is free (D §D.3) |
| **Risks** | Provider says no to Pakistan or to white-label use → trial with Su, then NextPax |
| **Testing** | Trial script: 365 nights sent; a test booking arrives, changes, cancels; repeated and lost messages; limits measured |
| **Accepted when** | Five conditions of D §D.6 met in writing; trial results documented; C updated from the live pages |
| **Exit decision** | Continue, change provider, or stop |

---

## K.4 Phase 1 — Core reservations and direct bookings

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P1-01** Find and clean duplicate OTA references; unique index; clear message at entry | 24 | 8 | 8 | – | – | 4 | 44 |
| **P1-02** Expiry worker for holds and options (every 30 s) | 24 | – | 8 | – | – | – | 32 |
| **P1-03** Outbox relay: scheduling, backoff, parked events, retention | 40 | – | 16 | – | – | – | 56 |
| **P1-04** Inventory events and movement ledger written inside `InventoryService`; move the one outside write in | 56 | – | 24 | – | – | – | 80 |
| **P1-05** Worker process: `ROLE=worker`, deployment, metrics, alarms | 16 | – | 4 | – | 40 | – | 60 |
| **P1-06** Property setting for out-of-service rooms; payment status shown separately | 24 | 16 | 12 | – | – | – | 52 |
| **P1-07** Public search, hold, guest details and confirm; publishable keys | 100 | – | 32 | – | 8 | – | 140 |
| **P1-08** Hosted booking page, English and Urdu, phone first | – | 140 | 32 | 40 | – | – | 212 |
| **P1-09** Pay at hotel; bank transfer with deadline | 32 | 16 | 12 | 4 | – | – | 64 |
| **P1-10** Online payment through PayFast: pay, confirm, late payment, refund | 80 | 16 | 32 | – | 16 | 8 | 152 |
| **P1-11** Website widget; one page for several properties | 16 | 48 | 12 | 8 | – | – | 84 |
| **P1-12** Abuse limits, load test, security review of public endpoints | 32 | – | 24 | – | 24 | – | 80 |
| **P1-13** Service messages and consent split for direct guests | 24 | 8 | 8 | 4 | – | – | 44 |
| **P1-14** Release management, staff training, guide in both languages | – | – | – | 8 | – | 72 | 80 |
| **Total** | **468** | **252** | **224** | **64** | **88** | **84** | **1,180** |

**Status of the core fixes (23 December 2026).** P1-01 to P1-05 were approved by the founder, built, tested and merged (pull request 224). They have been **live since 23 December 2026, 12:35 UTC**. The hard gate in §K.2 (two stable weeks in production) therefore ends **on 6 January 2027 at the earliest**. "Stable" means that Setup check shows no difference in the room counts and no stopped background work in that time. A difference starts the two weeks again once its cause is repaired.

| Task | What now happens | Left open |
|---|---|---|
| **P1-01** | A second live booking with the same OTA reference at the same hotel is refused, with a button that opens the first. The reference can be corrected on the booking page. References already entered twice are listed in Setup check | A person settles each old duplicate |
| **P1-02** | A hold gives its rooms back within about 30 seconds of its end. A hold with money on it, or being paid right now, stays; the night audit lists it | – |
| **P1-03** | Events are handed over every 5 seconds, in order for each booking, tried again after 10 s, 20 s, 40 s …, parked after eight failures, deleted 14 days after delivery | Nothing reads events yet: the first readers are P1-13 and the channel sender |
| **P1-04** | Every change to a night's room count is written down with its cause, booking and person, and announced with its dates, from inside `InventoryService` | Partitioning and roll-up, before the first large hotel |
| **P1-05** | Background jobs run in a `worker` process; job state, alarms in the log, `/metrics` | The AWS deployment needs a second service with `ROLE=worker` (another repository). Until then the one server runs the jobs itself. For alarms by email, `ALARM_EMAIL` must be set on the server. Setup check and the owners' daily email show them without any setting |

**What other work has already covered.** The hours in the table above were estimated before this and have **not** been reduced. Estimate P1-08, P1-10 and P1-12 again before Phase 1 is approved.

| Task | Already there (seen in the code on 23 December 2026) | Still missing |
|---|---|---|
| **P1-08** | A guest page for a booking that **already exists**: payments, map, house rules, changes the guest can ask for (#220) | The page where a **new** guest searches, chooses and books |
| **P1-10** | Asking for an online deposit, by hand or automatically, with a reminder; the message from the gateway is checked; the money goes on the bill (#222, #223, #226) | The connection to PayFast is written and was tried in its sandbox; a message sent by PayFast's own server is still to be tried on a public test copy. PayFast has no API for refunds: they are made in its portal |
| **P1-12** | Limits on how often the public guest pages can be called | Load test and security review of search and booking |
| **P1-06, P1-07, P1-09, P1-11, P1-13** | Not checked in detail again. There is still **no** public search or booking address, which P1-07 needs | As planned |

| | |
|---|---|
| **Requirements** | CHM-INV-001…003, 005…008, 011…015 · CHM-RATE-001, 002, 008, 011 · CHM-SYNC-001 · CHM-RES-001, 002, 013 · CHM-BE-001…007, 009…011 · CHM-PAY-008 · CHM-RPT-004 · CHM-NOT-002 |
| **Depends on** | Phase 0 decisions. **P1-10 waits for PayFast's documentation**; the page launches with *pay at hotel* and *bank transfer* and does not wait for it. |
| **Vendor cost** | PayFast fees (not known yet); one extra small server process |
| **Risks** | Changing the counting code of a live hotel → the arithmetic itself was not changed, only what is written beside it, so there is no second set of counts to run side by side (as an earlier version of this plan said). Instead the counts are compared with the bookings every hour, and a difference raises an alarm. Duplicate references in real data → a person decides each case. |
| **Testing** | L scenarios 1, 5, 7, 16, 18; load test of search and hold; accessibility and Urdu check |
| **Accepted when** | 12 guests on 3 rooms give 3 bookings · an expired hold frees its room within 60 s · events reach their reader within 10 s (95%) · no difference in the nightly count check for 14 days |
| **Go-live** | Creek first, two weeks, then all. Way back: turn the page off; for the core fixes, put the previous version back. It runs on the upgraded database (tried on 23 December 2026: booking and cancelling work). |

---

## K.5 Phase 2 — Channel foundation

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P2-01** Catalogue tables; replace fixed source lists | 40 | 8 | 12 | – | – | – | 60 |
| **P2-02** Connections, credentials, routing, states, permissions, three new roles | 56 | 16 | 20 | – | 12 | – | 104 |
| **P2-03** Mapping versions, checks, rollback | 64 | – | 24 | – | – | – | 88 |
| **P2-04** Price rules, floors and ceilings, tax mode, channel restrictions, cut-off time | 64 | – | 24 | – | – | – | 88 |
| **P2-05** Outbound engine: collect, compare, send, retry, circuit breaker, full sync, emergency stop | 128 | – | 48 | – | – | – | 176 |
| **P2-06** Channex adapter | 100 | – | 32 | – | 8 | – | 140 |
| **P2-07** Provider simulator and contract tests | 48 | – | 40 | – | – | – | 88 |
| **P2-08** Inbound engine: raw store, routing, revisions, import, change, cancel, quarantine | 140 | – | 64 | – | 8 | – | 212 |
| **P2-09** Who collects the money; expected commission; automatic move to OTA receivables | 48 | 12 | 20 | – | – | 16 | 96 |
| **P2-10** Oversell cases and worklist | 32 | 32 | 16 | 8 | – | 4 | 92 |
| **P2-11** Reconciliation of bookings and availability | 48 | 16 | 20 | – | – | – | 84 |
| **P2-12** Health, alerts, escalation, test probe | 44 | 12 | 14 | – | 8 | – | 78 |
| **P2-13** Channel screens: overview, wizard, mapping, health, sync problems, booking inbox | – | 200 | 48 | 64 | – | – | 312 |
| **P2-14** Availability calendar and rate grid with basic bulk change | 48 | 100 | 24 | 24 | – | – | 196 |
| **P2-15** Platform console: provider keys, unroutable messages, provider health | 32 | 24 | 12 | 4 | 8 | – | 80 |
| **P2-16** Penetration test, fixes, isolation suite | 24 | – | 16 | – | 56 | – | 96 |
| **P2-17** Dashboards, runbooks, restore and key-rotation rehearsals | 8 | – | 8 | – | 48 | 8 | 72 |
| **P2-18** Provider certification tests | 24 | – | 16 | – | – | – | 40 |
| **P2-19** Product management, documentation | – | – | – | – | – | 100 | 100 |
| **Total** | **948** | **420** | **458** | **100** | **148** | **128** | **2,202** |

| | |
|---|---|
| **Requirements** | CHM-OTA-001…007, 009 · CHM-MAP-001…005 · CHM-SYNC-002…011 · CHM-RES-003…010, 012 · CHM-INV-004, 010 · CHM-RATE-003…007, 010 · CHM-PAY-001…004 · CHM-UX-001…006 · CHM-NOT-001 · CHM-SEC-001…005 · CHM-RPT-003 |
| **Depends on** | P1-01 to P1-05 in production; provider contract |
| **Vendor cost** | USD 130 a month from the provider's production account; outside penetration test (**get a quote**) |
| **Risks** | Hidden provider limits → measured in P0-02. The import path breaking staff bookings → separate path, existing tests must stay green. Too many screens at once → overview, wizard, booking inbox and sync problems first. |
| **Testing** | All 20 scenarios against the simulator; isolation suite; 24-hour run with random faults; penetration test |
| **Accepted when** | Provider certification passed · no wrong count after the 24-hour fault run · no high security finding open · restore, key change and emergency stop rehearsed |
| **Go-live** | No hotel yet. Released switched off. |

---

## K.6 Phase 3 — Priority OTAs

**Order decided by the founder on 23 December 2026: Agoda first, Booking.com last** (N-08). Before that, Booking.com was first. The hours of the phase do not change: the first channel carries the extra work of watching and close support (P3-01, P3-02), whichever it is.

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P3-01** Agoda at one property: watch-only, then live, two weeks of close support | 24 | 8 | 16 | – | 8 | 40 | 96 |
| **P3-02** Agoda at the other two properties | 8 | – | 8 | – | – | 24 | 40 |
| **P3-03** Airbnb: sign-in flow, single-unit rooms, listings | 48 | 16 | 20 | 4 | – | 12 | 100 |
| **P3-04** Expedia and Hotels.com | 24 | – | 16 | – | – | 16 | 56 |
| **P3-05** Booking.com at all three, through the provider | 24 | – | 16 | – | – | 24 | 64 |
| **P3-06** Other currencies and stored exchange rates | 32 | 8 | 12 | – | – | 4 | 56 |
| **P3-07** Virtual cards: record, remind, reconcile (charged outside Stay360) | 24 | 16 | 12 | – | 8 | 4 | 64 |
| **P3-08** Statement layouts per OTA; payouts expected and received | 56 | 20 | 20 | – | – | 16 | 112 |
| **P3-09** No-show reporting and tasks; commission on fees | 32 | 12 | 12 | – | – | 4 | 60 |
| **P3-10** Connectivity and channel profitability reports | 56 | 40 | 20 | 8 | – | 8 | 132 |
| **P3-11** iCal for single-unit rooms | 40 | 8 | 16 | – | – | – | 64 |
| **P3-12** OTA guest messages: read and answer | 40 | 24 | 12 | 8 | – | – | 84 |
| **P3-13** Daily check of rooms and rates on the channel | 16 | – | 6 | – | – | – | 22 |
| **P3-14** Product management, training, on-call | – | – | – | – | 24 | 100 | 124 |
| **Total** | **424** | **152** | **186** | **20** | **40** | **252** | **1,074** |

**What this order means for the front desk.** Until Booking.com is connected, staff close and open rooms there by hand, as today, while Agoda is updated by Stay360. Two rules follow:

- **Every booking from Agoda, Airbnb or Expedia that takes the last room creates a task: "close this night on Booking.com".** This reminder is new and **not in the hours above**; estimate it at the start of Phase 2. The hotel can also hold back one room on busy nights (N-09).
- **The baseline (P0-06) decides whether the order stays.** If Booking.com brings most of Sunset's OTA bookings, connecting it saves staff the most typing and removes the largest risk of a double booking. Then P3-05 should move up; that changes no hours.

**Local sites.** None publishes a way to connect a hotel system (C §C.5), so nothing is planned for them yet beyond the conversations in P0-07. There are two ways forward: a site already works with the provider, or it agrees in writing to connect to Stay360. In the second case the partner API (P5-06, 188 hours) comes forward from Phase 5 to Phase 4; the total stays the same.

**How each channel starts**

| Step | Length | Rule to continue |
|---|---|---|
| 1. **Watch only** | 5–7 days | Bookings are read and compared with what staff enter by hand; nothing is sent. Every booking matched. |
| 2. **Live, close support** | 14 days | Someone from the team checks twice a day. No oversell caused by Stay360; no wrong price; delivery target met. |
| 3. **Normal** | – | Staff handle it; next hotel or channel |

| | |
|---|---|
| **Requirements** | CHM-OTA-008 · CHM-MAP-006 · CHM-RATE-009 · CHM-RES-011 · CHM-PAY-005…007 · CHM-RPT-001, 002 · CHM-NOT-003 |
| **Depends on** | Phase 2 accepted; each hotel's extranet admin present; payout settings known (C Q6) |
| **Vendor cost** | **USD 151 a month** for three hotels; optional guest chat USD 7 a hotel |
| **Risks** | OTA delays a property's approval → start with the other hotels. Wrong mapping → sample price and test change checked by two people. Staff still typing bookings in → the unique reference refuses the second. |
| **Testing** | Real test bookings, one per rate and room type, cancelled within the free period; one full payout checked per channel |
| **Accepted when** | 30 days with: 99.5% of bookings saved within 5 min of the provider making them available · no duplicate · every oversell explained · first commission statement matched |
| **Way back** | Pause, close dates in the extranet, continue by hand. Tested in step 1. |

---

## K.7 Phase 4 — Advanced distribution

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P4-01** Google free booking links through a listed provider | 32 | 8 | 16 | – | – | 16 | 72 |
| **P4-02** Allotments for channels, companies and wholesalers | 64 | 32 | 28 | 8 | – | – | 132 |
| **P4-03** Trip.com, Vrbo and one more channel through the provider | 48 | – | 32 | – | – | 24 | 104 |
| **P4-04** Full bulk editing, promotions, promo codes, packages | 88 | 72 | 36 | 16 | – | – | 212 |
| **P4-05** WhatsApp Business: templates, opt-in, sending | 56 | 20 | 16 | 4 | 4 | 8 | 108 |
| **P4-06** Before-arrival, upgrade, feedback and repeat-stay messages | 32 | 16 | 12 | 8 | – | 8 | 76 |
| **P4-07** **Second provider adapter**, proving the exit | 100 | – | 40 | – | 4 | 8 | 152 |
| **P4-08** Descriptions and photos sent to channels | 64 | 32 | 20 | 8 | – | – | 124 |
| **P4-09** Tools to migrate a hotel from another channel manager | 40 | 16 | 16 | 4 | – | 16 | 92 |
| **P4-10** Product management, support set-up | – | – | – | – | – | 100 | 100 |
| **Total** | **524** | **196** | **216** | **48** | **8** | **180** | **1,172** |

| | |
|---|---|
| **Requirements** | CHM-INV-009 · CHM-RATE-007 (full), 013 · CHM-BE-008 · CHM-NOT-004, 005 · CHM-RPT-002 |
| **Depends on** | Phase 3 stable 30 days; booking page live (Google); WhatsApp Business account approved |
| **Vendor cost** | Second provider's test or production fee (quote); WhatsApp fee per message (Meta's rate card); Google links free, Google Ads optional |
| **Risks** | Google finds prices that differ from the page → daily price check. The second provider proves costlier than thought → decide from its quote. |
| **Testing** | Every L scenario repeated against the second provider; bulk change and promotion tests; consent and opt-out tests for each message template |
| **Accepted when** | One hotel moves between providers in the test system without losing or doubling a booking · allotments release on time · price accuracy accepted by Google |
| **Go-live** | Each item on its own switch, one hotel first, 14 days of watching. Way back: turn the switch off. |

---

## K.8 Phase 5 — Enterprise

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **P5-01** Direct Agoda connection and certification | 200 | – | 80 | – | 16 | 24 | 320 |
| **P5-02** Direct Expedia connection and certification | 240 | – | 96 | – | 24 | 24 | 384 |
| **P5-03** Price suggestions with approval | 160 | 48 | 40 | 16 | – | 24 | 288 |
| **P5-04** Self-service sign-up, plans and billing for new hotels | 120 | 80 | 40 | 24 | 8 | 24 | 296 |
| **P5-05** Second region, scale test to 1,000 hotels | 40 | – | 40 | – | 100 | – | 180 |
| **P5-06** Public partner API | 100 | 16 | 32 | 8 | 16 | 16 | 188 |
| **P5-07** Product management | – | – | – | – | – | 120 | 120 |
| **Total** | **860** | **144** | **328** | **48** | **164** | **232** | **1,776** |

| | |
|---|---|
| **Requirements** | CHM-RATE-012 and new requirements written at the start of the phase |
| **Depends on** | The test in D §D.7 for direct connections; Agoda and Expedia approval |
| **Vendor cost** | OTA fees not published; second region |
| **Risks** | Building for volume that does not come → each item needs its own business case. Expedia may ask for a yearly card security certificate, which is not in P5-02 (D §D.7) |
| **Testing** | Agoda and Expedia certification tests; scale test; every L scenario repeated against each direct adapter |
| **Accepted when** | Agoda's certification passed and 2–3 pilot hotels live; scale test at 1,000 simulated hotels meets the targets in L |
| **Go-live** | Hotels move to a direct connection one at a time, using WF-25. Way back: choose the provider again in the extranet. |

**Price suggestions** need at least 12 months of clean data by channel. With 27 rooms there is too little to learn from. Start with simple rules a person can read ("fewer than 2 rooms left: +10%, needs approval").

**Not estimated:** a direct Booking.com connection, because it cannot be started (C §C.2).

---

### Where this roadmap differs from the brief's list

| Brief | Here | Why |
|---|---|---|
| Channel profitability, Phase 4 | Phase 3 (P3-10) | Needed to judge the first channels |
| Managing several hotels, Phase 4 | Phases 1–3 | Sunset has three |
| Not in the brief | Track for hotels with 50–200 rooms (§K.11) | Founder's choice of customers, N-19 |
| Advanced restrictions, Phase 4 | Phase 2 (P2-04) | Most exist already |
| Bulk rates, Phase 4 | Basic in Phase 2, full in Phase 4 | Daily work needs the basic form |
| Revenue-management systems, Phase 4 | Phase 5, **not estimated** | They use the same approval route as P5-03; no hotel has asked yet |
| Forecasting, Phase 5 | Part of P5-03 | A simple forecast exists; a better one needs 12 months of channel data |
| Several countries, Phase 5 | **Not estimated** | Tax, invoice and language rules depend on the first country chosen |

---

## K.9 Risk register

| # | Risk | Likelihood | Effect | Response | Owner |
|---|---|---|---|---|---|
| 1 | Provider will not serve Pakistan or white-label use | Medium | Stops Phase 2 | Ask first; two alternatives | Product |
| 2 | Core changes disturb a live hotel | Low | High | Hourly comparison of counts and bookings, previous version stays usable, staging first | Backend lead |
| 3 | Booking written to the wrong tenant | Very low | Very high | J §J.2, isolation suite, penetration test | Security |
| 4 | Wrong price sent to every channel | Low | High | Floors, preview, second person, emergency stop | Revenue |
| 5 | Provider outage in high season | Medium | Medium | Buffer on busy nights, alerts, extranet steps | Operations |
| 6 | Payment company documentation late | High | Medium | Page starts without online payment | Product |
| 7 | OTA terms forbid deposit links | Medium | Medium | Read contracts before Phase 3 (N-14) | Founder |
| 8 | Tax treatment of OTA-collected stays wrong | Medium | High | Adviser confirms before the first such booking | Finance |
| 9 | Team smaller than assumed | High | Later dates | Cut screens, not safety work | Founder |
| 10 | Only three hotels: too little volume for a business | Medium | High | Two outside pilot hotels by the end of Phase 3 (M) | Founder |
| 11 | Hosting must move out of Mumbai (AUD-D12, N-15) | Medium | Medium | Decide in Phase 0; estimate separately; move before Phase 3 | Founder |
| 12 | Larger hotels ask for more and more special functions | High | Channel work slips | Gates in §K.11; build on request only when two ask or one pays | Founder |
| 13 | The first larger installation fails in public | Medium | High: the market is small and talks | Start with 50–100 rooms, two rehearsals, 7 days side by side, a way back | Product |

---

## K.10 What must not be cut to save time

The five core fixes · the isolation suite · the import path that never refuses a sold booking · the activation check · watch-only week · emergency stop · restore rehearsal.

**What can wait:** profitability charts, bulk editing beyond the basics, platform console (work from runbooks), guest messaging, iCal, Expedia.

---

## K.11 Track for hotels with 50–200 rooms

Decision N-19. **Separate from the phases, with its own gates**, so that it cannot delay the OTAs unnoticed. Accuracy ±50%: no lock maker's interface and no hotel's old data has been seen yet.

### Must have, before the first hotel with 50–100 rooms

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **LH-01** Meetings with Avari and 5 to 7 independent hotels; findings; letters of interest | – | – | – | – | – | 48 | 48 |
| **LH-02** Load test with 250 rooms and 60 staff, night audit included; fix what is slow | 32 | 40 | 32 | – | 8 | – | 112 |
| **LH-03** Take-over of future bookings, groups, company balances and open bills; trial run and comparison | 48 | 12 | 24 | – | – | 32 | 116 |
| **LH-04** Door locks of one maker, through a small program at the front desk (F §F.14) | 72 | 24 | 32 | 4 | 16 | – | 148 |
| **LH-05** Support day and night: rota, escalation, status page, service agreement | 8 | – | – | – | 32 | 48 | 88 |
| **Total** | **160** | **76** | **88** | **4** | **56** | **128** | **512** |

### On request: when two hotels ask, or one pays

| Task | Backend | Frontend | QA | Design | DevOps, security | Product, finance | Total |
|---|---:|---:|---:|---:|---:|---:|---:|
| **LH-06** Staff sign in with the company account (OpenID Connect, then SAML) | 40 | 8 | 16 | – | 8 | – | 72 |
| **LH-07** Telephone system: calls on the bill, line opened at check-in and closed at check-out | 48 | 8 | 20 | – | 4 | – | 80 |
| **LH-08** Event sales: enquiry, menus, several halls, deposits, event sheet, one bill. Extends today's hall hire. | 120 | 120 | 48 | 24 | – | 16 | 328 |
| **LH-09** Travel-agent systems (GDS) through a specialist company | 40 | 8 | 16 | – | – | 24 | 88 |
| **LH-10** Answers and evidence for a buyer's security review | – | – | – | – | 24 | 24 | 48 |
| **Total** | **248** | **144** | **100** | **24** | **36** | **64** | **616** |

| | |
|---|---|
| **Hours with 20% reserve** | Must have **614** · on request **739** · together **1,354** |
| **Requirements** | CHM-LRG-001…008 |
| **Moved forward on request** | P4-02 allotments for companies and wholesalers (132 hours, already in Phase 4) |
| **Vendor cost** | Lock maker's licence and test equipment, GDS company's fees: **get quotes**; none found |
| **Depends on** | LH-02 to LH-05 start only with a signed pilot. LH-04 needs the lock maker's documents and a test encoder. |
| **Accepted when** | The first hotel has run 60 days: night audit within 30 minutes · opening balances agreed by its accountant · no check-in stopped by a lock or network fault · every serious fault answered within 30 minutes |
| **Way back** | The old system stays readable for 90 days. Within the 7 days side by side, the hotel can return to it. |

### When

| Order (N-20) | First hotel with 50–100 rooms | First OTA at Sunset |
|---|---|---|
| **After the four OTAs (recommended)** | about week 51–54 | about week 36 |
| Straight after the booking page | about week 24, without OTAs | about week 41 |

The must-have work takes the same team about five weeks. **LH-01 starts now**; it needs no code. Until the pilot is signed, nothing else in this track is built.
