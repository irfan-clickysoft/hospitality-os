# Deliverable D — Build, Buy or Hybrid

**Recommendation: Option C, hybrid.** Stay360 owns the inventory, prices, reservations, mappings, screens and reports. A certified connectivity provider carries messages to and from the OTAs, starting with **Channex**, subject to the checks in §D.6. Direct connections to **Agoda, then Expedia**, come later, when volume justifies them.

The brief's starting hypothesis holds up. The evidence adds one point it did not have: two of its named candidates, **SiteMinder and HotelRunner, do not appear to offer a product Stay360 can embed or resell.**

---

## D.1 The three options

| | **A. Direct to each OTA** | **B. Existing channel manager** | **C. Hybrid** |
|---|---|---|---|
| What happens | Stay360 applies to, builds for and certifies with every OTA | Each hotel buys its own channel manager (SiteMinder, HotelRunner …); Stay360 exchanges data with it | Stay360 is the channel manager the hotel sees; a wholesale provider is the pipe behind it |
| Booking.com, Airbnb | **Not possible now** (C §C.2) | Yes | Yes |
| Agoda, Expedia | Possible by application | Yes | Yes |
| Who controls inventory rules | Stay360 | Shared: buffers, mappings and rules live in the other product | Stay360 |
| What the hotel pays for | Stay360 only | Stay360 **and** a second product | Stay360 only |
| Main risk | No route to the two most important OTAs | Two systems disagree; Stay360 becomes replaceable | Dependence on one provider |

---

## D.2 Weighted decision matrix

Scores run from 1 (poor) to 5 (strong). The weights reflect the brief's priority: speed to market without losing inventory control.

| Criterion | Weight | A | B | C | Why |
|---|---:|:-:|:-:|:-:|---|
| Access available today | 20 | 1 | 5 | 5 | Booking.com paused, Airbnb by invitation |
| Time to first live OTA | 20 | 1 | 4 | 4 | B and C both need one integration |
| Keeps Stay360 in control of inventory | 15 | 5 | 2 | 5 | In B, buffers and mapping live elsewhere |
| Covers the four priority OTAs | 15 | 2 | 5 | 5 | A reaches Agoda and Expedia at best |
| Cost at pilot size (3 properties) | 10 | 2 | 2 | 4 | C: USD 151 a month in total. B: a subscription per hotel. |
| Cost at 100+ properties | 5 | 4 | 1 | 4 | C: about USD 8 a property |
| Ease of leaving | 10 | 5 | 3 | 3 | B and C both need re-mapping in each extranet |
| Certification and upkeep | 5 | 1 | 4 | 4 | A means four or more changing interfaces |
| **Weighted score** | **100** | **2.40** | **3.60** | **4.40** | |

**Does the answer depend on the weights?** No. C stays first in each test:

| Weighting | A | B | C |
|---|:-:|:-:|:-:|
| As above | 2.40 | 3.60 | **4.40** |
| Independence first (control 25, ease of leaving 25) | 3.45 | 3.05 | **4.20** |
| Cost first (45 on the two cost rows) | 2.55 | 2.85 | **4.25** |
| All equal | 2.62 | 3.25 | **4.25** |

The scores are judgements. The access facts behind them are not: even if A scored 5 everywhere else, it would still have no route to Booking.com.

---

## D.3 Which providers a PMS vendor can really use

| Provider | Usable as a pipe inside a PMS? | White-label | Who pays whom | Public price | Fit |
|---|---|---|---|---|---|
| **Channex** | **Yes.** Sells only to software companies [1] | Yes: API, embeddable screens, own domain, no badge | Stay360 pays Channex | **USD 130 a month + USD 7 a hotel** (USD 6 from 500, 5 from 1,000, 4 from 2,000). USD 0.50 per rental unit. No setup or certification fee, 30 days' notice. [2] | **First choice** |
| **Su (STAAH)** | **Yes.** "White label channel manager for PMS companies" [3] | Yes | Stay360 pays Su | Flat fee per property with a monthly minimum and maximum; **amounts not public** | **Get a quote**: strong in Asia |
| **NextPax** | Yes, Supply API [4] | Yes | Stay360 pays NextPax | Not public | Second quote |
| **Beds24** | Yes, API and reseller option [5] | Yes | Stay360 or hotel | Reseller price not public | Possible backup |
| **RateGain UNO** | Yes, PMS partnership [6] | Yes, says the vendor | Not public | Not public | Larger hotels later |
| **Rentals United** | Yes, **XML only**, 3+ months to integrate [7] | Yes | Stay360 pays | Custom | Vacation rentals only |
| **HotelRunner** | **Partly.** PMS integrates once, but **each hotel subscribes to HotelRunner** [8] | None found | Hotel pays HotelRunner | From USD 19.95, 29.95 or 39.95 a month, or 0.75–1.25% of bookings [9] | "Bring your own" option |
| **SiteMinder** | **No.** Connects a PMS to hotels that already subscribe to SiteMinder [10] | None found | Hotel pays SiteMinder | About USD 135–179 a month (secondary source) | "Bring your own" option |
| **Cloudbeds / myallocator** | No. Closed to new standalone users in 2024 (secondary) | — | — | — | Not usable |
| **Hostaway, Guesty** | No. They are PMS products | — | — | — | Not usable |
| **DerbySoft** | Chain-oriented | — | — | Not public | Not for this size |

"None found" means no public programme turned up. A sales call could prove otherwise.

### Scored shortlist

| Criterion (weight) | Channex | NextPax | Su | Beds24 | HotelRunner | RateGain | Rentals United | SiteMinder |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| Built for PMS vendors (25) | 5 | 5 | 5 | 4 | 2 | 4 | 4 | 1 |
| Price known and suits a small start (20) | 5 | 2 | 2 | 3 | 3 | 1 | 1 | 1 |
| Priority OTA coverage and standing (20) | 4 | 4 | 4 | 4 | 5 | 4 | 3 | 5 |
| Documentation and free test system (15) | 5 | 4 | 3 | 4 | 4 | 2 | 2 | 3 |
| Contract flexibility (10) | 4 | 3 | 3 | 3 | 3 | 3 | 3 | 4 |
| Presence in Asia (10) | 3 | 3 | 4 | 3 | 3 | 3 | 2 | 3 |
| **Score** | **4.50** | **3.65** | **3.60** | **3.60** | **3.30** | **2.90** | **2.60** | **2.60** |

The scores rest on public information. Prices that are not public score low because they are unknown, not because they are high. **Quotes from Su and NextPax could change the order**, so ask for both before signing.

**On standing with the OTAs:** Booking.com's own 2026 list names Channex a Premier Plus partner [11]. An undated Airbnb page lists it as Preferred+. No Expedia tier was found for it.

---

## D.4 What the provider costs

Channex list prices, one hotel = one property with at least one live channel:

| Live hotels | Monthly total (USD) | Per hotel (USD) |
|---:|---:|---:|
| 3 (Sunset BnB) | 151 | 50.33 |
| 10 | 200 | 20.00 |
| 20 | 270 | 13.50 |
| 50 | 480 | 9.60 |
| 100 | 830 | 8.30 |
| 250 | 1,880 | 7.52 |
| 500 | 3,130 | 6.26 |
| 1,000 | 5,130 | 5.13 |

Optional extras: guest chat and reviews USD 7 a hotel; card tokenisation USD 0.02 a transaction. Taxes, bank charges and any withholding on payments abroad are not included and need an accountant's advice.

---

## D.5 The risks of a hybrid, and how the design limits them

| Risk | Control |
|---|---|
| **Provider fails or is slow** | Stay360 keeps selling direct and records changes. On recovery it sends only what differs (F §F.7). Hotels are told to close dates in the extranet if an outage passes 60 minutes. |
| **Provider loses its standing with an OTA, or raises prices** | Stay360 holds its own room and rate ids, mapping history and booking references. No provider id appears in the reservation tables (F §F.10). |
| **Lock-in** | Real but bounded. The hotel must choose a new provider in each extranet and Stay360 must re-map. Phase 4 builds a **second provider adapter** to prove the exit works. |
| **Two routes to the same OTA at once** | The database allows one live connection per property and channel (F §F.3.7). |
| **Provider sees guest data** | Data-processing agreement, minimum data, deletion terms (J §J.5) |
| **Provider unwilling to serve Pakistan** | Asked first (C Q2). Su and NextPax are the fallbacks. |

---

## D.6 Conditions before signing

The choice of Channex is **conditional** on all of these:

1. Written confirmation that its OTA agreements allow use inside Stay360 under Stay360's brand (C Q1).
2. Written confirmation that it serves properties in Pakistan and a Pakistani customer (C Q2).
3. A two-week technical trial on its free test system passes the exit test in K, task P0-02.
4. Contract terms: 30 days' notice or better; data export on exit; a data-processing agreement; notice of price changes; incident notification; a named support contact.
5. A clear answer on virtual cards (C Q4), given that Channex says it is not itself PCI DSS certified.

If 1, 2 or 5 fails, repeat the trial with Su, then NextPax. The architecture does not change; only one adapter does.

---

## D.7 Rollout

| Step | When | What |
|---|---|---|
| 1 | Now | Provider quotes and trial. **At the same time, send the Agoda and Expedia partner applications.** They cost little, and Agoda gives no response time. |
| 2 | Phases 1–2 | Fix the five gating defects; build the channel layer and the Channex adapter |
| 3 | Phase 3 | Agoda at **one** property, then all three; then Airbnb and Expedia; Booking.com last (founder's decision of 23 December 2026, N-08). All through the provider |
| 4 | Phase 4 | Google free booking links, Trip.com, wholesaler allotments, second provider adapter |
| 5 | Phase 5 | Direct Agoda, then direct Expedia, if the test below is met |

**When is a direct connection worth it?** Not for the provider fee alone. At USD 7 a hotel, 100 hotels cost USD 700 a month on *all* channels, and one direct connection removes none of it while other channels still use the provider. Build direct when at least two of these are true:

- 100 or more live hotels on that OTA (also the number in Expedia's rollout guide);
- the provider lacks a feature hotels ask for, such as content, promotions or messaging;
- the OTA offers partner benefits only to direct partners;
- the provider's reliability misses the target in L for two months in a quarter.

**Could Stay360 skip the provider, now that Booking.com comes last?** No. Airbnb takes no applications either, so without a provider only Agoda and Expedia remain. Their two direct connections are estimated at 704 hours (K, P5-01 and P5-02) and wait for approvals without a date. The provider's adapter takes 140 hours (P2-06) and reaches all four.

**Booking.com direct** is reviewed every six months by checking the portal notice. Nothing is built for it before the notice is lifted *and* Stay360 is told it meets the minimum number of properties.

**Expedia direct** has two hurdles that the estimate in K (P5-02, 384 hours) does not cover. Its documentation asks every connectivity provider for a current card security certificate (PCI DSS Attestation of Compliance), renewed each year; whether that also holds for a provider that never receives card numbers is not known. The guide for one of its interfaces describes a start with at least 10 live hotels. Both were read through a search index on 25–26 December 2026, not on the pages themselves. The application asks about both; estimate P5-02 again after the answer.

---

## D.8 Hotels that already have a channel manager

Some future customers will arrive with SiteMinder or HotelRunner under contract. They get two choices: move to Stay360's channel manager (H workflow WF-25), or keep theirs through a "bring your own" adapter. The second is **not** in the first three phases. It is built when a paying customer needs it, because it brings back the split control described in Option B.

---

### Sources (read through a search index on 22 December 2026)

[1] <https://channex.io/llms.txt> · [2] <https://channex.io/pricing> · [3] <https://www.su-api.com/> and <https://www.su-api.com/pricing/> · [4] <https://nextpax.com/channel-manager/supply-api> · [5] <https://beds24.com/reseller.html> · [6] <https://uno.rategain.com/pms-partnership-program/> · [7] <https://info.rentalsunited.com/whitelabel-channel-manager-api> · [8] <https://hotelrunner.com/en/features/custom-apps-api/> and, for the subscription model, <https://apis.io/plans/hotelrunner/hotelrunner-plans-pricing/> (secondary) · [9] <https://hotelrunner.com/en/pricing/> · [10] <https://developer.siteminder.com/siteminder-apis/pms-rms/introduction/pmsxchange/integration-requirements>; prices <https://toolradar.com/tools/siteminder> (secondary) · [11] <https://connectivity.booking.com/s/blog/booking-com-2026-premier-and-premier-plus-connectivity-partners-MCPL52PJZXDNEHFOHU6OR3HNSWRQ?language=en_US>
