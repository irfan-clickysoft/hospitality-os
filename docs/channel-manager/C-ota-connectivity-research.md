# Deliverable C — OTA Connectivity Research

**Research date for every row: 22 December 2026.** Links are in §C.10 and are cited as [B1], [A2] and so on.

---

## C.1 How this was verified, and its limit

The work environment's network policy blocked direct access to the OTA portals. **No official page was opened live.** What follows is the text of the official pages as a search engine had indexed them, read on 22 December 2026. The Booking.com pause, the Airbnb closure and the Channex price were each checked twice, in separate searches.

| Label | Meaning |
|---|---|
| **Official** | Text from the platform's own site, read through the search index |
| **Secondary** | A vendor, trade press or community source. Not policy. |
| **Unverified** | Not found, or sources conflict. Do not rely on it. |

**Before signing any contract, open the pages marked ◆ in §C.10 in a browser.** It takes about an hour, and it is roadmap task P0-05.

**The five access categories**

| Code | Category | What it means for Stay360 |
|---|---|---|
| **1** | Direct partnership | Stay360 applies, certifies and holds its own OTA credentials |
| **2** | Through a connectivity provider | Stay360 sends to a certified provider, which delivers to the OTA |
| **3** | iCal | A calendar file read every few hours. Availability only. |
| **4** | Manual | Staff work in the OTA's extranet |
| **5** | Unsupported or prohibited | Scraping, extranet robots, shared passwords. Never used. |

---

## C.2 Feasibility matrix

| Platform | Direct API today | Route for Stay360 now | Route later | Relevance to a Pakistani hotel |
|---|---|---|---|---|
| **Booking.com** | **Closed, confirmed in writing to Stay360 in December 2026.** New applications are paused "until further notice" [B1, B17] | **2** provider; **4** as fallback | 1, only if it reopens and Stay360 meets an unpublished minimum number of properties [B2] | High |
| **Airbnb** | **Closed.** Not accepting API requests; by invitation [R1, secondary quote of the partner page] | **2** provider; **3** iCal for single units | 1 by invitation only | High for apartments and guest houses |
| **Agoda** | **Open by application**, no committed timeline [A1] | **2** provider | **1** — the most realistic direct build | High |
| **Expedia, Hotels.com** | **Open by application**, at Expedia's sole discretion [E1, E2] | **2** provider | **1**, heavier: card security, licence agreement, GraphQL | Medium |
| **Vrbo** | Contact form open [V1] | **2** provider | 1 | Low; Pakistani listings unverified |
| **Google free booking links** | Open to software vendors after an eligibility review; **closed to individual hotels** [G1, G2] | **2** provider listed by Google | **1** | **High**, and it needs Stay360's own booking engine first |
| **Trip.com** | Open by application by e-mail [T1] | **2** provider | 1 | Medium-low |
| **Traveloka** | Documented path from NDA to certification [TV1] | **2** provider | — | Low |
| **Hotelbeds** | Private specification; each integration is tested by them [H1] | **2** provider | — | Low. **Minimum 10 rooms** [H2]: Ramna (8) and Boulevard (9) fall below it |
| **MakeMyTrip / Goibibo** | No public API; 80+ channel managers listed [M1] | Not planned | — | Not relevant to the pilot (India–Pakistan travel) |
| **Despegar** | Public channel-manager API [D1] | Not planned | — | Not relevant: Latin America only |
| **PKWORLD** (Lahore) | Terms mention a "connected channel manager"; no API published [P1] | **4**, plus a business conversation | 1 if they offer an API | Possibly high; it claims 200+ properties [P2], bookings unverified |
| **GuestHouse.com.pk** | Says its calendar works with Airbnb and Booking.com; no API published [P3] | **4**; **3** iCal for single units, if it accepts one | — | Small guest houses only |
| **Bookme.pk, Sastaticket.pk, Trips.pk** | No supplier API found; Trips.pk has a page for suppliers [P4] | **4** / business conversation | — | Local reach, no connectivity |
| **Stay360 booking page, hotel websites, guest app** | Our own | **Direct**, no OTA involved | — | High |

**The answer in one line:** Stay360 cannot connect directly to Booking.com or Airbnb today, whatever it builds. A certified provider is the only near-term route to both. Agoda and Expedia are open to applications and can become direct connections later.

**What Booking.com asks of a new partner** (its requirements page and compliance page, read through a search index on 23 December 2026; both are years old, so confirm): a minimum number of properties that depends on region and segment and is not published · cloud software for prices, availability, bookings and content, with immediate confirmation [B2] · **compliance with card security (PCI DSS) and personal-data rules, attested every year** [B16]. The last point matters: bookings can carry card data, while decision N-06 keeps all card data out of Stay360. **A direct connection to Booking.com therefore needs a new decision on card handling, and its cost is not estimated.** With a provider in between, N-06 stands.

**Asked and answered.** The Connectivity Team replied by email to Stay360's enquiry; the reply was passed on by the founder on 25 December 2026 [B17]. In short:

- All new applications are paused "until further notice". The decision "is firm and will not change through repeated requests", and repeated follow-ups are not answered. **So do not write again**; look at its two portals every six months instead.
- No test system for providers who are not already partners. Nothing can be prepared against Booking.com's own interface before it reopens.
- No direct connections for single hotels. A Sunset hotel cannot connect by itself either.
- It recommends connecting **through a channel manager that is already connected**. That is route 2 of this plan. Booking.com lists Channex on its own site [B18] and as a Premier Plus partner for 2026 (D §D.3). The page itself could not be opened from the work environment, and the search result says nothing about Pakistan, so C Q2 stays open.

---

## C.3 Priority 1 platforms: the full question list

| Question | Booking.com | Agoda | Airbnb | Expedia / Hotels.com | Vrbo |
|---|---|---|---|---|---|
| Official supply API | Yes [B3] | Yes: YCS API, OTA XML, content, messaging [A2] | Yes, private [R2] | Yes: rates XML, Product JSON, GraphQL [E1] | Yes, shared with Expedia's GraphQL [V1] |
| Restricted to approved partners | Yes. Properties cannot connect themselves [B3] | Yes, and each property is granted access [A3] | Yes: NDA, API terms, security review [R2] | Yes; no direct connections from single properties [E1] | Yes |
| **Accepting new partners** | **No.** "We are pausing integrations with new connectivity providers until further notice." [B1] Confirmed by its Connectivity Team in December 2026. [B17] | **Yes, by questionnaire.** Agoda "cannot provide a specific timeline". [A1] | **No.** "At this time, we are not accepting new access requests for our API." [R1, secondary] | **Yes.** "Step 1: Contact us with your details. Step 2: Review PCI compliance and license agreement." [E1] | Contact form open; no timeline [V1] |
| Certification | Test requests on test properties for critical APIs; self-assessment for basic ones [B4] | Self-certification script, then 2–3 live pilot properties. **An uncertified channel manager may run at most 10 properties.** [A4] | Not public | End-to-end certification. A guide describes 10 live properties, 10 working days of monitoring, then 100; unclear whether 100 is a requirement [E3] | Not public |
| Sandbox | Test properties, for partners only [B4] | For partners with credentials; details unverified | Unverified | Yes, sandbox GraphQL and test properties [E4] | Unverified |
| Room types and rate plans | Yes [B3] | Yes [A2] | Secondary: listing level | Yes, Product API [E5] | Yes [V1] |
| Availability | Yes, 12+ months expected [B2, B5] | Yes, up to 730 days [A4] | Secondary: yes | Yes [E6] | Yes |
| Restrictions | Stop-sell, closed to arrival/departure, min/max stay (stay-through and on arrival), advance booking [B5] | Closed, closed to arrival/departure, min/max stay, stay-through minimum [A5] | Not public | Min stay, max stay 1–31, closed to arrival/departure, open/closed [E6] | Yes; details unverified |
| Prices | Standard, derived, occupancy, length of stay [B6] | One price or per occupancy; extra bed and child [A5] | Secondary: yes | Per day, per occupancy, day + length of stay; derived plans [E6] | Yes |
| Booking delivery | **Polling**, one request every 20 seconds [B7] | **Polling**, with an optional "BookingHint" notification [A6] | Secondary: webhook | **Webhook**, then fetch and confirm. The older Booking Notification API is **closed to new partners** [E7, E8] | Depends on payment model |
| Changes and cancellations | Yes, separate poll [B7] | Yes, through hint and lists [A6] | Unverified | Yes, webhook [E7] | Yes |
| Acknowledgement | **Required.** Unacknowledged bookings are sent again; e-mail fallback after 30 minutes [B7] | None found for polled bookings: unverified | Unverified | **Required**, within about 2.5 hours, else e-mail fallback [E7] | Unverified |
| Guest messaging | Yes, polled today; push is on the roadmap [B8] | Yes, webhook, certified separately [A7] | Secondary: yes | Yes, GraphQL [E9] | Shared with Expedia |
| Payment information | Virtual card in the message for PCI-compliant providers. **Security code removed about 15 minutes after delivery.** [B9] | Virtual card number and security code when the property is paid by card (UPC); field for Agoda Collect or Property Collect [A6] | Airbnb collects and pays the host; no card data seen | Virtual cards are a partner requirement [E2] | Unverified |
| Content and photos | Yes [B3] | Yes, 10 requests a second [A8] | Unverified | Yes [E10] | Yes |
| Rate limits | Per provider and minute; about 10,000 a minute in a summary, unverified. 30 tokens an hour per account [B10] | Rolling 1-hour and 24-hour limits; **reaching the daily limit blocks access for 24 hours** [A9] | Not public | 50 requests a second per partner; about 5 a second for reservations [E11] | Shared |
| Authentication | Token, 1 hour. End date of the old method: Booking.com's own pages disagree (31 Dec 2025 or 31 May 2027) [B10] | **OAuth. The older API key stops at the end of 2026**, so a new build must use OAuth [A9] | Host signs in to Airbnb (secondary) | XML credentials or OAuth [E11] | Shared |
| Format | OTA XML and own XML; newer APIs JSON [B3] | **XML** [A2] | Not public | XML, JSON, GraphQL [E1] | GraphQL |
| Partner fees | Unverified | Unverified | Unverified | Unverified | "Does not charge integration fees" [V2] |
| Provider can carry it for Stay360 | Yes [X1] | Yes [X1] | Yes, the owner signs in to Airbnb [X2] | Yes [X1] | Yes [X1] |
| iCal | Only for up to 20 room types with **one unit each**, not together with a channel manager, not real-time [B11] | Unverified | **Yes, refreshed every 3 hours** [R3] | None found | Yes, every 30 minutes, **not when the listing is managed by PMS software** [V3] |

---

## C.4 Stay360's own channels

These need no permission from anyone, carry no commission, and are bookable in real time because they use the same database transaction as the front desk.

| Channel | State today | What is needed |
|---|---|---|
| Hosted booking page | Missing (B) | Phase 1: search, hold, guest details, pay, confirm (E CHM-BE) |
| Hotel's own website | Missing | An embeddable widget and a public API with a key limited to that website |
| Guest app (installable web app) | Exists for existing bookings only | The same booking endpoints. No separate stock. |
| Voice agent | Reads availability and prices, leaves a callback | Later: create a hold through the same endpoint |
| Google free booking links | Not possible yet | The booking page first, then a listed provider [G1] |

---

## C.5 Priority 2 platforms

| Platform | Documented | Not found (unverified) |
|---|---|---|
| **Trip.com** | Rates & availability, reservation, content and guest-message APIs. Vendors e-mail the connectivity team. A business agreement and **a full year of rates and availability per property** are required. [T1, T2] About 70 hotels listed in Karachi and 130 in Islamabad. | Push or pull, acknowledgement, authentication, limits, and whether a Pakistani property can sign up |
| **Traveloka** | OpenTravel 2017B XML. Form → NDA → staging with a test hotel → certification in two phases → agreement → production. [TV1] | Fees, messaging, whether it contracts Pakistani hotels |
| **Hotelbeds** | Net-rate wholesaler. Works with 200+ channel managers; tests each. Pays by virtual card or bank transfer. **10-room minimum.** [H1, H2, H3] Its public developer site is for *buyers*, not hotels. | Supply specification, Pakistani contracting |
| **Google** | Four data feeds; certification checks price accuracy; 3–9 weeks. Vendors are reviewed for "stability and recognition of the brand" and "a history of successful financial transactions". Free links cost nothing. Hotels' self-service rates in Business Profile **ended 30 July 2025**. [G1–G4] | Any Pakistan restriction |
| **MakeMyTrip / Goibibo** | 80+ channel managers; a token per hotel code from the extranet. [M1, M2] | Developer programme; current India–Pakistan travel rules |
| **Despegar** | Fully public specification: push and pull bookings, acknowledgement, 5 requests a second / 60 a minute / 4,000 a day. [D1] | — *(A useful reference when writing Stay360's adapter tests.)* |
| **PKWORLD** | Free to list, live in Karachi and Islamabad. The listing page advertises 12% commission; the terms say the rate is agreed at approval and charged on completed stays. The hotel moves the guest at its own cost if it cannot provide the room. **Prices there may not be worse than on the hotel's own website** for the same room and conditions, which matters for N-13. Read on 23 December 2026. [P1, P2] | API, which channel managers it works with, bookings per month |
| **GuestHouse.com.pk** | Free listing with a small commission on completed stays, or PKR 4,999 a month without. Its pages say the calendar can be kept in step with Airbnb and Booking.com. Read on 23 December 2026. [P3] | How the calendar works, in which direction, whether another system can use it |
| **Trips.pk** | A page invites suppliers, hotels included. Read on 23 December 2026. [P4] | Terms, any technical connection |
| **Bookme.pk** | Exclusive seller for the government-backed GreenPak hotels. [K1] | Any supplier interface |
| **Wego** | Price comparison. It calls the seller's price API, by agreement. [W1] | Pakistani point of sale |
| **Almosafer, Rehlat, Cleartrip, Yatra** | Agreements with chains or through certain channel managers | Any route for a small Pakistani hotel |
| **Jovago** | Closed in Pakistan in 2017 | — |

---

## C.6 Provider facts that change the design

These come from the documentation of Channex, the provider recommended in D.

| Fact | What Stay360 must do |
|---|---|
| Bookings come from a feed of *revisions* that must be acknowledged one by one. Unacknowledged ones are sent again; after 30 minutes the provider sends a warning e-mail. [X3] | Matches F rules R2, R3 and R12. Alert at 10 minutes, well before the e-mail. |
| **Since 16 November, guest contact details are masked in the API after acknowledgement** (the extract gave no year; confirm in P0-05). [X3] | Save the guest's name, phone and e-mail in the same transaction, *before* acknowledging. A later re-read cannot recover them. |
| The commission field is filled only for Booking.com and Airbnb. [X3] | For Agoda and Expedia, use the property's own commission rate (I §I.4). |
| Channex **is not itself PCI DSS certified**; cards are handled by certified providers. [X3] | Never request raw card numbers. Card handling needs its own decision (J §J.6, N-06). |
| 600 requests a minute per key, plus a per-property limit whose number was not found. [X4] | Batch by property; measure in Phase 0. |
| At most 20 room types and 200 rate plans per hotel before extra charges. [X5] | Enough for the pilot; check at mapping. |
| The OTA shows **"Channex"** as the hotel's connectivity provider, not "Stay360". [X6] | Explain it in the connection wizard. This is also the main switching cost. |
| Airbnb connects by the owner signing in, and fails if another channel manager is already linked. [X2] | The wizard checks this first. |
| PMS certification tests must pass before production; no fee. [X4] | Phase 2 exit condition. |

---

## C.7 What this means for a hotel in Pakistan

**No OTA page found says anything specific about Pakistan.** These points decide how money reaches the hotel, so each must be read in the hotel's own extranet:

1. **Prepayment on Booking.com.** Sunset BnB reports that Booking.com offers no prepaid option for Pakistani hotels (Phase 0 `09` §4.18). Booking.com says payment options differ by country and shows them under *Finance* in the extranet. [B12] Until checked, assume every Booking.com booking is **paid at the property**.
2. **Agoda.** Whether each property is on Agoda Collect or Property Collect, and the payout method. Bank transfer is "not available in all markets". [A10]
3. **Airbnb payouts.** Community posts say Payoneer only. No official page was found.
4. **Payment links to OTA guests.** Phase 0 plans to send every OTA guest a deposit link. Booking.com's partner terms restrict how a hotel may contact guests, and its help pages tell partners to communicate through its own tools. [B13] **Read the property's contract before sending payment links to Booking.com guests** (decision N-14).

---

## C.8 Methods Stay360 will not use

- Scraping OTA pages or extranets, or driving an extranet with a robot. Airbnb's terms forbid "bots, crawlers, scrapers, or other automated means". [R4]
- Storing or sharing a hotel's OTA password.
- Private or undocumented endpoints.
- Reading OTA confirmation e-mails as a permanent integration. Phase 0 suggested it as a stopgap. With a provider available it is no longer worth building: it breaks whenever the e-mail changes, and it carries no availability.

---

## C.9 Questions to close before signing

| # | Question | Ask | Needed before |
|---|---|---|---|
| Q1 | Does your agreement with Booking.com, Airbnb, Agoda and Expedia allow use inside another company's PMS under its own brand? | Provider, in writing | Contract |
| Q2 | Can you onboard properties located in Pakistan, and contract with a Pakistani company? Any country exclusions? | Provider | Contract |
| Q3 | Per-property update limits, uptime record, incident history, support hours | Provider | Contract |
| Q4 | How do we stay out of card scope and still let hotels charge virtual cards? | Provider | Phase 3 |
| Q5 | Is the Booking.com pause still in force? | **Answered in December 2026: yes** [B17] | Decision N-01 |
| Q6 | Which payment and payout options does each Sunset property have on each OTA? | Each extranet | Phase 2 |
| Q7 | Does any Sunset property already have a channel manager linked? | Each extranet | Phase 2 |
| Q8 | Does the Booking.com contract contain a rate-parity clause? | The property's contract | Phase 3 (I §I.6) |

---

## C.10 Sources

◆ = open and re-read before contract. All read through a search index on 22 December 2026, except where a later date is given.

**Booking.com** — official
[B1] ◆ <https://connect.booking.com/> · [B2] ◆ <https://connectivity.booking.com/s/article/Requirements-for-becoming-a-Booking-com-Connectivity-Partner?language=en_US> · [B16] ◆ <https://connectivity.booking.com/s/article/Introduction-on-PCI-and-PII-compliance?language=en_US> · [B17] Email from the Booking.com Connectivity Team to Stay360, December 2026, text supplied by the founder · [B18] ◆ <https://partner.booking.com/en-gb/choose-connectivity-provider/channex> (through a search index, 25 December 2026) · [B3] <https://developers.booking.com/connectivity/docs> · [B4] <https://developers.booking.com/connectivity/docs/going_live> · [B5] <https://developers.booking.com/connectivity/docs/b_xml-availability> · [B6] <https://developers.booking.com/connectivity/docs/understanding-pricing-types> · [B7] <https://developers.booking.com/connectivity/docs/reservations-api/reservations-overview> · [B8] <https://developers.booking.com/connectivity/docs/messaging-api/understanding-the-messaging-api> · [B9] <https://developers.booking.com/connectivity/docs/con-faq-reservations-handling-payment-related-data> · [B10] <https://developers.booking.com/connectivity/docs/token-based-authentication> and <https://developers.booking.com/connectivity/docs/notification-service/authentication> · [B11] <https://partner.booking.com/en-gb/help/rates-availability/how-can-i-connect-my-bookingcom-calendar-other-calendars> · [B12] ◆ <https://partner.booking.com/en-us/help/policies-payments/payment-products/payments-bookingcom-faqs> · [B13] ◆ <https://partner.booking.com/en-us/help/reservations/contact-extranet/contacting-guests> · [B14] <https://partner.booking.com/en-gb/help/reservations/overbookings-no-shows/reporting-guests-no-shows-your-property> · [B15] <https://partner.booking.com/en-gb/help/commission-invoices-tax/commission/understanding-our-commission>

**Agoda** — official
[A1] ◆ <https://developer.agoda.com/supply/docs/how-to-become-a-partner> · [A2] <https://developer.agoda.com/supply/docs/introduction> · [A3] <https://developer.agoda.com/supply/docs/connecting-to-a-property> · [A4] ◆ <https://developer.agoda.com/supply/docs/certification-1> · [A5] <https://developer.agoda.com/supply/reference/availability-restrictions> · [A6] <https://developer.agoda.com/supply/docs/booking-retrieval> · [A7] <https://developer.agoda.com/supply/docs/messaging-introduction> · [A8] <https://www.agodaconnectivity.com/documentation/faq/faq-onboarding-api> · [A9] ◆ <https://developer.agoda.com/supply/docs/authentication-2025> · [A10] <https://partnerhub.agoda.com/how-do-i-charge-bookings-via-bank-transfer/>

**Airbnb**
[R1] ◆ <https://www.airbnb.com/partner> — not opened; wording quoted by Airbnb Community posts and third-party guides, including one that dates it October 2026: <https://www.bnbcalc.com/help/articles/does-airbnb-have-an-api> · [R2] <https://www.airbnb.com/terms/api> (official) · [R3] <https://www.airbnb.com/help/article/99> (official) · [R4] <https://assets.airbnb.com/help/2026_Terms_of_Service_for_Australian_Users_-_English.pdf> (official)

**Expedia Group and Vrbo** — official
[E1] ◆ <https://developers.expediagroup.com/supply/lodging> · [E2] <https://developers.expediagroup.com/supply/lodging/cpp/overview> · [E3] <https://developers.expediagroup.com/supply/lodging/docs/property_mgmt_apis/product/getting_started/integration-overview-landing-page/> · [E4] <https://developers.expediagroup.com/supply/lodging/docs/booking_apis/reservations/getting_started/testing/> · [E5] <https://developers.expediagroup.com/supply/lodging/docs/property_mgmt_apis/product/reference/rateplan_resources/> · [E6] <https://developers.expediagroup.com/supply/lodging/docs/avail_and_rate_apis/avail_rates/reference/request/> · [E7] <https://developers.expediagroup.com/supply/lodging/docs/booking_apis/reservations/getting_started/res_delivery/> · [E8] <https://developers.expediagroup.com/supply/lodging/docs/booking_apis/booking_notification/getting_started/introduction/> · [E9] <https://developers.expediagroup.com/supply/lodging/docs/property_mgmt_apis/messaging/getting_started/intro/> · [E10] <https://developers.expediagroup.com/supply/lodging/docs/property_mgmt_apis/property/getting_started/requirements-best-practices/> · [E11] <https://developers.expediagroup.com/supply/lodging/docs/booking_apis/reservations/getting_started/api_intro/> · [V1] <https://integration-central.vrbo.com/t> · [V2] <https://help.vrbo.com/articles/About-Vrbo-integration> · [V3] <https://help.vrbo.com/articles/How-do-I-import-my-iCal-or-Google-calendar>

**Google** — official
[G1] ◆ <https://support.google.com/hotelprices/answer/11946931> · [G2] ◆ <https://support.google.com/hotelprices/answer/11946933> · [G3] <https://support.google.com/hotelprices/answer/16483843> · [G4] <https://support.google.com/hotelprices/answer/10472393> · [G5] <https://developers.google.com/hotels/connectivity-partners>

**Others** — official unless marked
[T1] <https://connect.trip.com/> · [T2] <https://connect.trip.com/doc/trip?version=2.0&id=49> · [TV1] <https://developer.connect.traveloka.com/> · [H1] <https://www.hbxgroup.com/resources/articles/channel-managers> · [H2] ◆ <https://www.hbxgroup.com/solutions/hoteliers/channel-manager-guidelines-other> · [H3] <https://hotelhelpcentre.hbxgroup.com/vcc-payments/> · [M1] <https://partners.go-mmt.com/support/solutions/articles/81000197191-how-can-makemytrip-and-goibibo-help-me-choose-a-channel-manager-for-my-property-> · [M2] <https://partners.go-mmt.com/support/solutions/articles/81000197192-how-can-i-map-my-property-s-channel-manager-with-ingo-mmt-extranet-> · [D1] <https://channel.despegar.com/portal/documentation/intro> · [P1] <https://pkworld.pk/partner-terms> · [P2] <https://pkworld.pk/list-your-property> · [P3] <https://guesthouse.com.pk/> · [P4] <https://www.trips.pk/vendors> · [K1] <https://bookme.pk/announcement/green-pakistan-tourism-bookme> · [W1] <https://developers.wego.com/docs/provider/hotels-integration-requirements/>

**Channex** — the vendor's own documentation, except X6
[X1] <https://docs.channex.io/api-v.1-documentation/channel-codes> · [X2] <https://docs.channex.io/channel-mapping-guides/airbnb> · [X3] ◆ <https://docs.channex.io/api-v.1-documentation/bookings-collection> and <https://docs.channex.io/guides/pms-integration-guide> · [X4] ◆ <https://docs.channex.io/api-v.1-documentation/rate-limits> and <https://docs.channex.io/api-v.1-documentation/pms-certification-tests> · [X5] <https://docs.channex.io/api-v.1-documentation/property-size-limits> · [X6] <https://www.roomsy.com/docs/channel-manager> (secondary)
