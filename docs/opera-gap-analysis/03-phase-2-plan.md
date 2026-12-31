# Phase 2 plan: enterprise capabilities

**Status, 27 December 2026:** a plan to work from, built from the gap register ([00-index](00-index.md), [register.csv](register.csv)). Phase 2 started on 27 December 2026 with work package D1, ahead of the July–December 2027 window in the index, because the rest of Phase 1 is waiting on decisions outside the code. **Update, 29 December 2026:** all of Track D that needs nothing from the owner or the accountant is built, and so is F1, events; they were merged into main in [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) and are on staging ([Progress](#progress)). The order below is a proposal; the founder can change it. Nothing in Track E or Track F starts before its gate below is passed.

## Where Phase 1 stands

Phase 1 is not finished. Track A, the part that needed no outside decision, is done and live on staging and production ([PR 251](https://github.com/irfan-clickysoft/hospitality-os/pull/251)). The other 29 Phase 1 items are in Track B (booking page and channel engine) and Track C (PayFast live, WhatsApp Business), with the two module roll-ups that close with them. Each waits for someone outside the code: the founder's channel decisions N-01, N-07 and N-15 and a signed provider contract, the owner's sign-off of PayFast testing, and Meta's verification of the company ([Phase 1 gates](01-phase-1-plan.md#gates)).

Phase 2 starts now so that work goes on while those gates are open. Two rules keep it out of Phase 1's way:

- **Phase 1 comes first when its gates open.** When the founder answers the channel decisions, or the owner signs off PayFast testing, Tracks B and C get the people they need. The Track D work package in progress finishes the slice it is on and waits.
- **Phase 2 does not build what Phase 1 is waiting for.** Items that need the channel engine, online payments or the WhatsApp Business API are in Track E, behind the same gates.

## What Phase 2 delivers

Phase 2 holds the 129 items of the register marked `Phase 2`: 34 Core, 84 Optional and 11 Enterprise; by size 61 S, 51 M, 16 L and 1 XL. Optional items ship switched off until a property turns them on, as Revenue Protect does, so a small hotel's screens do not change ([tiers](00-index.md#how-a-feature-is-judged)).

They fall into three tracks:

- **Track D, build now (10 work packages, 104 items).** Packages with component posting, company billing and receivables, guest self-service and upselling, additions at the desk and in housekeeping, travel agents and commission, currencies and pricing rules, branch set-up, ID scanning, loyalty, and sales CRM. None needs an outside decision. Three need information from the owner, listed under [Gates](#gates).
- **Track E, after a Phase 1 gate or a provider contract (3 work packages, 8 items).** Channel allotments and distribution reports, more payment providers and card authorisation, and booking over WhatsApp.
- **Track F, on request (3 work packages, 17 items).** Events and weddings, chain management with company sign-in, and the partner API, BI connector and revenue-management link. The channel-manager roadmap builds the first two for larger hotels only "when two hotels ask, or one pays" ([K §K.11](../channel-manager/K-roadmap.md), tasks LH-08 and LH-06); the third has no partner or customer to use it yet.

Seven items in area 1 only restate modules; each closes with the work package that fills it.

**So far:** 103 of the 129 are done: D1 to D5, D6's pricing rules, D7's shared rates and set-up copied between branches and printed reports, D8's no-show risk score, all of D9, loyalty, and all of D10, sales and group sales: leads, opportunities, the pipeline board, sales activities and follow-ups, contracts with companies, production per salesperson, lead conversion, the group business in the forecast, group statuses set by the business, wash schedules and group letters from templates. D7's languages are built too, and 03.16, language configuration, stays as needing improvement until the rest of the staff screens are in Arabic. The rest of D6 is built, and four of its items stay partly done until the owner names the currencies, where each day's rate comes from and who sets it: 03.14, currency set-up; 08.27, quotes in the guest's currency; 15.16, payments in a foreign currency; and 15.17, exchange at the cashier. Two more remain partly done: 09.14, package revenue allocation, waits for the accountant's tax codes; and 01.08, the guest app, waits for door locks for its mobile key. Two Phase 3 items came early with D3's offer catalogue: 24.05, in-stay offers, and 24.09, offer performance tracking. F1, events, is built for Sunset's halls: its first slice built the event record with its functions, agenda, guests' rooms and one bill (21.01, 21.02) and halls by setup style (21.04), and with them two Phase 3 items, 21.08, venue selection, and 21.09, seating arrangements; its second built catering menus priced per head (21.11), the food and drink on the event (21.12) and per-person event packages (21.10); and its third the banquet event order (21.16), which completes 01.04, Stay360 Events. One item of Track E is done too: 31.21, the hotel website from E1, by main's booking page (PRs 258, 259 and 260).

## How Phase 2 is measured

The score is the one in the register: each feature counts 100 when completed, 75 when it needs improvement, 50 when partial, 0 when missing or waiting on an outside system. The table shows where it stands after each step, worked out from `register.csv` over 538 features.

| When | Whole OPERA scope (areas 2–30) | Founder's Priority 1 areas | Founder's Priority 2 areas | Founder's Priority 3 list (area 31) |
|---|---:|---:|---:|---:|
| Before Phase 2, 27 December 2026 (Phase 1 Track A done) | 70% | 82% | 49% | 48% |
| D1 built (forecast 72%, 83%, 54%) | 72% | 83% | 53% | 48% |
| D2 built (forecast 73%, 83%, 55%) | 73% | 83% | 54% | 48% |
| D3 built (forecast 75%, 84%, 59%) | 75% | 84% | 60% | 48% |
| D4 slice 1 built | 76% | 84% | 60% | 48% |
| D4 slice 2 built | 76% | 85% | 60% | 48% |
| D4 slice 3 built | 76% | 86% | 60% | 48% |
| D4 slice 4 built | 77% | 86% | 60% | 48% |
| D4 built (forecast 77%, 87%, 60%) | 77% | 87% | 60% | 48% |
| D5 slice 1 built | 78% | 87% | 60% | 48% |
| D5 built (forecast 78%, 87%, 62%) | 78% | 87% | 62% | 48% |
| D6 slice 1 built | 78% | 88% | 62% | 48% |
| D6 slice 2 built | 78% | 88% | 62% | 48% |
| D6 built, four items waiting for the owner (forecast 79%, 89%, 62%) | 79% | 88% | 62% | 48% |
| D7 slice 1 built | 79% | 89% | 62% | 48% |
| D7 slice 2 built | 79% | 89% | 62% | 48% |
| D7 built, 03.16 still to improve (forecast 79%, 89%, 62%) | 79% | 89% | 62% | 48% |
| D8 slice 1 built | 79% | 89% | 62% | 50% |
| D9 slice 1 built | 80% | 89% | 65% | 50% |
| D9 slice 2 built | 81% | 89% | 67% | 50% |
| D9 built | 82% | 89% | 69% | 50% |
| D10 slice 1 built | 83% | 89% | 71% | 50% |
| D10 slice 2 built | 83% | 89% | 73% | 50% |
| D10 built | 84% | 89% | 74% | 50% |
| F1 slice 1 built | 84% | 89% | 76% | 50% |
| F1 slice 2 built | 85% | 89% | 77% | 50% |
| F1 built | 85% | 89% | 78% | 50% |
| **Now: merged into main, with main's booking page and payroll counted, 29 December 2026** | **86%** | **90%** | **78%** | **52%** |
| After D6 | 86% | 90% | 79% | 52% |
| After D7 | 86% | 90% | 79% | 52% |
| After D8 | 86% | 90% | 79% | 58% |
| After all of Track D (D1–D10) | 86% | 90% | 79% | 58% |
| After Track D and the rest of Phase 1 | 90% | 95% | 81% | 60% |
| After Track E as well | 90% | 95% | 82% | 70% |
| After all of Phase 2, Track F included | **91%** | **96%** | **83%** | **70%** |

The rows down to **Now** are the register as it stood when each work package, or for D4 to D10 and F1 each slice, was finished; the rows after them count each work package still to come as done in full. D1 and D2 show a point under their forecast for the Priority 2 areas: 09.14 waits for the accountant, a quarter of a point that tips the rounding. D3 shows a point over its forecast because two Phase 3 offer items came with it. D6 shows a point under its forecast for the Priority 1 areas until the owner names the currencies. D8's first slice moves the founder's Priority 3 list (area 31) from 48% to 50%; the rest of D8 takes it to 56%. F1 is built before the rest of Track D, so the rows after **Now** count it as built; with 21.08 and 21.09 from Phase 3 it ends Phase 2 a point higher for the Priority 2 areas than forecast before.

Track D moves the founder's Priority 2 areas from 49% to 74%, and all of D1 to D10 that can be built without the owner or the accountant is built. The founder chose to start events (area 21, which the founder rated Priority 2) for Sunset, and F1 has taken the areas to 78% (see [F1](#f1)). The rest of Track D and of Phase 1 add 3 points and Track E less than 1; the last point comes from F2 and F3.

The **Now** row also counts what main built on its own after this plan was written ([index](00-index.md)): each branch's booking page, where guests book direct (PRs 258, 259 and 260), completes 10.04, direct booking, and 30.03, booking engines, from Phase 1's B2, and 31.21, the hotel website, from the founder's Priority 3 list, and makes 01.03, Stay360 Connect, partly done; payroll (PR 265) leaves 31.16 partly done until staff attendance feeds it. The Priority 3 list moves from 50% to 52%, and the rows after **Now** start from there. The target after all of Phase 2 is unchanged.

## Gates

| Gate | Holds | Who | Status, 27 December 2026 |
|---|---|---|---|
| Phase 1 Track B live: the founder's channel decisions N-01, N-07 and N-15, and a signed provider contract | E1 | Founder | Open |
| PayFast testing signed off, then merchant accounts with JazzCash and Easypaisa | E2: 31.03, 31.05 | Owner | Testing continues; **PayFast stays on staging until the owner says it is complete** |
| A contract with a card acquirer, and the card-security (PCI) scope that card authorisation brings | E2: 15.22 | Founder | Not started |
| Meta business verification for the WhatsApp Business API | E3 | Company | Not started |
| Two hotels ask or one pays (K §K.11), or the founder decides Sunset needs it now | F1, F2 | Founder | F1: the founder chose it for Sunset, and it is built. F2: open; the meetings with Avari and 5 to 7 hotels (LH-01) come first |
| A partner or customer who will use the API, a BI tool or a revenue-management system | F3 | Founder | None yet |

**Information needed from the owner.** These are not gates: Track D goes on without them, but the item named is not marked done until the information is in the system.

- **D1, packages:** the tax code of each package part (room, breakfast, transfer), confirmed by the hotel's accountant and approved in the tax matrix as any tax change is today.
- **D6, currencies:** which foreign currencies the desk accepts, where each day's exchange rate comes from, and who may set it.
- **D8, police reports:** the police and FIA formats the branches file for foreign and local guests, with one filled-in example of each.

## Work packages

Track D runs in the order below: work packages with Core items first, then those that build on earlier ones (loyalty earns on packages and offers; sales CRM uses travel agents and companies). Two packages can overlap where they touch different parts of the system. No weeks are given: the team for 2027 is not settled (N-04), and Tracks B and C come first when they start.

| WP | Work package | Track | Order | Starts when | Items | Sizes |
|---|---|---|---|---|---:|---|
| D1 | [Packages](#d1) | D | 1 | now | 14 | 7 S 6 M 1 L |
| D2 | [Company billing and receivables](#d2) | D | 2 | after D1 | 6 | 5 S 1 M |
| D3 | [Guest self-service and upselling](#d3) | D | 3 | after D1 | 16 | 7 S 8 M 1 L |
| D4 | [Desk, housekeeping and the audit](#d4) | D | 4 | after D2 | 13 | 7 S 6 M |
| D5 | [Travel agents and commission](#d5) | D | 5 | after D2 | 10 | 6 S 4 M |
| D6 | [Currencies and pricing rules](#d6) | D | 6 | after D4 | 6 | 1 S 3 M 2 L |
| D7 | [Branch set-up, languages and printable reports](#d7) | D | 7 | after D4 | 5 | 1 S 4 M |
| D8 | [ID scanning, police reports and no-show risk](#d8) | D | 8 | after D6 | 3 | 3 M |
| D9 | [Loyalty](#d9) | D | 9 | after D3 | 19 | 15 S 3 M 1 L |
| D10 | [Sales CRM and group sales](#d10) | D | 10 | after D5 | 12 | 9 S 3 M |
| E1 | [Distribution after the channel engine](#e1) | E | – | Phase 1 Track B live | 4 | 1 S 2 M 1 L |
| E2 | [More payment providers and card authorisation](#e2) | E | – | PayFast signed off; acquirer contract | 3 | 3 L |
| E3 | [Booking over WhatsApp](#e3) | E | – | Meta verification | 1 | 1 L |
| F1 | [Events, weddings and banquets](#f1) | F | – | on request | 8 | 2 S 4 M 1 L 1 XL |
| F2 | [Chain management and company sign-in](#f2) | F | – | on request | 3 | 1 M 2 L |
| F3 | [Partner API, BI and revenue management](#f3) | F | – | a partner or customer | 6 | 3 M 3 L |

### D1

**Packages.** Track D. Information needed: the tax code of each package part.

Today the meal plan on a rate plan is a label: breakfast is neither posted nor counted, and the tax engine notes that component allocation is not built. A package is a priced bundle (room and breakfast, half board, an airport transfer) whose parts are posted each night to their own revenue and tax codes, counted when used, and shown to the guest as one price.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 09.01 | Room with breakfast | Partially completed | Core | M | Package engine with breakfast component |
| 09.02 | Half-board packages | Partially completed | Core | S | Package component |
| 09.03 | Full-board packages | Partially completed | Core | S | Package component |
| 09.05 | Airport transfer packages | Missing | Optional | S | Transfer component |
| 09.06 | Promotional packages | Missing | Optional | S | Package with validity window |
| 09.09 | Package inclusions | Missing | Core | S | Inclusion list per package |
| 09.10 | Package exclusions | Missing | Core | S | Exclusion list per package |
| 09.13 | Package consumption tracking | Missing | Optional | M | Track used vs unused components |
| 09.14 | Package revenue allocation | Missing | Core | M | Split package price to revenue/tax codes |
| 09.16 | Add-on services | Partially completed | Optional | M | Bookable add-ons at booking |
| 04.26 | Package reservations | Missing | Core | L | Packages (area 9) |
| 08.10 | Package rates | Missing | Core | M | With packages (area 9) |
| 18.08 | Package charge posting | Missing | Core | S | With packages (area 9) |
| 15.25 | Tax calculation | Requires improvement | Core | M | Tax-inclusive prices, exemptions, package splits |

**Done when:**

- A property can define a package: its parts, each with a price, revenue code, tax code and posting rhythm (each night, once per stay, per adult or per child); what it leaves out, shown to the desk and on the guest's booking page; and, for a promotion, the dates it can be sold.
- A rate plan can include packages. The booking shows one price per night, and the night audit posts the room and each part to their own codes, so the day's revenue shows rooms and food apart. Existing breakfast, half-board and full-board rate plans keep working as today until the owner gives them packages; a rate's price does not change when it does, and each part is then taxed by its own code.
- Tax can be worked out from a price that includes it, and a guest's exemption certificate removes the tax it covers, with the certificate recorded on the bill.
- The kitchen or the desk marks a part as used (a breakfast served, a transfer made); a report shows used and unused parts by day.
- Add-ons (an airport transfer, a cake, late check-out) can be booked with the stay and reach the bill on their date.

### D2

**Company billing and receivables.** Track D. No outside decision needed.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 07.05 | Contact profiles | Partially completed | Optional | S | Several contacts per company with roles |
| 11.12 | Company contacts | Partially completed | Optional | S | Several contacts with roles |
| 11.04 | Company-specific billing instructions | Partially completed | Core | M | Standing billing instructions per company (feeds routing) |
| 07.17 | Profile relationships | Partially completed | Optional | S | Guest-company and family links |
| 16.11 | Payment reminders | Partially completed | Core | S | Automatic reminders before/after due date |
| 16.12 | Account adjustments | Partially completed | Core | S | Write-offs and account credit notes |

**Done when:**

- A company has several contacts, each with a role (bookings, bills, sales), and standing billing instructions (what it pays for) that the routing built in Phase 1 (A5) applies to each new booking for it.
- A guest's profile names the company they work for and their designation (the fields main added), and family can be linked; both show on the other side.
- Statements remind a company automatically before and after the due date; each reminder is on its account history.
- A receivable can be written off or reduced by a credit note, with a reason, a second person's approval above a set amount, and the ledger posting.

### D3

**Guest self-service and upselling.** Track D. Optional: switched on per property.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 06.23 | Express checkout | Missing | Core | M | Self check-out from guest page when balance is zero |
| 22.10 | Mobile checkout workflows | Missing | Core | M | Self check-out (area 6) |
| 22.06 | Digital check-in workflows | Partially completed | Optional | M | Self check-in when room ready and paid |
| 22.05 | Guest preference collection | Partially completed | Core | S | Preference form feeding profile codes |
| 22.07 | Room upgrade offers | Missing | Optional | M | Upgrade offers on the guest page |
| 22.08 | Additional service offers | Partially completed | Optional | M | Offers for transfers, late checkout, extras |
| 24.01 | Pre-arrival offers | Missing | Optional | M | Offer engine on guest page |
| 24.02 | Check-in upselling | Missing | Optional | S | Upgrade prompt at the desk |
| 24.03 | Room upgrade offers | Missing | Optional | S | Paid upgrade offers |
| 24.06 | Additional service promotions | Partially completed | Optional | S | Promotions with validity |
| 24.08 | Ancillary revenue opportunities | Partially completed | Optional | S | Ancillary catalogue |
| 09.17 | Upgrade offers | Missing | Optional | M | Paid upgrade offers (area 24) |
| 14.08 | Departure instructions | Partially completed | Core | S | Departure message template before check-out |
| 14.10 | Special occasion notes | Partially completed | Optional | S | Occasion dates on profile with reminders |
| 01.06 | OPERA Guest Engagement -> Stay360 Engage | Missing | Optional | M | Pre-arrival and in-stay offers on the guest page |
| 01.08 | OPERA Mobile Guest Experience -> Stay360 Guest | Partially completed | Core | L | Self check-out, upsell offers, mobile key |

**Done when:**

- The guest page collects preferences into the profile codes built in Phase 1 (A4), and sends departure instructions the evening before check-out.
- A guest can check in on the guest page when the room is ready and the deposit is paid, and check out there when the balance is zero. The desk sees both and hands over or collects the key.
- The property keeps a catalogue of offers (upgrade, late check-out, transfer, breakfast, extras for a special occasion) with prices, dates and limits. Offers show on the guest page before arrival and to the desk at check-in. An accepted offer changes the booking or posts the charge; nothing is paid online until online payments are live (Phase 1 Track C).
- Special occasions (birthday, anniversary) are dates on the profile, with a reminder to the desk before the guest arrives.
- A report shows offers made, offers taken and the revenue from them.

The mobile key named in 01.08 needs door locks and stays in Phase 3.

**Built** on 27 December 2026 in three slices ([Progress](#progress)): every item but 01.08, which stays partly done for the mobile key, and two Phase 3 items with the offer catalogue (24.05 and 24.09).

### D4

**Desk, housekeeping and the audit.** Track D. No outside decision needed.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 03.08 | Bed types | Partially completed | Core | S | Structured bed types per room (twin/double/king), used in assignment and OTA mapping |
| 04.07 | Shared-room reservations | Partially completed | Optional | M | Share-with: separate guest records, rate split and bills on one room |
| 04.08 | Day-use reservations | Partially completed | Optional | M | Bookable day-use product (same-day arrival/departure) in booking and availability |
| 04.29 | Mass reservation updates | Missing | Optional | M | Change many bookings at once from a filtered list (notes, rate, segment, cancel), with an audit entry for each |
| 05.15 | Room assignment recommendations | Partially completed | Core | M | Suggest rooms for arrivals from preferences, readiness and stay length |
| 06.26 | Scheduled room moves | Missing | Optional | S | Plan a move for a later night of the stay; hold the room and put the move on that day's list |
| 12.10 | Turndown service | Partially completed | Optional | S | Turndown task type and evening schedule |
| 12.25 | Room status: Pickup | Missing | Optional | S | Optional PICKUP status |
| 12.28 | Charge posting by housekeeping | Missing | Optional | S | Let housekeeping post minibar and laundry charges from the phone to the room's bill, by permission |
| 14.06 | Transportation arrangements | Partially completed | Optional | S | Pickup/drop booking with time, driver and charge |
| 15.30 | Batch processing | Missing | Optional | M | Ask for deposits, post a charge or check cards for many bookings at once, with a list of what failed |
| 18.17 | Automated processing sequences | Partially completed | Optional | S | Scheduled automatic run with pre-check gating |
| 18.18 | Income audit | Partially completed | Core | M | A review of the day's revenue the morning after, with corrections recorded and a sign-off |

**Done when:**

- Rooms have structured bed types (twin, double, king), used in room assignment; arrivals get suggested rooms from their preferences, readiness and length of stay.
- Two guests can share a room with their own records, the rate split between them and separate bills. A day-use booking (arrival and departure on the same day) can be sold and holds the room for that day.
- A room move can be planned for a later night: the room is held and the move appears on that day's list.
- The desk can change many bookings at once from a filtered list (notes, rate, segment, cancel), and ask for deposits or post a charge for many bookings at once, with an audit entry for each and a list of what failed.
- Housekeeping has turndown tasks on an evening schedule and an optional PICKUP status, and, with permission, posts minibar and laundry charges from the phone.
- The desk books a pickup or a drop with time, driver and charge.
- The night audit can run on a schedule when its pre-checks pass. An income audit the next morning reviews the day's revenue, records corrections and is signed off.

**Slices.** Started 27 December 2026, in five slices, each built, tested and pushed before the next:

1. **Beds, suggested rooms and planned moves** (03.08, 05.15, 06.26), built. A room type and a room have a bed type chosen from a list (single, twin, double, queen, king, triple, quad), filled in from the words already there where they say it plainly; the words stay for guests. A booking can ask for two beds or one big bed. When the desk picks a room, the rooms that match the beds and the guest's preferences, are ready, and leave the fewest empty nights before the next booking come first, each with the reasons. A move to another room of the same type can be planned for a later night: the new room is held from that night, the move is on that day's list for the desk, and a change to the booking's room or dates calls it off.
2. **Housekeeping and transport** (12.10, 12.25, 12.28, 14.06), built. Turndown is a task of its own: the manager chooses off, VIP guests only or every room in the house, and the time the list is made (15:00 to 22:00, branch time); a background job (`housekeeping-evening`, every 15 minutes) makes the tasks once a night for each stay from that time, and the supervisor can make the list by hand. A turndown leaves the room's state alone, is skipped for do-not-disturb, can be skipped when the guest says no and is called off when the guest leaves. The optional PICKUP status ("Needs a touch-up"), switched on per branch, sends a clean room for a short touch-up with its own task; the room is not ready for check-in or sale until it is done, needs no inspection, and is clean again if the touch-up is called off. The manager marks which extras housekeeping may post, and with the new right `housekeeping.post_charge` (supervisor and managers) the housekeeping phone posts them to the bill of the guest in the room through the normal posting path, with today's list beside it. Each branch keeps its drivers; on Today the desk gives a pick-up or drop-off its driver, sends the driver the details on WhatsApp and marks the trip done.
3. **Shared rooms and day use** (04.07, 04.08), built. A second guest can share a booked room, within the adults booked: they are a guest of their own, with a bill window of the stay in their name, and pay a share of each night set in percent. As each night is charged, their share of the room, the packages the rate includes, the extra-person charge and the room discount goes to their bill (a `ROOM_SHARE` posting; if the sharers take the whole room, the first of them carries the night's own reference so the night always reads as charged); the rest stays on the booking's bill. The share can be changed or ended, and the later nights go back to the booking's bill; a night not stayed comes off both bills; check-out waits for their bill like any window; the stay and their bill count on their own guest profile. A one-night booking can be made a day use with its hours: it costs the share of the night the branch's short-stay steps give for that many hours, or a price a manager sets, and the bill shows the cut as a day-use discount. The room is held for the date until the guest checks out, then the night is sold again. Today shows the hours and lists the guest among the day's departures, check-out asks no reason for leaving the same day and offers no short-stay cut on top, and the night audit warns of a day-use guest still in the room; taking day use off before the audit charges the full night. Changing the dates, the price or the room of a day-use booking waits until day use is taken off.
4. **Many bookings at once** (04.29, 15.30), built. On the bookings list, a manager with the new right `reservation.bulk_change` (owners, general managers, property admins and central bookings managers) narrows the list (the views, the search, and now the source and the market segment), picks up to 100 bookings and makes one change to all of them: a note added to each, the market segment, the price of the nights to come (a percentage off, an amount off, a nightly price, a raise, or today's rates less a percentage), or cancelling the rooms picked. For the money side, the same list asks each guest for a deposit online (what each booking still needs, or one amount; the messages wait in the staff inbox to be sent), posts one charge to the bill of each guest in the house, or asks the payment company about every payment guests have begun, so a paid deposit is entered on the bill at once. Each change also needs its own right (changing bookings, cancelling, taking payments, posting charges), and each booking goes through exactly the path it takes alone, with its own checks, limits, history and audit entries; one that cannot be changed is listed with the reason and the others go ahead. Each run is kept with what became of each booking and listed on the page; the screen gives the run its number, so a run sent twice is done once. A fee is never waived in a batch, and Stay360 keeps no card numbers, so the check is of payments begun online rather than of stored cards.
5. **The audit** (18.17, 18.18), built. The night audit runs by itself with main's automatic night run, which this branch took in place of its own schedule when main was merged in: a branch's managers switch it on under Reports, Night audit, with a second factor, and from its hour in the morning (05:00 unless changed) it closes yesterday if nothing is in the way, exactly as if someone had pressed Close the day, and never past anything that needs a manager's decision. While something is in the way, whoever may run the night audit at the branch is told once a night by email and in the Inbox, and it tries again at every round for three hours. A run it made is marked as automatic. The income audit (new right `income_audit.review`, for owners, managers and finance, not the night auditor) goes through the closed day the morning after: the figures from the night audit's report, and the lines that deserve a second look (charges taken back, adjustments other than moves between bills, discounts, free nights, nights not charged, cash paid out, payments not verified, cash drawer differences, guests who left owing). The lines are worked out from the records each time, so a balance settled since drops off by itself. Each line, or a whole list at once, is marked as checked or as corrected with what was done (the correction itself is made on the open day, the usual way: a closed day is never changed), and the day is signed off when nothing is left. The sign-off is kept for good and names the close it looked at, so a day reopened and closed again is gone through again. The Inbox asks for the income audit of the last day closed.

### D5

**Travel agents and commission.** Track D. Optional.

**First part built, 28 December 2026:** a list of commission agents for the whole business (Finance → Commission agents), each paid a percentage, a fixed amount per booking or a fixed amount per room per night. The desk chooses the agent on a new booking, a walk-in or the booking's page. The booking keeps the terms agreed at that moment. Commission is worked out at check-out, and what is owed, paid and stated is shown per agent. An agent cannot be put on an online travel agency's booking. **Still to do:** IATA numbers, agents on rate plans and quotations, commission per rate plan, non-commissionable rates, commission on cancellation and no-show fees, and a production report per agent.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 07.03 | Travel agent profiles | Missing | Optional | M | Travel-agent profile (IATA, commission, contacts) |
| 11.02 | Travel agency management | Missing | Optional | M | Agency profiles with IATA, contacts, commission |
| 04.04 | Travel agency reservations | Partially completed | Optional | M | Travel-agent profile linked to bookings, rates and commission |
| 08.06 | Travel agent rates | Partially completed | Optional | S | Tie to travel-agent profiles |
| 11.08 | Agent commission management | Partially completed | Optional | M | Commission per agency and per rate |
| 11.09 | Commission calculation | Requires improvement | Core | S | Commission on fees; capture at import |
| 11.11 | Non-commissionable rates | Missing | Optional | S | Flag per rate plan |
| 11.07 | Agency production statistics | Partially completed | Optional | S | Production per agency |
| 25.10 | Travel agent reports | Partially completed | Optional | S | Per-agency production |
| 27.04 | Centralized travel agency profiles | Missing | Optional | S | With agency profiles |

**Done when:**

- Travel agents are commission agents (the list main added under Finance) with an IATA number, the company that bills for them and their commission terms, shared by the three branches; bookings, rate plans and quotations can carry one.
- Commission is set per agent and per rate plan. A rate plan can be marked non-commissionable. Commission is also worked out on cancellation and no-show fees where the agreement says so.
- Reports show production and commission per agent.

**Slices.** Started 28 December 2026, in two slices, each built, tested and pushed before the next:

1. **Travel agent profiles** (07.03, 11.02, 08.06, 27.04, and the booking side of 04.04), built. Travel agents are main's commission agents (Finance, Commission agents), kept once for the three branches and added by someone who manages rates for the whole business. Main gave each agent a name, a phone and its terms (a percentage of the room or of the room and extras, a fixed amount for the booking, or a fixed amount for each room each night); this branch adds its IATA number (7 or 8 digits, one agent per number), the company account that bills for it (its contacts and receivables), how the commission is settled (paid by us against their invoice or kept back by them) and, for a percentage, whether cancellation and no-show fees earn commission too. A booking names the agent who brought it (main's Brought by an agent on the New booking form, and Commission agent on the booking and in the bookings list), and so can a quotation, which becomes a booking from that agent. A rate plan's "Who can book this rate" sells it to everyone, to chosen companies or to chosen agents; an agent rate is offered and priced only when the booking or quotation names one of its agents, and the check is made again whenever the stay is repriced. The agent cannot be taken off a booking while a room is on a rate for that agent only, nor changed once commission is worked out for the stay; a branch move keeps it; an agent switched off drops off the pick lists and stays on its bookings. Until main was merged in, agents were companies of a kind Travel agent; that kind is gone.
2. **Commission per agent and reports** (11.08, 11.09, 11.11, 11.07, 25.10, and 04.04 in full), built. A stay's commission comes from the agent on the booking (main works it out at check-out), otherwise from the booking source's rate in force. A rate plan can carry its own percentage, which takes the place of a percentage agent's or the source's while their way of settling still applies (an agent paid a fixed amount keeps it), or earn no commission for anyone. Cancellation and no-show fees earn commission where a percentage agent's terms or the source's rate say so: an entry for each rise in a booking's fee, worked out at the night audit as stays are, and called off, with the ledger entry reversed, when the fee is waived or the booking reinstated. Each entry names the agent and where its percentage came from; the commission list, what is owed and the monthly statement (to print or open in Excel, one section per agent with its IATA number) can be for one agent, chosen once for the list and the statement. A new report, Travel agent production and commission, shows per agent the bookings, nights, revenue, ADR, cancellations, commission and what is still owed, and the cross-branch channel report can group by travel agent. An agent's terms are read when commission is worked out; they are not kept by date as source rates are. Recording the channel's own commission figure when a channel booking is imported moves to 10.08, with the channel connection.

### D6

**Currencies and pricing rules.** Track D. Information needed: currencies and exchange rates.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 08.11 | Occupancy-based pricing rules | Partially completed | Optional | M | Rules that move price with occupancy thresholds |
| 08.12 | Length-of-stay pricing | Missing | Optional | S | LOS discounts (e.g. 7+ nights) |
| 08.27 | Multi-currency rate quoting | Missing | Core | M | Show a quotation and the booking price in the guest's currency at a stated exchange rate, with the bill kept in the property's currency |
| 03.14 | Currency configuration | Partially completed | Enterprise | L | Multi-currency display and settlement (see area 15) |
| 15.16 | Multiple currency handling | Missing | Optional | L | Foreign-currency payments with FX snapshot |
| 15.17 | Foreign currency exchange | Missing | Optional | M | Exchange at the cashier with rate table |

**Done when:**

- A property lists the currencies it accepts, with a daily exchange rate set by a person who holds the right.
- A quotation and a booking show the price in the guest's currency at a stated rate; the bill stays in the property's currency.
- The cashier takes a payment in a foreign currency or exchanges cash at the day's rate. The rate used is kept with each payment, and the cash count lists each currency.
- Pricing rules move a rate with the hotel's occupancy (by thresholds) and with length of stay (for example 7 nights or more). The rate check shows them and the booking applies them.

**Slices.** Started 28 December 2026, in three slices, each built, tested and pushed before the next:

1. **Pricing rules** (08.11, 08.12), built. A rule belongs to a branch and is of one of two kinds. An occupancy rule applies on a night when at least its share of the branch's rooms is sold (confirmed and in-house bookings and blocks, against the rooms that can be sold; holds and options do not count), rounded down; a length-of-stay rule applies to stays of at least its number of nights (2 to 90). Each moves the price by a percentage (down 90% to up 300%, rounded to the rupee) or an amount a night, on the room charge only, never extra guests or meals. Of the rules of one kind that are reached, the highest threshold applies, so a branch can build a ladder (0% down 10%, 50% up 20%); occupancy applies first, then length of stay. A rule moves every public rate unless it names rates, which may include a company's or an agent's, and can be limited to dates. It is written as a draft and goes live when a different manager with the right to approve rates approves it; a live rule cannot be changed, only switched off with a reason, and bookings already made keep their prices. The rate check, quotations and bookings price with the rules, the rate check on a new booking shows each night's rule with the share of rooms sold, and a booking whose quote no longer matches because the branch filled up in between is refused with the new total, to be searched again; a booking that is changed later is not counted against itself. Under Administration, Pricing rules.
2. **Currencies and quotes in the guest's currency** (03.14 in part, 08.27), built; waiting for the owner's currencies. A branch lists the currencies it takes, each with where its rate comes from. A person with the new right `fx.rate_set` (by default owners, general managers, property admins, accountants and branch finance managers) sets the rate for each business day; a change later the same day needs a reason, the latest rate counts and every rate is kept. Adding a currency, changing its source or switching it off needs the right to manage rates. On a new booking the desk chooses "Show prices in", and each option shows its total in that currency at the day's rate. The booking keeps the rate the guest was told, and the desk can change the booking's currency later, at that day's rate. A quotation can be priced in the guest's currency and goes out at the rate of the day it is sent: the quotation the guest receives gives the total in their currency with the rate, the day and the source, and says that prices are charged in rupees. A booking made from it keeps that rate. The guest's own booking page shows the total in their currency. The bill, payments and reports stay in rupees. Under Administration, Currencies. 08.27 stays partly done until the owner names the currencies, the source of the rate and who sets it.
3. **Foreign-currency payments and exchange** (15.16, 15.17, and the rest of 03.14), built; waiting for the owner's currencies. Cash only: a card or a transfer is taken in rupees. On the payment form the desk chooses the currency under "Paid in" and writes what the guest hands over; the form shows today's rate, what the cash is worth and, after any change given back in rupees, what goes on the bill. The bill, the books and the ledger stay in rupees; the payment keeps what was handed over, the rate and the change, and these are never changed. If the rate changed after the form showed it, the payment is refused with the new rate, so the guest is never charged at a rate they were not told. The receipt and the bill show the foreign cash, the rate and the change. At the cashier, "Change money" buys a guest's foreign cash for rupees from the drawer at the same rate, with a numbered slip and whose money it was; one made by mistake is cancelled with a reason while the drawer is open and stays on the list. The drawer never pays out more rupees, as change or for an exchange, than it holds. Foreign cash leaves the drawer at the close: each currency is counted blind, has its own expected amount and difference, and a difference in any currency needs a note at the review. A payment voided after the close corrects the count of its currency. The cashier's shift report shows foreign cash at its rupee value. Not in this slice: a buying margin on exchanges (the owner may want one), and foreign notes in the safe and their handover to head office, which stay counted per drawer.

### D7

**Branch set-up, languages and printable reports.** Track D. No outside decision needed.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 27.07 | Shared rate information | Partially completed | Enterprise | M | Group rate templates applied to branches |
| 27.09 | Centralized configuration | Partially completed | Enterprise | M | Copy configuration between properties |
| 26.07 | Printable reports | Partially completed | Core | S | PDF layouts for key reports |
| 03.16 | Language configuration | Requires improvement | Core | M | Add Arabic for the Middle East; per-property default language |
| 01.07 | OPERA Reporting & Analytics -> Stay360 Intelligence | Requires improvement | Core | M | Report builder, PDF layouts, BI connector |

**Done when:**

- A rate plan can be made once as a template and applied to chosen branches. Settings (room types, charge codes, policies) can be copied from one branch to another, with a preview of what will change.
- Each property has a default language, and the staff app and the guest page can be used in Arabic, right to left as Urdu is today.
- The key reports (manager's report, day review, revenue, occupancy forecast) print as PDF in the property's look.

The report builder and BI connector named in 01.07 are in F3.

**Slices.** Started 28 December 2026, in three slices, each built, tested and pushed before the next:

1. **Shared rates and set-up copied between branches** (27.07, 27.09), built. On the Rates screen, "Copy to branches" copies the rate on screen to the branches the person manages rates at, matched by the rate's code: a branch without it gets a new rate, switched off until someone switches it on there; a branch with it gets its terms (meals, who it is for, nights, booking window, extra-person charges, cancellation, no-show and deposit terms, sale dates, commission, whether prices include tax). With the prices, each room type's price goes to the room type with the same code; a type the branch lacks is named. A derived rate goes only where its parent rate is, and the packages a rate includes go where the branch has a package of that code. What would change at each branch is shown first, field by field, and nothing is copied until asked. A branch in another currency takes no prices. The Rates screen now shows switched-off rates on request and switches a rate on or off. Under Administration, "Copy from another branch" copies room types (by code; not rooms), extras, packages the branch does not have yet, and house policies (check-in and check-out times, weekend days, early and late fees, same-day stays, nights held for late guests, registration rules, house rules and terms, housekeeping settings) from a branch the person can see, again after a preview. Names, addresses, the look, guest information, prices, staff and the online deposit rule stay the branch's own. Each copy is in the audit trail of the branch it changed.
2. **Default language per branch and Arabic** (03.16), built. Arabic is a third language beside English and Urdu, right to left like Urdu, chosen by each person from their profile and kept for their account; dates use Arabic month names with the digits 0 to 9, as on bills, and times on the guest page read "2:00 م". Each branch has a default language on Administration, Properties: the guest page and the guest app open in it for a guest who has not chosen a language, and a new staff member at that branch starts in it. The guest pages are fully in Arabic. In the staff app the menus, Today, the front desk (bookings, check-in, check-out, the bill, room moves), housekeeping and every error message are in Arabic, about a third of all staff texts by length; the other screens (finance, reports, administration, kitchen and the rest) show in English until they are translated. `scripts/export-arabic.ts` writes every text with its Arabic, where there is one, to `docs/arabic-translation.csv` for a native speaker, and `scripts/import-arabic.ts` brings their Arabic back, refusing any line that drops a {placeholder}. The work also found twenty texts that two features had written under one name, so one screen showed the other's words (the Petty Cash page was titled "Promotion codes", Extend stay "Extras", the guest page's "Something not right?" box "Pricing rules"); each now has its own, and a test stops it happening again. 03.16 stays as needing improvement: still to come are the Arabic for the rest of the staff screens, for the hotel's own texts on the guest page (written in English, with Urdu where the hotel added it) and for guest emails and messages.
3. **Printable reports** (26.07, and the PDF part of 01.07), built. "Print or save as PDF" on every report in the Reporting Center, on its scheduled copies (the e-mail links to the stored copy) and on the Day review prints only the report, on A4, under the branch's letterhead: the logo, colour, address and phone its receipts carry, set once on Branding, with who printed it and when. The foot of every page names the branch and the report and numbers the page; a table's headings repeat at the top of each page and no row is cut in two; a table of more than six columns turns the paper sideways; the paper is white whatever the screen's theme, and in Urdu and Arabic the head reads right to left. The print window saves the same pages as a PDF, so there is no server-side PDF engine to run; the four key reports (the daily manager flash, the day review, the daily revenue summary and the occupancy and revenue forecast) were checked as PDFs. 26.07 completed; 01.07 now needs only the report builder and BI connector, which are in F3.

### D8

**ID scanning, police reports and no-show risk.** Track D. Information needed: the report formats.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 31.07 | CNIC and passport scanning | Missing | Core | M | OCR/MRZ capture at desk and pre-check-in |
| 31.08 | Local regulatory reporting | Partially completed | Core | M | Police/FIA report formats; filing exports |
| 31.04 | Intelligent no-show prevention | Partially completed | Core | M | Risk score from history, source and lead time |

**Done when:**

- The desk and the pre-check-in page read a CNIC, or a passport's machine-readable lines, from a photo and fill in the guest's name, number, nationality and dates for staff to confirm. The reading is done by Stay360, with no outside service; checking an ID against NADRA is not part of it.
- The police and FIA reports the branches file come out of Stay360 in the formats they need, for a chosen day or period.
- Each booking gets a no-show risk score from the guest's history, the source and the lead time, and Revenue Protect uses it when it chooses payment terms and follow-ups.

**Slices.** Started 28 December 2026. The no-show risk score comes first because it needs nothing from the owner; ID reading and the police and FIA reports follow once the formats and the way IDs are to be read are settled (see [Gates](#gates)):

1. **No-show risk from the guest's record, the source and the lead time** (31.04), built. Each booking is scored when it is made, from the guest's record at the branch (an earlier no-show, stays completed there, other bookings for the same nights) and from how the branch's own bookings from the same source, and booked as far ahead, have ended over the last year; walk-ins and cancelled bookings are not counted. A source or a lead time adds to the score only once its rate rests on 20 bookings or more and is 15% or higher; the year, the 20 and the 15% can be changed in Revenue Protect's settings, which show the branch's no-show rates per source and per lead time. The score never uses who the guest is, such as nationality, gender or age. A payment policy can be aimed at chosen risk levels, so a high-risk booking can be asked for an advance others are not; each booking keeps the risk it was booked at, shown with its reasons beside the risk today, and high-risk bookings have their own follow-up steps, sooner than the rest. The policy simulator shows the risk a booking would carry. The score orders the work and chooses terms through policies the owner publishes; nothing is cancelled, charged or refused because of it.
2. **ID reading at the desk and before arrival** (31.07), waits for the owner's choice: a passport's machine-readable lines can be read from a photo inside Stay360; reading a CNIC's printed text needs a text-reading engine of several megabytes in the app.
3. **Police and FIA reports** (31.08), waits for the formats the branches file, with a filled-in example of each.

### D9

**Loyalty.** Track D. Optional.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 23.01 | Loyalty program creation | Missing | Optional | M | Programme setup |
| 23.02 | Membership enrollment | Missing | Optional | S | Enrol from desk or guest page |
| 23.03 | Membership numbers | Missing | Optional | S | Member numbers |
| 23.04 | Membership tiers | Missing | Optional | S | Tiers with qualification |
| 23.05 | Points earning | Missing | Optional | M | Earning rules |
| 23.06 | Points redemption | Missing | Optional | M | Redemption as payment/discount |
| 23.07 | Reward management | Missing | Optional | S | Reward catalogue |
| 23.08 | Member-exclusive rates | Missing | Optional | S | Member rate plans |
| 23.09 | Membership benefits | Missing | Optional | S | Benefits per tier |
| 23.10 | Tier qualification | Missing | Optional | S | Qualification job |
| 23.11 | Membership history | Missing | Optional | S | Points ledger |
| 23.12 | Stay-based rewards | Missing | Optional | S | Rule type |
| 23.13 | Spending-based rewards | Missing | Optional | S | Rule type |
| 23.14 | Member recognition across properties | Partially completed | Optional | S | Member badge at all branches |
| 23.15 | Loyalty reporting | Missing | Optional | S | Liability and activity reports |
| 07.14 | Membership details | Missing | Optional | S | With loyalty (area 23) |
| 08.08 | Membership rates | Missing | Optional | S | With loyalty |
| 27.13 | Centralized loyalty management | Missing | Optional | S | With loyalty |
| 01.05 | OPERA Cloud Loyalty -> Stay360 Engage | Missing | Optional | L | Points, tiers, rewards, member rates |

**Done when:**

- A hotel group runs one programme: members with numbers, tiers with qualification rules and benefits, and members recognised at every branch.
- Members earn points per stay or per amount spent, by rules the owner sets, and redeem them as payment or for rewards from a catalogue. Every movement is on the member's points history.
- Rate plans can be sold to members only.
- A nightly job re-qualifies tiers. Reports show members, activity and the points still owed.

**Slices.** Started 28 December 2026. One programme for the business, in three slices; while it is switched off, nothing of it shows anywhere:

1. **The programme, members, tiers and the points history** (23.01, 23.02, 23.03, 23.09, 23.11, 23.14, 07.14, 27.13), built. Someone over every branch sets the programme up in Administration (its name in English and Urdu, the letters member numbers start with, the terms, and whether guests may join on their booking page) and switches it on. It starts with three tiers to rename (Member, Silver, Gold), each with up to eight benefits in English and Urdu. The desk enrols a guest from their profile at its own branch; a guest may join on their booking page once they accept the terms. A member's number is the programme's letters, six digits and a check digit that catches a mistyped number; guest search finds it, and the booking shows the member's tier and number at every branch. Points move only by lines added to the history, never below zero: by hand, with a reason and a second factor, until earning comes in slice 2. A manager moves a member to another tier or closes the membership, with a reason. Merging two profiles keeps one membership: the points move across and the better tier stays.
2. **Earning rules and the nightly tier qualification** (23.04, 23.05, 23.10, 23.12, 23.13), built. The owner writes earning rules in Administration: points for each stay, for each night, or for each amount spent on the room or on the whole bill, at every branch or at one, each switched on or off. Spend is what the guest profile counts as spend, before tax; payments, deposits and money paid out for the guest are not spend. Each night from 04:00 (or at once with Run now) a run counts the stays that have ended at a branch whose business day has closed, so a check-out can no longer be undone: once per member and booking, for the guest who booked and for any member who shared the room on their own share and bill, with a line on the history for each rule that gave points. A stay earns if it ended on or after the day the guest joined and the day the programme was last switched on; one that ended while it was off never does. The same run moves members between tiers by what they stayed and spent over a look-back the owner sets (12 months unless changed): each tier above the first is reached by any one of a number of nights, of stays, or an amount spent; a tier with none of these is given by a manager only and the run never takes it away. A member moves up as soon as they reach a better tier and down only after holding theirs for a full look-back without reaching it again; each move keeps the figures it was decided on. The member's card shows what they stayed and spent, what is left for the next tier, and how long they hold their own; the booking page lists how points are earned at that branch. Stays of a membership merged into another count for the one kept.
3. **Redemption, rewards, member rates and reports** (23.06, 23.07, 23.08, 08.08, 23.15, 01.05), built. The owner sets what one point is worth on a bill; with a value, the payment sheet offers loyalty points on the bill of a member, up to what is owed and what they hold. Paying with points is a payment line of its own, kept out of revenue and of the guest's spend and booked to Loyalty Points Redeemed (5230); every request carries a key, so a retry never spends points twice. Those who may cancel payments give points back, with a reason and a second factor, and the bill owes it again. The owner keeps a catalogue of rewards in English and Urdu, each with its cost in points, at every branch or at one, switched off when no longer offered; the desk gives one from the member's card at its branch and the points come off at once; the guest's booking page lists the rewards of that branch. A rate plan can be sold to loyalty members only: the New booking form offers it once a member number is given and books it for that member, and a booking for anyone else is refused. The Reporting Centre has three loyalty reports: members by tier and branch; points activity by kind and day (earned, paid on bills, rewards, given back); and the points members hold, by tier, with what they are worth on a bill.

### D10

**Sales CRM and group sales.** Track D. Optional.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 20.01 | Sales lead management | Missing | Optional | M | Leads with source and owner |
| 20.02 | Opportunity management | Missing | Optional | M | Opportunities with stage and value |
| 20.04 | Sales activities | Missing | Optional | S | Calls, visits, e-mails logged per account |
| 20.05 | Follow-up reminders | Partially completed | Optional | S | Activity reminders per salesperson |
| 20.08 | Contract management | Partially completed | Optional | M | Contract validity, renewal, signature |
| 20.09 | Sales pipeline | Partially completed | Optional | S | Pipeline board by stage |
| 20.11 | Salesperson performance | Missing | Optional | S | Production per salesperson |
| 20.14 | Business conversion reporting | Partially completed | Optional | S | Conversion by source and salesperson |
| 19.17 | Group revenue forecasting | Partially completed | Optional | S | Group forecast in forecast report |
| 19.20 | Wash schedules | Missing | Optional | S | Release a set share of unpicked rooms on dates before the cut-off |
| 19.22 | Custom block statuses | Missing | Optional | S | A block flow (inquiry, tentative, definite, lost) set by the business, saying which statuses hold rooms |
| 19.24 | Group stationery | Partially completed | Optional | S | Group confirmation, rooming-list request and invoice letters from templates the property can edit |

**Done when:**

- Sales keeps leads (source, owner) and opportunities (stage, value, expected date) on a pipeline board, with calls, visits and e-mails logged per account and reminders per salesperson.
- A contract with a company has validity dates, renewal reminders and a signed copy.
- Reports show production per salesperson and conversion by source and salesperson; the forecast report includes group revenue.
- A group block can follow the property's own statuses (inquiry, tentative, definite, lost, and which of them hold rooms), release unpicked rooms on a wash schedule before the cut-off, and send confirmation, rooming-list request and invoice letters from templates the property edits.

**Slices.** Started 28 December 2026. One sales team for the business, working the same company accounts as the desk and receivables, in three slices:

1. **Leads, opportunities, the pipeline board, activities and follow-ups** (20.01, 20.02, 20.04, 20.05, 20.09), built. A new Sales menu, for the new Sales Executive role and for the owner, the general managers and central bookings; a branch's property administrator sees it but cannot change it, and the front desk does not see it. A lead is someone who may buy: where they came from (phone, e-mail, website, walk-in, referral, event or fair, social media, other), a contact, optionally an account and a branch, and the salesperson who has it, who must be on the sales team. The first call or visit logged with a new lead marks it as being worked. Not worth working, it is closed with a reason and may be reopened; worth working, it is qualified into an opportunity for a branch with what it is worth in the branch's money, the expected closing date and room nights, and the lead's calls and visits come with it. Opportunities can also be added straight on the board or from a company account. The board has five stages (Prospect, Proposal sent, Negotiating, Won, Lost), each with how many and what they are worth, by salesperson and by branch; lost needs a reason, and moving one back reopens it; won and lost stay on the board for 90 days. Calls, visits, e-mails and meetings are logged with a lead, an opportunity or an account, with what came of them; planned for a day, they are follow-ups, listed for their salesperson with the overdue first and counted in that person's Inbox from the day they are due by the branch's calendar, then done with an outcome, moved to another day or salesperson, or called off with a reason. A company account shows its business in the pipeline, its open leads and every call, visit and e-mail with it. Nothing is ever removed; every change is in the audit trail.
2. **Contracts and the sales reports** (20.08, 20.11, 20.14, 19.17), built. A contract is the agreement with one company account, for one branch or every branch: the dates it is valid between, the room nights it commits to, its terms, and if wanted the rate proposal and opportunity it came from. It is drafted, sent, then signed: signing records the day, who signed for the company and a copy of the signed paper (a PDF or photo, kept privately; each opening is audited). A set number of days before it ends it is due for renewal: its salesperson sees it in their Inbox and first on Sales → Contracts until they renew it (a draft that starts the day after, for as long as the last one ran) or end it with a reason; one that runs out stays due until someone decides. A signed contract's dates and terms cannot change. Each company account can have the salesperson who looks after it, set on its Sales card. Three reports: Sales production by salesperson (the room nights and revenue of stays for the accounts each looks after, opportunities won and lost with the win rate and value won, contracts signed and activities done; accounts nobody looks after shown apart); Lead conversion by source and salesperson (leads that came in, qualified, disqualified, won, lost and still in the pipeline, with the rates and value won, for this branch or all); and the occupancy and revenue forecast now shows each date's group nights and revenue on the books and the rooms still held for groups at their agreed rate, beside the forecast or, if chosen, added to it. Leads and closes are stamped by the application clock, so the reports count them on the right day.
3. **Group blocks: the property's own statuses, wash schedules and letters from templates** (19.22, 19.20, 19.24), built. The business sets its group statuses in Administration: Inquiry, Tentative, Definite and Lost to start, each saying whether it holds rooms, with one the default for new groups and one meaning lost; more can be added, renamed (with Urdu names) or switched off, but not one a live group is in. A group starts in the default or the status chosen. Moving to a status that holds rooms takes the group's rooms out of sale if they are still free; if they are not, nothing changes and the short nights are listed. Moving to one that does not gives the rooms back, and no room can be booked for the group until it holds rooms again. Lost needs a reason and no live bookings, and a lost group can be won back. The status shows in the group list and in the pickup report, and the forecast counts only groups that hold rooms. A wash schedule gives up to ten dates before the cutoff, each with a share of the rooms still free on every night; at that date's night audit the share goes back on sale, rounded to the nearest room, and the room-nights given back are shown beside the date; on the cutoff the rest go back as before. Three letters (a group confirmation, a rooming-list request and a group invoice letter) are made from wording each branch can change in Administration, with the placeholders it may use checked; the branch can go back to the standard wording at any time. A letter is made from the group as it is, numbered, kept as made, printed in the branch's look, and sent by WhatsApp or e-mail with a private link whose openings are counted. The invoice letter, for those who can see bills, lists the group's numbered tax invoices and the balance and says it is not a tax invoice itself. Statuses, washes, letters and wording changes are in the audit trail. Businesses that existed before this release get the standard statuses, and their groups are Definite.

### E1

**Distribution after the channel engine.** Track E. Starts when Phase 1 Track B is live.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 10.15 | Inventory allocation | Missing | Core | M | Channel allotments and buffers |
| 10.16 | Multi-property distribution | Missing | Enterprise | M | One connection per property under one tenant |
| 25.12 | Distribution reports | Partially completed | Core | S | Per-channel production and cost after channel manager |
| 31.21 | Hotel website builder | Completed | Optional | L | Public branch site with booking engine |

**Done when:** each channel has its allotment and buffer; each branch has its own connection under one account; reports show production and cost per channel; a branch can publish its own website with the booking page.

**31.21 is done already:** main's booking page (PRs 258, 259 and 260) gives each branch a public page guests book from, on an address of its own or the hotel's own, with a button for the hotel's existing website. The other three wait for the channel engine.

### E2

**More payment providers and card authorisation.** Track E. Starts when the owner signs off PayFast testing and, for cards, when an acquirer is contracted.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 31.03 | PayFast, JazzCash and Easypaisa integration | Requires integration | Core | L | JazzCash and Easypaisa APIs |
| 15.22 | Credit card authorizations | Requires integration | Core | L | Card acquiring with pre-authorisation (PCI scope) |
| 31.05 | AI reservation assistant | Partially completed | Optional | L | Let the assistant hold and book with a payment link |

**Done when:** JazzCash and Easypaisa take payments as PayFast does; the voice assistant can hold a room and send a payment link; a card can be pre-authorised at check-in through the acquirer, with Stay360 holding no card numbers.

### E3

**Booking over WhatsApp.** Track E. Starts when Meta has verified the company; builds on Phase 1 C2.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 31.01 | WhatsApp reservation management | Requires integration | Core | L | WhatsApp Business API: two-way chat, booking and payment links |

**Done when:** guests can chat with the desk on WhatsApp both ways, and receive booking and payment links there.

### F1

**Events, weddings and banquets.** Track F. The channel-manager roadmap prices this as LH-08 (328 hours) and builds it only when two hotels ask or one pays. If the founder wants it for Sunset's halls now, it can move into Track D after D3.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 21.01 | Wedding management | Missing | Optional | L | Event record tying rooms, venue, catering and billing |
| 21.02 | Conference management | Partially completed | Optional | M | Event record with agenda and resources |
| 21.04 | Banquet hall reservations | Partially completed | Optional | S | Capacity per setup style |
| 21.10 | Event packages | Missing | Optional | M | Per-person event packages |
| 21.11 | Catering menus | Missing | Optional | M | Event menus priced per head |
| 21.12 | Food and beverage requirements | Missing | Optional | S | F&B lines on the event |
| 21.16 | Banquet Event Orders (BEO) | Missing | Optional | M | Printable BEO per event |
| 01.04 | OPERA Sales & Event Mgmt -> Stay360 Events | Partially completed | Optional | XL | Leads, opportunities, activities, BEO, catering and event packages |

**Done when:** an event record ties rooms, halls, catering and one bill; halls have a capacity per setup style; events can be sold as per-person packages with catering menus priced per head; the food and drink needed is on the event; a banquet event order (BEO) prints per event.

**Slices.** Started 28 December 2026, at the founder's request, for Sunset's halls. Built on the hall hires that exist (prices by the hour, half day and day, a calendar that cannot be double-booked, deposits and invoices), in three slices:

1. **The event record, halls by setup style and one bill** (21.01, 21.02, 21.04; and from Phase 3 21.08 and 21.09, which need nothing more), built. Each hall has a capacity for each way it can be set up (theatre, classroom, banquet, cabaret, U-shape, boardroom, reception), and its capacity is the largest; a hire says its setup, and is refused for a setup the hall does not offer or for more people than it then takes. An event (Reservations > Events) is one record for a wedding, conference, meeting or party: its contact and company, its dates, the guests expected, tentative or definite, and a bill of its own. Its functions are hall hires on that bill, within its dates; when one is added the halls are listed by fit, those free and big enough for the people in that setup first, the smallest first, and a hall that is taken or too small cannot be picked. Its agenda says what happens when, on its own or within a function. Its guests' rooms are a group whose bill is the event's bill: a group made for it (the new-group sheet opens with the event's name, contact and dates), or one already made, the event moving onto that group's bill while its own is still empty. Cancelling cancels the functions still to come and voids the event's own bill, and is refused while a function is charged or money is on that bill. The tax invoice from the event's bill names the event; room charges moved onto it stay on the group's invoice. Sales executives can now book halls and events (`space.book`), so roles are synced on release.
2. **Catering menus priced per head, the food and drink on the event, and per-person event packages** (21.11, 21.12, 21.10), built. Each branch keeps its set menus for functions (Reservations > Events > Menus and packages): the meal, the dishes, a price per head and the kitchen's smallest number of covers, with an Urdu name. An event lists the food and drink it needs, day by day: a menu for so many covers, or anything else by the piece (a cake, tea and coffee), at a time, within one of its functions or on its own, with a note for the kitchen; covers change until it is served, and a menu below the kitchen's smallest number is refused. Food within a function is served and charged on the event's bill as food (FNB) when the function is completed; food on its own is marked served from its day; food moves with its function to another day and is cancelled with it or with the event. An event package (the "Gold wedding") is the hall, menus and anything else, each part with its share of the price per person and charged as hall, food or other revenue, so that tax and the revenue reports stay right; it can ask for a smallest number of guests. An event sold on a package for the guests guaranteed keeps its parts and prices as sold; the package's menus go on its food list for its guests, and halls booked inside it charge nothing of their own. The package is charged once, from the event's first day, for the guests guaranteed or for more if more came; it can be changed or taken off until then, as long as nothing of it is booked or served. Cancelling an event is refused while its food or package is on the bill. The event shows what it comes to so far: halls, food and drink, and the package.
3. **The banquet event order** (21.16), which completes 01.04, built. The BEO (Reservations > Events, on the event) is made from the event, so it is never typed twice: the functions with their halls, times, setup and people, the agenda, the food and drink with its dishes, covers and the kitchen's notes, the package, and what it all comes to. Each department gets its instructions (kitchen, service, setup, sound and lights, decor, front desk, housekeeping, security, accounts), for the whole event or one function. It is issued in numbered revisions, each kept as it was issued and naming the sections that changed since the one before, so the kitchen sees at once what is new; issuing again with nothing changed is refused, and so is a BEO with nothing on it. Serving the food or completing a function does not change it. It prints on A4, or saves as a PDF, under the branch's letterhead in English or Urdu, with prices for the client or without them for the kitchen, and with lines for the client and the hotel to sign. The client's signature on the latest revision is recorded once, by name and day, and the event shows it; a revision issued after it needs signing again. Equipment and sound-system lines with their own stock and charges (21.13, 21.14) stay in Phase 3: until then they are instructions to the setup and AV teams.

### F2

**Chain management and company sign-in.** Track F. Company sign-in is LH-06 in the channel-manager roadmap, built on request.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 03.03 | Hotel chain management | Partially completed | Enterprise | L | Brand entity in use, self-service tenant sign-up, platform admin console |
| 01.02 | OPERA Cloud Central -> Stay360 Central | Partially completed | Enterprise | L | Cross-property search and booking screen, brand-level policies, config copy between properties |
| 28.15 | Identity management | Partially completed | Enterprise | M | SSO, e-mailed invites, session management |

**Done when:** brands are in use, with policies set at brand level; a new hotel can sign up by itself and the platform team has an admin console; staff can sign in with their company account (OpenID Connect, then SAML), invitations are e-mailed, and a person can see and end their sessions.

### F3

**Partner API, BI and revenue management.** Track F. Starts when a partner or customer will use it.

| Register | Feature | Today | Tier | Size | Gap to close |
|---|---|---|---|---|---|
| 01.10 | OHIP -> Stay360 API | Partially completed | Enterprise | L | Partner REST API, API keys, webhooks/event subscriptions, developer docs |
| 30.20 | APIs and event streaming (OHIP) | Partially completed | Enterprise | L | Partner REST API, keys, webhooks, docs |
| 30.16 | Business intelligence | Partially completed | Enterprise | M | BI connector / read API |
| 26.13 | Business intelligence dashboards | Partially completed | Enterprise | M | Report builder or BI connector |
| 08.26 | Revenue management system integration | Requires integration | Optional | L | RMS interface or Stay360 Revenue (Priority 2) |
| 30.07 | Revenue management | Requires integration | Optional | M | RMS interface |

**Done when:** partners get a REST API with keys, webhooks fed by the outbox that already runs, and developer documentation; a BI tool can read the data through a read API or connector, with a report builder for staff; a revenue-management system can receive data and send rates back.

## Definition of done for every work package

The same as Phase 1's ([definition of done](01-phase-1-plan.md#definition-of-done-for-every-work-package)): data with row-level security, a permission on every route, the audit log, screens in English and Urdu, nothing new for a small hotel to fill in, API tests and a browser check, and the register brought up to date. Two additions for Phase 2:

1. **Switched off by default:** an Optional item ships off, and the switch is in Administration for the owner.
2. **Owner information in place:** an item that needs information from the owner (see [Gates](#gates)) is marked done only once that information is in the system.

## Progress

Everything after D1 slice 1 was merged into main in [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) on 29 December 2026, with main's design kept where main had built the same thing (commission agents, the automatic night run, a guest's company), and is on staging (release `ac4cfc72be19`, migrations 0151 to 0182). Production runs main up to PR 267 (release `c86d8cddcf23`); Phase 2 reaches it when the owner releases it.

| WP | Status | Pull request | Notes |
|---|---|---|---|
| D1 | Built; 09.14 waits on the accountant | Slice 1: [PR 254](https://github.com/irfan-clickysoft/hospitality-os/pull/254); slices 2–4: [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 27 December 2026. Slice 1 (PR 254) built packages with parts and exclusions, rates that include them, the night audit posting each part to its own code with its own tax, and inclusions shown to the desk and the guest: 08.10, 09.01–09.03, 09.06, 09.09, 09.10 and 18.08 completed. Slice 2 built extras booked with the stay: the hotel's list of extras, an extra booked on a room for a day and time (a transfer with its flight and meeting place), a package added to one booking on top of its rate, each reaching the bill on its day, counted in what the booking owes, shown on the guest's page and listed on Today for the desk: 04.26, 09.05 and 09.16 completed. Slice 3 built counting what is used: each part says when it counts (on its night, the next morning for breakfast, or not at all), the kitchen and the desk mark what each room used of its parts and extras, and a report shows due, used and not used by day, switched off until the owner turns it on: 09.13 completed. Slice 4 built tax calculation: a rate plan priced with tax included, each night turned into the amount before tax that its tax brings back to the price (a paisa less where none does, never more), and a guest's tax exemption certificate recorded on the booking, which stops the taxes it covers on its nights, says what was already charged and is printed on the tax invoice: 15.25 completed. Every D1 item is built but 09.14, which waits for the accountant to confirm each part's tax code (the information D1 needs). Next: D2. |
| D2 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 27 December 2026. Slice 1 built several contacts per company, each with what they look after (bookings, bills, sales), with the single contact of before kept as each company's first; and links between profiles: the company a guest works for and family, shown on both sides and on the company, carried across when two profiles are merged: 07.05, 07.17 and 11.12 completed. When main was merged in, the company a guest works for became main's company and designation on the guest's profile, and the links kept are family links. Slice 2 built standing billing instructions per company: what it pays for, in the kinds the bill routing knows, and a note for the desk; each new booking for the company gets a window it pays with those kinds routed there, and a booking made before is given them from its bill: 11.04 completed. Slice 3 built payment reminders and account adjustments. Reminders: each morning (9:00 to 18:00 at the hotel), a company with a bill a set number of days before or after its due date (3 before and 1, 15 and 30 after, unless changed) gets one email to its contact for bills, naming each open bill; a bill is reminded once for each day set, a company can be left out, a reminder can be sent by hand, and each one, with whom it went to or why it could not go, is on the company's reminder history; reminders are off until switched on. Adjustments: a company bill can be written off (a bad debt) or reduced by a credit note, each with a reason; one person may apply up to a set amount (PKR 5,000 unless changed) and a second person approves above it, never the one who asked; each needs a second factor, posts to the ledger (Dr bad debts, or Dr credit notes and the tax share, against receivables), shows on the statement, and can be printed, credit notes numbered per branch. Billings with an adjustment can no longer be voided. 16.11 and 16.12 completed. Follow-up: the tax given back on a credit note is in the ledger but not yet in the tax liability report, which reads bill postings only. |
| D3 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 27 December 2026. Slice 1 built special occasions on the guest profile (birthdays, anniversaries and other dates, kept through a merge) with a task for the front desk three days before a stay that includes one and an alert at check-in; a branch setting that has the booking page ask the guest about their preferences and dates, which go straight onto the profile marked as the guest's; and departure instructions, shown on the booking page from the day before check-out and, where the branch switches it on, emailed after 5 pm to guests leaving the next day, once a booking, unless they said no to service emails. A new job, guest-notices, runs both every 30 minutes: 14.08, 14.10 and 22.05 completed. Slice 2 lets guests check themselves in and out on their booking page where the branch switches it on: check-in from the check-in time on the arrival day, for one-room bookings from Pakistan the guest pays, once the desk has marked the details and ID photos they sent as checked, the stay is paid and the room is clean, with the desk given a task to hand over the key; check-out on the day they leave once nothing is left to pay, with the room marked for cleaning and a task to collect the key. Anything the desk must do sends the guest to the desk: 06.23, 22.06 and 22.10 completed; 01.08 then waited for upsell offers and a door-lock integration for a mobile key. Slice 3 built offers: the branch's list under Rates of upgrades (a price a night from listed room types to a better one), late check-outs (until a time) and extras at an offer price, each with the dates of stay it is for, how many days before arrival it shows and a limit a day. The booking page shows the ones that fit before arrival and during the stay, and the desk sees them at check-in; an upgrade moves the booking to the better room type keeping its price, with the upgrade posted each night, and is offered only while such a room is free; a late check-out moves the time the late fee starts from. Nothing is paid online: it is on the bill. A report counts offers made, taken and what they brought in. 01.06, 09.17, 22.07, 22.08, 24.01, 24.02, 24.03, 24.06 and 24.08 completed, with 24.05 (in-stay offers) and 24.09 (the report) from Phase 3; 01.08 now waits only for the mobile key (Phase 3). |
| D4 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 27 December 2026 ([slices](#d4)). Slice 1 built beds as a choice from a list on room types and rooms, the beds a booking asks for, free rooms listed best first with the reason shown (the beds, the guest's preferences, ready now, and how the stay fits between other bookings) and used by auto-assign, and room moves planned for a later night of the stay: the new room held from that night and shown on the rack, the move listed on Today and done there, and called off by itself when the stay changes: 03.08, 05.15 and 06.26 completed. Mapping beds to channel room codes comes with the channel engine. Slice 2 built evening turndown on a schedule, the optional touch-up status, minibar and laundry posted from the housekeeping phone by permission, and drivers for pick-ups and drop-offs with the details sent on WhatsApp: 12.10, 12.25, 12.28 and 14.06 completed. Slice 3 built a second guest sharing a room on a bill of their own with a share of each night, and day-use bookings priced for their hours from the short-stay steps: 04.07 and 04.08 completed. Slice 4 built one change to many bookings from the bookings list (note, segment, price, cancel) and batch deposit requests, charges and payment checks, each booking through its own path and the failures listed: 04.29 and 15.30 completed. Slice 5 built the night audit on a schedule when its pre-checks pass, and the income audit with each line checked or corrected and the day signed off: 18.17 and 18.18 completed. When main was merged in, main's automatic night run took the place of the schedule; the income audit is kept. |
| D5 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d5)). Slice 1 built travel agent profiles (IATA number, commission terms, contacts) kept once for the three branches (moved onto main's commission agents when main was merged in), the agent named on bookings and quotations, and rates sold to chosen agents only: 07.03, 11.02, 08.06 and 27.04 completed, and 04.04 then needed only the commission. Slice 2 built commission from the agent's terms, a rate plan's own percentage or none, commission on cancellation and no-show fees (called off when the fee is taken back), and production and commission per agent in a new report, the statement and the cross-branch channel report: 11.07, 11.08, 11.09, 11.11, 25.10 and 04.04 completed. All ten D5 items are done. |
| D6 | Built; four items wait for the owner's currencies | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d6)). Slice 1 built pricing rules: the public rates move with how full the branch is on each night, by a ladder of thresholds, and stays from a number of nights get a lower price, each rule a percentage or an amount, for every public rate or chosen ones, between dates, live once a different manager approves it. The rate check, quotations and bookings price with them, and each night on the rate check shows the rule and the share of rooms sold: 08.11 and 08.12 completed. Slice 2 built currencies: the currencies a branch takes and a rate for each day, set by a person with the right, with a reason when it changes; the rate check, quotations, the booking and the guest's page show the total in the guest's currency at that rate, and the booking keeps the rate the guest was told, the bill staying in rupees. Slice 3 built foreign cash: a payment in a currency the branch takes at today's rate, with change in rupees, the bill staying in rupees and the payment keeping what was handed over and the rate; money changed at the cashier with a numbered slip; and the close counting each currency blind with its own difference. 03.14, 08.27, 15.16 and 15.17 wait for the owner's currencies. |
| D7 | Built; 03.16 needs the rest of the staff screens in Arabic | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d7)). Slice 1 built shared rates and set-up: a rate copied to chosen branches by its code, with its terms, prices by room type code and packages, new ones arriving switched off; and a branch's room types, extras, packages and house policies copied from another, each after a preview of what would change: 27.07 and 27.09 completed. Slice 2 built a default language per branch and Arabic: the guest pages fully, the staff app's menus, Today, front desk, housekeeping and error messages, and a spreadsheet for a translator to do the rest; 03.16 stays as needing improvement until the other staff screens are in Arabic. Slice 3 built printed reports: every report, its scheduled copies and the day review print on A4 under the branch's letterhead with page numbers, and save as a PDF from the print window: 26.07 completed. Four of the five D7 items are done. |
| D8 | Slice 1 built; 31.07 and 31.08 wait for the owner | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d8)). Slice 1 built the no-show risk score from the guest's record at the branch and the branch's own no-show rates per source and lead time, with the rates shown in Revenue Protect's settings, payment policies aimed at risk levels, the risk at booking kept on each booking with its reasons, and sooner follow-up for high-risk bookings: 31.04 complete. ID reading waits for the owner's choice, and the police and FIA reports for their formats. |
| D9 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d9)). Slice 1 built the programme, set up and switched on in Administration by someone over every branch, with three tiers to start from and benefits per tier; enrolment at the desk from the guest profile and by the guest on their booking page; member numbers with a check digit, found by guest search; the member's tier and number on the booking at every branch; and the points history, kept as lines only ever added, with changes by hand needing a reason and a second factor. A merge keeps one membership. 23.01, 23.02, 23.03, 23.09, 23.11, 23.14, 07.14 and 27.13 are complete. Slice 2 built earning rules for each stay, night or amount spent, at every branch or one; a nightly run, from 04:00 or at once, that counts each finished stay once, for the booker and members who shared the room, after the branch has closed the day; and tiers reached by nights, stays or spend over a look-back the owner sets, up at once and down only after a full look-back. 23.04, 23.05, 23.10, 23.12 and 23.13 are complete. Slice 3 built points as payment on the member's bill at a value the owner sets, given back by those who may cancel payments; a reward catalogue, given from the member's card and listed on the booking page; rate plans sold to members only, opened on the New booking form by the member number; and three loyalty reports in the Reporting Centre: members, points activity, and points held with what they are worth. 23.06, 23.07, 23.08, 08.08, 23.15 and 01.05 are complete, and so is D9 |
| D10 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 ([slices](#d10)). Slice 1 built leads with their source and salesperson, opportunities for a branch with stage, worth and expected date on a pipeline board, calls, visits, e-mails and meetings logged with leads, opportunities and company accounts, and follow-ups for each salesperson in their list and their Inbox; a Sales Executive role. Slice 2 built contracts with companies (dates, sent, signed with a kept copy, renewal reminders, renewals and endings with a reason), the salesperson who looks after each account, production per salesperson, lead conversion by source and salesperson, and group business in the forecast. Slice 3 built group statuses the business sets (which hold rooms, which mean lost, a reason for lost), wash schedules that give back a share of the free rooms at the night audit before the cutoff, and group confirmation, rooming-list request and invoice letters from wording each branch edits, sent with a private link. |
| E1 | Waiting for gate; 31.21 done | – | 31.21, the hotel website, was completed by main's booking page (PRs 258, 259 and 260); the rest waits for Phase 1 Track B. See Gates |
| E2, E3 | Waiting for gate | – | See Gates |
| F1 | Built | [PR 268](https://github.com/irfan-clickysoft/hospitality-os/pull/268) | Started 28 December 2026 at the founder's request ([slices](#f1)). Slice 1 built the event record with its functions in the halls, agenda, guests' rooms and one bill, and halls by setup style with the halls that fit. Slice 2 built catering menus priced per head, the food and drink on the event, served and charged as food, and per-person event packages charged as hall, food and other revenue. Slice 3 built the banquet event order, issued in revisions that say what changed, printed with or without prices, with each department's instructions and the client's signature. |
| F2–F3 | On request | – | See Gates |
