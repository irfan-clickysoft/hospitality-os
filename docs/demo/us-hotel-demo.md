# The US demo hotels: a guide for reviewers

**Larkmont Hotels & Resorts** is an invented American hotel company for showing Stay360 to a consultant or partner. It is a business of its own: its people see only Larkmont, and no other business sees it. The company, the hotels, the people and the figures are all made up. The tax rates are illustrations, not tax advice. The pictures are free stock photographs (`apps/api/demo-media/README.txt`).

| | Larkmont Grand Chicago (CHI) | Larkmont Miami Beach Resort (MIA) |
|---|---|---|
| Rooms | 42 in 5 types, Deluxe King to Presidential Suite | 20 in 3 types, Resort King to Cabana Suite |
| Prices | USD 389 to 3,200 a night, before tax | USD 459 to 1,090 a night, before tax |

It opens with three weeks of history: about 450 bookings, guests in the house now, arrivals and departures for today, bills and card payments in US dollars, night audits, housekeeping, maintenance, room service, corporate accounts, groups, events and the ledger.

## Signing in

Company code: `larkmont`. Every person has the same password, which the person who invited you gives you. The part before `@larkmont.example.com`:

| Sign in as | Who | Good for seeing |
|---|---|---|
| `owner` | Owner | Everything, both hotels |
| `ceo` | Chief operating officer | Both hotels, results |
| `gm.chicago`, `gm.miami` | General managers | One hotel, every department |
| `manager` | Front office manager, Chicago | Hotel set-up and daily control |
| `sales`, `sales2` | Director of sales, sales manager | Groups, quotations, events, corporate bookings |
| `finance` | Corporate accountant | Receivables, tax, ledger, bank |
| `frontdesk`, `frontdesk.miami` | Front desk agents | Check-in, check-out, payments |
| `nightaudit` | Night auditor, Chicago | Closing the day |
| `housekeeping`, `housekeeping.miami` | Executive housekeepers | The room board, inspections |
| `attendant`, `attendant2`, `attendant.miami` | Room attendants | A cleaner's own list, on a phone |
| `engineering` | Engineer, Chicago | Work orders |
| `chef`, `chef.miami` | Executive chefs | Kitchen orders, menu |
| `security` | Lobby security, Chicago | The gate's view |

The public booking page is at `/book/larkmont`.

## An hour's tour

1. **Front desk** (`frontdesk`): Today, check in an arrival, add a minibar charge, take a card payment, check out a departure.
2. **Sales** (`sales`): make a booking for a company, open the group, send the quotation on.
3. **Housekeeping** (`housekeeping`): the board, assign a room, inspect one.
4. **General manager** (`gm.chicago`): Reports, Budgets, Revenue Protect, the open work orders.
5. **Finance** (`finance`): company accounts and their ageing, card settlements, the trial balance.
6. **Guest** (no sign-in): book a room at `/book/larkmont`.
7. **Owner** (`owner`): Administration, to see how rooms, rates, users and rights are set up.

Change anything you like: it touches no real guest and sends no email from the test copy. Send feedback with **Report a problem or share feedback**, in the app itself.

## Known differences from a US hotel

The system was built for hotels in Pakistan first. We know of these and would like your view on what matters most:

- Every guest who is not Pakistani, an American in Chicago included, must check in with a **passport**. A driver's licence should do.
- The booking page asks guests to tick "I am a foreign national (not Pakistani)".
- Amounts read `USD 389`, not `$389`; dates read `28 Dec`, and room sizes are in square metres.
- Room tax is one rate per code. State, county and city shares need a code each.
- Card payments are recorded by hand from the terminal's slip. There is no US card processor, pre-authorisation or tokenisation.
- There is no live connection to Expedia, Booking.com or a GDS.
- Phone number examples are Pakistani.

## For whoever runs the test copy

It loads by itself, once, on a hosted test copy (`HOS_TEST_COPY=1`), beside the running server, a minute or a few after the start. The log says `demo hotel ready`. It never loads on a real system. `DEMO_HOTEL_PASSWORD` gives it a password of its own; without it, it uses `DEMO_PASSWORD`, which also opens the Sunset demo.

The hotel's day moves on only when the night audit runs, so an old copy looks out of date. The automatic night run (off to begin with) closes days that nothing blocks; guests due to leave still need checking out. For a fresh one, load it under another company code: `DEMO_HOTEL_SLUG=larkmont2 node apps/api/dist/cli/seed-demo-hotel.js` in the API container, or `pnpm --filter @hos/api seed:demo-hotel` on a developer's machine.
