# The booking page: threat model and security review

Step 8 of [the booking page](booking-page.md), and its part of [J §J.12](channel-manager/J-security-reliability.md#j12-security-work-before-the-first-live-channel)
("threat model for … the public booking API"). Written December 2026, after an independent review of the code of every public address, and
then the fixes below. What is not in this repository (the penetration test, the WAF at the edge of the live system) is listed at the end.

## What is public

No sign-in is needed for any of these. Every one answers an address whose page is not ON exactly as one that does not exist, with one
exception since 29 December 2026: the two page addresses, a branch's page and the page of all branches, name a business that is there and give
the numbers to call it (T12).

| Address | What it does |
|---|---|
| `GET /v1/public/<business>/<branch>` | a branch's page: name, rooms, pictures, house rules, ways to pay |
| `GET …/offers?arrival=…` | the prices for a stay, each with a signed price token that lasts 15 minutes |
| `POST …/holds` | holds the chosen rooms for a few minutes; answers a hold token |
| `GET`, `DELETE …/holds/<token>` | reads the hold, or gives the rooms back |
| `PATCH …/holds/<token>/guest` | the guest's details; answers what they will pay |
| `POST …/holds/<token>/confirm` | books it: paid at the hotel, or by bank transfer |
| `GET /v1/public-business/<business>` and `…/offers` | the page of all a business's branches, and one search across them |
| `GET /book/…` | the page itself, with what a shared link shows written in by the API |
| `GET /` on the page's own name | the page of the one business `BOOK_HOME` names, by a temporary redirect to `/book/<business>`; with none named, not found |
| `POST /v1/public-offers/stop` | the link in every booking email that stops offers |
| `GET /v1/media/<tenant>/<file>` | the pictures |
| `GET /v1/health/address` | the address the server records for whoever asks (see T4) |
| `GET /v1/public-domains/allowed?domain=…` | whether a name is a hotel's own address in use: the web server asks it from inside before getting a certificate; from the internet it is not found (T17) |
| `GET /`, `/<branch>`, `/stop-offers` on a hotel's own name | that hotel's page of all branches, a branch's page, and the link that stops offers (T17) |

## What must be kept safe

- Each business's data from every other business: guests, prices, bookings, rooms. The names of branches whose page is off, apart from the
  name and numbers each branch gives for calling it (T12).
- The hotel's rooms: nobody may fill them with bookings that are not real, or hold them so that real guests cannot book.
- Guests' personal details: name, mobile, email, nationality, and whether they are marked "do not rent".
- The money: the price a guest pays is the hotel's price, and the bank account for transfers is the one finance chose.
- The staff app, which is served from the same address as the booking page.

## Who might attack

A visitor with a browser or a script and one address; the same with many addresses (a botnet, or an IPv6 range); a rival business that is
also a customer of Stay360, signed in to its own staff app; anyone who has read a booking email. Not in scope here: someone with access to
the servers or the database.

## Threats, what stops them, and what is left

Each line says how it was found: by the review (H = high, M = medium, L = low) or by the step 8 plan.

**T1. One business sees or changes another's data** (plan). Every public request runs inside the business named in its address, with row
level security forced on every table (`withTenant`; `packages/db/test/schema-lint.test.ts` checks every table has it). Holds are found by the
hash of their token *and* their branch; price tokens carry the business and branch and are refused anywhere else; a signed-in staff member's
own business is set aside for the public request. Tested by `apps/api/test/booking-isolation.test.ts`: every public address tried with another
business's branch codes, price tokens, hold tokens, guests and pictures, and every answer searched for anything of the other business.
*Left:* nothing known.

**T2. Filling the hotel with bookings that are not real** (H1). A script can search, hold, give any name and number, and book; each booking
takes real rooms, and a bank-transfer booking holds them for up to the transfer time. What stops it now:
- each visitor may book **10 times a day** at one business, and hold rooms **40 times a day** (`BOOKINGS_PER_VISITOR_PER_DAY`,
  `HOLDS_PER_VISITOR_PER_DAY`), on top of the 10-minute limits below; a visitor is one address, or one IPv6 /64, so rotating addresses inside
  one home or phone does not help;
- each booking appears in the desk's inbox as it is made (step 6), and a bank-transfer booking not paid in time lapses by itself;
- **bookings with nothing paid have a share of each room type** (the owner's decision 2, below): the page's bookings that have paid nothing
  yet (to pay at the hotel, or a bank transfer still awaited), with its open holds, take at most the manager's share of a room type on any
  night, 50% to start and always at least one room (`booking_page.unpaid_share_pct`, migration 0145; `booking-page/unpaid.ts`). Past it, the
  page shows those nights as full and gives the hotel's phone; a hold from an earlier search is refused (`FULL_ONLINE`). The nights are locked
  while it is checked, as for the web's share of holds, so it holds across servers. A booking stops counting once anything is paid on it, when
  it is cancelled or lapses, and at check-in. The desk and the channels still sell those rooms. Tests: `apps/api/test/booking-unpaid.test.ts`.

*Left:* someone with many addresses can still make bookings, up to that share, until the desk cancels them. A code sent to the guest's mobile
or email before booking would close it; the owner chose not to, for now (decision 1). A limit per mobile number or email was considered and left out: a script gives a new one each time, and a family booking more rooms than one
booking allows would be refused.

**T3. Holding the web's share so real guests cannot book online** (M1). Open web holds never take more than 20% of a room type on a night (at
least one room), so holds alone cannot empty the hotel; but one visitor renewing holds all day could keep that share busy for a small room
type. Now: 3 open holds at a time, 40 a day; the share counts every visitor's holds. *Left:* many addresses can still keep it busy; a hold
then only closes online sales for those nights, never the desk's or the channels'. A check that the visitor is a person (a CAPTCHA) after a few
holds would close it; not added, as it adds a step for every guest.

**T4. Every visitor looks like one, or a visitor chooses their own address** (H2, and the plan). The limits above count visitors by address.
Before, the API believed any `X-Forwarded-For` (`trustProxy: true`), and the web server replaced it with the address of the proxy in front, so
on the shared server every visitor had the same address: one person searching 121 times would have held back every guest. Now:
- the web server (`deploy/Caddyfile`) reads the visitor's address from the right of `X-Forwarded-For`, only from the proxies in
  `TRUSTED_PROXIES` (by default nobody; on the shared server the private networks, `deploy/docker-compose.shared.yml`), and passes the API that one address;
- the API believes it only from private networks (`apps/api/src/proxy.ts`, `TRUST_PROXY`);
- an IPv6 visitor is counted by their /64.

Tested by `test/visitor-address.test.ts` and `test/booking-hardening.test.ts`, and by the automatic checks through the real web server
(`scripts/e2e-booking.sh`). *Left:* the check on the live system itself, which only someone at the server can make: open
`/v1/health/address` from a phone on mobile data, as [docs/hosting.md](hosting.md#each-visitors-own-address) says. Behind a CDN, set
`TRUSTED_PROXIES` to its ranges.

**T5. Finding out who is marked "do not rent"** (M2). The details step used to answer "we will call you" for a mobile or email on the list,
and a price for anyone else, so any number could be tried against it. Now only confirming checks the list; the details step answers the same
for everyone. Confirming is a real booking, limited to 10 a day per visitor, and the desk sees every call-back.

**T6. Guessing or reusing tokens** (review: sound). Hold tokens are 128 random bits and only their hash is kept. Price tokens are signed
(HMAC-SHA256, compared in constant time) and last 15 minutes. The stop-offers token is a 192-bit HMAC. A hold is booked once: asking again
answers with the same booking for an hour, then not at all. *Left (L7, outside the booking page):* the guest page's token is kept as it is,
not hashed; to change with the guest page.

**T7. Resetting or slowing the limits** (M3). The one in-process limiter was swept with the caller's own window, so a caller with a 1-minute
window cleared everyone's 10-minute counts, and each call past 50,000 keys swept the whole map. Now each key keeps its own window, sweeps
happen at most every 10 seconds, and the map holds at most 100,000 keys, the least recently used going first (a key being refused stays).
Tested by `test/rate-limiter.test.ts`. *Left:* the limiter is per server; with several API servers, a visitor gets each server's allowance.
A shared limiter (Redis) is planned with them.

**T8. Script or markup in the page** (L1, L2). Everything a hotel types is escaped where it is written; the page allows only its own scripts
(`script-src 'self'`, no inline script); map links must be `https:`; pictures are checked by their bytes and served with `nosniff`. The review
found that a hotel name holding `` $` `` would have copied the page's head into its title (JavaScript's replacement patterns); names are now
written in by a function, tested. **The page has its own address** (the owner's decision 3, below): with `BOOK_ADDRESS` set, guests open it
at a name of its own, such as `book.sunsetbb.com`, and a future mistake in its escaping could not run next to staff sessions: the staff's
sign-in cookies are `__Host-`, so a browser never sends them to another name; that name serves only the page, its code and pictures, and the
public routes the page calls, never the staff app or a staff route (`deploy/Caddyfile`); and the API takes what the page sends from that
origin on the public routes only (`authz/permission.guard.ts`). Old links to `/book/` at the staff app's address are sent on there (308).
A manager's preview stays inside the staff app, which shows it with the staff's own sign-in, as before. *Left:* until `BOOK_ADDRESS` is set on
staging and the live system, the page still shares the staff app's address.

**T9. Leaks in errors and logs** (L3). Errors from making the booking now reach the guest as their code and words only, never the details the
booking code adds for staff. Server errors are logged with the route, not the address, so hold and guest tokens stay out of logs.

**T10. Personal data kept longer than needed** (L4). The guest's details on a hold are cleared when it ends. The keyed hash of a visitor's
address is now cleared one day after their hold ends (migration 0143), long enough for the day's limits; since step 9 also at a business where
no other hold is running out. Counting visitors (step 9) keeps a keyed hash of the browser's random name for the day, or of the address, new
each day and for each branch, and deletes it after two days (`booking_page_seen`); a name sent by anyone can only make the count larger. A
guest's yes to offers is kept with the words they read, in their language. *Left:* the audit row of a web booking keeps the visitor's address
and browser, as every audit row does; kept as long as the audit trail.

**T11. Using the hotel's email to write to anyone** (L5). A booking sends its confirmation to the address the guest typed, unchecked. Bounded by
the limits of T2, and by the share of rooms for bookings with nothing paid. A code sent before booking would close it; the owner chose not to,
for now (decision 1).

**T12. Finding which businesses exist** (L6; changed 29 December 2026). An unknown business, and one that is closed, answer as an address
that never existed. A business that is there, at one of its two page addresses when no page takes bookings (off, in test or paused: which, it
does not say), answers `NOT_ONLINE` with its name and how to call it, so that a guest with an old link or a poster can still book by phone:
at a branch's address that branch's name, city and numbers (mobile, landline, WhatsApp), and elsewhere those of each of its open branches;
a branch with no number is not named. It also says whether another branch takes bookings. Its name is no more than the guest app's sign-in
already gives for any business that is not closed. What is new is the branches' names and numbers: what a hotel gives every guest who calls,
and on its own pages, but now to anyone who knows the business's address name, and whether a branch code is there shows in which branches
the answer names. Searches, holds, bookings and pictures still answer `NOT_FOUND`, as before. Checked by `booking-page.test.ts` and
`booking-business.test.ts`, which also check that the answer says nothing of another business, of the page's state, or of what is for staff or
booked guests only.

**T13. Missing headers, the wrong address in links** (L8). The API's answers now get `nosniff` and HSTS from the web server, as the pages do.
On the live system the page's links use `PUBLIC_BASE_URL` only, never the address a request names. HSTS does not cover subdomains: a
customer's other subdomains may not have HTTPS.

**T14. Paying less than the price** (review: sound). The browser's total is only compared: the server prices the stay again at the details and
at confirm, and refuses discounts, company prices, extra beds and other channels' prices in a public token.

**T15. Costly searches** (note). A search of all branches prices each of them, so it now has its own, lower limit (60 per 10 minutes against
120 for one branch). Each search also counts towards the manager's search figures, which anyone can inflate: they are a guide, not accounts.

**T16. Floods of requests** (plan). The limits above are per visitor. A flood from many addresses is for the edge of the live system (WAF rate
rules), set up in another repository.

**T17. A hotel's own name** (the owner's choice of 28 December 2026: `book.creekhotel.pk`; `booking-page/hotel-address.ts`).
- *Taking another's name:* a business could type a name it does not own, or one another business uses. A name is used only once its TXT
  record `_stay360.<name>` holds a proof made for that business when the name was typed, new each time; one name belongs to one business
  (unique in the database, also with other capitals); and only the owner may type or remove it (`tenant.manage`, with a fresh second
  factor). A branch manager sees it and may check its records.
- *Certificates for any name:* the web server gets a certificate only for a name the API says is in use (`on_demand_tls` with `ask`), so a
  stranger pointing names at the server cannot make it ask Let's Encrypt for them. Only the web server asks, from inside (from the internet
  the question is not found), and each answer, also a no, is kept 30 seconds, so made-up names cost one small look-up each.
- *What the name reaches:* only that business's page. The web server sends it the page's own routes alone; the API checks again by the
  request's name (`authz/permission.guard.ts`): only routes marked as the page's (`@HotelPage`), and only that business in them (its
  `:business`, its pictures' `tenantId`). The staff app, its sign-in and any staff route are not found there, and the staff's `__Host-`
  cookies are never sent to it. The page's origin there may send what the page sends, to those routes alone (T8's rule): unlike the
  page's own address, not to sign-in, invitations or the sign-in for apps, which are public too.
- *Changes:* a name that is changed, removed, or whose business is closed stops at once on the server that changed it, and within 30
  seconds on others (each keeps which name is whose for 30 seconds). Old `/book/…` links go on to the hotel's name (308); a manager's
  preview stays in the staff app.
- *A name that stops leading here:* a name in use is checked again every hour. When its CNAME no longer points to the system (the
  hotel's domain lapsed, or was pointed elsewhere, perhaps by a new owner), two checks an hour apart that find it so take it out of use:
  links, emails and old `/book/…` links lead to the system's page address again, and no new certificate is asked for. The screen says
  since when, and the owner points it back and checks it. A name whose TXT proof alone went missing stays in use, and the screen says so.
- *Certificates for one business's many names:* each name in use gets its own certificate, from the one account every hotel shares, and
  each counts towards Let's Encrypt's limits (docs/hosting.md). A business may name at most five different addresses in a week, counting
  removed ones, so one business cannot use up what the account may ask for.
- *Left:* a hotel whose CNAME stays after it stops using the name sends visitors to a *Not found*, not to another business's page.

## The limits, per visitor

| | at most |
|---|---|
| page, business page, the page as a shared link opens it | 300 in 10 minutes (the page still opens past it, without what a link shows) |
| searches at one branch | 120 in 10 minutes |
| searches of all branches | 60 in 10 minutes |
| holds | 30 in 10 minutes · 3 open at once · 40 a day per business |
| guest details · reading a hold · giving it back | 60 · 300 · 60 in 10 minutes |
| bookings | 30 in 10 minutes · 10 a day per business |
| stopping offers | 30 in 10 minutes |
| the web's share of rooms | 20% of a room type on a night, at least one room, for all visitors together; one hold alone may take the rooms the search offered it |

## Under load

`apps/staff-web/e2e/booking-load.mjs`, through the web server as on the live system, each visitor with an address of their own. On a
4-processor test machine with one API server and the database on the same machine; times are for the whole answer, in milliseconds.

| 40 visitors at once for 30 seconds | answers | p50 | p95 | p99 |
|---|---|---|---|---|
| search at one branch, dates no one asked for in the last 30 s | 4,690 | 173 | 252 | 286 |
| search of all branches | 671 | 183 | 264 | 300 |
| search for dates many others want (from the 30-second cache) | 670 | 147 | 215 | 253 |
| the page, as a shared link opens it | 671 | 158 | 232 | 269 |
| hold (search, hold, read, give back, again and again) | 2,422 | 144 | 195 | 215 |

80 visitors holding the last web room of a night at the same moment: one got it, 79 were told someone had just taken it, and the room counts
matched the holds. After the run the room counts matched the bookings and holds, no room was sold twice, no answer was a server error, and no
hold was left open. The automatic checks run a shorter version on every pull request.

## Outside this repository

- **Penetration test** of tenant isolation and the booking API by an outside tester, with no high finding open (J §J.12). Not done.
- **The edge of the live system:** WAF rate rules, and its proxies' addresses in `TRUSTED_PROXIES` if a CDN is put in front.
- **The check of each visitor's address on the live system** and on staging (T4).

## The owner's decisions (28 December 2026)

1. **A code by SMS or email before booking** (T2, T11): **not now.** It would close fake bookings and mail to strangers, but adds a step for
   every guest, and SMS costs money per guest (the system has no SMS provider yet). The limits of T2, the desk's inbox, transfers that lapse,
   and Pause stay. To be looked at again if the pilot shows fake bookings.
2. **Bookings with nothing paid inside a share the manager sets** (T2): **built.** 50% of each room type a night to start, always at least one
   room, set on the booking page screen. It caps what fake bookings can take, and also how many real pay-at-hotel bookings the page takes on a
   busy night: past it, the page gives the hotel's phone.
3. **The booking page on its own address, before the pilot** (T8): **built.** `BOOK_ADDRESS` names it; one DNS record for the live system and
   one for staging, added by the owner, and the name in each one's settings (docs/hosting.md, "The booking page's own address").
4. **Each hotel's own address** (T17), chosen the same day: **built**, off until `HOTEL_ADDRESSES=on`. The owner types a sub-name on the
   booking page screen, the hotel adds a CNAME and a TXT proof, and the screen checks them (docs/hosting.md, "Each hotel's own address").
