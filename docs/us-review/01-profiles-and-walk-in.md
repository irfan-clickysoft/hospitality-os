# US review 1: profiles and walk-in check-in

**Source:** Logicon's review of 30 December 2026, on the Larkmont demo. **Checked against the code on 2 January 2027. Status: steps 1 to 3 are built (2 January 2027); steps 4 and 5 are a plan.**

Logicon asks for two things: a guest profile that can be made without a booking, and a walk-in checked in from one screen. Both are fair. About half of the other gaps they list are already built, but the front desk sign-in cannot see some of them, or the demo has no data to show them.

## What they said, and what is true

| Their point | Their rating | What the code does today | Verdict |
|---|---|---|---|
| No New guest on Guests | High | The API can create a guest (`POST /v1/guests`), and the front desk has the right. The Guests page has no button | **Real gap**, mostly a screen |
| Duplicates pair different people who share a phone | High | `duplicates()` pairs on phone **or** email **or** name with nationality. The demo makes it worse: it gives its guests few distinct phone numbers | **Real gap** |
| Merge is only a request | High | A merge moves bookings, bills, preferences, consent and loyalty points, with an audit entry. A second person must approve it, on purpose | Built; explain |
| Search first in every booking flow | Medium | New booking and walk-in both search name, phone and email (walk-in also ID number). Website bookings always make a new profile and never point out a likely match | Mostly built |
| No company link on the guest profile | Medium | It is there, but only for people with `company.view`. **Front desk and reservation agents do not have it**, so they see no company on the profile or in a new booking | **Real gap** for the desk |
| Company rate and billing | Medium | Negotiated rates and standing billing instructions work on a new booking. The guest's company is not filled in by itself, walk-in has no company field, and a booking's company cannot be changed later | **Partly** |
| Travel agent profile | Medium | Built: IATA number, commission terms, link to bookings, production report. It sits under Finance, and the demo has no agents, so the field never shows | Built, hidden |
| Contact profiles | Medium | Built: up to 30 per company, with roles. A group has one typed-in contact | Built for companies |
| Rooming list | Medium | Built: paste or CSV, checked row by row, all booked or none. No .xlsx upload | Built, **with two faults below** |
| Group check-in and check-out | Medium | Built, from the group's page | Built |
| One-screen walk-in | High | One sheet finds or creates the guest, picks a room, prices, books and checks in. It has no address, company, tax total, payment or keys, and no warning when the guest already has a booking today. Dirty rooms are blocked unless a manager overrides | **Partly** |
| Card hold, door keys | High | Not built. Each needs an outside provider | Real gap, outside |
| Live Expedia, Booking.com, GDS | High | Not built. In the channel manager plan | Real gap, outside |
| US formats | Medium | `USD 389`, `29 Dec`, square metres, "Driving licence" | **Real gap** |
| ID masked, consent per guest | – | Built | Built |
| Anonymise or deactivate a guest | – | Not built | Real gap |

## Faults we found while checking, which they did not report

The first three were reproduced on a test database; the fourth was read in the code.

1. **A rooming list can book the wrong person.** It matches on phone alone. A list naming Daniel Vasquez with Abigail Russell's number booked the room to Abigail, and two new people sharing one office number were both booked to the first. The preview does name the existing profile, but is easy to miss.
2. **US phone numbers are not recognised as the same.** `(312) 555-0142` and `+1 312 555 0142` count as different, so a true duplicate gets through.
3. **Rooming-list dates are read day first.** `12/13/2026` is refused, and by the same rule `12/11/2026` would be taken as 12 November. The second case gives no error if the block covers that date.
4. **The stays on a guest's profile are looked up by name**, so two guests with the same name see each other's stays.

## The work

Sizes: S small, M medium, L large.

### Step 1: fix what is wrong, and New guest

**Built 2 January 2027** (migration 0203). Not live until it is merged and released. Notes on how it works:

- **Same person** means the name agrees and the phone or email is the same. A middle name may be missing, a last name may be cut to its initial, and "Russell, Abigail" is read as "Abigail Russell". "J Smith" is not taken for "John Smith", and "Jr" is kept apart from the father.
- The saved phone numbers of hotels outside Pakistan are read again once from what was typed. Hotels in Pakistan are not touched.
- A date that cannot exist the way the country writes it is refused, never turned round.
- A guest made with a phone or email that is on file already is still asked about before saving, whatever the name.
- State ID is a new ID type, offered at US hotels only.

| # | Work | Size | Done when |
|---|---|---|---|
| 1.1 | Rooming list, guest import and waiting list: use an existing profile only when the name agrees as well as the phone or email; otherwise make a new one and say so in the preview | M | Daniel is booked as Daniel |
| 1.2 | Duplicates: pair on name plus phone, or name plus email. Name alone is no longer enough | S | A shared phone alone never lists a pair |
| 1.3 | Phone numbers read by the hotel's country, with existing numbers put right once | M | Both spellings above find one guest |
| 1.4 | Rooming-list dates by the hotel's country; the preview writes the month in words | S | 12/11 is December 11 in Chicago |
| 1.5 | Stays on the profile by guest, not by name | S | Namesakes are kept apart |
| 1.6 | **New guest** on Guests: search first, likely matches shown, then name and a phone or email; optional address, company and preferences. After saving: create reservation, check in now, or done | M | The front desk makes a guest with no booking |
| 1.7 | "Driver's license" and "State ID" for US hotels | S | No British wording in the ID list |

### Step 2: company at the desk

**Built 2 January 2027** (migration 0204). Not live until it is merged and released. Notes on how it works:

- **Names only.** Picking a company is a right of its own (`company.choose`). The front desk and reservation agents have it, and so does every role that already sees companies. It shows names, never a credit limit, a balance or a contact. Groups, quotations, room hire and choosing another payer for a bill window still need `company.view`.
- **The rate rule.** A contracted rate that is sold only as "Corporate" is now open to that company's guests by phone, direct and at the desk. A rate that names one of those ways itself is sold only by the ways it names. OTAs and agents never get it this way.
- **New booking.** A booking started for a guest opens with their company. If the guest is picked later, the desk is offered that company's prices; nothing changes by itself.
- **Walk-in.** The company's own rate is taken first. If it cannot be sold for those nights, the public rate is.
- **Existing booking.** The new total is shown before anything is saved. The contract's price replaces a discount on the nights it covers, even when the discount was better, so "Keep the price" changes only the company and who pays. If the company has several rates, the one with the same meals comes first. The cancellation terms stay as booked.
- **The old company.** Nothing more goes to its bill window. What is on it stays, and the desk is told how much.
- **Not included.** Bookings of a group follow their group.

| # | Work | Size | Done when |
|---|---|---|---|
| 2.1 | The desk can pick a company by name, without its credit limit or balance (decision 1) | S | Front desk links a guest to Northwind |
| 2.2 | The guest's company fills in on a new booking, and its rate shows | S | Jessica Lee's booking opens with the Northwind rate |
| 2.3 | Company on a walk-in, with its rate. The demo's corporate rate is not sold to walk-ins today, so the rate rule needs a look | M | A walk-in gets the company rate |
| 2.4 | Add or change the company on an existing booking: reprice only nights not yet charged, then apply its billing | L | Linked mid-stay; past nights unchanged |

### Step 3: one-screen walk-in

Needs steps 1 and 2. Size L. Three panels (guest, stay, payment) replacing today's sheet, for desk and tablet:

- ready rooms as tiles, others greyed out with the reason;
- nightly rate, tax and total for the stay;
- address, ID and registration card signature in the same flow;
- a warning if the guest already has a booking today;
- payment by recorded slip for now, with a place for the card hold and keys once connected;
- works by keyboard alone.

**Done when** a new guest is checked in within two minutes without leaving the screen.

**Built 2 January 2027** (no migration). Not live until it is merged and released. Notes on how it works:

- **All or nothing.** One button books, checks in, records the payment, and saves the address and the signed card. If one part cannot be done (no cash drawer open, for example), nothing is saved and the screen says why. Pressing it twice does it once.
- **Rooms.** The rooms of the chosen type are tiles, ready ones first. The others say why not: a guest in it, booked from a date, out of order, or to be cleaned. A room still to be cleaned can be given only by someone with the override right.
- **Booked already.** The warning looks for a booking due today, or a stay under way, at this branch, by profile, phone, email or name. It offers to open that booking; it does not stop the desk.
- **Shared phone.** When the phone or email is on another profile, the desk picks that guest or says "a different person". Before this, the walk-in stopped there.
- **Payment.** Cash, card slip, wallet or bank transfer, starting at the whole stay with tax. When a company may pay for the room the amount starts empty. Foreign cash and loyalty points are taken after check-in, as before.
- **Signature.** Optional; otherwise the card is signed on paper. If the name, the stay or the price changes after signing, it is signed again.
- **Keyboard.** Tab, the arrow keys for rooms, and Ctrl + Enter to finish. Only the signature needs a finger, pen or mouse.
- **Not included.** Card holds and door keys have a note where they will go; each waits for an outside provider. One room at a time: several rooms are a new booking or a group.

### Step 4: US formats

Size L, because dates and money are written in many places, including bills and emails. `$389`, `Dec 30`, square feet and US wording, chosen by the hotel's country. Pakistani hotels must not change.

### Step 5: make what exists easy to find

| # | Work | Size |
|---|---|---|
| 5.1 | One Profiles area: Guests, Companies, Travel agents, Groups | M |
| 5.2 | "Linked to" (company, group or agent) on today's arrivals | S |
| 5.3 | Group check-in from Today | S |
| 5.4 | .xlsx rooming lists | S |
| 5.5 | Likely matches shown to the desk when a website booking arrives. Never merged by itself, and never shown to the guest | M |
| 5.6 | Anonymise a guest on request, keeping the bills; make a profile inactive | L |
| 5.7 | Demo data: travel agents, company billing instructions, and distinct phone numbers | S |

### Waiting on someone outside

| Work | Waits for |
|---|---|
| Card hold, and release or charge at check-out | A US card processor with terminals |
| Key encoding | The lock maker of the first US hotel |
| Expedia, Booking.com, GDS | The channel manager plan ([docs/channel-manager](../channel-manager/00-index.md)) |

## Where we differ from their order

- They put duplicate matching last. We put it first, because the same fault can book a room to the wrong person.
- Their mock-up asks for ID and address to save a profile. Their own document asks for ID only at check-in. We follow the document: a phone caller has no ID to show, and we hold less personal data.
- Their mock-up makes the mobile number compulsory; the document accepts phone or email. We accept either.
- We keep the second person's approval on merges, because a merge cannot be undone.

## Decisions for the owner

1. **May the front desk pick companies?** Suggested: yes, by name only, with credit limits and balances still hidden.
2. **Does this go ahead of the current work?** Suggested: step 1 now, since its faults can affect any hotel; steps 2 to 5 once Logicon agrees the order.
3. **Which US card processor and lock maker first?** Ask Logicon which ones their hotels use.
