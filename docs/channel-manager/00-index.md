# Stay360 Channel Manager — Blueprint

**Status: DRAFT FOR APPROVAL · 22 December 2026 · no production code written.** Decided so far, both on 23 December 2026: N-02, product for sale; N-19, first larger customers are Avari and independent hotels with 50–200 rooms (M §M.9, K §K.11).
Answers the master brief, Parts 1–25. Start with **A** (6 minutes), then the decisions in **N**.

---

## 1. Documents

| | Document | For | Answers |
|---|---|---|---|
| **A** | [Executive strategy](A-executive-strategy.md) | Founder | What do we do, why, what does it cost? |
| **B** | [Audit of the present system](B-system-audit.md) | Founder, engineers | What exists, what is broken? |
| **C** | [OTA connectivity research](C-ota-connectivity-research.md) | Founder, product | Which OTAs can be reached, and how? |
| **D** | [Build, buy or hybrid](D-build-buy-hybrid.md) | Founder | Which route and which provider? |
| **E** | [Functional requirements](E-functional-requirements.md) | Product, engineers, testers | What must it do? |
| **F** | [Architecture and data model](F-architecture-data-model.md) | Engineers | How is it built? |
| **G** | [Journeys and screens](G-journeys-screens.md) | Designers, frontend | What do people see? |
| **H** | [Workflows](H-integration-workflows.md) | Engineers, hotel staff (§H.8) | What happens step by step? |
| **I** | [Money and commission](I-financial-commission.md) | Accountant, engineers | How are OTA payments recorded? |
| **J** | [Security and reliability](J-security-reliability.md) | Engineers, security | Who may do what; what if it fails? |
| **K** | [Roadmap](K-roadmap.md) | Founder, project lead | In which order, with how many hours? |
| **L** | [Test plan](L-qa-acceptance.md) | Testers | When is it good enough? |
| **M** | [Commercial strategy](M-commercial-strategy.md) | Founder, sales | What do we charge, whom do we partner with? |
| **N** | [Decision register](N-founder-decisions.md) | **Founder** | What must you decide? |

---

## 2. What must happen before code is written

1. Founder answers N, at least N-01, N-03 to N-07, N-15 and N-18. (N-02 is answered.)
2. Founder approves the architecture (F).
3. The provider confirms the five conditions in D §D.6.

The core fixes P1-01 to P1-05 are useful whatever is decided about channels. **They were approved on 23 December 2026 and are built on the working branch, not deployed** (status: K §K.4). Nothing else has been approved.

---

## 3. Where each part of the brief is answered

| Part of the brief | Document |
|---|---|
| 1 Business context | A, M |
| 2 System audit | B |
| 3 OTA and channel research | C |
| 4 Build, buy, hybrid | D |
| 5 Inventory and availability engine | F §F.3–F.4, E §E.1 |
| 6 Synchronization | F §F.6–F.8, F.11; E §E.5; H WF-09…12, 20, 21 |
| 7 Channel mapping | F §F.3.7, E §E.4, G S2–S3, H WF-01…08 |
| 8 Rates and revenue | F §F.5, E §E.2, G S5–S6, I §I.6 |
| 9 Central reservation system | F §F.3.8 (statuses), F.6; E §E.6; H WF-12…17 |
| 10 Booking engine, website, mobile | F §F.9.3, E §E.7, H WF-05, 06, 16 |
| 11 Payments and commission | I, H WF-22, 23 |
| 12 Overbooking | H §H.8 (procedure), §H.9 (safeguards), WF-19; F §F.4 |
| 13 Interface | G |
| 14 Connection health | F §F.3.8, J §J.7–J.9, G S9, S11 |
| 15 Several tenants and hotels | J §J.1–J.3, L §L.5 |
| 16 Reports | I §I.7–I.8 |
| 17 Guest communication | G §G.8, E §E.11 |
| 18 Security and privacy | J |
| 19 Data model | F §F.3, F.8–F.12; B §B.4 (reuse) |
| 20 Workflows | H |
| 21 Roadmap | K |
| 22 Tests | L |
| 23 Commercial model | M |
| 24 Deliverables A–N | This folder |
| *Not in the brief:* hotels with 50–200 rooms | M §M.9, K §K.11, E §E.14, F §F.14 |
| 25 Non-negotiable requirements | Section 4 below |

---

## 4. The 17 non-negotiable requirements

| # | Principle | Where designed | Requirement | Proven by |
|---:|---|---|---|---|
| 1 | One authoritative inventory and reservation system | `inventory_day`; F §F.1, F.4 | CHM-INV-001 | TC-03 |
| 2 | No separate inventory for website and mobile | Same transaction, same table; F §F.9.3 | CHM-INV-001, BE-002 | TC-05 |
| 3 | Strong overbooking prevention | H §H.9, F §F.4 | CHM-INV-002, 010, 011 | TC-01, 04, 06 |
| 4 | Idempotent reservation processing | Unique keys and revision check; F §F.6.3 | CHM-RES-002, 005 | TC-02, 11 |
| 5 | Durable and auditable synchronization | Queues in the database; F §F.7 | CHM-SYNC-001 | TC-06, 10 |
| 6 | Reliable retries and reconciliation | F §F.7, H WF-20, 21 | CHM-SYNC-004, 008, 009 | TC-09, 10, 20 |
| 7 | Approved OTA access only | C §C.8, D | CHM-OTA-002 | Release review |
| 8 | Secure isolation of tenants | J §J.2 | CHM-INV-015, OTA-004 | TC-18, TC-ISO |
| 9 | Configurable room and rate mapping | F §F.3.7, G S3 | CHM-MAP-001…006 | TC-12 |
| 10 | Bookings, payments and payouts kept apart | F §F.3.8, I §I.1–I.3 | CHM-RES-010, PAY-001, 002, 007 | TC-16, 17 |
| 11 | Simple interfaces for hotel staff | G §G.4–G.6 | CHM-UX-002, 003, 006 | L §L.8, hotel acceptance |
| 12 | Administration separate from daily work | G §G.1 | CHM-UX-001 | End-to-end tests per role |
| 13 | Accurate financial and operational reports | I §I.7–I.8 | CHM-RPT-001 | TC-17, hand-calculated data set |
| 14 | Complete traceability of changes | Movement rows, history, audit; F §F.3.3 | CHM-INV-012, SEC-005 | Movement rows re-add to the count |
| 15 | No hidden assumptions about OTA access | C §C.1, C.9; A §A.7 | CHM-OTA-001 | P0-05 |
| 16 | No false claim of real-time updates | G §G.4, L §L.6, M §M.7 | CHM-SYNC-006, UX-005 | Text review; TC-09 |
| 17 | No production code before approval | Section 2 above | – | This package contains none |

---

## 5. What this changes in the Phase 0 design

| Phase 0 | Change |
|---|---|
| **D-09** Events with BullMQ and Redis | PostgreSQL queues first (N-07) |
| **D-14** Channel manager deferred, provider first | *Provider first* is confirmed. The start is earlier than release R3 (month 18+). |
| **D-16** AWS in the Middle East, not India | Unchanged, but the deploy workflows point to Mumbai (B AUD-D12, N-15) |
| `09` §4.18 Reading OTA confirmation e-mails | Dropped (C §C.8) |
| `09` §4.8 Deposit link to every OTA guest | Off until each OTA's terms are read (N-14) |
| Moving a guest to another hotel, planned for R3 | A procedure and a screen come with the first channel (H §H.8) |

If these are approved, the Phase 0 decision register should be updated. This package has not touched it.

---

## 6. Evidence and its limits

- **Code:** read at commit `ec4f63f`; findings AUD-D01 to D04 and D10 to D12 re-checked at `67ced7d`. The tests were read, not run.
- **OTA and provider facts:** read through a search index, not on the live pages. Labels and dates are in C §C.1. Pages marked ◆ must be opened before a contract is signed (P0-05).
- **Legal, tax and card rules:** items marked ⚖ need a local professional.
- **Hours, prices, targets:** estimates and proposals, with assumptions stated beside them.

**Identifiers:** `AUD-` finding (B) · `CHM-` requirement (E) · `WF-` workflow (H) · `P1-` task, `LH-` task for larger hotels (K) · `TC-` test (L) · `N-` decision (N).
