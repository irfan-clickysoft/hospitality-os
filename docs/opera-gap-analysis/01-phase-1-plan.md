# Phase 1 plan: complete the core PMS and open distribution

**Status, 27 December 2026:** a plan to work from, built from the gap register ([00-index](00-index.md), [register.csv](register.csv)). Phase 1 started on 26 December 2026. **Track A (A1–A8) is done:** merged into main in [PR 251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) on 27 December 2026, and live on staging and production since the same day (release `afb4e70936c2`; see [Progress](#progress)). Nothing in Track B or Track C starts before its gate below is passed. **Update, 29 December 2026:** B2, the booking page, is built on main under its own plan ([booking page](../booking-page.md)), after the founder answered N-03 and N-05 through its decisions B-1 and B-2 on 26 December 2026; it is not yet live at a property (see [B2](#b2)).

**Window:** January to June 2027 for Track A. Track B follows the channel-manager blueprint, whose own timing runs past June (below).

## What Phase 1 delivers

Phase 1 holds the 70 items of the register marked `Phase 1`: the 66 from the gap analysis, and 4 from the [review of Oracle's data sheet](02-property-management-datasheet-review.md) that the founder added on 26 December 2026 (04.30, 17.18, 15.28, 05.18). All of them are *Core*: they reach every hotel, Sunset BnB included, with no switch to turn on.

They fall into three tracks:

- **Track A, core PMS (8 work packages, 43 items).** The gaps a hotel feels at the desk every day: market segments and alerts, guest messages and traces, group check-in and check-out, a stronger guest profile, bill windows and routing, booking across the three branches on one screen, a waitlist, and housekeeping allocation. **It needs no outside decision and starts now.**
- **Track B, distribution (4 work packages, 21 items).** The booking page and the channel engine, built as the channel-manager blueprint describes ([K](../channel-manager/K-roadmap.md)). It is held by the founder decisions still open in [N](../channel-manager/N-founder-decisions.md).
- **Track C, payments and messaging (2 work packages, 7 items).** PayFast going live, then other providers, and the WhatsApp Business API with SMS. Each waits for someone outside the code: the owner's sign-off of PayFast testing, and Meta's verification of the company.

Two items (01.01, 01.03) only restate the modules and close with their tracks.

## How Phase 1 is measured

The score is the one in the register: each feature counts 100 when completed, 75 when it needs improvement, 50 when partial, 0 when missing or waiting on an outside system. The table shows where it stands after each track, worked out from `register.csv`.

| When | Whole OPERA scope (areas 2–30) | Founder's Priority 1 areas |
|---|---:|---:|
| At the start, 26 December 2026 | 65% | 74% |
| Now: segments and alerts done | 65% | 74% |
| After A1 | 65% | 75% |
| After Track A | 70% | 82% |
| After Tracks A and C | 71% | 82% |
| After all of Phase 1 | **74%** | **87%** |
| 2 January 2027: Track A, Phase 2's Track D and F1, the booking page (B2), and B1's booking sources and oversold nights built | 86% | 91% |
| After the rest of Phase 1 (what is left of B1, B3, B4, C1, C2), from now | 89% | 94% |

Measured over 538 features. On 26 December 2026 the [review of Oracle's data sheet](02-property-management-datasheet-review.md) added 25, so the percentages are lower although nothing got worse; four of them then joined Phase 1. Over the earlier 513 features the same steps read 67% and 76% at the start, and 76% and 89% after Phase 1.

Track A alone moves the Priority 1 areas from 74% to 82%. The last five points depend on the booking page and the channel engine, which is why Track B matters even though it starts later.

**Timing of Track B, stated plainly.** The blueprint's recommended order puts the booking page at about **week 17** and the first live OTA at about **week 36**, counted from the start of its own Phase 0, with the team of about six people it assumes (K §K.1). So if the open decisions were answered in January 2027, the booking page could be live around May 2027 and the first OTA around September 2027. **The first OTA falls after June 2027**, in the Phase 2 window. The phase is not finished until it is live.

## Gates

| Gate | Holds | Who | Status, 26 December 2026 |
|---|---|---|---|
| N-01 How to reach the OTAs, N-07 queue technology, N-15 where guest data is stored | B1, B3, B4 | Founder | Open |
| N-03 order of work, N-04 team and budget, N-05 payment on the booking page | B2 | Founder | N-03 and N-05 answered on 26 December 2026 through the booking page's decisions B-1 and B-2, and B2 built; N-04 still open |
| Signed contract with the connectivity provider | B4 | Founder | Not started |
| PayFast testing signed off | C1 | Owner | Testing continues; **PayFast stays on staging until the owner says it is complete** |
| Meta business verification for the WhatsApp Business API | C2 | Company | Not started |

## Work packages

The weeks of Track A count from 4 January 2027 for a team of two backend engineers, one frontend engineer and a tester. With a smaller team they stretch. Work packages overlap where they touch different parts of the system.

| WP | Work package | Track | Weeks | Starts when | Items | Sizes |
|---|---|---|---|---|---:|---|
| A1 | [Booking essentials](#a1) | A | 1–2 | now | 4 | 4 S |
| A2 | [Desk services and traces](#a2) | A | 3–4 | now | 7 | 6 S 1 M |
| A3 | [Groups and stay changes](#a3) | A | 3–6 | now | 7 | 6 S 1 M |
| A4 | [Guest profile](#a4) | A | 5–10 | now | 9 | 7 S 2 M |
| A5 | [Billing windows and routing](#a5) | A | 7–14 | now | 7 | 4 S 1 M 2 L |
| A6 | [Central reservations across branches](#a6) | A | 11–16 | now | 3 | 2 M 1 L |
| A7 | [Waitlist, sell limits and promotions](#a7) | A | 15–20 | now | 4 | 1 S 3 M |
| A8 | [Housekeeping allocation and discrepancies](#a8) | A | 15–20 | now | 2 | 1 S 1 M |
| B1 | [Channel foundations](#b1) | B | after N-01, N-07, N-15 | N-01, N-07 and N-15 answered | 5 | 1 S 3 M 1 L |
| B2 | [Booking page](#b2) | B | about week 17 of the channel plan | N-03, N-04 and N-05 answered | 2 | 2 XL |
| B3 | [Channel engine](#b3) | B | after B1 | B1 done | 12 | 8 M 4 L |
| B4 | [First OTAs](#b4) | B | about week 36 of the channel plan | B3 done, signed provider contract | 2 | 2 XL |
| C1 | [Online payments live](#c1) | C | when the owner signs off | Owner signs off PayFast testing | 5 | 2 S 1 M 2 L |
| C2 | [WhatsApp Business and SMS](#c2) | C | 9–14 | Meta business verification of the company | 2 | 2 M |
| M | [Module roll-ups](#m) | – | – | now | 2 | 2 XL |

### A1

**Booking essentials.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 04.18 | Market segmentation | Partially completed | S | Segment list per tenant, required at booking, defaulted from source/rate |
| 25.11 | Market segment reports | Partially completed | S | Capture segment (area 4) |
| 04.21 | Reservation alerts | Partially completed | S | Free alerts per booking that pop at check-in/check-out |
| 04.15 | Reservation duplication | Missing | S | Copy a booking (new dates or guest) |

**Shipped, 26 December 2026:** 04.18, 25.11 and 04.21. Each booking now has a market segment. The desk can choose it at booking; if they don't, it is filled in from the source, company or group. The owner keeps the list under Administration › Market segments. Reports show the segment by name. Alerts on a booking pop up at check-in or check-out and hold it until someone marks them done. Each alert records who added it and who marked it done. **Left:** 04.15.

**Done when:**

- Every booking has a market segment from the property's list, filled in from its source, company or group and changeable by the desk; the segment report shows no "not set" for bookings made after release.
- Staff can attach alerts to a booking that pop up at check-in or check-out until someone acknowledges them.
- A booking can be copied to new dates or a new guest; the copy is priced afresh and keeps no money from the original.

### A2

**Desk services and traces.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 06.21 | Guest messages | Missing | S | Take and deliver messages for guests, with read receipts |
| 14.03 | Guest messages | Missing | S | Message log for in-house guests (see area 6) |
| 06.22 | Wake-up calls | Missing | S | Wake-up call list with reminders (later PBX) |
| 14.05 | Wake-up calls | Missing | S | See area 6 |
| 14.02 | Department-specific instructions | Partially completed | M | Traces: dated instructions per department on a booking |
| 14.13 | Scheduled reminders | Partially completed | S | General dated reminders (traces) |
| 04.30 | Reservation attachments | Missing | S | Attach files to a booking (company letter, voucher, ID copy), with who added them and access by permission |

**Done when:**

- A message taken for an in-house guest shows on the room until it is delivered, with who delivered it and when.
- Wake-up calls are listed by time for the night shift, with a reminder when one is due and a record of the call.
- Traces: a dated instruction on a booking for a department (housekeeping, kitchen, front desk, maintenance) appears in that department's list on the day and is marked done.
- A file (a company letter, a voucher, an ID copy) can be attached to a booking. It shows who added it and when, and only people who may see the booking can open it.

### A3

**Groups and stay changes.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 06.05 | Group check-in | Partially completed | S | Check in a whole group or selected rooms in one step |
| 06.24 | Group checkout | Partially completed | S | Group check-out in one step |
| 06.25 | Checkout reversal | Partially completed | S | Undo check-out (back to in-house) with permission |
| 06.10 | Automatic room assignment | Partially completed | M | Batch auto-assign for tomorrow's arrivals |
| 08.09 | Group rates | Partially completed | S | Negotiated rate on the group block |
| 19.07 | Group rate management | Partially completed | S | Group-level negotiated rate |
| 17.18 | Rolling no-shows | Missing | S | For a guaranteed booking, keep the room and move the arrival on a night at a time, up to a set number of nights, charging each night |

**Done when:**

- A group's rooms, or a chosen part of them, are checked in and checked out in one step, each room still passing its own checks.
- A manager can undo a check-out the same business day: the guest is in house again, the bill reopens and the room goes back to occupied.
- Tomorrow's arrivals can be given rooms in one batch, keeping requested types, connecting rooms and room preferences.
- A group block can carry its own negotiated rate, used by every booking picked up from it.
- A guaranteed booking that does not arrive can roll on. The night audit keeps the room, charges the night and moves the arrival to the next day, up to the number of nights the property sets. After that it becomes a no-show.

### A4

**Guest profile.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 07.10 | Spending history | Partially completed | S | Lifetime revenue and spend by type on profile |
| 07.11 | Guest preferences | Partially completed | M | Structured preference codes (pillow, floor, diet) |
| 07.12 | Room preferences | Missing | S | Room preference codes used by assignment |
| 07.13 | VIP classification | Partially completed | S | VIP levels with amenities and alerts |
| 14.09 | Guest preferences | Partially completed | S | Structured preferences (area 7) |
| 14.11 | VIP handling | Partially completed | S | VIP levels and amenity workflow |
| 07.18 | Duplicate profile management | Partially completed | S | Duplicate finder across the tenant |
| 07.19 | Profile merging | Missing | M | Merge two profiles with history and audit |
| 07.20 | Communication preferences | Missing | S | Consent split: service vs marketing, per channel |

**Done when:**

- Preferences (pillow, floor, diet, room) are chosen from a list the property keeps, and room preferences are used by room assignment.
- VIP has levels; each level can set an amenity and an alert at arrival.
- Possible duplicate guests are listed across the business, and two profiles can be merged with their stays, bills and documents, recorded in the audit log and checked by a second person.
- Each guest's consent is kept apart for service and marketing, per channel (WhatsApp, e-mail, SMS).
- The profile shows lifetime nights and spend by type.

### A5

**Billing windows and routing.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 15.02 | Multiple billing windows | Missing | L | Billing windows (2-8) per stay |
| 15.03 | Split billing | Partially completed | M | Split by charge type into windows |
| 15.08 | Charge transfers | Partially completed | S | Transfer any charge between folios/stays |
| 15.21 | Paid-out transactions | Partially completed | S | Paid-out on a guest bill (taxi, purchases) |
| 15.27 | Automatic billing routing | Missing | L | Routing instructions by charge code to company/guest windows |
| 09.15 | Fixed and recurring charges | Partially completed | S | Fixed charges per night/stay (parking, cot) |
| 15.28 | In-house credit monitoring | Partially completed | S | A credit limit per stay (from the deposit or the company), with an alert to the desk when the balance passes it |

**Done when:**

- A stay can have up to eight bill windows, each paid by the guest, a company or another payer.
- Routing rules send charges by type to a window (for example room and tax to the company, food and laundry to the guest), set at booking and applied to every posting.
- Any charge can be moved between windows or between stays, with the reason and the audit trail.
- A paid-out (money paid on the guest's behalf) can be posted to a bill, from the cashier's drawer.
- Fixed charges per night or per stay (parking, cot) are posted by the night audit.
- Invoices, the company ledger and the night audit work per window.
- Each stay has a credit limit: the deposit taken, or the company's limit. When the bill passes it, the desk sees an alert on the booking and on Today.

### A6

**Central reservations across branches.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 27.01 | Central reservation office | Partially completed | L | CRS screen: search and book across branches |
| 27.05 | Cross-property availability | Partially completed | M | Availability across branches on one screen |
| 27.06 | Cross-property reservations | Partially completed | M | Book another branch from the same screen; move booking between branches |

**Done when:**

- One screen searches availability and price at Creek, Boulevard and Ramna together and books any of them.
- A booking can be moved to another branch with its guest, notes and deposit, and the history of both branches shows the move.
- Only people with booking rights at a branch can book or move into it.

### A7

**Waitlist, sell limits and promotions.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 04.13 | Waitlist management | Missing | M | Waitlist with automatic offer when a room frees up |
| 05.10 | Sell limits | Partially completed | M | Sell limits per rate plan and per channel |
| 08.07 | Promotional rates | Partially completed | M | Promo codes with validity and caps (needed by booking engine) |
| 05.18 | On-hold and in-session inventory | Partially completed | S | Hold the rooms for a few minutes while a booking or quotation is being made; release them if it is abandoned |

**Done when:**

- A guest can be put on a waitlist for dates and a room type; when a room frees up the desk is told and can offer it.
- A rate plan can have a sell limit per night; the quote refuses it once the limit is reached.
- Promotion codes with dates, a limit on use and the plans they open, checked by the quote (needed by the booking page).
- While a booking or quotation is being made, its rooms are held for a few minutes, so another desk cannot sell the last room. The hold lapses if the booking is abandoned.

### A8

**Housekeeping allocation and discrepancies.** Track A. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 12.05 | Automatic task allocation | Missing | M | Auto-balance tasks by credits, floor and skill |
| 12.14 | Room discrepancies | Missing | S | Sleep/skip check: housekeeping vs front-desk status |

**Done when:**

- Tasks for the day are shared out among attendants on duty by credits, floor and skill, and the supervisor can change it.
- Rooms where housekeeping and the front desk disagree (occupied but found empty, vacant but found used) are listed for the supervisor to resolve.

### B1

**Channel foundations.** Track B. Starts when: N-01, N-07 and N-15 answered.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 04.17 | Booking source tracking | Requires improvement | M | Channel catalogue table mapped to reporting source |
| 11.14 | Booking source tracking | Requires improvement | M | Channel catalogue (see area 4) |
| 10.01 | Centralized channel management | Missing | L | Channel catalogue, connections, credentials (blueprint F.3) |
| 10.17 | Distribution configuration | Partially completed | S | Per-OTA eligibility and settings |
| 05.09 | Overbooking controls | Requires improvement | M | Oversold worklist and walk procedure before OTA import |

**Done when:**

- A channel catalogue per business replaces the fixed source list, and reports map each channel to its source (audit AUD-D06).
- Connections, credentials and per-OTA settings are kept per property (blueprint F.3).
- A worklist of oversold nights, with the walk procedure, exists before any OTA booking is imported.

**Partly built, 2 January 2027.** The two parts that wait for no decision are done; migration 0205.

- **Booking sources (04.17, 11.14).** One list per business, under Administration. The built-in sources are always there, and the ones a hotel does not use can be switched off. A hotel adds its own: a booking site (Expedia, Trip.com and Vrbo in one press) or a way guests come directly. Each of them counts as a built-in source in totals, and a new booking site follows the commission rate and payment policies of "Other OTA" until it has its own. Two things are *not* followed, on purpose: who collects the guest's money for that site, and asking its guests for a deposit by itself. Both start as unknown or off. This closes AUD-D06.
- **Oversold nights (05.09).** A list under Reservations of the nights with more bookings than rooms, with the steps of the hotel's own procedure ([H.8](../channel-manager/H-integration-workflows.md)), what is free in the hotel and at the other branches, and the bookings in the order to ask. A guest can be moved to a sister branch or to another hotel without a cancellation fee, and what it cost is kept. A guest with children, a VIP, a returning guest or one with a special request needs a manager. The list shows only what is on the booking and says what it cannot know. Nights nobody has dealt with are in the inbox.

Still waiting for N-01, N-07 and N-15: connections, credentials and per-OTA settings (10.01, 10.17).

### B2

**Booking page.** Track B. Starts when: N-03, N-04 and N-05 answered.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 10.04 | Direct booking channel connectivity | Completed | XL | Booking engine (K Phase 1: 1,180 h) |
| 30.03 | Booking engines | Completed | XL | Own booking engine (K Phase 1) |

**Done when:**

- The direct booking page of blueprint K Phase 1 is live at one property, with pay at hotel and bank transfer as decided in N-05.

**Built, 28 December 2026, not yet live.** Main built the booking page under its own plan ([booking page](../booking-page.md)) in PRs [258](https://github.com/irfan-clickysoft/hospitality-os/pull/258), [259](https://github.com/irfan-clickysoft/hospitality-os/pull/259) and [260](https://github.com/irfan-clickysoft/hospitality-os/pull/260): a page for each branch and one for all branches, a hold, pay at the hotel or bank transfer by a deadline, emails, the manager's screen with how the page is doing, the page on an address of its own, and each hotel's own address. 10.04 and 30.03 are completed in the register. The page is off for every branch until a manager turns it on. What is left of *done when* is the pilot at Creek ([pilot](../booking-page-pilot.md)): a native speaker's review of the Urdu, then the page on test, then open to everyone for two weeks, each stage with the owner's yes.

### B3

**Channel engine.** Track B. Starts when: B1 done.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 10.05 | Room inventory synchronization | Missing | L | Outbound ARI sender |
| 10.06 | Rate synchronization | Missing | M | Outbound rates |
| 10.07 | Availability synchronization | Missing | M | Outbound availability |
| 10.08 | Reservation delivery | Missing | L | Inbound import at channel price, de-duplicated |
| 10.09 | Reservation modifications | Missing | M | Inbound modify |
| 10.10 | Cancellation synchronization | Missing | M | Inbound cancel |
| 10.11 | Room category mapping | Missing | M | Mapping with validation gate |
| 10.12 | Rate plan mapping | Missing | M | Mapping with validation gate |
| 10.13 | Channel-specific pricing | Missing | M | Markup/discount/rounding per channel |
| 10.14 | Channel-specific restrictions | Missing | M | Per-channel restrictions and cut-off |
| 05.17 | Inventory distribution across channels | Missing | L | Channel allotments/buffers (blueprint F.3.6) |
| 30.02 | Channel managers | Requires integration | L | Own channel layer or interim third-party CM interface |

**Done when:**

- Rates, availability and restrictions are sent to the provider; bookings, changes and cancellations come back, are de-duplicated and are never refused because a night looks sold out.
- Room types and rate plans are mapped, and a property cannot go live until every mapping passes its check.
- Each channel can have its own markup, rounding, restrictions and allotment.

### B4

**First OTAs.** Track B. Starts when: B3 done, signed provider contract.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 10.02 | Online travel agency connectivity | Requires integration | XL | Signed connectivity provider; Agoda, Airbnb, Expedia, Booking.com (K Phase 3) |
| 30.01 | OTA platforms | Requires integration | XL | Via channel provider (area 10) |

**Done when:**

- Agoda live at Creek first (N-08), watched for two weeks, then the other OTAs in the order decided.

### C1

**Online payments live.** Track C. Starts when: Owner signs off PayFast testing.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 17.16 | Online deposit collection (PayFast) | Partially completed | S | Go-live when the owner signs off PayFast testing |
| 31.02 | Automated advance payment collection | Partially completed | S | Live once PayFast testing is signed off |
| 01.09 | Oracle Payments -> Stay360 Pay | Partially completed | L | Finish PayFast testing (owner decides go-live); JazzCash, Easypaisa, card acquiring |
| 30.04 | Payment gateways | Partially completed | L | PayFast go-live on owner sign-off; JazzCash, Easypaisa, card acquiring |
| 22.13 | Contactless payment integrations | Requires integration | M | Live online payments, wallets (Priority 3) |

**Done when:**

- PayFast deposits run on the live system at the branches the owner chooses.
- Further providers (JazzCash, Easypaisa, card acquiring) follow the same connection.

### C2

**WhatsApp Business and SMS.** Track C. Starts when: Meta business verification of the company.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 22.09 | Digital communications | Partially completed | M | WhatsApp Business API, SMS (area 30) |
| 30.15 | Guest messaging | Requires integration | M | WhatsApp Business API and SMS gateway |

**Done when:**

- Booking confirmations, deposit requests and reminders go out on the WhatsApp Business API and by SMS, respecting each guest's consent from A4.

### M

**Module roll-ups.** Track –. No outside decision needed.

| Register | Feature | Today | Size | Gap to close |
|---|---|---|---|---|
| 01.01 | OPERA Cloud PMS -> Stay360 PMS | Requires improvement | XL | Close the PMS gaps in areas 2-18 (packages, billing windows, multi-currency, profile merge, waitlist) |
| 01.03 | OPERA Cloud Distribution -> Stay360 Connect | Missing | XL | Channel layer per blueprint K: Phase 0-3 = 4,620 h to four live OTAs |

**Done when:**

- 01.01 (Stay360 PMS) closes when A1–A8 are done; 01.03 (Stay360 Connect) closes when B1–B4 are done.

## Definition of done for every work package

A feature counts as completed in the register only when all of these hold:

1. **Data:** a numbered migration; every new tenant table has `tenant_id`, forced row-level security and a policy (the schema lint fails otherwise).
2. **Rights:** every new API route declares a permission (the contract test fails otherwise). Nothing changes for a role that does not hold it.
3. **Audit:** every change is written to the audit log in the same transaction.
4. **Screens:** reachable from the staff app, in English and Urdu, on a phone and on a PC.
5. **Simplicity:** a small hotel sees nothing new that it has to fill in. Where something is required, the system fills it with a sensible default.
6. **Tests:** API tests for the rules and the refusals. A browser check for any new screen.
7. **Register:** the feature's row in `register.csv` says `Completed`, with the evidence, and the summary tables in [00-index](00-index.md) are brought up to date.

## Progress

| WP | Status | Pull request | Notes |
|---|---|---|---|
| A1 | Done | [247](https://github.com/irfan-clickysoft/hospitality-os/pull/247), [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Market segments (04.18, 25.11) and booking alerts (04.21) merged in PR 247; copy a booking (04.15) |
| A2 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Guest messages, wake-up calls, traces and scheduled reminders, files on a booking (06.21, 06.22, 14.02, 14.03, 14.05, 14.13, 04.30); migration 0129 |
| A3 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Group check-in and check-out, undo check-out, batch room assignment, group rates, rolling no-shows (06.05, 06.24, 06.25, 06.10, 08.09, 19.07, 17.18); migration 0131 |
| A4 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Guest preferences, VIP levels, consent, spend history, duplicates and merge (07.10–07.13, 07.18–07.20, 14.09, 14.11); migration 0130 |
| A5 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Bill windows, routing, moving charges, paid-outs, fixed charges, credit limit (15.02, 15.03, 15.08, 15.21, 15.27, 09.15, 15.28); migration 0132 |
| A6 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Central reservations across branches and moving a booking between branches (27.01, 27.05, 27.06); migration 0133 |
| A7 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Waiting list, sell limits, promotion codes, rooms held while booking (04.13, 05.10, 08.07, 05.18); migration 0134 |
| A8 | Done | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Housekeeping share-out by credits, floor and skill; room discrepancies (12.05, 12.14); migration 0135 |
| M (01.01) | Done, closed with A1–A8 | [251](https://github.com/irfan-clickysoft/hospitality-os/pull/251) | Stay360 PMS roll-up |
| B2 | Built; not yet live | [258](https://github.com/irfan-clickysoft/hospitality-os/pull/258), [259](https://github.com/irfan-clickysoft/hospitality-os/pull/259), [260](https://github.com/irfan-clickysoft/hospitality-os/pull/260) | The booking page, built on main under its own plan (docs/booking-page.md) after N-03 and N-05 were answered: 10.04 and 30.03 completed. Off for every branch until a manager turns it on; live at one property once the pilot at Creek has passed (docs/booking-page-pilot.md) |
| B1 | Partly done | – | Booking sources and oversold nights (04.17, 11.14, 05.09); migration 0205. 10.01 and 10.17 wait for N-01, N-07, N-15 |
| B3, B4 | Waiting for gate | – | Founder's channel decisions (N-01, N-07, N-15) and a signed provider contract |
| C1 | Waiting for gate | – | Owner signs off PayFast testing |
| C2 | Waiting for gate | – | Meta business verification |

Each work package has API tests (`apps/api/test/p1-a*.test.ts`) and a browser test (`apps/staff-web/e2e`). The register rows above are marked `Completed` with their evidence. Staging and production have run Track A, with migrations 0129–0135, since 27 December 2026: production since 08:53 UTC, in release `afb4e70936c2`.
