# Booking page: each branch's own page where guests book

**Status, 27 December 2026: plan approved. The founder accepted the defaults of B-1 to B-11 on 26 December 2026. Steps 1 to 9 are built: the server, the page a guest books on at `/book/<business>/<branch>`, the emails a guest gets after booking, the manager's screen with the preview, the test booking, Selling online in the Setup check and new web bookings in the inbox, and the page of all a business's branches at `/book/<business>`, the button for the hotel's own website and link previews. Step 8 hardened it: a threat model and review ([booking-page-security.md](booking-page-security.md)), tests that one business never sees another's data, a load test, each visitor's own address behind proxies, and the browser test in the automatic checks. Step 9 added the staff guide under Help, in English and Urdu, the pilot's figures on the manager's screen, and the pilot's steps ([booking-page-pilot.md](booking-page-pilot.md)). On 28 December 2026 the owner decided the review's three questions; two are built: a share of rooms for web bookings with nothing paid, set by the manager, and the page on an address of its own (see "The owner's decisions of 28 December 2026" after step 9). Each hotel may also have its own name, such as `book.creekhotel.pk`, set by its owner on the booking page screen (see "Each hotel's own address"); it is off on a server until `HOTEL_ADDRESSES=on`. The page is OFF for every branch until a manager turns it on, so nothing is public yet: the pilot at Creek starts with the Urdu review.**

This is the "microsite" for each branch. It is one page per branch that shows the branch and takes bookings. There is also one page for all branches. It is Phase 1 of the roadmap (tasks P1-07 to P1-14 in [K §K.4](channel-manager/K-roadmap.md); P1-06 is not part of it). The requirements are written already, and this plan does not repeat them:

- [E §E.7](channel-manager/E-functional-requirements.md) CHM-BE-001 to 011
- [F §F.3.5 and §F.9.3](channel-manager/F-architecture-data-model.md)
- [H WF-05 and WF-16](channel-manager/H-integration-workflows.md)
- [L TC-05](channel-manager/L-qa-acceptance.md)

This plan says how to build them on the code as it is now, in which order, and what you need to decide first.

---

## What the guest gets

1. **An address for each branch,** for example `stay360.sunsetbb.com/book/<business>/<branch>`. It can be shared on WhatsApp, Instagram and Google, and put behind a *Book now* button on sunsetbb.com.
2. **The branch's page:** logo and colour, pictures of the branch, its rooms and common areas, the map, check-in and check-out times, and the house rules. All of this is already entered under each branch's property page (#221). Today only guests who already have a booking can see it.
3. **A search:** dates, adults, children, and *guests from abroad* where the price or tax differs for them. The answer shows only rooms that can really be booked. Each room shows its price for the whole stay with tax, and its cancellation rule in plain words.
4. **The room is held for 15 minutes** once the guest chooses it. The page shows the time left, and the room count falls at once for every other way of selling.
5. **Details:** name, mobile, email, nationality and requests. There is a separate, unticked box for offers.
6. **How to pay:**
   - *pay at the hotel*, or
   - *bank transfer by a deadline*. The booking waits until the transfer is verified, then confirms itself.

   Online payment comes later (see *Later*).
7. **Confirmed:** a confirmation number and the guest's own booking page. That page exists already: payments, bank details, sending a transfer slip, map, house rules, changes and room service. An email with the same link follows.

---

## Where this plan departs from the earlier documents

| Topic | This plan | Earlier documents | Why |
|---|---|---|---|
| The 15-minute hold | A new `booking_hold` record, as F §F.3.5 says. Once the guest chooses bank transfer, the hold becomes a booking that waits for payment (status OPTION), as staff holds do today. | Hold until payment (F §F.3.5) | A hold made before the guest gives a name should leave nothing behind. An unfinished checkout made as an OPTION would use up a confirmation number and leave a cancelled booking. Once there is a guest and a deadline, the existing OPTION does everything needed: transfer slips, the booking page, automatic confirmation when the money is verified, and expiry. |
| Publishable keys | **Not in Phase 1.** | One key per branch, bound to allowed websites (F §F.9.3) | The hosted page runs on our own address. The *Book now* button on a hotel's website only opens that page, so it calls nothing on our side. Keys are needed only when a hotel's own developers call the API, and come with the first such hotel. |
| How the page is built | In the existing web app (React), with its own small download and real addresses (`/book/...`, not `#/...`) | A separate Next.js app (Phase 0 §Y) | One app to build, release and secure. Guest pages already have English and Urdu, right-to-left text, pictures, the map and branding. Link previews and Google come from page titles that the API writes into the page (step 7). |
| Expiry | The existing 30-second job (P1-02) also ends web holds | A separate batch worker (F §F.3.5) | One job, one place to watch it. The volume is small. |
| Online payment at launch | No | Founder decision N-05 default: no | PayFast stays on the test system until its testing is finished. |

---

## Decisions needed from you

**Answered on 26 December 2026: defaults accepted, no exceptions.** B-1, B-2 and B-4 also answer founder decisions N-03, N-05 and N-13.

| # | Question | Default |
|---|---|---|
| B-1 | Build the booking page now, before the channel engine (N-03)? | **Yes.** Built and tried on the test system. Nothing reaches the live system without your release code. |
| B-2 | How guests pay at launch (N-05) | **Pay at hotel, or bank transfer by a deadline.** Online payment after PayFast's testing is finished. |
| B-3 | Web address | ~~`stay360.sunsetbb.com/book/<business>/<branch>` at first. A hotel's own address (such as `book.sunsetbb.com`) later.~~ **Changed by the owner on 28 December 2026: an address of its own, such as `book.sunsetbb.com/book/<business>/<branch>`, before the pilot**, apart from the staff app and its sign-ins (booking-page-security.md, T8). Old `/book/` links at `stay360.sunsetbb.com` go on to it. **A hotel's own name (`book.<hotel>`), chosen the same day, is built too** (see "Each hotel's own address"). |
| B-4 | Price on the page (N-13) | **The same price as everywhere else.** Each branch may add one line about a benefit for booking direct (late check-out, pick-up). |
| B-5 | Which prices are shown | **The branch's public prices** (for everyone, sold direct, not tied to a company). A manager can leave any of them off the page. |
| B-6 | What the guest must give | **Full name, mobile, email, nationality.** No ID number online: pre-check-in asks for it before arrival. |
| B-7 | Bank transfer | **Pay within 24 hours.** Offered only when arrival is at least 2 days away. The page shows the full details of **one bank account per branch** that finance marks for guests. Today guests see only the bank's name and the last four digits, on purpose. |
| B-8 | Same-day bookings | **Allowed until 18:00 hotel time, pay at hotel only.** |
| B-9 | Size of one online booking | **Up to 3 rooms and 30 nights.** Larger: *Ask the hotel to call you*. |
| B-10 | When the page cannot take a booking (guest on the *do not rent* list, a compliance rule that needs a manager's approval, too large) | **The guest sees "Please call us", with the branch's number and a call-back form. The desk gets the call-back request.** The guest is never told why. |
| B-11 | Pilot | ~~**Creek** first, then Boulevard and Ramna.~~ **Changed by the owner on 1 January 2027: Boulevard:** first visible only to staff with a test link, then open to everyone for two weeks, then Creek and Ramna. |

---

## What we reuse

| Needed for | Already in the code |
|---|---|
| Room counts, holds, the record of every change | `InventoryService.hold()`, `releaseHold()`, `reserve()` and `lockNights()` (`apps/api/src/inventory/inventory.service.ts`). The movement ledger (P1-04). |
| Ending holds on time | The `expire-holds` job every 30 seconds (`apps/api/src/jobs/platform-jobs.ts`). `expireOptions()` keeps a hold that has money on it (`reservations/hold-money.ts`). |
| Price and availability | The rate engine (`packages/rates`). `RatesService.quote()` and `priceOne()`. Tax preview. |
| Which prices are public | `publicPlans` in the voice agent's catalogue (`apps/api/src/mcp/catalog.service.ts`). This is the definition the voice agent already uses for "what a website guest is offered". |
| Price fixed by the server | Signed 15-minute price tokens (`apps/api/src/rates/quote-signer.ts`). The booking is priced again on confirm. |
| Cancellation rule in words | `policyWords()` (`packages/rates/src/words.ts`) |
| Making the booking | `ReservationsService.createIn()`: source `WEBSITE` and channel `DIRECT` exist; confirmation numbers; Revenue Protect terms; outbox events |
| Never booking twice | Idempotency keys (`apps/api/src/idempotency`) |
| Finding the business from an address | `resolveTenantBySlug()` (`packages/db/src/tenant.ts`), as the guest app does. Branch by its code. |
| Secret links stored safely | Hashed tokens with the business in front (`apps/api/src/identity/tokens.ts`) |
| Bank transfer | Slips sent from the booking link. Two staff record and verify them. A verified payment confirms an OPTION that waits for it (`RpHoldConfirmer`). |
| After booking | The guest's booking page and its link (`GuestPortalService.tokenFor`) |
| Call-back requests | `callback_request`, as the voice agent uses |
| Pictures | `property_media`, `property_feature`, `room_type_media`, served in three sizes (`apps/api/src/media`) |
| Page parts | `apps/staff-web/src/pages/guest/*` (gallery, map, sections); readable brand colours; English and Urdu with right-to-left |
| Email | `MessagesService.compose()` and `MailService.send()` (SES, bounce handling, hourly limit) |

## What must change in existing code

1. **Holds made by the page are a new kind of reference.** `InventoryRef` allows only reservation, group and room block. So does the ledger's `ref_type` CHECK (`packages/db/migrations/0113_inventory_movement.sql`). Both gain `booking_hold`.
   *Done in step 2* (migration `0139_booking_hold.sql`).
2. **The room-count check must count web holds.** `checkInvariants()` expects `held` to equal the OPTION booking lines. Without this change, every web hold would show as a fault in the hourly check, in Setup check and in the night audit.
   *Done in step 2:* `held` is now the OPTION lines plus the rooms of open web holds.
3. **A booking without a staff member.** `createIn()` takes a staff user. A web booking has none: its history says *Website*. Payments and online-payment requests require a staff member in the database; this only matters for online payment later.
   *Done in step 3:* `createIn()` and the compliance check take no user. The booking's first history line has no staff member and reads *Booked by the guest on the website*. A discount approval still needs the person who asked for it.
4. **No other guest's details in a public answer.** On a phone or email match, guest creation answers with up to five other guests' names, phones and emails (`DUPLICATE_GUEST`, `guests/guests.service.ts`). That is right for the desk and must never happen on a public route. A web booking makes a new guest record each time, and the desk sees the possible match. Checks against the *do not rent* list are made silently (B-10).
   *Done in step 3:* the web booking's guest is created with `allowDuplicate`, so the duplicate check, and its list of other guests, is never reached from the page. A test proves that a phone and email already on file are neither shown nor in the way.
5. **A slip the guest sent keeps the hold.** Today only payments keep a hold from expiring, not slips (`hold-money.ts`). A transfer sent on time must not lapse because nobody has entered it yet. The hold is kept and goes to the desk's inbox.
   *Done in step 3:* `holdHasMoney` also counts a slip the guest sent that nobody has dealt with yet (`SUBMITTED`).
6. **Full bank details for transfers** on the guest page and in the message, only for the account marked for it (B-7). Today the page deliberately shows only the bank's name and the last four digits (`guest-portal/pricing.ts`).
   *Done in step 3:* Finance chooses one account per branch (`guest_bank_account`, right `finance.setup`). Only an open bank account used at the branch, in its currency, with the title and the account number or IBAN filled in, can be chosen. The guest page lists it first and in full; every other account keeps the last four digits only. Without a chosen account, transfer is not offered.
7. **Search without a staff member and without flooding.** `RatesService.quote()` is written for staff:
   - it needs a user
   - it shows every price plan and the reasons a plan cannot be sold
   - it records a *turned away* row for every sold-out search

   The public search uses the public plans only, keeps results for 30 seconds, and counts searches and sold-out searches per day instead.
   *Done in step 1:* `RatesService.publicOffers()` and the shared tax helper `taxOfStay()`, which the staff search now uses too.
8. **Messages in Urdu, and the first reader of events.** Message templates are English only. Nothing reads the outbox yet (`apps/api/src/outbox/readers.ts`): the confirmation email is the first reader (P1-13).

---

## The build, step by step

Each step is a pull request of its own. The page stays **off** for every branch until step 6. Everything is tried on the test system first, which is a demo copy that sends no email.

### Step 1: the branch's page and search (server)
- `booking_page` settings per branch:
  - state OFF, TEST, ON or PAUSED
  - which prices are shown
  - hold minutes (5 to 30, 15 to begin with)
  - payment choices and transfer deadline
  - same-day cut-off and largest booking
  - a short welcome text in English and Urdu
- `GET /v1/public/:business/:branch`: the branch, its pictures, common areas, rooms with pictures, map, times, house rules and policy in words. It answers *not found* while the page is OFF.
- `GET /v1/public/:business/:branch/offers?arrival&departure&adults&children&abroad`:
  - rooms that can be booked, each public price, total with tax, deposit, rule in words, and a signed price token
  - results kept 30 seconds
  - searches limited per visitor
  - searches and sold-out searches counted per day
- **Done when:** a test proves that a public answer never holds staff-only data (notes, reasons, other plans, other businesses), and that an OFF page looks exactly like an unknown address.
- **Built, 26 December 2026.** What there is now:
  - Migration `0138_booking_page.sql`: the `booking_page` settings, with the founder's defaults as column defaults; `booking_page_day`, the day counts; and the right `booking_page.manage`, for group owners, general managers and group GMs. A branch without a row has its page OFF.
  - For managers, under `/v1/properties/:propertyId/booking-page`: read the settings (anyone who can see the branch) and change them (`booking_page.manage`, with the version read, so two managers cannot overwrite each other). Also `preview` and `preview/offers`, to check a page in TEST, and `days`, the counts.
  - The page cannot be turned ON while the branch is not live, or while it would show no public price. It keeps at least one way to pay.
  - The two public addresses above. The branch part of the address is the branch's code in small letters, as `/book/sunset/creek`.
  - In the search, a date that has closed, a stay longer than the page allows, tonight after the cut-off, or (with pay at the hotel off) an arrival too close for a transfer gives no rooms and a reason to call. Bank transfer is offered only when arrival is at least 2 days away; tonight is pay at the hotel only. A visitor sees at most as many rooms left as one booking may take.
  - Tests: `apps/api/test/booking-page.test.ts`.

### Step 2: holding the room for 15 minutes (server)
- `booking_hold` as in F §F.3.5:
  - the token is stored only as a hash
  - the priced lines are copied from the price tokens
  - the visitor is recorded only as a hash, used for limits
- `POST /v1/public/:business/:branch/holds` takes the rooms with `InventoryService.hold()`. Limits, checked in the database so they hold across servers:
  - **at most 3 open holds per visitor**
  - web holds never take more than a share of a room type's rooms on a night (20%, and always at least 1)
- Changes 1 and 2 above. The 30-second job also ends web holds and gives their rooms back. `DELETE` lets a guest who goes back release the room at once.
- **Done when:**
  - 12 guests holding the last 3 rooms at once get exactly 3 holds
  - an ended hold frees its room within 60 seconds
  - the count falls at the hold (L TC-05)
  - the hourly room-count check stays clean with holds open
- **Built, 26 December 2026.** What there is now:
  - Migration `0139_booking_hold.sql`: `booking_hold` and `booking_hold_line`. The lines are a table, not the `lines jsonb` of F §F.3.5, so the room-count check and the share limit can count them night by night in the database. The token is stored as a SHA-256 hash; the visitor as a keyed hash (HMAC) of the business and their address, which cannot be turned back into the address.
  - `POST /v1/public/:business/:branch/holds` with `{ rooms: [{ priceToken }] }`, one token a room, all for the same dates. Only tokens this page could have given are taken: this branch, sold direct, no discount, a price the page shows. The page's rules are checked again at the moment of the hold (tonight after 18:00 is refused). All the rooms are held or none.
  - `GET …/holds/:token` shows the rooms, dates, price before tax, and the seconds left. `DELETE …/holds/:token` gives the rooms back at once.
  - Limits, in the database: a lock per visitor, so no more than 3 open holds even across servers; and after the hold, on every night, open web holds may not exceed 20% of the room type's sellable rooms, rounded up, and always at least 1. One hold alone may take every room the search offered it (up to the page's most rooms): the share limits holds beside other guests' holds, so a guest booking two rooms of a small room type is not refused, and a guest who is refused has really met other guests' holds. The nights are locked, so this also holds across servers.
  - A second 30-second job, `expire-web-holds`, ends holds whose time is up, each in its own transaction, skipping one another server is ending.
  - Tests: `apps/api/test/booking-holds.test.ts`.
  - To know: with 20%, a room type of 2 to 5 rooms can have only one web hold open on a night (of one room or several). A second visitor is told to try again in a few minutes. This is the plan's rule; it can be made a setting if it proves too tight.

### Step 3: details and confirmation (server)
- `PATCH …/holds/:token/guest`: details, requests and offers consent, recorded separately.
- `POST …/holds/:token/confirm` with an idempotency key and the payment choice. In one transaction:
  1. lock the nights
  2. price the stay again (a changed price is shown, never charged silently)
  3. give back the hold's rooms
  4. make the booking with `createIn()`
- **Pay at hotel** gives a confirmed booking. **Bank transfer** gives an OPTION that confirms itself when the transfer is verified, and lapses at its deadline otherwise.
- Revenue Protect decides deposit and guarantee as for any booking. The page shows its answer before the guest confirms.
- Changes 3 to 6 above. The cases in B-10 end in a call-back request, never in an error that names the reason.
- **Done when:** one confirm request sent twice makes one booking. A residency or price change is shown to the guest. A transfer verified by two staff confirms the booking without anyone pressing *Confirm*.
- **Built, 26 December 2026.** What there is now:
  - Migration `0140_booking_confirm.sql`:
    - the guest's details on the hold, cleared when the hold ends;
    - the yes to offers, with the words agreed to and the booking. Since main's guest profile (migration 0130, live since 27 December 2026) the yes is kept in its `guest_consent`, where the desk sees and changes it: "offers and news" by WhatsApp, SMS and email, from *the guest, on the booking page*. The guest's latest word stands;
    - `guest_bank_account`, the account each branch's guests transfer to;
    - a hold's new end, `CALL_BACK`.
  - `PATCH …/holds/:token/guest` takes full name, mobile, email, nationality, requests, arrival time and the offers box. No ID number (B-6). The answer is the hold with a summary:
    - the stay priced again for the guest's nationality, with tax;
    - whether that differs from what they chose, and why;
    - for each way to pay, the advance asked and by when.
    The advance is found by making the booking and undoing it, so it is exactly what *Confirm* would give.
  - `POST …/holds/:token/confirm` with `{ pay: AT_HOTEL | TRANSFER, total }`. The total is the one the guest last saw; any other total is refused with `PRICE_CHANGED` and the new summary, so a price is never charged without being shown. In one transaction it:
    - locks the hold;
    - prices the stay again;
    - gives back the hold's rooms;
    - books with `createIn()` as source *Website*;
    - closes the hold as `CONVERTED`.
  - The answer carries the confirmation number, the rooms, and the advance with the account in full and the booking number to quote. It also carries the guest page link.
  - **The hold is the idempotency key** (a change from the plan's separate key). The hold row is locked, so a second confirm, at the same moment or later, answers with the same booking (`replayed: true`) and never makes a second. This works for an hour; after that, the guest page has the booking.
  - **Pay at hotel** gives a CONFIRMED booking. Where Revenue Protect asks for an advance, the booking is at risk with its deadline, as for any booking.
  - **Bank transfer** gives an OPTION that confirms itself once the advance is in. Its deadline is the page's 24 hours, but never past the end of the day before arrival. The review step shows the guest that time itself, and the booking lapses at it. With under 2 hours left (the least a manager can set), transfer is not offered: this matters only when a manager offers it for arrivals one day away.
    - Recorded as a deposit and verified by a second person, the transfer confirms the booking with no one pressing *Confirm*.
    - Where Revenue Protect asks no advance, there is nothing to wait for, and the booking is confirmed at once.
  - **Nationality:** a price only for Pakistani guests or only for guests from abroad answers `RESIDENCY_CHANGED`: search again. A price for everyone is priced again for the guest's nationality and shown as changed.
  - **B-10:** a *do not rent* match on mobile or email, or a compliance rule that blocks or needs approval, ends the hold as `CALL_BACK`.
    - It makes a call-back request for the desk with the guest's details and, for staff only, why.
    - The rooms go back to sale.
    - The guest gets the same words in every case: we will call you; nothing is booked or charged.
  - Staff: `GET` and `PUT /v1/properties/:id/booking-page/transfer-account` (`property.view`, and `finance.setup` with a fresh second factor). The settings show the chosen account by its last four digits. The page cannot be ON with paying at the hotel off and no account chosen (`NO_WAY_TO_PAY`).
  - Tests: `apps/api/test/booking-confirm.test.ts`. Three safeguards were broken on purpose to check the tests notice:
    - without the lock on the hold, a double confirm fails;
    - without the slip rule, the booking lapses;
    - with the duplicate check, another guest's details appear in the public answer.
  - To know:
    - the words of the offers box are in English and Urdu in the code (`OFFERS_WORDS`); the Urdu wants checking by a native speaker before step 5;
    - the guest page's server answer now carries the chosen account in full. Step 4 shows it on the screen;
    - a web booking makes a new guest record each time, so a returning guest who books on the page gets a second record. Change 4 says the desk sees the possible match: that is not built yet, and there is no way to merge two guest records today.

### Step 4: the page itself (web)
- Its own entry in the web app, so a guest downloads only the booking page. Today a guest page also loads the staff app's styles and its whole dictionary. Real addresses under `/book/`: the web server needs one more rule.
- On the branch's page:
  - the search
  - rooms with pictures and prices
  - the hold with a countdown
  - details, payment choice and confirmation
  - then on to the guest's booking page
- English and Urdu, right to left, phone first, large touch targets, readable without the pictures.
- **Done when:** a phone on a slow 3G connection completes a booking (WF-05). The accessibility check passes in both languages.
- **Built, 26 December 2026.** What there is now:
  - **Its own small page.** `apps/staff-web/book.html` and `src/book/` are a second entry in the web app's build. A guest downloads about 74 kB compressed:
    - React and the shared formatting, 47 kB;
    - the page itself, 17 kB;
    - icons, its styles (3 kB) and the list of countries.
    The staff app's first load is about 400 kB. The page has its own dictionary (`src/book/words.ts`, English and Urdu, only its own words) and its own styles. A test walks its imports and fails if they reach the staff app's dictionary, screens, desk or shell.
  - **Addresses:** `/book/<business>/<branch>`, in lower case.
    - `deploy/Caddyfile` and `vercel.json` each have one rewrite to `book.html`. Vite's dev and preview servers do the same.
    - The Caddy rules were checked with Caddy 2.8: a `/book/` address gets the booking page, every other address the staff app, and the API is unchanged.
    - The staff app's offline service worker leaves these addresses alone.
  - **The screens.** Phone first, one column, every control at least 48 px high:
    1. **The branch:**
       - its name, photo, welcome and the benefit of booking here;
       - the search: dates, adults, children, and "I live abroad";
       - about the hotel: times, address with a map, common areas, rules, cancellation, terms, phone and WhatsApp.
    2. **Rooms:** photos and facts. For each price:
       - the total with tax, and "few left" when it applies;
       - the ways to pay and the advance;
       - each night's price, and the cancellation rule;
       - how many rooms.
       A room or a date that can't be sold says why, with the hotel's phone and WhatsApp.
    3. **Details,** under a bar that counts down the hold: name, mobile, email, nationality, arrival time, requests, and the offers box (unticked). Mistakes are named at the field before anything is sent.
    4. **Check and confirm:**
       - the price again, with tax; a changed price is shown with the reason;
       - paying at the hotel or by transfer, with the advance and deadline for each;
       - the guest's details, with a way back to change them;
       - the rules and the policy;
       - one button that shows the total.
    5. **Booked:**
       - the booking number, with a copy button;
       - the dates, the rooms, and the advance with its deadline;
       - for a transfer, the account in full (bank, title, number, IBAN in groups of four, and the booking number as reference), each with a copy button;
       - then on to the guest's own booking page.
    The page also has a screen for each of these: we will call you (B-10); the hold has ended, where one press searches again with the same dates; and no page at this address.
  - **The hold:**
    - its token is kept in the tab (sessionStorage), so a reload or a lost connection comes back to the same step and the same timer;
    - *Choose another room* gives the rooms back at once;
    - screen readers hear the time left at each whole minute from five minutes, and at 59 seconds.
  - **Refusals:** every refusal the server can send has words of its own (a test checks every code the public routes send). None names a guest-screening reason.
  - **Languages:**
    - English and Urdu, taken from `?lang=`, then the guest's earlier choice, then the phone's language;
    - Urdu runs right to left in a Nastaliq font. Numbers, amounts, IBANs and phone numbers stay left to right, with Latin digits;
    - light and dark follow the phone.
  - **The guest's own booking page** now shows the transfer account in full (B-7) while money is still owed, with copy buttons and the booking number as reference. Other accounts still show only their last four digits.
  - **Tests:** `src/book/book.test.ts` checks the wording for every server code, that Urdu and English have the same keys, the import walk, and the flow's rules. The browser test is `e2e/bookingpage.mjs`. It ran behind `deploy/Caddyfile` with its real Content-Security-Policy and compression, on an emulated Pixel 5, with Chrome's "Slow 3G" (2-second round trips, 400 kbit/s) and a processor four times slower:
    - the branch and its search show in 8.5 s. A whole booking, from the first byte to the booking number, takes 23 to 25 s and 89 kB;
    - English pays by transfer: the booking is an OPTION, the account shows in full, and the guest page opens with it. Urdu pays at the hotel: the booking is CONFIRMED;
    - a reload keeps the hold, and choosing another room gives it back;
    - a hold that ran out books nothing;
    - a page that is OFF looks like no page at all (since 29 December 2026 it names the hotel and how to call it);
    - with pictures turned off, every room still has its name, price and button;
    - the accessibility check (axe-core, WCAG 2.2 AA) passes at 14 points, in English (light and dark), Urdu (dark) and on the guest page;
    - the page breaks no Content-Security-Policy rule.
  - To know:
    - ~~Until step 5 there is no email.~~ Step 5 sends the booking number and the guest page link by email.
    - ~~The cancellation rule is written by the server in English only.~~ Since step 5 the server writes it in Urdu too, and the page shows the Urdu.
    - The page's Urdu is a first draft. It wants checking by a native speaker, with the offers words from step 3.
    - A search that ends in "call us" offers the phone and WhatsApp, not the call-back form of B-10. Only the cases found at booking make a call-back request.
    - Urdu was checked in dark mode only, and English in light and dark. Both use the same styles.

### Step 5: messages
- The first outbox reader:
  - a confirmation email for every web booking
  - for transfers: the bank details and deadline, one reminder before the deadline, and a notice if the booking lapsed
- Templates in English and Urdu, in the language the guest booked in.
- Offers only to guests who ticked the box, with a way out in every email (CHM-NOT-002).
- WhatsApp stays a link the desk sends, as today.
- **Built, 26 December 2026:**
  - **Four emails**, each at most once per booking, and only for bookings made on the page (the desk tells its own guests, as today):

    | Email | When | What it says |
    |---|---|---|
    | Booked | every web booking | confirmed, or (transfer) booked and waiting for the money: the account in full, the amount, the deadline at the hotel's time, the booking number as the reference |
    | Reminder | once, 6 hours before a transfer's deadline | the same account and amount; "already sent it? send the receipt from your booking page" |
    | Confirmed | a transfer booking confirmed later (the money was checked, or the desk confirmed it) | now confirmed, what was paid and what is left |
    | Lapsed | the transfer did not come in time | the rooms are no longer held, nothing was charged; call or WhatsApp the hotel if money was sent; a link to book again |

    Every email also carries the stay (dates with check-in and check-out times, rooms and guests, the total with tax), the link to the guest's own booking page, the hotel's address, phone, WhatsApp and map, and the cancellation and no-show rules (Booked and Confirmed).
  - **Language:** the page now sends the guest's language with the booking (`language` on confirm, kept on `booking_hold.language`). Each email is written in it. Urdu emails run right to left with Latin digits, as on the page.
  - **How they go:** the booking emails are the outbox's first reader (`booking-page-emails`), for `ReservationCreated`, `ReservationConfirmed` and `OptionExpired`. The reader only notes a row in `booking_email` (migration 0141), in the same transaction as the event's receipt, so an event read twice notes one email.
    - A job, `booking-emails`, runs every 15 seconds. It notes the reminders that are due, then sends what waits.
    - Each row is marked SENDING before it goes to the mail service. A server that stops at that moment leaves it unsent rather than sending it twice.
    - The email is written from the booking as it is when it goes. One that no longer fits (a booking cancelled before its confirmation went, a reminder after the money came) is SKIPPED with the reason.
    - Nothing is lost silently: email switched off, a blocked address, a guest with no usable address, or an email that could not go within 6 hours each leave the row SKIPPED with the reason in words, for the manager's screen in step 6. A failure from the mail service leaves it FAILED. The hourly limit leaves it waiting for the next round.
  - **The reminder** goes 6 hours before the deadline. It does not go within 6 hours of booking, nor in the last hour before the deadline. It does not go when money was paid, a transfer waits to be checked, or the guest sent a receipt (the same test that keeps the hold from expiring).
  - **The way out of offers (CHM-NOT-002):** every email ends with the guest's choice.
    - A guest who did not tick the box is told that no offers will come.
    - A guest who ticked it gets a signed link to `/book/stop-offers`. The link only opens a screen: one press there takes back every yes to offers that guest gave the business, by any way and wherever it was given (the desk then sees *No*, from *the guest, from the link in an email*), and notes it in the audit log. Each web booking makes its own guest record, so it takes back the yes on every record of the business with the same email or mobile number too. It takes a press because some mail programs open every link to check it.
    - The link has no end date: a way out must keep working. It names only the business and the guest, and is signed so nobody can stop another guest's offers.
  - **Urdu rules:** `policyWordsUr` in `@hos/rates` writes the cancellation, no-show and advance rules in Urdu. The page now shows them, in place of the English with an "In English" label.
  - **Tests:** `apps/api/test/booking-emails.test.ts` (12 tests) uses a stand-in mail service and covers:
    - the confirmation, once, with the guest page link that opens;
    - the transfer email in Urdu with the account in full;
    - no email for a desk booking;
    - the reminder's timing, none after a slip, and none in the last hour;
    - Confirmed after the money is checked, and Lapsed with a way to book again;
    - the stop link stops only that guest's offers, a changed link stops nothing, and pressing twice answers the same;
    - email off, and an email that waited too long;
    - escaping, only web addresses as links, and the Urdu reading order.
  - The browser test (`e2e/bookingpage.mjs`) reads the emails from the API's local mail file (`MAIL_DEV_OUTBOX`, which now keeps the HTML too). It ran behind Caddy as in step 4:
    - both guests got theirs in their language, the English one with the account in full;
    - the accessibility check passes on both emails and on the stop-offers screen;
    - opening the Urdu guest's link stops nothing by itself, and one press stops their offers;
    - the booking still takes 25 s and 90 kB on slow 3G.
  - **How the emails look:** the hotel's name as the heading, then the letter, the stay in a shaded box, the account in a second box, and the links by name. They are one column, at most 560 px wide, and long addresses wrap. In Urdu a line that mixes English and Urdu, such as "1 × Deluxe (2 بالغ)", reads right to left with its brackets in place; a number, an IBAN or a bank's name is kept whole.
  - To know:
    - **Replies go to one address for the whole system** (`MAIL_REPLY_TO`), not to the branch. The email's sender name is the branch's name. A reply-to address per branch is not built.
    - The links need `PUBLIC_BASE_URL`. Without it the emails carry no links; the way out then says to tell the hotel.
    - No offer emails exist yet. The consent and the way out are ready for when they do.
    - Changes made at the desk (new dates, a cancellation) send nothing from here, as today.
    - The Urdu of the emails and of the rules is a first draft, for a native speaker to check with the page's.
    - Times in Urdu read "11:00 AM", as on Pakistani receipts.

### Step 6: the manager's screen and Setup check
- *Administration → Booking page*, per branch:
  - state
  - prices shown
  - payment choices
  - preview on phone and PC
  - the address, and a QR code for the reception desk
- **Test booking:** the whole path runs and is then undone, so nothing is saved. Booking changes already use this when they preview a fee.
- Setup check gains *Selling online* (G §S12):
  - room types with pictures and guest limits
  - prices for the next 365 days
  - taxes
  - a cancellation rule on every price shown
  - a bank account marked for guests if transfers are on
  - the page's state
- A new right, *booking_page.manage* (owners and general managers).
- The desk sees each new web booking in the inbox.
- **Built, 27 December 2026:**
  - **The screen:** *Administration → Booking page*, for the branch chosen at the top. Owners and general managers change it (`booking_page.manage`, added in step 1); anyone else who opens it only reads. It holds, from the top:
    - the page's state as a badge, and its address in full, with *Copy address* and *Open in a new tab* (which opens the preview below);
    - **a card for reception:** the branch's name, a QR code of the address, "Book your next stay with us online" in English and Urdu, and the address. *Print a card for reception* prints the card alone, on one page. The QR code is drawn in the browser (`qrcode-generator` 2.0.4, MIT, 7.7 kB gzipped, loaded only on this screen), so the address never leaves the hotel's own system;
    - **what selling online needs**, each thing marked Fine or To do (the same list as the Setup check, below);
    - **emails guests did not get** in the last 30 days, newest first: the booking (a link to it), the guest, which email, and why (step 5 keeps the reason). One not needed because the booking changed first was not missed and is left out. While email is off for the whole system, the card says that guests who book on the page get no email and to send them their booking by WhatsApp. The card is hidden when there is nothing to say;
    - the state: *Off*, *In test*, *On* or *Paused*, each with a line saying who can see the page. *On* is only offered once the branch is live;
    - the prices shown, the ways to pay (with the transfer's hours and how many days ahead), the account guests pay into (chosen by those with `finance.setup`, as in step 3; others see which it is), the booking rules and the words on the page. *Save* sends only what changed, with the version it started from, so two managers saving at once cannot overwrite each other;
    - **the preview** and **the test booking** (below).
  - **The preview:** the page itself, as guests see it with the settings as saved, whatever its state, in a frame sized as a phone (390 × 760) or a computer (1280 × 800) and scaled to fit. It is the same page with `?preview=<branch>`: it reads through two manager routes (`/booking-page/preview` and `/preview/offers`, `booking_page.manage`), says at the top that it is a preview, and choosing a room there holds nothing ("nothing can be booked here; make a test booking instead"). It reloads after each save.
    - **The server headers change for this** (`deploy/Caddyfile`). Before, no page could be shown in a frame. Now the booking page may be framed by this site only (`X-Frame-Options: SAMEORIGIN`, `frame-ancestors 'self'`), and the staff app may frame it (`frame-src 'self'`). Every other page still refuses any frame (`DENY`, `frame-ancestors 'none'`). Another site still cannot frame the booking page. The demo on Vercel sets no such headers, so it needs nothing.
  - **The test booking** (`POST /booking-page/trial`, `booking_page.manage`): it makes a whole booking as a guest would, through the same code, then undoes it all, the way booking changes preview a fee.
    - Five steps, each timed: the page opens, a search finds a room, the room is held, the guest's details are accepted, the booking is made. It stops at the first step that fails and says which and why: for example no way to pay that was asked for (`PAYMENT_NOT_OFFERED`), nothing to book on that date, or a booking the page would have passed to the desk (`CALL_BACK`, with the reason).
    - The manager may give an arrival date, the nights, the adults and the way to pay. With no date it tries the first night that can be booked, then each of the next 20.
    - The report says what the guest would have been told: the room and price, the dates, the total, the booking number it would have had, confirmed or waiting for a transfer, and the advance and its deadline.
    - **Nothing is kept:** no booking, hold, guest, consent, event, email or audit entry, no change to the room counts, and the booking number is not used up (the next real booking gets it). The test guest is "Test booking" at an `example.invalid` address, so even a mistake could not email anyone.
  - **Selling online in the Setup check** (G §S12): under each branch, a *Selling online* group:
    - while the page is off, one line: how many things are still needed (or that all is ready);
    - otherwise the page's state, then each thing, with what is missing: a picture of every room type (and which have none); a public price to show; a price on every night of the next 365 (by room type, from the first night none covers; a stop-sell is a price); a tax rate in force; a cancellation rule on every price shown (and which have none); and, if guests may pay by transfer, the account they pay into;
    - each thing not done links to its screen for the branch being worked on (Rooms, Rates, Tax, or this screen) and, for another branch, says who can do it.
    - Guest limits are not checked: a room type cannot be saved without them. "First channel connected" and "alert contacts set" from G §S12 belong to the channel manager, not the booking page, and are left out.
  - **New web bookings in the inbox:** each booking made on the page waits in the desk's inbox (`reservation.view`) as *New booking from the website*, or *…waiting for a bank transfer*, with the booking number and the guest, until someone marks it *Seen* (`POST /booking-page/web-bookings/:hold/seen`, kept as who and when on the hold, migration 0142). It also leaves once the booking is cancelled or the guest has arrived.
  - **Tests:** `apps/api/test/booking-desk.test.ts` (10 tests) covers:
    - the Setup check while the page is off, in test and on, the nights of the next year no price covers, and each thing marked done once it is;
    - the test booking: every step, and nothing kept, by count of every table a booking touches and the room counts and booking number; the way to pay and the date asked for; which step stopped and why; and that only those who manage the page may run it;
    - web bookings in the inbox: waiting until seen, for everyone; seeing twice changes nothing; gone once cancelled; a hold that never became a booking cannot be marked;
    - the emails guests did not get: those skipped or failed in the last 30 days, the known reasons named, and one no longer needed left out.
  - **The browser test** (`e2e/bookingpage.mjs`, now 82 checks) ran behind `deploy/Caddyfile` with its real headers. It signs in as the owner and checks: the address and QR code; what selling online needs; an email a guest did not get listed with its booking and reason; the phone preview showing the page marked as a preview, where a search works and choosing a room holds nothing; the computer preview scaled to fit; that the server lets only this site frame the booking page and nothing frame the staff app; the test booking's five steps with nothing kept; the card printing alone on one page; the web bookings in the inbox, leaving once seen; Selling online in the Setup check; and the screen in Urdu, dark. The accessibility check passes on each, with no issue of any level, and no Content-Security-Policy rule was broken. The guest's booking on slow 3G took 31 s and 92 kB in this run (25 s and 90 kB in step 5; most of the 2 kB is the preview code).
  - To know:
    - The card's words are fixed in English and Urdu; the address and name come from the branch.
    - The preview shows the settings as saved, not changes still on the form.
    - Times on the screen are the branch's.
    - The Urdu of the screen is a first draft, for a native speaker to check with the page's.

### Step 7: one page for all branches, the website button, link previews
- `…/book/<business>`: every branch whose page is ON, with one search across them (CHM-BE-007).
- A short piece of HTML for sunsetbb.com: dates and guests, then it opens our page. No frame, no key, nothing to install.
- **Link previews:** WhatsApp, Facebook and Google do not run the page's code. So the API writes the branch's name, picture and description into the page (it already writes its own quotation and document pages). Search engines may list the branch page. The booking steps and the guest's own page stay out of search engines, as now.
- **Built, 27 December 2026:**
  - **The page of all branches**, `/book/<business>` (CHM-BE-007):
    - It lists each branch whose page is on: its name and city, address, first picture, and a link to its own page. One search form takes the widest limits of the branches (first and last date, nights, guests in a room).
    - One search (`GET /v1/public-business/<business>/offers`) answers for each branch under its name, branches with rooms first. A branch that cannot take the search (a date past its year ahead, say) says so, with its numbers to call; the others still answer. Each branch counts the search as its own page does.
    - Choosing a room holds it at that branch, through the branch's own route, and opens the branch's own page, which finds the hold kept in the tab and goes on with the guest's details. Rooms the same tab held earlier, at any of the branches, go back on sale first. The branch's page then offers *All our hotels*, where the last search is answered again.
    - A business with one branch open goes straight to that branch's page. With none, the address answers as one that does not exist.
    - The routes (`GET /v1/public-business/<business>` and `…/offers`) need no sign-in and have the same limits and headers as a branch's (`no-store`, `noindex`). They are apart from `/v1/public/<business>/<branch>`, so a branch coded "offers" cannot collide with them.
  - **Dates and guests in the link:** both pages take `?arrival=…&departure=…&adults=…&children=…` (and `abroad=1`), search at once, then take them out of the address, so a reload or a shared link starts from what the guest last chose. A booking or a hold already in the tab comes first. More guests than the largest room takes come down to what it takes; a date the page does not sell is ignored.
  - **The button for the hotel's website**, a card on the manager's screen (`apps/staff-web/src/lib/website-button.ts`):
    - for this branch's page or the page of all branches, with its words in English or Urdu;
    - a plain HTML form: two dates, adults (up to the largest room) and children (if any room takes them), styled in the branch's colour. No script, frame or key. `target="_top"`: a site builder that shows pasted HTML inside a frame (Wix does) still opens the page in the whole window;
    - the card shows the button working in a closed-off frame (pressing it opens the page in a new tab), the HTML, and *Copy HTML*. The address card also gives the address of the page of all branches, with how many are open on it.
  - **Link previews:** the API now sends the booking page itself for every address under `/book/` (`deploy/Caddyfile` passes `/book/*` to it, with the booking page's headers as before). It reads the built `book.html` on each request, so it always names the scripts of the build beside it, and writes in:
    - the title ("Sunset BnB Creek · Book direct"); a description (the branch's welcome and what booking here adds, or a plain line with its name and city); a picture; the address the page should be known by (`canonical`, with the Urdu address beside it); the Open Graph and Twitter tags that WhatsApp and Facebook read; and, for a branch, its facts as a schema.org `Hotel` (name, address, phone, map, check-in and check-out times);
    - the picture: the branch's own pictures first, then its room types'. The first JPEG or PNG under 600 kB (WhatsApp often leaves larger ones out), else the first under 600 kB, else the first;
    - with `?lang=ur`, Urdu words, and the page opens right to left before its code runs;
    - for the page of all branches: the business's name, its open branches by name and city, and a picture.
    - Search engines may list the branches' pages and the page of all branches. An address with no page (off, in test, paused or unknown) gets the page with a 404, `noindex` and nothing about the branch; the link that stops offers gets it with `noindex`. The booking steps need the page's code, which a search engine does not run, and the booking API's answers stay `noindex`, as before.
    - Only what a shared link shows anyone is written in, never anything about a guest. After 300 views from one address in 10 minutes, the page still opens, without the details. If the built page is missing on the server, the address answers "call the hotel to book" (503) and logs why.
  - **Deployment:** the API image now has `apps/staff-web/dist/book.html` (`Dockerfile`; `BOOK_PAGE_HTML` can point elsewhere). Both images come from the same build, so the file always matches the scripts the web server serves. The command that creates a business refuses `stop-offers` as its address. The demo on Vercel stays static: it serves `book.html` at `/book/<business>` too, without previews.
  - **Tests:**
    - `apps/api/test/booking-business.test.ts` (12 tests): the page of all branches with only the open ones, each as its own page gives it; one search counted at each branch, with a room from it held at its branch; a branch that cannot take the search saying why while the others answer; the page's HTML for a branch (title, words escaped, picture chosen by type and size, canonical and Urdu addresses, the `Hotel` facts with nothing that can close their tag), in Urdu, with no picture, for the page of all branches, and with full addresses from the request when no public address is set; addresses with no page and the stop-offers link kept out of search engines; the page missing on the server; and no page once no branch is open.
    - Web unit tests: the address of the page of all branches, the dates and guests in a link, the widest limits, the places in `book.html` the server writes into, and the website button's HTML (`website-button.test.ts`).
    - **The browser test** (`e2e/bookingpage.mjs`, now 105 checks) ran behind `deploy/Caddyfile`. The step 7 part: what a shared link shows, read from the page before its code runs, and its picture opening for anyone; the `noindex` and security headers on every address under `/book/`; with one branch open, the page of all branches opening it; with two, the list, one search answered under each name and counted at each, a room chosen at Ramna held there and its page going on with the details, giving it back, and the way back with the search answered again, in English and in Urdu (dark); the website button's HTML for this branch and for all branches; and pressing it in its preview, which opened the page with those dates and guests and a plain address. The accessibility check passes on each, with no issue of any level, and no Content-Security-Policy rule was broken. The guest's booking on slow 3G took 29 s and 95 kB in this run.
    - The full API suite: 153 files, 981 tests passed (before the last test above was added; that file then passed on its own).
  - To know:
    - The page of all branches takes the first branch's colour, and a logo only if every branch has the same one.
    - Plain HTML cannot know today's date, so the website button lets a guest pick a past date; the page then opens at its usual first search.
    - The Urdu of the new words is a first draft, for a native speaker to check with the rest.

### Step 8: hardening before anyone outside sees it
- Threat model and security review of the public addresses (J §J.12).
- Tests that one business can never see another's data through them.
- A load test of search and hold.
- Check that the live system sees each visitor's own address and not the address of a proxy in front of it. Limits per visitor depend on it, and the edge of the live system is set up in another repository.
- A browser test of the whole booking, run in the automatic checks. Today the browser tests are run by hand, and Playwright is not a declared dependency.
- **Built, 27 December 2026:**
  - **Main merged in first** (Phase 1 Track A). The booking page's migrations now follow main's: 0138 to 0142, and 0143 for this step (main's `0136_packages.sql` came in later, with Phase 2). Where the two met:
    - **Consent:** main had added `guest_consent`, kept per guest, channel and purpose, which the desk shows on the guest's profile. The booking page now keeps its yes to offers there, one row each for WhatsApp, SMS and email (purpose `MARKETING`, source `BOOKING_PAGE`, with the words the guest read), instead of in a table of its own. The stop link takes back every yes to marketing, however and wherever it was given (source `EMAIL_LINK`). The desk's profile names those two sources.
    - **The ledger** counts main's session holds and the page's holds alike; the room-count check counts both.
    - **Sell limits** (main's) now apply to the page: a price that has sold all a limit for direct sales allows is not offered.
  - **The threat model and security review: [booking-page-security.md](booking-page-security.md).** An independent review read the code of every public address; what it found and what was done:
    - **Each visitor's own address** (it found this broken). The API believed any `X-Forwarded-For`, and the web server replaced it with the address of the proxy in front, so on the shared server all visitors looked like one, and one person could have held back every guest. Now the web server reads it only from `TRUSTED_PROXIES` (private networks by default; a CDN's ranges when there is one) and passes the API that one address; the API believes it only from private networks (`TRUST_PROXY`). An IPv6 visitor counts as their /64. `GET /v1/health/address` shows the address the server records for whoever asks: the check for the live system is in [hosting.md](hosting.md#each-visitors-own-address). The API's own answers also get `nosniff` and HSTS now.
    - **Fake bookings and held rooms:** each visitor may book 10 times and hold rooms 40 times a day at one business, beside the 10-minute limits. Many addresses can still do more: the two ways to close that are decisions for the owner (the threat model, end).
    - **"Do not rent":** the details step no longer says whether a mobile or email is on the list; only confirming checks it.
    - **The limiter** keeps each key's own window (a 1-minute caller cleared everyone's 10-minute counts), sweeps at most every 10 seconds and holds at most 100,000 keys. Shared by login, the guest app and the MCP server too.
    - Smaller: a hotel name with `$&` or `` $` `` no longer breaks the written page; booking errors reach the guest without what the code adds for staff; server errors are logged without the address (which can hold a token); the visitor's address hash is cleared a day after their hold ends (migration 0143); the yes to offers keeps the words in the language the guest read; the page's links use `PUBLIC_BASE_URL` only on the live system; a search of all branches has its own, lower limit.
  - **One business never sees another's data:** `apps/api/test/booking-isolation.test.ts` tries every public address with another business's branch codes, price tokens, hold tokens, guests and pictures, and searches every answer for anything of the other business.
  - **Load test:** `apps/staff-web/e2e/booking-load.mjs`, through the web server, each visitor with an address of their own. 40 visitors at once: searches no cache could answer at p95 252 ms, holds at p95 195 ms; 80 visitors racing for the last room, one got it; no room sold twice, no server error. The figures are in the threat model.
  - **In the automatic checks:** a new job, `booking-page` in `.github/workflows/ci.yml`, runs `scripts/e2e-booking.sh`: the demo data, the API, and the web server the live system runs (taken from the `caddy:2-alpine` image) with `deploy/Caddyfile`, then the browser test and a 10-second load test. Screenshots and logs are kept when it fails. Playwright is now declared (`apps/staff-web`, 1.63.0). Anyone can run the same script on their own machine.
  - **Tests:** `booking-isolation` (9), `booking-hardening` (6: the daily limits, the address hash cleared, the words in Urdu, the address recorded, the page writer), `visitor-address` (2), `rate-limiter` (3); the browser test (105 checks) and the load test (8) pass through `scripts/e2e-booking.sh`. The full API suite: 165 files, 1,029 tests, of which 1,027 passed. The two others, in `tax-invoices.test.ts` (a discount on a charge, which step 8 does not touch), failed once in that run while the shared packages were being rebuilt beside it; the file then passed alone and twice beside every other test of tax. The typecheck of every package, the web tests (25 files, 113 tests) and the database package's tests (28, the schema rules included) passed.
  - To know:
    - The CI job has not run on GitHub yet: checks run on pull requests, and the first one will run it. Each staging deploy runs it too (about 10 minutes more).
    - The penetration test of J §J.12 is for an outside tester, and the WAF is at the edge of the live system, in another repository.
    - The Urdu of the two new messages is a first draft, for a native speaker to check with the rest.

### Step 9: pilot and guide
- A guide for staff in English and Urdu: where web bookings appear, verifying transfers, call-back requests, turning the page off.
- Boulevard in TEST, then ON for two weeks, then all branches (B-11). Watch the share of searches that become bookings ([I §I.7](channel-manager/I-financial-commission.md)), lapsed transfers, and call-back requests.
- **Built, 27 December 2026.** The pilot itself is for people to do: **[booking-page-pilot.md](booking-page-pilot.md)** says who does what, the four
  things to finish first, each stage with what to check, what the figures mean, when to pause at once, and a record to keep.
  - **Main merged in again** (Phase 2's packages, D1). Its `0136_packages.sql` came first, and then
    `0137_bill_corrections.sql`, so the booking page's migrations are now 0138 to 0143, and 0144 for this step. Where the two met: a price that includes breakfast is now taxed on the page as on the bill (breakfast as food, the
    rest as room), for the search and for the price again before booking. Before, the page would have shown the room's tax on the whole price.
  - **The staff guide is in the app, under Help, in English and Urdu:** *Bookings from the website* (the Inbox, the email, changes),
    *Web bookings paid by bank transfer* (slips, recording, the second person's approval, lapsing), *Call-back requests* (the reasons, calling
    the same day, never telling a guest they are on a list) and *Your branch's booking page* (on, in test, paused, off; the test booking; the
    figures), and the question *A guest says the website told them to call us*. The screens' help links open them; the Call-backs screen now
    says that requests come from the booking page too.
  - **The pilot's figures, on the manager's screen** (*How the page is doing*, the last 7, 14 or 30 days, and each day), from
    `GET /v1/properties/:id/booking-page/days`, at most 93 days:
    - **Conversion as I §I.7 defines it:** confirmed bookings (paid at the hotel, or the transfer paid) ÷ visitors who searched with dates.
      Also bookings ÷ searches.
    - **Hold abandonment (I §I.7):** holds that ran out ÷ holds made; and holds the guest went back from, and still open.
    - **Bank transfers:** paid, lapsed, still waiting, cancelled; and **call-back requests**, with those not yet called.
    - Searches and visitors are counted as they happen. Everything else is read from the holds as they stand, by the day each was made, so a
      transfer that lapses tomorrow shows on the day it was booked. Previews and test bookings are not counted.
  - **Each visitor once a day.** Many phones share one address on mobile networks here, so the page's browser gives itself a random name for
    the day (`x-visit`, kept in the browser only) and sends it with each search; a browser that sends none is counted by its address. The server
    keeps a keyed hash of it, new each day and for each branch, in `booking_page_seen`, and deletes it after two days; the day's count stays.
    A name sent by anyone else can only make the count larger, never touch a booking.
  - **Found and fixed:** step 8 forgot a visitor's address hash a day after their hold ended only at a business where some other hold was
    running out; at a quiet branch it could stay. The 30-second job now visits those businesses too.
  - **The Urdu for review:** `scripts/export-booking-page-urdu.ts` writes `docs/urdu-review-booking-page.csv`, every text a guest or staff
    reads for the booking page, 371 of them, the emails each in full (376 since the owner's decisions of 28 December 2026, 405 with hotels' own addresses).
  - **Tests:** `booking-pilot` (5: visitors once a day and phones behind one address apart, the figures with each way a hold ends and each
    state of a transfer, the period, what is kept of visitors, breakfast taxed on the page as on the bill); in the web app, the day's name and
    the figures' dates; in the browser test, the figures card with more than one visitor from one address.
  - To know:
    - Nothing of the pilot has started: it begins with the Urdu review and a pull request to `main`.
    - The guide's and figures' Urdu is a first draft, with the rest.

### The owner's decisions of 28 December 2026

The security review ([booking-page-security.md](booking-page-security.md)) left three questions for the owner. The answers, and what was built:

- **1. No code by SMS or email before booking, for now.** Nothing to build: the limits per visitor (10 bookings and 40 holds a day), the
  desk's inbox, transfers that lapse and Pause stay. To be looked at again if the pilot shows fake bookings. The guest app's sign-in codes
  (email, 6 digits, 10 minutes, 5 tries) show how one would work; the system has no SMS provider yet.
- **2. A share of each room type for bookings with nothing paid, set by the manager.**
  - **What counts:** the page's own bookings that have paid nothing yet (to pay at the hotel, or a bank transfer still awaited), and its
    holds still open, room by room and night by night. A booking stops counting once anything is paid on it (`deposit_paid_minor`), when it is
    cancelled or lapses, and at check-in. Bookings the desk or a channel makes never count.
  - **The share:** 50% of a room type's rooms that can be sold that night (rooms less those out of order or out of service), rounded up, and
    always at least one room. The manager sets it from 1% to 100% on the booking page screen, under *Booking rules*, in English and Urdu
    (`unpaidSharePct`; `booking_page.unpaid_share_pct`, migration `0145_booking_page_unpaid_share.sql`).
  - **Past it:** the search leaves that room out, so a stay with a full night in it shows as full, with the hotel's phone when nothing is
    left. The share is counted for every search, also for one kept for 30 seconds, so it shows at once; *few left* still counts the hotel's
    own rooms, so the share never makes a room look scarce. A hold made from an earlier search is refused with `FULL_ONLINE`, in the guest's
    words, and the page searches again. The hold counts itself while its nights are locked, so two servers cannot both take the last place.
    Unlike the share for holds (20%, where one hold alone may take every room the search offered it), a guest's own several rooms count
    here too, and the search offers no more than the share leaves: at 50%, one deluxe room of two.
  - **Code:** `apps/api/src/booking-page/unpaid.ts`, used by the search (`booking-page.service.ts`) and the hold (`holds.ts`).
  - **Tests:** `booking-unpaid` (5: the setting and its audit; full on the page and a refused hold while the desk still sells; a deposit or a
    cancellation frees a place; a transfer awaited and an open hold count and the desk's bookings do not; 1% is still one room, 100% every
    room). The search test now expects 2 of 3 rooms.
- **3. The page on its own address, before the pilot.**
  - **Settings:** `BOOK_ADDRESS`, the name, such as `book.sunsetbb.com`, for the API, its worker and the web server; `deploy/docker-compose*.yml`
    pass it on, and the web server's three values follow from it (`BOOK_SITE`, `BOOK_HOST`, `BOOK_ORIGIN`). A machine with no HTTPS names it
    in full with `BOOK_BASE_URL` (the browser test: `http://127.0.0.1:3001`). Unset, nothing changes.
  - **The web server** (`deploy/Caddyfile`): on that name only the page (`/book/…`), its code and icon, pictures (`/v1/media/…`), the public
    routes (`/v1/public/…`, `/v1/public-business/…`, `/v1/public-offers/…`) and the visitor's address check; anything else is not found there.
    The staff app's rule for forms names the page's address, so the website button can be tried on the manager's screen.
  - **The API:** a link to `/book/…` at the staff app's address goes on to the page's own (308, with what it carried), except a manager's
    preview, which stays inside the staff app with the staff's sign-in. Link previews, the emails' *book again* and *stop offers* links, and the
    manager's screen (address, QR card, website button, page of all branches) use the page's address. The guest's own booking page stays in
    the staff app, so the link to it is given in full. The page's origin may send to the public routes only (`booking-page/site.ts`,
    `authz/permission.guard.ts`).
  - **Tests:** `booking-site` (6: nothing changes with no address; the manager's screen; the page and its link preview there; old links sent
    on, previews not; bookings from the page's origin, and neither another origin nor a staff route; the emails' links). The browser test
    now runs the staff app and the page on two names of one machine, and checks that an old link moves, that the page's name has no staff app
    and no staff route, and that the staff's sign-in is never sent there.
  - To know: the DNS records and the name in the live system's and staging's settings are the owner's to add (docs/hosting.md, "The booking
    page's own address"; docs/booking-page-pilot.md). Until then the page stays at `stay360.sunsetbb.com/book/…`.
- **Words:** the new setting and its help, the refusal a guest sees past the share, and the guide's lines on it, in English and Urdu; the
  Urdu review sheet has them (376 texts), a first draft like the rest.

### Each hotel's own address (28 December 2026)

Next, the owner chose that each business may give its page a name under its own domain, such as `book.creekhotel.pk`. The choices:

- **Who sets it:** the owner, on the booking page screen (*Your own address*). The screen shows the two DNS records to add, checks them, and
  turns the address on. A branch manager sees it and may check the records; only the owner (`tenant.manage`, with a fresh second factor)
  types or removes the name, as it changes every branch's links.
- **Short addresses:** `book.creekhotel.pk/` is the page of all the business's branches (or goes straight to the only one open);
  `book.creekhotel.pk/creek` is one branch; `/stop-offers` the link in emails. The page learns its business from the name: the API writes
  it into the page (`<meta name="hos-business">`), and the page's code reads its addresses from it (`book/flow.ts`, `pageAt`).
- **Only a sub-name, by CNAME:** never a bare domain. The CNAME points to the page's own address (`BOOK_ADDRESS`), or the staff app's name
  where there is none; a TXT record at `_stay360.<name>` holds a proof made for this business when the name was typed.
- **What was built:**
  - **Table** `booking_domain` (migration `0148_booking_domain.sql`): one per business, PENDING or LIVE, what the last check did not find,
    and a lookup by name before the business is known (as for a business's slug). A name is LIVE for one business at most
    (`0187_booking_domain_claims.sql`): any number may wait on it, so typing another hotel's name first holds nothing, and the one whose
    proof is found turns LIVE.
  - **API** (`booking-page/hotel-address.ts`): `GET`, `PUT`, `DELETE /v1/booking-page-address` and `POST …/check`; the check asks DNS for
    both records; audited. A LIVE address is checked again every hour (the `hotel-addresses` job, `jobs/platform-jobs.ts`): one whose name
    no longer points to the system goes back to waiting for its records when two checks an hour apart find it so (`0188_booking_domain_lapse.sql`),
    and links lead to the system's page address again; one whose TXT proof alone went missing stays LIVE and says so. A business may name at
    most five different addresses in a week. `GET /v1/public-domains/allowed?domain=` for
    the web server. Off until `HOTEL_ADDRESSES=on`.
  - **Serving** (`page-html.ts`): on a LIVE name, `/`, `/<branch>` and `/stop-offers` are that business's pages; a `/book/…` address there
    goes on to the short one, and an old `/book/<business>/…` link anywhere goes on to the hotel's name (308, with what it carried), except a
    manager's preview. Link previews, the emails' *book again* and *stop offers* links, and the manager's screen (address, QR card, website
    button) use the hotel's name once it is LIVE.
  - **Guard** (`authz/permission.guard.ts`): on a hotel's name only the page's routes (`@HotelPage`) and only that business; its origin may
    send to the page's routes only, not to sign-in or the other public routes. Threat model: T17.
  - **Web server** (`deploy/Caddyfile`): a site for hotels' names that gets each certificate when first asked, only for a LIVE name
    (`on_demand_tls`), and serves only the page there; `HOTEL_SITE` and `HOTEL_TLS` follow from `HOTEL_ADDRESSES` in `deploy/docker-compose.yml`.
    Not behind another proxy (`docker-compose.shared.yml`), which would have to get the certificates.
- **Tests:** `booking-hotel-address` (14: off by default; only a sub-name, as it may be typed, with its two records; the owner's to name,
  a branch manager's to see and check; nothing on the internet until checked; each missing record named, then LIVE and audited; a
  certificate for that name alone; its short addresses, and `/book/` there and elsewhere going on to them; no staff route, sign-in or other
  business there; the manager's links and the emails' links; not taken by another business; stops when the business closes; named afresh
  and removed; without HTTPS for the browser test). The page's unit tests read and write the short addresses. The browser test names
  `book.creek.test` behind the real web server config, books there on a phone, and checks old links, what the name does not serve, and the
  manager's screen.
- **Words:** the card *Your own address*, its refusals and a line in the guide, in English and Urdu; the Urdu review sheet has them (405 texts).
- To know: the server must face the internet (it does on AWS), and `HOTEL_ADDRESSES=on` is to be added to staging's and the live system's
  settings in `clickysoft-platform` (docs/hosting.md, "Each hotel's own address").

### A page that takes no bookings, and the page's own name at / (29 December 2026)

Once the page had its own name on the live system, every Sunset branch was still off, so `book.sunsetbb.com/book/sunset` said only "There is no
booking page at this address", and `book.sunsetbb.com` was not found. The owner asked for both to change:

- **A page that takes no bookings names the hotel and how to call it.** At a branch's address, or the page of all branches, of a business
  that is there, when no page there takes bookings (off, in test or paused; the page does not say which), the API answers `NOT_ONLINE` (404)
  with the business's name, each open branch's name, city and numbers (at a branch's address, that branch's alone; a branch with no number
  is not named), and whether another branch takes bookings (`booking-page.service.ts`, `notOnline`). The page (`book/Away.tsx`) says
  "Sunset BnB is not taking bookings online at the moment. To book, call the hotel." with a call and a WhatsApp button for each branch, and,
  where another branch takes bookings, a button to the page of all branches. Since 31 December 2026 a branch with a mobile and a landline
  has a call button for each (`book/flow.ts`, `callNumbers`): the owner asked for it on seeing the live page, where ringing is the only way
  to book. The other screens still show one number, the mobile, or the landline where there is no mobile. An unknown or closed business, the searches, holds and
  bookings still answer `NOT_FOUND`, and the page's HTML is still a 404 with `noindex`. Security review: T12.
- **`BOOK_HOME` opens one business's page at the page's own name.** With `BOOK_HOME=sunset`, `https://book.sunsetbb.com/` goes to
  `/book/sunset` with what the link carried (302, `no-store`: which business it opens may change). Without it, or with a value that is not an
  address name, `/` there is the page's own "not found" (404, `noindex`); the web server now sends `/` on that name to the API
  (`deploy/Caddyfile`). The staff app's name is not changed: `/` there is the staff app.
- **Tests:** `booking-page` (the branch's answer in each state, another business's branch, a closed business), `booking-business` (the
  page of all branches with no branch open), `booking-isolation` (another business's branch under this business's address), `booking-site`
  (`/` with and without `BOOK_HOME`). The browser test (`e2e/bookingpage.mjs`) opens Ramna's page while it is off (the hotel's name, the
  button to the branches that take bookings, a call button for its mobile and one for its landline, the accessibility check) and asks for
  `/` on the page's own name. Words: three new texts in
  English and Urdu; the Urdu review sheet has them (412 texts).
- To know: on the live system `BOOK_HOME` goes in SSM (`/platform/production/stay360/BOOK_HOME`) and in the stay360 compose files in
  `clickysoft-platform`, whose smoke check `book / 404` must then expect 302 (docs/hosting.md, "The booking page's own address").

---

## Rules that always hold

- **The server decides price and rooms.** Any amount sent by a browser is ignored.
- **The room count falls at the hold, not at payment.** It comes back within 60 seconds of the hold ending.
- **A public answer never contains another guest's details,** staff notes, staff names, or the reason a booking was refused.
- **One confirm makes one booking,** however often it is sent.
- **A page that is OFF or PAUSED cannot be told apart from an address that does not exist.**
- **No ID numbers and no card numbers** are taken on the page.

## Size

Hours as in [K §K.1](channel-manager/K-roadmap.md): experienced engineers who know this codebase, tests and review included, accuracy ±30%. These are judgements, not measurements.

| Step | Hours |
|---|---:|
| 1 Branch page and search (server) | 70–90 |
| 2 Holding the room | 40–60 |
| 3 Details and confirmation | 70–90 |
| 4 The page (web, design included) | 150–190 |
| 5 Messages | 40–60 |
| 6 Manager's screen and Setup check | 50–70 |
| 7 All branches, website button, link previews | 40–60 |
| 8 Hardening | 60–80 |
| 9 Pilot and guide | 40–60 |
| **Total** | **560–750** |
| **With 20% reserve** | **670–900** |

K estimated 704 hours for the same tasks (P1-07, 08, 09, 11, 12, 13, 14). Reusing the server pieces saves time. That is spent on what K did not count: the manager's screen, link previews, and the page's own small download.

With K's recommended team, this is about 8 to 10 weeks of building, then two weeks at the first branch. With one engineer on the server and one on the web page, it is about 14 to 16 weeks.

## Going live

- **The test system first.** A release reaches the live system only with your code (#235).
- **The page's own address first:** one DNS record for staging and one for the live system, and `BOOK_ADDRESS` in each one's settings (docs/hosting.md, "The booking page's own address"). Check that an old `/book/` link moves to it.
- **Hotels' own addresses when wanted:** `HOTEL_ADDRESSES=on` in each one's settings, staging first, then a hotel's name tried there before the live system (docs/hosting.md, "Each hotel's own address").
- **Boulevard first** (the owner, 1 January 2027). TEST, then ON for two weeks, then Creek and Ramna.
- **Way back:** set the page to OFF. Bookings already made stay as they are.

## Later

- **Online payment on the page,** once PayFast's testing is finished, and on the test system first. The booking waits as an OPTION for a short time while the guest pays; the existing online payment on the booking link takes over. Before it goes live:
  - Money that arrives after the booking lapsed must take the room again if it is free. If not, the refund is queued and the guest is told (CHM-BE-004). PayFast has no refund interface: finance refunds in its portal, as today.
  - A *Website* user is needed for payment records.
- **Promo codes, extras and packages** (Phase 4, CHM-BE-008).
- **Publishable keys and a public API** for hotels with their own developers.
- **The guest app** booking through the same addresses.
- **Google's free booking links** (Phase 4).

## Open points

- **Where guest data is stored** (N-15). The page brings guest data from the public. That is no different from bookings typed by staff, but it makes the decision more urgent.
- **A code before booking** (the owner's decision 1, 28 December 2026): not now; look again if the pilot shows fake bookings.
- **Limits per visitor are kept in each server's memory.** That is enough for one or two servers. The hold limits are kept in the database and do not depend on it.
- **Transfers wait for two staff to verify them.** At weekends that can take longer than the deadline, which is why a slip the guest sent keeps the hold (change 5).
