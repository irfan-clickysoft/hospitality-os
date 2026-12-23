# Deliverable A — Executive Strategy

**For the founder. Reading time: about 6 minutes. Status: draft for approval, 22 December 2026; decisions N-02 and N-19 added 23 December.**

---

## A.1 The recommendation

1. **Build the channel manager inside Stay360, and use a certified provider to reach the OTAs.** Booking.com has paused new software partners "until further notice", and Airbnb takes none by application. A direct connection to either cannot be had today, whatever is built. A provider that sells to PMS companies can reach both.
2. **Start with Channex**, if it confirms in writing that it serves Pakistan and allows use under Stay360's name. Public price: USD 130 a month plus USD 7 a hotel, so **USD 151 a month for your three hotels**. **Agoda is connected first, then Airbnb and Expedia, and Booking.com last** (decided 23 December 2026, N-08).
3. **Fix the core first.** Stay360's booking core is strong, but five defects would send wrong availability to every channel. The work on them also helps the front desk at once.
4. **Launch your own booking page before the first OTA.** It brings bookings without commission and is required for Google.
5. **It will be a product to sell** (decided 23 December 2026, N-02). For three hotels alone, an existing channel manager would be cheaper; about 12 paying hotels cover the running costs.
6. **First larger customers: Avari and independent hotels with 50–200 rooms** (decided 23 December 2026, N-19). Pearl-Continental has bought a system with its own channel manager, and Marriott must be expected to prescribe its own. They need 614 more hours of work, and support day and night. About 5 of them on the full package cover the running costs, night support included (M §M.9, K §K.11). **Meet them now; build after the four OTAs.**

```mermaid
flowchart LR
  subgraph S[Stay360: owns rooms, prices, bookings, money]
    I[(One count of rooms<br/>per night)]
  end
  W[Website and app] <--> S
  F[Front desk] <--> S
  S <--> C[Channex<br/>certified provider]
  C <--> B[Booking.com]
  C <--> A[Agoda]
  C <--> R[Airbnb]
  C <--> E[Expedia]
  S -. later, direct .-> A
  S -. later, direct .-> E
```

---

## A.2 What the audit found

Details with file references in B.

**Strong, and ready to be reused:** counts that stay right when several people book at once · strict separation of tenants in the database · an unchangeable guest ledger · signed price quotes · OTA commission and statement matching. A little over half of the data model in your brief exists in some form (a judgement, not a measurement).

**Missing:** everything between Stay360 and the OTAs, and the public booking page.

**Must be fixed before any channel goes live:**

| Defect | Effect today | Effect with channels |
|---|---|---|
| Change messages are written but never sent on | None visible | No channel would learn of a sale |
| The same OTA booking can be entered twice | Two rooms taken, two deposit requests | Double bookings by machine |
| Holds end only at the night audit | A room can stay blocked for a day | OTAs are told too few rooms |
| Group blocks tell nobody | None visible | OTAs sell the wedding party's rooms |
| A booking is refused when the hotel is full | An oversold OTA guest cannot be recorded normally | A guest arrives whom nobody expects |

The first four are fixed in Phase 1, the last with the import path in Phase 2.

**One thing to check this week.** You decided that guest data must not be hosted in India. The deploy workflows point to AWS Mumbai. Please have the region confirmed in the AWS console (N-15).

**Two facts differ from the brief.** It speaks of two properties with about 10 rooms each. The Stay360 documents list **three hotels with 27 rooms**: Boulevard 9, Creek 10, Ramna 8. And Stay360 is **already in use by them**, so every change is made to a running hotel.

---

## A.3 Why not simply connect to each OTA?

| | Direct today? | Through a provider? |
|---|---|---|
| Booking.com | **No.** Paused, no date | Yes |
| Airbnb | **No.** By invitation | Yes |
| Agoda | By application, no promised time | Yes |
| Expedia, Hotels.com | By application, at Expedia's discretion | Yes |
| Google free links | After your own booking page is live | Yes |

Hybrid scored 4.40 of 5, against 3.60 for "each hotel buys its own" and 2.40 for "all direct". It stayed first under all four weightings tested (D §D.2). **Agoda and Expedia applications should go out now**; direct connections follow in Phase 5 if volume justifies them.

---

## A.4 Cost, time and return

| | Hours, with 20% reserve | Calendar* |
|---|---:|---|
| Phase 0, decisions and provider trial | 197 | weeks 1–4 |
| Phase 1, core and booking page | 1,416 | page live about week 17 |
| Phase 2, channel foundation | 2,642 | overlaps with Phase 1 |
| Phase 3, four OTAs | 1,289 | **Agoda about week 36**, all four 8–11 weeks later |
| **To four live OTAs** | **5,544** | |
| For the first hotel with 50–100 rooms (N-19) | 614 | about week 51–54 |

*Team of about six; without waiting for third parties; ±30% (Phase 3 ±50%). Every USD 10 of average hourly cost is about USD 55,000.

**Return.** For Sunset, four extra room nights a month cover the provider's fee. As a product at proposed Pakistani prices (from PKR 7,500 a month), about 12 paying hotels cover running costs; 100 hotels repay an illustrative USD 55,440 of development in about 31 months. The bigger gain should come from selling more PMS subscriptions (M).

---

## A.5 The five largest risks

| Risk | What we do |
|---|---|
| Channex will not serve Pakistan | Ask before anything is built. Su and NextPax are next; only one adapter changes. |
| A change disturbs a running hotel | Counts compared with bookings every hour; the previous version can be put back; one hotel first |
| Two guests buy the last room | Cannot be ruled out with any channel manager. Fast updates, one room held back on busy nights, and a written procedure for staff (H §H.8). |
| Tax on stays collected by an OTA is handled wrongly | The adviser answers six questions first (I §I.9) |
| Deposit links to Booking.com guests break its terms | Switched off until the contract is read |

---

## A.6 What happens in the first 30 days

| Week | Work | From you |
|---|---|---|
| 1 | Confirm where the data is hosted (N-15). Answer the decision form (N §N.4). Write to Channex, Su, NextPax. Apply to Agoda and Expedia. Ask PKWORLD and the other local sites. | One hour; permission to contact them |
| 1–2 | Open the OTA pages marked ◆ and update C | – |
| 1–4 | Meet Avari and 5 to 7 independent hotels with 50–200 rooms (M §M.9) | Introductions; your presence at Avari |
| 2–3 | Technical trial on Channex's free test system | – |
| 2–4 | Read each hotel's extranet: payments, existing channel manager, contracts | Extranet access for a named person, **not** shared passwords |
| 4 | Decide: continue, change provider, or stop | One meeting |

---

## A.7 What is not yet certain

- **No OTA page could be opened directly from the work environment.** The facts come from the official pages' text in a search index, read on 22 December 2026. The Booking.com pause, the Airbnb closure and Channex's price were each checked twice; Airbnb's closure rests on secondary quotes of its page. Open the marked pages before signing (one day in Phase 0).
- **Nothing was found about Pakistan** at any OTA or at Channex.
- The code was read; **its tests were not run** for this audit.
- Hours and prices are estimates and proposals with stated assumptions.

**No production code has been written.** Work starts after you approve the architecture (F).

Main sources: [Booking.com connectivity portal](https://connect.booking.com/) · [Agoda partner requirements](https://developer.agoda.com/supply/docs/how-to-become-a-partner) · [Channex pricing](https://channex.io/pricing). Full list in C §C.10 and D.
