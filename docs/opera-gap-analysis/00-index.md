# Stay360 against OPERA Cloud: gap analysis and readiness roadmap

**Status, 26 December 2026:** an analysis, not a plan anyone has approved. It reads the code at commit `8416ded` (#242): 124 database migrations, 794 API routes, the staff app and the guest pages. The test suite was not run for it. The OPERA Cloud side is the feature overview the founder prepared, in 30 areas, and Oracle's Property Management data sheet, which added 25 features checked against the code on 26 December 2026 ([review](02-property-management-datasheet-review.md)).

**Updated 29 December 2026:** the register now counts Phase 1 Track A, Phase 2's Track D and events (F1), all merged ([PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) the last), and the work main shipped on its own since this analysis: each branch's booking page where guests book direct (PRs 258, 259 and 260), payroll (PR 265) and each business's own currency (PR 267). **31 December 2026:** staff attendance and leave (Phase 3 G1) are built, and so are linen and laundry (G2): the hotel's linen with its laundry batches, and guest laundry tickets charged to the bill. **1 January 2027:** electricity and utilities (G3) are built: meters, readings, and use and cost per occupied room. So are purchase orders (G4): approval, goods received into stock, and the supplier's bill checked against both. So are staff targets and incentives (G5): the owner's rules, a monthly statement, and the approved amounts in the pay run. So are management insights (G6): each morning a short written account of what changed at every branch and what stands out. So is the revenue manager (G7): suggested prices for the next 90 nights with their reasons, which a manager accepts, changes or turns down. That finishes Track G. Together they take the founder's Priority 3 list from 52% to 76%.

Stay360 covers **86%** of OPERA Cloud's functional scope today (areas 2–30, 538 features; 72% when this analysis was made on 26 December 2026). If every item planned for each phase is delivered, that becomes 89% after Phase 1, 91% after Phase 2 and 100% after Phase 3.

The same register drives a dashboard (private to its owner until shared): https://claude.ai/artifact/CZ5oChtqnLM9CQk9KWsQbU

## Files

| File | What it is |
|---|---|
| [register.csv](register.csv) | Every feature: area, status, evidence in the Stay360 code, gap or action, phase, tier, rough size. One row per feature; `id` is area.feature |
| [01-phase-1-plan.md](01-phase-1-plan.md) | Phase 1 in work packages: order, gates, what done means, and progress |
| [02-property-management-datasheet-review.md](02-property-management-datasheet-review.md) | Oracle's OPERA Cloud Property Management data sheet matched to the register; the 25 features it added |
| [03-phase-2-plan.md](03-phase-2-plan.md) | Phase 2 in work packages: what can start now, what waits for a gate or a request, what done means, and progress |
| [04-phase-3-plan.md](04-phase-3-plan.md) | Phase 3 for the founder's Priority 3 list (area 31): what can be built now, what waits for a provider, and progress |
| 00-index.md | This summary. Every figure below is worked out from `register.csv` |

## How a feature is judged

| Status | Meaning | Score |
|---|---|---:|
| Completed | Enforced in code and reachable from a screen or API today | 100 |
| Requires improvement | Built end to end, but with a known defect or below what an enterprise buyer expects | 75 |
| Partially completed | Some of the feature exists; named parts are missing | 50 |
| Missing | Nothing in the code | 0 |
| Requires integration | Needs an outside system or provider (OTA, gateway, door lock, PBX) before it can work | 0 |

An area's score is the average of its features' scores, each feature counting the same. "After Phase n" assumes every item planned for that phase and the ones before it is completed. Area 1 (OPERA products mapped to Stay360 modules) restates the other areas, and area 31 (the founder's Priority 3 list) goes beyond OPERA, so neither is in the headline score.

**Tier** keeps a small hotel simple. *Core* reaches every hotel. *Optional* ships switched off until a property turns it on, as Revenue Protect and automatic deposit requests already do. *Enterprise* appears only for chains and large hotels.

**Size** is a rough estimate for one engineer: S under a week, M 2–4 weeks, L 1–2 months, XL over 2 months. It is for planning, not a quote.

## Headline

| Features (areas 2–30) | Completed | Requires improvement | Partially completed | Missing | Requires integration |
|---:|---:|---:|---:|---:|---:|
| 538 | 451 | 1 | 24 | 38 | 24 |

## Score by area

| Area | Founder priority | Features | Completed | Improve | Partial | Integration | Missing | Today | After P1 | After P2 | After P3 |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 1. Product ecosystem | P1 | 11 | 4 | 1 | 6 | 0 | 0 | 70% | 80% | 95% | 100% |
| 2. Management dashboard | P1 | 18 | 17 | 0 | 0 | 0 | 1 | 94% | 94% | 94% | 100% |
| 3. Property configuration | P1 | 20 | 15 | 1 | 3 | 0 | 1 | 86% | 86% | 92% | 100% |
| 4. Reservation management | P1 | 31 | 31 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 5. Room availability and inventory | P1 | 18 | 17 | 0 | 0 | 0 | 1 | 94% | 100% | 100% | 100% |
| 6. Front desk management | P1 | 28 | 26 | 0 | 0 | 2 | 0 | 93% | 93% | 93% | 100% |
| 7. Guest profile and CRM | P1 | 22 | 20 | 0 | 1 | 0 | 1 | 93% | 93% | 93% | 100% |
| 8. Rate and pricing management | P1 | 27 | 25 | 0 | 1 | 1 | 0 | 94% | 94% | 100% | 100% |
| 9. Packages and additional services | P2 | 17 | 13 | 0 | 1 | 0 | 3 | 79% | 79% | 82% | 100% |
| 10. Channel manager and distribution | P1 | 17 | 1 | 0 | 1 | 2 | 13 | 9% | 82% | 94% | 100% |
| 11. Corporate and travel agency management | P2 | 15 | 14 | 0 | 0 | 0 | 1 | 93% | 93% | 93% | 100% |
| 12. Housekeeping management | P1 | 28 | 28 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 13. Maintenance management | P1 | 12 | 12 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 14. Guest services and concierge | P1 | 14 | 14 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 15. Billing and cashiering | P1 | 30 | 26 | 0 | 2 | 2 | 0 | 90% | 90% | 97% | 100% |
| 16. Accounts receivable | P2 | 16 | 16 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 17. Deposit, cancellation and no-show management | P1 | 19 | 18 | 0 | 1 | 0 | 0 | 97% | 100% | 100% | 100% |
| 18. Night audit and end-of-day | P1 | 18 | 17 | 0 | 1 | 0 | 0 | 97% | 97% | 97% | 100% |
| 19. Group and block management | P2 | 24 | 21 | 0 | 0 | 0 | 3 | 88% | 88% | 88% | 100% |
| 20. Sales CRM and pipeline | P2 | 15 | 11 | 0 | 1 | 0 | 3 | 77% | 77% | 77% | 100% |
| 21. Events, weddings and banquets | P2 | 20 | 15 | 0 | 1 | 0 | 4 | 78% | 78% | 78% | 100% |
| 22. Digital guest experience | P2 | 13 | 9 | 0 | 1 | 3 | 0 | 73% | 85% | 85% | 100% |
| 23. Loyalty and membership | P2 | 15 | 15 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 24. Guest engagement and upselling | P2 | 9 | 7 | 0 | 0 | 0 | 2 | 78% | 78% | 78% | 100% |
| 25. Management reports | P2 | 16 | 14 | 0 | 2 | 0 | 0 | 94% | 94% | 97% | 100% |
| 26. Reporting capabilities | P2 | 14 | 11 | 0 | 1 | 0 | 2 | 82% | 82% | 86% | 100% |
| 27. Multi-property and chain management | P1 | 16 | 13 | 0 | 1 | 0 | 2 | 84% | 84% | 84% | 100% |
| 28. User management and security | P1 | 16 | 15 | 0 | 1 | 0 | 0 | 97% | 97% | 100% | 100% |
| 29. Mobile operations | P1 | 9 | 9 | 0 | 0 | 0 | 0 | 100% | 100% | 100% | 100% |
| 30. APIs and third-party integrations | P2 | 21 | 1 | 0 | 5 | 14 | 1 | 17% | 33% | 43% | 100% |
| 31. Stay360 differentiators (your Priority 3) | P3 | 25 | 17 | 0 | 4 | 2 | 2 | 76% | 78% | 94% | 100% |

## Score by OPERA section (areas 2–30)

| Section | Features | Today | After P1 | After P2 | After P3 |
|---|---:|---:|---:|---:|---:|
| A. Core PMS | 137 | 94% | 95% | 96% | 100% |
| B. Revenue and commercial | 76 | 72% | 88% | 93% | 100% |
| C. Housekeeping and operations | 54 | 100% | 100% | 100% | 100% |
| D. Finance and accounting | 83 | 95% | 96% | 98% | 100% |
| E. Sales, events and banquets | 59 | 81% | 81% | 81% | 100% |
| F. Guest experience and loyalty | 37 | 85% | 89% | 89% | 100% |
| G. Reporting and BI | 30 | 88% | 88% | 92% | 100% |
| H. Enterprise and technology | 62 | 67% | 73% | 77% | 100% |

## Roadmap

The windows are a proposal. They depend on the size of the team and on the founder decisions still open for the channel manager ([N](../channel-manager/N-founder-decisions.md)); that blueprint alone estimates 4,620 hours to four live OTAs ([K §K.1](../channel-manager/K-roadmap.md)).

| Phase | Window | Theme | Items (areas 2–31) | Core | Optional | Enterprise | S | M | L | XL | Measure at the end |
|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|
| Phase 1 | Jan–Jun 2027 | Complete the core PMS and open distribution | 22 | 22 | 0 | 0 | 3 | 11 | 6 | 2 | Founder Priority 1 areas from 91% to 95% |
| Phase 2 | Jul–Dec 2027 | Enterprise capabilities | 22 | 10 | 5 | 7 | 1 | 12 | 9 | 0 | Founder Priority 2 areas from 78% to 83% |
| Phase 3 | 2028 | Differentiators and long tail | 51 | 0 | 28 | 23 | 23 | 24 | 4 | 0 | Founder Priority 3 list from 76% to 100% |

**Phase 1** — channel manager (following the channel-manager blueprint; its booking engine, the booking page, is built); central reservations across Creek, Boulevard and Ramna on one screen; billing windows and automatic routing; guest profile merge, structured preferences, VIP levels and consent; waitlist, copy booking, market segment, alerts, group check-in and check-out, undo check-out; traces, guest messages and wake-up calls; housekeeping auto-allocation and discrepancies; online deposits live once the owner signs off PayFast testing.

**Phase 2** — packages with component posting and revenue allocation; travel-agent profiles and per-agency commission; receivable reminders and write-offs; events (wedding and conference record, BEO, catering, event packages); sales CRM; loyalty programme; multi-currency and card acquiring; brand and configuration sharing for chains; partner API and webhooks; WhatsApp Business API; CNIC and passport scanning. Plan: [03-phase-2-plan](03-phase-2-plan.md); started 27 December 2026 with packages, while the rest of Phase 1 waits for its gates.

**Phase 3** — personalised offers; AI revenue manager and AI management insights; guest laundry, purchase orders and utilities; staff targets and incentives; review management; rate shopping; door locks, PBX, kiosks, IPTV, minibar, external POS and ERP when a customer needs them.

Two choices differ from the founder's first priority tables: loyalty is in Phase 2 because the founder rated it High, and booking across the three branches from one screen is in Phase 1 because it is the Sunset example in the OPERA overview.

## Open items by tier (areas 2–31)

| Tier | Open | Phase 1 | Phase 2 | Phase 3 |
|---|---:|---:|---:|---:|
| Core | 32 | 22 | 10 | 0 |
| Optional | 33 | 0 | 5 | 28 |
| Enterprise | 30 | 0 | 7 | 23 |

## Keeping the register current

When a feature ships, change its row in `register.csv`: `status` to `Completed`, `score` to `100`, `phase` to `Done`, and the evidence to where it now lives. Then bring the tables above up to date from the file (every figure in them is worked out from `register.csv` alone), and replace the file on the dashboard from its Sources panel so the two agree.
