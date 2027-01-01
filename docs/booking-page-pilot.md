# The booking page pilot at Boulevard

How the booking page ([plan](booking-page.md), [threat model](booking-page-security.md)) goes from the test system to guests: Boulevard first,
seen only by staff; then open to everyone at Boulevard for two weeks; then Creek and Ramna (B-11; the owner put Boulevard
first on 1 January 2027). Each stage below starts only when the one
before it has ended well, and the owner says so. Nothing here is done by the system on its own: a person changes each setting.

**Status, 1 January 2027:** the page is released, and the live system serves it at `book.sunsetbb.com`. Every branch's page there is still off, so
it shows only how to call Boulevard. Of the five things to finish below, the release (2), the owner's decisions (4) and the page's own address (5)
are done; the Urdu review (1) and email (3) are open. No stage has been started.

## Who does what

| Who | What |
|---|---|
| The owner | Says yes to each stage. Decided the threat model's three questions on 28 December 2026 ([the decisions](booking-page-security.md#the-owners-decisions-28-december-2026)), and adds the DNS records for the page's own address. |
| Boulevard's manager | Sets the page, makes the test bookings, looks at the figures each morning, pauses the page if something is wrong. |
| The front desk at Boulevard | Web bookings in the Inbox, guests' transfer slips, call-back requests. |
| Accounts | Approves each bank transfer against the statement (Finance, Transfers to approve). |
| A native Urdu speaker | Checks every Urdu text before guests see one. |

The staff guide is in the app, under **Help**, in English and Urdu: *Bookings from the website*, *Web bookings paid by bank transfer*,
*Call-back requests* and *Your branch's booking page*, and the question *A guest says the website told them to call us*. Each person sees the ones
for their work, and the help link at the top of the booking page and Call-backs screens opens the guide for that screen.

## Before anything: five things to finish

1. **The Urdu.** `pnpm exec tsx scripts/export-booking-page-urdu.ts` writes [`urdu-review-booking-page.csv`](urdu-review-booking-page.csv):
   every text a guest reads (the page, the offers box, each email in full) and every text staff read for it (the manager's screen, the guide).
   The reviewer fills the correction column; the corrections go into `apps/staff-web/src/book/words.ts`, `apps/api/src/booking-page/emails.ts`,
   `apps/staff-web/src/i18n/bp.ts` and `apps/staff-web/src/lib/help-content.ts`, and the sheet is written again.
2. **The release.** This branch reaches `main` by a pull request, whose checks include the booking page's own run in a browser
   (`booking-page` in `.github/workflows/ci.yml`). Merging puts it on the test system; production follows [the release steps](releases.md).
3. **Email.** Without it guests get no booking email. Switch it on as in [hosting](hosting.md#turning-on-email-amazon-ses), or decide to run the
   pilot without it: each email that did not go is then listed on the manager's screen, and the desk tells the guest another way.
4. **The owner's three decisions**: made on 28 December 2026. No code before booking for now; a share of each room type for web bookings
   with nothing paid (50% to start, set on the booking page screen); and the page's own address, built and waiting for step 5.
5. **The page's own address.** The owner adds one DNS record for the live system (`book.sunsetbb.com`) and one for staging (for example
   `book-s.sunsetbb.com`), and the name goes into each one's settings as `BOOK_ADDRESS` ([hosting](hosting.md#the-booking-pages-own-address)).
   Do it before Stage 1, so the address, the QR card and the website button are printed and shared only once.
   If Boulevard wants its own name instead (such as `book.boulevardhotel.pk`), decide it now for the same reason: `HOTEL_ADDRESSES=on` on staging and
   the live system, and the owner sets the name on the booking page screen ([hosting](hosting.md#each-hotels-own-address)).

Not part of the pilot: paying online by card. Guests at Boulevard pay at the hotel or by bank transfer. PayFast stays on the test system until its
own testing is finished.

## Stage 1: the test system

On the test system ([note for the team](team-testing.md)), with its made-up data:

1. **The address check** from a phone on mobile data, Wi-Fi off: `/v1/health/address` shows the phone's own address
   ([hosting](hosting.md#each-visitors-own-address)), on the staff app's name and on the page's own. If it shows the server's, stop: every
   guest would count as one visitor.
2. Boulevard's manager opens **Administration, Booking page**. The **Selling online** list is all done, and the page's address shows the page's
   own name. An old link at the staff app's name (`…/book/<business>/<branch>`) moves to it.
3. **The share for bookings not yet paid**, under *Booking rules*: 50% to start. With Boulevard's rooms, check how many bookings to pay at the
   hotel the page can take on a busy night, and set the share with the manager.
4. **In test.** The preview shows the page as guests will. Make two test bookings at the bottom of the screen, one paid at the hotel and one by
   bank transfer. Each goes through every step and is then undone.
5. **On**, then book from a phone the way a guest would, once paying at the hotel and once by transfer, in English and in Urdu. Check: the booking
   in the Inbox, the email, the transfer account in full, the slip sent from the guest's own page, the transfer recorded and approved by a
   second person, the booking confirming itself, and the figures on the manager's screen.
6. Leave one transfer unpaid until its time ends: it lapses, the rooms come back, the guest is emailed, and the figures count it.
7. Book the same room type, to pay at the hotel, until the page shows it as full: the desk can still book it, and paying an advance on one
   of the bookings gives the page a place again.
8. The desk staff who will work the pilot do steps 5 and 6 themselves, with the guide under Help open.

## Stage 2: Boulevard in test, on the live system (one or two days)

1. The address check again, on the live address.
2. **In test**, and the two test bookings again: with live prices, taxes and the real transfer account.
3. Check what guests will be sent to: the address and QR card printed for reception, and the button for the hotel's website.
4. The owner says yes to opening it.

## Stage 3: Boulevard on, for two weeks

**The first hour.** Turn it **On** and tell nobody yet. A member of staff books one room from their own phone on mobile data, paying at the
hotel, at the live price. Check it in the Inbox and the email, then cancel it as any booking. Then share the address: reception, the
WhatsApp profile, Google, the hotel's website.

**Each morning** (the manager, five minutes):

- *How the page is doing* on the booking page screen, last 7 days.
- The Inbox: no web booking left unseen from yesterday.
- **Call-backs:** none waiting from yesterday.
- *Emails guests did not get:* each guest told another way.
- Transfers: none waiting past their time with a slip not yet looked at.

Write each day's figures and anything that went wrong in the record at the end of this page.

**At the end of each week** the owner and the manager look at the last 14 days together.

### What the figures are

All of them are on the manager's screen. The page counts them as they happen; staff previews and test bookings are not counted.

| Figure | How it is worked out | What it tells |
|---|---|---|
| Visitors who searched | Each phone or computer once a day, by a random name it gives itself; one that gives none, by its address | How many people looked for dates |
| Conversion (I §I.7) | Confirmed bookings ÷ visitors who searched. Confirmed: paid at the hotel, or the transfer paid (also when cancelled later); not a transfer that lapsed, still waits, or was cancelled before it was paid | Whether the page turns lookers into guests |
| Holds that ran out (I §I.7, hold abandonment) | Holds that ran out ÷ holds made | Whether guests give up at their details or the price |
| Bank transfers lapsed | Bookings whose transfer did not come in time, and how many were paid or still wait | Whether transfer is the right way to pay here |
| Call-back requests | Bookings the page handed to the desk, and how many still wait for a call | Work for the desk, and guests waiting |

The first two weeks set the baseline: the owner decides afterwards what figures a branch should reach. Some guides for reading them:

- **Few visitors:** guests are not finding the page. Is the address on the website, the WhatsApp profile and Google?
- **Many visitors, few bookings:** compare the page's prices with the online travel agents' for the same nights, and try the page yourself on a phone.
- **Half the holds or more running out:** guests leave at the details or the review. Watch someone book on their phone.
- **Transfers lapsing:** check the account shown, and that guests get the reminder email. Paying at the hotel can be offered beside the transfer.
- **Call-backs waiting:** the desk has not called. A guest waiting for a call can book elsewhere.
- **The page full while rooms are free:** bookings not yet paid have taken their share of that room type. Ask for the advance on the oldest,
  cancel those that do not answer, or raise the share on the booking page screen.
- **Bookings that look made up** (names and numbers that do not answer): cancel them, and tell the owner. A code by SMS or email before
  booking was left out on 28 December 2026 until the pilot shows this.

### Pause at once if

Any of these, even once: choose **Paused** on the booking page screen and save. Guests then cannot open the page; bookings already made stay as
they are. Tell the owner, write it in the record, and turn it **On** again only once the cause is found and put right.

- A room booked twice, or a booking for rooms that were not free.
- A price or tax on the page that is not what the desk's quote gives for the same stay and guests.
- A guest asked to pay a different amount from the one the page showed them.
- A wrong bank account, or a wrong amount or reference, shown for a transfer.
- One guest seeing another guest's booking or details, or an email to the wrong person.
- The server answering with errors, or slowly, for more than a few minutes.

**Off** instead of Paused: the page is not in use, and its address says there is no page. Use it to end the pilot.

## Stage 4: Creek and Ramna

When Boulevard's two weeks have ended with no reason to pause left open, the figures understood, the desk at ease with it, and the owner's yes.
One branch at a time, a few days apart: first check that the branch is live in Stay360 with its phone numbers (on 1 January 2027 the live page
named neither), then stage 2 for it, then stage 3's first hour. Once two branches are on, the page of all branches
(`/book/sunset`) lists both, with one search across them.

## The record

One line a day, from the manager's screen.

| Day | Visitors | Bookings | Confirmed | Holds ran out | Transfers lapsed | Call-backs | What happened |
|---|---|---|---|---|---|---|---|
| | | | | | | | |
