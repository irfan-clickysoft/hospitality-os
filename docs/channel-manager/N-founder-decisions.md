# Deliverable N — Founder Decision Register

Each decision has a recommended default. **If you simply agree, answer "defaults accepted" and name the exceptions.** **Answered on 23 December 2026: N-02 (a product for sale) and N-19 (first larger customers).** **Answered on 26 December 2026, with the booking page plan ([`docs/booking-page.md`](../booking-page.md), B-1, B-2, B-4): N-03, N-05 and N-13, all as their defaults.** All others are open.

---

## N.0 At a glance

| # | Decision | Recommended default | Needed before |
|---|---|---|---|
| **N-01** | How to reach the OTAs | Hybrid, through Channex if it passes five conditions | Phase 0 trial |
| **N-02** ✔ | Product for sale, or tool for Sunset only | **Decided 23 December 2026: product for sale** | – |
| **N-03** ✔ | Order of work | **Decided 26 December 2026: core fixes, booking page, channel engine overlapping** | – |
| **N-04** | Team and budget | Six people; approve Phases 0 and 1 now, Phase 2 after the trial | Phase 1 |
| **N-05** ✔ | Payment on the booking page at launch | **Decided 26 December 2026: pay at hotel and bank transfer; online when PayFast's testing is finished** | – |
| **N-06** | Virtual cards | Never inside Stay360; staff charge them in the terminal | Phase 1 (principle), Phase 3 (detail) |
| **N-07** | Queue technology | PostgreSQL; replaces BullMQ in the Phase 0 plan | Phase 1 |
| **N-08** | First hotel and first channel | Creek. **Channel decided 23 December 2026: Agoda first, Booking.com last** | Phase 2 (hotel) |
| **N-09** | Last room: who may sell it | Every channel; hold back 1 on busy nights | Phase 3 |
| **N-10** | Planned overbooking | None | Phase 3 |
| **N-11** | Who may move a guest to another hotel, and spend what | GM; a fixed limit per case | Phase 3 |
| **N-12** | Who sets prices | Revenue manager proposes, GM approves above 30% | Phase 2 |
| **N-13** ✔ | Different prices on website and OTAs | **Decided 26 December 2026: same public price; benefits for direct guests** | – |
| **N-14** | Deposit links to OTA guests | Off until the contracts are read | Phase 3 |
| **N-15** | Where guest data is stored: **the deployment appears to contradict your earlier decision** | Confirm the region now; move before OTA guest data arrives | **Now** |
| **N-16** | Tax and accounting of OTA-collected stays | Guest's price as revenue; adviser confirms | Phase 3 |
| **N-17** | Price and packaging | Add-on from PKR 7,500 a month; booking page included | End of Phase 3 |
| **N-18** | What to do until the first OTA is live | Continue by hand, with better protection | Now |
| **N-19** ✔ | First larger customers | **Decided 23 December 2026: Avari and independent hotels with 50–200 rooms** | – |
| **N-20** | When to build for larger hotels | After the four OTAs, and only with a signed pilot | Phase 3 |

---

## N.1 Decisions needed now

### N-01 How to reach the OTAs
**Options:** A direct to each OTA · B each hotel buys its own channel manager · **C hybrid (recommended)**.
**Why:** Booking.com and Airbnb accept no new software companies at present (C §C.2). Only B and C reach them, and only C keeps Stay360 in charge.
**Consequences:** USD 130 a month plus USD 7 a hotel. Hotels see "Channex" as the provider in the OTA's extranet. Leaving means re-mapping every hotel, so a second adapter is built in Phase 4.
**Otherwise:** A has no route to the two most important OTAs. B makes Stay360 replaceable.
**You also decide:** may we contact Channex, Su and NextPax, and send the Agoda and Expedia applications, in the company's name?

### N-02 Product for sale, or tool for Sunset only ✔ DECIDED
**Decision of the founder, 23 December 2026: product for sale.**
**Options that were open:** **sell it to other hotels (recommended, because the brief asks for it)** · use it only at Sunset.
**Consequences of selling:** 5,544 hours to four live OTAs; about 12 paying hotels cover running costs, many more the development (M §M.6).
**Consequences of Sunset only:** then **do not build this.** Do the core fixes (P1-01 to P1-05) and the booking page, and connect the three hotels through an existing product (Option B). It costs a fraction.
**What follows from it:** the build case in M §M.1 applies. Provider conditions 1 and 2 in D §D.6 (use under Stay360's brand, service in Pakistan) cannot be waived, because other hotels will depend on them. The place of storage (N-15) now concerns other hotels' guests too. Two outside pilot hotels are needed by the end of Phase 3 (M §M.8). **It does not approve the architecture, the budget or contact with providers;** those are still open (N-01, N-04, F).

### N-03 Order of work ✔ DECIDED
**Decision of the founder, 26 December 2026: the default.** The booking page is built now, before the channel engine (booking page plan, B-1).
**Options:** **core fixes, booking page, channel engine overlapping (recommended)** · channels first · strictly one after another.
**Consequences:** page about week 17, first OTA about week 36. *Channels first* brings the OTA about four weeks earlier and the page about 26 weeks later. The page earns bookings without commission and is needed for Google.

### N-04 Team and budget
**Default:** two backend, one frontend, one tester, half a designer, half a DevOps/security engineer, one product owner. Approve Phases 0 and 1 (1,613 hours with reserve). Decide on Phase 2 after the trial.
**Consequences of a smaller team:** with one backend, one frontend and half a tester the first OTA moves to about week 62. **Consequences of a larger one:** one more backend engineer and tester bring it to about week 28.
**Missing from you:** hourly rates. Every USD 10 of average rate is about USD 55,000 for Phases 0–3.

### N-05 Payment on the booking page at launch ✔ DECIDED
**Decision of the founder, 26 December 2026: the default.** The page opens with pay at hotel and bank transfer by a deadline. Online payment follows once PayFast's testing is finished (booking page plan, B-2).
**Default:** launch with *pay at hotel* and *bank transfer with a deadline*; add online payment when PayFast delivers documents and a test account.
**Consequences:** the page can start earlier; more no-shows until deposits work online. **Otherwise** the page waits for a third party.

### N-06 Virtual cards
**Options:** **staff open the card in the OTA's extranet and charge it on the terminal (recommended)** · a certified vault, later · store cards in Stay360 (**not acceptable**).
**Consequences:** a little manual work, and Stay360 stays away from card numbers. A vault can follow when volume justifies it.

### N-07 Queue technology
**Default:** queues in PostgreSQL. **Changes Phase 0 decision D-09** (BullMQ with Redis).
**Consequences:** one system less to run, and a change and its message are saved together or not at all. Enough for the 1,000-hotel target on paper; the Phase 5 load test proves or disproves it. Moving to another queue later touches the workers only.

### N-18 Until the first OTA is live
**Options:** **continue by hand with better protection (recommended)** · subscribe to an existing channel manager meanwhile.
**Default in detail:** the early fixes refuse a booking typed twice and free expired holds. Staff close the last room on OTAs on busy nights.
**Consequences:** about 36 weeks more of manual work. The subscription would save typing between OTAs, yet availability would still be typed from Stay360, and the switch in Phase 3 becomes a migration (WF-25). **Reconsider if the baseline (P0-06) shows more than one real double booking a month.**

### N-19 First larger customers ✔ DECIDED
**Decision of the founder, 23 December 2026: Avari and independent or locally owned hotels with 50–200 rooms.** Pearl-Continental and Marriott are not pursued for now; the first has bought a system that includes distribution, the second must be expected to prescribe its own (M §M.9).
**What follows from it:** a separate track of 614 hours before the first such hotel (K §K.11) · support day and night, about USD 833 a month in standby pay by assumption · a full package instead of the channel manager alone · small hotels stay in the plan.
**First step, without code:** meetings with Avari and 5 to 7 independent hotels (LH-01).
**You also decide:** who from your side opens the door at Avari?

---

## N.2 Decisions before Phase 2 or 3

### N-08 First hotel and first channel
**Decision of the founder on the order, 23 December 2026: Agoda first, then Airbnb and Expedia, then Booking.com.** All of them run through the provider, so Booking.com's pause for new partners does not matter for this order. It saves no hours either way (K §K.6).
**Still open, default for the hotel:** Creek first, then Boulevard and Ramna. Creek is the largest (10 rooms), and Boulevard in the same city can take a guest if something fails.
**Consequences:** staff keep updating Booking.com by hand until it is connected, about 8 to 11 weeks after Agoda.
**Check first:** is Creek listed on Agoda, and does it already have a channel manager linked? (C Q7) · Which OTA brings most bookings? (P0-06) If it is Booking.com by far, reconsider the order.

### N-09 Who may sell the last room
**Options:** every channel (buffer 0) · always hold one back · **buffer 0, and 1 on nights marked busy (recommended)**.
**Consequences:** with 3–5 rooms of a type, always holding one back loses many OTA bookings. Without any buffer the chance of an oversell on full nights is higher.

### N-10 Planned overbooking
**Default:** limit 0, never published to channels. **Consequence:** some rooms stay empty after late cancellations. In a house with 8–10 rooms one mistake is 10% of the guests. Review after a year of data. **This default is for Sunset.** A hotel with 100 rooms or more often plans a few overbookings; it sets its own limit per room type, and channels still never see it.

### N-11 Moving a guest to another hotel
**Default:** the GM decides; the supervisor may when the GM cannot be reached for 30 minutes. The hotel pays the price difference, transport and a call.
**From you:** the goodwill limit per case (proposal: up to one night's price), and agreements with one or two hotels near each property.
**Consequence without it:** staff improvise at midnight.

### N-12 Who sets prices
**Default:** prices need a second person above ±30% (as today); every plan gets a lowest and highest price; price suggestions by software always need approval.
**From you:** the lowest and highest price per room type. Without them channel prices cannot be switched on.

### N-13 Different prices on website and OTAs ✔ DECIDED
**Decision of the founder, 26 December 2026: the default.** The same price on the booking page as everywhere else; each branch may name one benefit for booking direct (booking page plan, B-4).
**Default:** the same public price everywhere. Direct guests get benefits instead: free breakfast or airport pick-up, late check-out, or a price for signed-in members.
**Consequences:** safe if a contract contains a parity clause. If the contracts for Pakistan contain none (C Q8), a lower website price becomes possible, and **you** decide.

### N-14 Deposit links to OTA guests
**Phase 0 planned** a deposit link to every OTA guest. **Default now:** off for Booking.com until the contract is read (C §C.7); at other OTAs where their terms allow.
**Consequences:** more no-shows than with deposits; no risk to the listing. Reconfirmation by phone continues.

### N-15 Where guest data is stored
**The conflict:** you decided that India is excluded and that a Middle-East region would be used (Phase 0, D-16). The production and staging deploy workflows use `ap-south-1`, AWS **Mumbai**. This repository does not show where the database and backups are, so check the AWS console first.
**Options, if it is Mumbai:** **move to the UAE or Bahrain before the first OTA goes live (recommended, it keeps your decision)** · accept Mumbai knowingly and record it as a change to D-16.
**Consequences:** a move needs a planned downtime and a rehearsal; it is *not* in the hours of K. Every month of waiting means more data to move. Also have a Pakistani lawyer confirm the state of the data-protection bill, and whether storage abroad needs guests' consent (J §J.5).

### N-16 Tax and accounting ⚖
**Default:** revenue at the guest's price and commission as an expense; tax as configured and approved. **Not valid until the adviser has answered the six questions in I §I.9.** No OTA-collected booking is booked automatically before that.

### N-17 Price and packaging
**Default:** M §M.5; for 50–200 rooms the full package at PKR 75,000 or 110,000 a month (M §M.9). **Consequence of a lower price:** at PKR 5,000 for small hotels support costs take most of it. **Decide after** talks with five hotels.

---

### N-20 When to build for larger hotels
**Options:** **after the four OTAs (recommended)** · straight after the booking page.
**Consequences of the default:** first hotel with 50–100 rooms about week 51–54, with OTAs already proven at Sunset. **The other order** brings it about week 24, but without OTAs, and moves the first OTA from about week 36 to about week 41.
**Change the order if** a hotel signs a paid contract and accepts starting without OTAs.

---

## N.3 Rules that are not up for decision

They follow from the brief: one inventory · no scraping, no shared passwords · an OTA booking is never refused or cancelled automatically · no card numbers in Stay360 · no price goes out without authority · no claim of instant updates · tenants kept apart.

---

## N.4 Answer form

> Defaults accepted except: ________
> N-02: **product** (answered) · N-19: **Avari and independent hotels, 50–200 rooms** (answered) · N-20: after the OTAs / before · N-04: team ________, average hourly cost ________ · N-11: limit ________ · N-12: lowest/highest prices by ________
> May we contact Channex, Su, NextPax, Agoda, Expedia and the local sites (PKWORLD, Bookme, Sastaticket, Trips.pk)? yes / no
> Architecture (F) approved: yes / with changes ________
> Name, date: ________
