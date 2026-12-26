# OPERA Cloud Property Management data sheet: review against the register

**Status, 26 December 2026.** The source is Oracle's public data sheet *OPERA Cloud Property Management* (version 1.0, 2025), which the founder shared. It is a sales summary: it names capabilities and does not say how they work. So this review matches each one to the [register](register.csv) and adds the ones the register did not have. It does not replace the founder's 30-area overview the register was built from.

## What changed

- **Matched:** the data sheet names 79 things across its sections: 16 capabilities, the profile types, the feature lists for rates, front office, groups, housekeeping and finance, reporting and integration, the related products, and what its screenshots show. Each is matched to register rows below.
- **25 features were new to the register.** They are now rows in `register.csv`:
  - 3 Stay360 already has: linked back-to-back stays (04.28), early departure fees (17.19) and rooming-list import (19.23).
  - 5 are partly there.
  - 15 are missing.
  - 2 wait on an outside system: key packets need door locks; settling a bill automatically needs a stored card through a payment gateway.
- **Phase 1 grows by four.** Four small rows joined Phase 1 when the founder decided on 26 December 2026 (listed below). The other new rows that are not completed are in Phase 2 or Phase 3. Phase 1 now has 70 items: 3 shipped, 67 to go.
- **The score is now measured over 538 features instead of 513** (areas 2–30), so the percentages drop although nothing got worse:

| | Before this review (513) | After it (538) |
|---|---:|---:|
| Whole OPERA scope today | 67% | 65% |
| Founder's Priority 1 areas today | 77% | 74% |
| Whole scope after Phase 1 | 76% | 74% |
| Priority 1 areas after Phase 1 | 89% | 87% |

"After Phase 1" counts the four items added to it; without them it would read 86%.

- **Two capabilities are not adopted:**
  - Vacation ownership (timeshare points and owner stays).
  - Gaming accounting (casino comps and patron tracking).

  Sunset BnB and the hotels Stay360 is built for have neither, so they are left out of the register rather than counted as gaps. If a customer ever needs them, add them as rows of their own.

## Added to Phase 1 (the founder's decision, 26 December 2026)

Each is small and joined a work package that was already planned:

| Register | Feature | Size | Joined | Why now |
|---|---|---|---|---|
| 17.18 | Rolling no-shows | S | A3 (groups and stay changes) | A guaranteed guest who arrives a day late keeps the room instead of the booking ending at the night audit |
| 05.18 | Hold rooms while a booking is being made | S | A7 (waitlist, sell limits, promotions) | Two desks, or the desk and the booking page later, cannot sell the same last room |
| 15.28 | In-house credit monitoring | S | A5 (billing windows and routing) | The desk is told when a guest's bill passes the deposit taken, before check-out |
| 04.30 | Attachments on a booking | S | A2 (desk services and traces) | The company letter or voucher stays with the booking instead of in a drawer |

This takes Phase 1 from 66 to 70 items, and the Priority 1 areas after Phase 1 from 86% to 87%. Each item's "done when" is in the [Phase 1 plan](01-phase-1-plan.md).

## What Stay360 has that the data sheet does not mention

Area 31 of the register. Already built: the full general ledger (31.09), expenses and suppliers (31.10), kitchen stock and recipe costing (31.14, 31.15), preventive maintenance (31.18), the owner's phone dashboard (31.20) and profit and loss per branch (31.24). Planned: WhatsApp bookings and local payment methods (31.01, 31.03), which wait on Track C. These are where Stay360 differs from OPERA for a hotel like Sunset BnB.

## Feature by feature

Each line gives the register rows and their status today. "(new)" marks a row added by this review. For a whole capability the line gives the area's score.

### Key capabilities

| Data sheet | Register |
|---|---|
| Multi-property | area 27 at 56% |
| Revenue management | 08.26 Integration · 31.06 Missing |
| Reservations management | area 4 at 73% |
| Group management | area 19 at 73% |
| Profiles and loyalty | area 7 at 57% · area 23 at 3% |
| Rooms management | area 5 at 85% |
| Front office | area 6 at 68% |
| Housekeeping | area 12 at 84% |
| Maintenance | area 13 at 100% |
| Vacation ownership | not adopted (see below) |
| Cashiering and payments | area 15 at 69% |
| Accounts receivable | area 16 at 94% |
| Agent commissions | 11.08 Partial · 11.09 Improve · 11.10 Completed |
| Reporting and analytics | area 25 at 91% · area 26 at 79% |
| Gaming accounting | not adopted (see below) |
| Mobile guest experience | area 22 at 46% |

### Profiles

| Data sheet | Register |
|---|---|
| Individuals, companies, groups, contacts, travel agents | 07.01 Completed · 07.02 Completed · 07.04 Partial · 07.05 Partial · 07.03 Missing |
| Shared across the portfolio | 07.22 Completed · 27.03 Completed · 27.04 Missing |

### Rate management

| Data sheet | Register |
|---|---|
| Best available rates and dynamic rate tiers | 08.01 Completed · 08.11 Partial |
| Availability views with inventory protection | 05.02 Completed · 05.09 Improve |
| Discounted, negotiated and package rates | 08.24 Completed · 08.05 Completed · 08.10 Missing |
| Yield management and stay restrictions | 08.26 Integration · 08.18 Completed · 08.19 Completed |
| Multi-currency rate quoting | 08.27 Missing (new) |
| Promotion handling | 08.07 Partial |
| On-hold and in-session inventory | 05.18 Partial (new) |
| Real-time rate changes | 08.16 Completed |

### Front office

| Data sheet | Register |
|---|---|
| Automatic room assignment | 06.10 Partial |
| Queue rooms | 06.20 Completed |
| Electronic registration cards and pre-registration | 06.12 Completed · 06.13 Completed · 22.01 Completed |
| Back-to-back reservations | 04.28 Completed (new) |
| Scheduled room moves | 06.26 Missing (new) |
| Credit monitoring | 15.28 Partial (new) |
| Transaction automation | 09.15 Partial · 18.07 Completed |
| Quick charge posting ("Post-It") | 15.07 Completed |
| Automatic folio settlement | 15.29 Integration (new) |
| Scheduled check-outs | 06.27 Missing (new) |
| Multiple folios, routing, split billing | 15.02 Missing · 15.27 Missing · 15.03 Partial |
| Batch deposits, charges and authorisations | 15.30 Missing (new) · 15.22 Integration |
| Rolling no-shows | 17.18 Missing (new) |
| Early departure fees | 17.19 Completed (new) |
| Quick check-out | 06.23 Missing |

### Group management

| Data sheet | Register |
|---|---|
| Master and sub-blocks | 19.02 Completed · 19.18 Missing (new) |
| Sell limits | 05.10 Partial |
| Shoulder dates | 19.19 Missing (new) |
| Deposits, restrictions and cancellations | 19.14 Completed · 19.12 Completed |
| Wash schedules | 19.20 Missing (new) · 19.13 Completed |
| Tour series | 19.21 Missing (new) |
| Custom block statuses | 19.22 Missing (new) |
| Rooming list imports | 19.23 Completed (new) · 19.08 Completed |
| Simple events | 21.03 Completed · 21.07 Completed |
| Group stationery | 19.24 Partial (new) |
| Mass reservation updates | 04.29 Missing (new) |
| Key packets | 06.28 Integration (new) |
| Mass check-ins | 06.05 Partial |

### Housekeeping and maintenance

| Data sheet | Register |
|---|---|
| Automatic task sheets | 12.04 Completed · 12.05 Missing |
| Credit-based workload | 12.13 Completed |
| Mobile access | 12.17 Completed · 29.02 Completed |
| Discrepant rooms | 12.14 Missing |
| Task priority from room and booking status | 12.07 Completed |
| Out of order and out of service | 12.26 Completed · 12.27 Completed |
| Charge posting from the phone | 12.28 Missing (new) |
| Maintenance tracking | 13.06 Completed · 13.11 Completed |

### Finance

| Data sheet | Register |
|---|---|
| Deposits, recurring charges, adjustments | 15.13 Completed · 09.15 Partial · 15.09 Completed |
| Direct bill and aging | 16.02 Completed · 16.09 Completed |
| Automated reminders and statements | 16.11 Partial · 16.08 Completed |
| Income audit | 18.18 Partial (new) |
| Casino comp accounting and patron tracking | not adopted (see below) |
| Export to back-office systems and ERP | 18.15 Partial · 30.06 Partial |

### Reporting, integration and related products

| Data sheet | Register |
|---|---|
| Built-in reports | area 25 at 91% |
| Custom dashboards | 02.01 Missing · 26.01 Missing |
| Custom reports and visualisations | 26.14 Missing (new) · 26.13 Partial |
| Across properties and portfolios | 26.08 Completed · 27.14 Completed |
| REST APIs, self-service build and test (OHIP) | 01.10 Partial · 30.20 Partial |
| Partner marketplace | 30.21 Missing (new) |
| Loyalty; Sales and Event Management; Guest Engagement; Distribution; Central | 01.05 Missing · 01.04 Partial · 01.06 Missing · 01.03 Missing · 01.02 Partial |

### What the screenshots show

| Data sheet | Register |
|---|---|
| Booking page: alerts, attachments, call history, notes, linked booking | 04.21 Completed · 04.30 Missing (new) · 04.31 Partial (new) · 04.20 Completed · 04.28 Completed (new) |
| "Check for available upgrades" | 04.25 Completed · 24.03 Missing |
| Dashboard tiles the user arranges | 02.01 Missing |
| Arrivals, in house, departures, rooms available, rooms sold by rate code | 02.03 Completed · 02.05 Completed · 02.04 Completed · 02.08 Completed · 25.04 Completed |

## The new rows

| Register | Feature | Status | Phase | Size | What exists today | What to build |
|---|---|---|---|---|---|---|
| 04.28 | Back-to-back (linked) stays | Completed | Done | – | A booking can continue a stay (reservation_room.continues_line_id): it checks in to the same room with the same registered people in one step, and the booking page links the next and previous stay (front-desk.service.ts, reservations.service.ts) | – |
| 04.29 | Mass reservation updates | Missing | Phase 2 | M | None: bookings are changed one at a time (a rooming list books many at once) | Change many bookings at once from a filtered list (notes, rate, segment, cancel), with an audit entry for each |
| 04.30 | Reservation attachments | Missing | Phase 1 | S | None: files attach to finance entries and maintenance jobs, not to bookings | Attach files to a booking (company letter, voucher, ID copy), with who added them and access by permission |
| 04.31 | Call history | Partially completed | Phase 3 | S | The voice agent records callback requests and their outcome (callback_request, mcp/admin.ts); they are not linked to a booking, and calls the desk takes are not logged | Log calls on the booking (who, when, what was agreed) and link voice-agent callbacks to it |
| 05.18 | On-hold and in-session inventory | Partially completed | Phase 1 | S | Option bookings hold their rooms until an expiry (hold on a new booking, option_expires_at); nothing is held while the desk is still filling in a booking or quotation | Hold the rooms for a few minutes while a booking or quotation is being made; release them if it is abandoned |
| 06.26 | Scheduled room moves | Missing | Phase 2 | S | Room moves happen at once, and only for an in-house guest (front-desk.service.ts moveRoom) | Plan a move for a later night of the stay; hold the room and put the move on that day's list |
| 06.27 | Scheduled check-outs | Missing | Phase 3 | M | None: each check-out is done at the desk | Check a guest out automatically at a set time when the bill is settled or covered |
| 06.28 | Key packets for groups | Requires integration | Phase 3 | S | None: depends on a door-lock system (30.08) | Make the keys and welcome packets for a group's rooms in one go once door locks are connected |
| 08.27 | Multi-currency rate quoting | Missing | Phase 2 | M | Rates and quotations are in the property's currency only; a foreign guest gets the international rate in that currency (rates, quotations) | Show a quotation and the booking price in the guest's currency at a stated exchange rate, with the bill kept in the property's currency |
| 12.28 | Charge posting by housekeeping | Missing | Phase 2 | S | None: charges are posted at the desk or by the outlets | Let housekeeping post minibar and laundry charges from the phone to the room's bill, by permission |
| 15.28 | In-house credit monitoring | Partially completed | Phase 1 | S | The guest ledger and the night audit list in-house balances and open bills (night-audit.service.ts); there is no limit per stay and no alert when a balance passes the deposit taken | A credit limit per stay (from the deposit or the company), with an alert to the desk when the balance passes it |
| 15.29 | Automatic folio settlement | Requires integration | Phase 3 | M | None: bills are settled at the desk; needs a stored card through a payment gateway | Settle a bill to the stored card automatically at check-out |
| 15.30 | Batch processing | Missing | Phase 2 | M | None: deposit requests, charges and card checks are done one booking at a time | Ask for deposits, post a charge or check cards for many bookings at once, with a list of what failed |
| 17.18 | Rolling no-shows | Missing | Phase 1 | S | A guaranteed booking that does not arrive becomes a no-show at the night audit (17.12) | For a guaranteed booking, keep the room and move the arrival on a night at a time, up to a set number of nights, charging each night |
| 17.19 | Early departure fees | Completed | Done | – | A same-day early departure is charged by the property's short-stay rule, a whole night, or an amount the desk chooses, with a reason (front-desk/schemas.ts, check-out screen) | – |
| 18.18 | Income audit | Partially completed | Phase 2 | M | Day review lists the day's arrivals and money by method; the night audit lists open bills; charge reviews and the ledger posting are checked (insights, charge-review, finance) | A review of the day's revenue the morning after, with corrections recorded and a sign-off |
| 19.18 | Master and sub-blocks | Missing | Phase 3 | M | A group has one block per room type and dates (groups.ts) | A master block shared by sub-blocks (each company at a conference, say), with pickup per sub-block |
| 19.19 | Shoulder dates | Missing | Phase 3 | S | None | Offer the group rate on nights before and after the main block, from separate shoulder inventory |
| 19.20 | Wash schedules | Missing | Phase 2 | S | Unused rooms go back at the cut-off date (19.13), with no steps before it | Release a set share of unpicked rooms on dates before the cut-off |
| 19.21 | Tour series | Missing | Phase 3 | M | None: each group is made on its own | Make a series of the same group on repeating dates from one template |
| 19.22 | Custom block statuses | Missing | Phase 2 | S | A group is open or cancelled (groups.ts) | A block flow (inquiry, tentative, definite, lost) set by the business, saying which statuses hold rooms |
| 19.23 | Rooming list import | Completed | Done | – | A group is filled from a spreadsheet of guests: every row is checked against the block, then all are booked or none (reservations/rooming-list.ts, Groups screen) | – |
| 19.24 | Group stationery | Partially completed | Phase 2 | S | Quotations and booking confirmations print in the property's look (quotations, documents); there are no group letters or templates the property can edit | Group confirmation, rooming-list request and invoice letters from templates the property can edit |
| 26.14 | Custom report builder | Missing | Phase 3 | L | Reports are fixed, with filters and exports (reports, insights) | Build a report by choosing fields, filters and grouping; save and share it |
| 30.21 | Integration marketplace | Missing | Phase 3 | L | API keys with scopes exist for connected apps (mcp/admin.ts); there is no catalogue of partners | A self-service page listing partners that can connect, with keys, a test mode and a log for each connection |

