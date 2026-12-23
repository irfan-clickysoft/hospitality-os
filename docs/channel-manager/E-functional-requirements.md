# Deliverable E — Functional Requirements Specification

**How to read this.** Each requirement is testable and has one ID that is used in the workflows (H), the roadmap (K) and the tests (L).
**Priority:** **M** must have for the phase to go live · **S** should have · **C** could have.
**Phase:** the roadmap phase that delivers it (K).
**State:** **Exists** (already in Stay360, keep it) · **Extend** (present, needs the change described) · **New**.

---

## E.1 Inventory and availability (CHM-INV)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-INV-001 | `inventory_day` is the only source of availability for the front desk, website, mobile, corporate, group and channel bookings. No channel, cache or app keeps its own count. | M | 1 | Exists |
| CHM-INV-002 | A booking takes all its nights or none, in one database transaction, and can never take a unit that is not available. | M | 1 | Exists |
| CHM-INV-003 | A room type can be booked without a room number; the room is assigned later. The same physical room can never be assigned to two overlapping stays. | M | 1 | Exists |
| CHM-INV-004 | A room type can be marked as a single unit (`inventory_mode = UNIT`) for apartments and vacation rentals. Such a type may contain exactly one active room, and that room is assigned automatically at booking. | S | 2 | New |
| CHM-INV-005 | Temporary holds have an expiry in minutes. An expired hold returns its rooms within 60 seconds, without a person doing anything. | M | 1 | Extend (AUD-D03) |
| CHM-INV-006 | Rooms out of order leave the sellable count for the dates blocked. Rooms out of service do so unless the property's setting says otherwise (default: they do). | M | 1 | Extend |
| CHM-INV-007 | Blocking a room that would leave more bookings than rooms is refused, unless a user with `inventory.overbook` acknowledges the affected dates. | M | 1 | Exists |
| CHM-INV-008 | Group blocks reduce general availability until picked up or released at the cut-off date. | M | 1 | Exists |
| CHM-INV-009 | Rooms can be allotted to a channel, company or wholesaler per night, with a release period in days. Unsold units return to general sale automatically at release. | S | 4 | New |
| CHM-INV-010 | Each channel connection has a buffer (rooms held back from that channel), a maximum published count and a "publish overbooking allowance" switch (default off). | M | 2 | New |
| CHM-INV-011 | An overbooking limit can be set per room type and night. The default is 0. | M | 1 | Exists |
| CHM-INV-012 | Every change to a counter writes one append-only movement row: what changed, by how much, why, who or what caused it, and the resulting availability. | M | 1 | New |
| CHM-INV-013 | A consistency check rebuilds the counters from bookings and blocks every night and on demand. A difference raises an alert and is never repaired silently. | M | 1 | Exists |
| CHM-INV-014 | Every change to a counter publishes an `InventoryChanged` event with its date range, from inside the inventory service. | M | 1 | Extend (AUD-D10) |
| CHM-INV-015 | Inventory of one tenant can never be read or changed in another tenant's context, including by background workers and inbound channel messages. | M | 1–2 | Extend |

## E.2 Rates and restrictions (CHM-RATE)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-RATE-001 | Base and derived plans, seasons, weekend prices, date prices, extra-person prices and meal plans are priced by one engine for every channel. | M | 1 | Exists |
| CHM-RATE-002 | Restrictions: minimum and maximum stay, closed to arrival, closed to departure, stop-sell, minimum and maximum days in advance. | M | 1 | Exists |
| CHM-RATE-003 | A same-day booking cut-off time per property and per channel, in the property's local time. | S | 2 | New |
| CHM-RATE-004 | A restriction can apply to one channel only. | M | 2 | New |
| CHM-RATE-005 | A channel price rule per mapped rate: percentage, fixed amount, rounding, floor and ceiling, applied in the order in F §F.5. | M | 2 | New |
| CHM-RATE-006 | A plan can carry a lowest and highest allowed price. A price outside them is not published; the previous price stays and an alert is raised. | M | 2 | New |
| CHM-RATE-007 | Bulk change by date range, weekdays, room types and plans, with a preview of every changed cell before it is applied. What is applied is exactly what was previewed. | M | 2 (basic), 4 (full) | New |
| CHM-RATE-008 | A price change above the property's guard rail (default 30%), or any change to seasons, date prices or restrictions, needs approval by a different manager. | M | 1 | Exists; extend to bulk |
| CHM-RATE-009 | A connection whose currency differs from the property's uses a stored exchange rate with its source and date. No rate, or a rate older than 48 hours, stops price publication for that connection and raises an alert. | S | 3 | New |
| CHM-RATE-010 | Each connection states whether it takes tax-inclusive or tax-exclusive prices. Stay360 converts using only **approved** tax rates; with no approved rate, an inclusive channel cannot be activated. | M | 2 | New |
| CHM-RATE-011 | A booking keeps its nightly price and policy snapshot. Later rate changes never alter it. | M | 1 | Exists |
| CHM-RATE-012 | Pricing recommendations, from AI or a revenue system, are proposals. They go live only through CHM-RATE-008 or a rule the owner has switched on, inside the floor and ceiling. | M | 5 | New |
| CHM-RATE-013 | Advance-purchase, non-refundable, long-stay and package rates are expressible as plans with their own policy and windows. | S | 1–4 | Extend (packages new) |

## E.3 Channels and connections (CHM-OTA)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-OTA-001 | A catalogue lists each channel with its real access method: direct partner API, connectivity provider, iCal, or manual. The interface shows the access method before a user starts to connect. | M | 2 | New |
| CHM-OTA-002 | Only access methods the channel authorizes are offered. Scraping, extranet automation and shared OTA passwords are not supported anywhere in the product. | M | all | New |
| CHM-OTA-003 | A property has at most one live connection per channel, whichever provider carries it. | M | 2 | New |
| CHM-OTA-004 | One external property id belongs to at most one tenant, enforced by the database. | M | 2 | New |
| CHM-OTA-005 | Connection states: draft, authorizing, mapping, validating, ready, active, paused, disconnecting, disconnected (F §F.3.8). Every change is audited. | M | 2 | New |
| CHM-OTA-006 | Pausing a connection takes one action for any user with `channel.pause`, and it states what pausing does and does not do on the channel. | M | 2 | New |
| CHM-OTA-007 | Capabilities (what a channel can and cannot accept) come from data, and the interface hides or explains what a channel does not support. | M | 2 | New |
| CHM-OTA-008 | iCal connections are labelled "delayed: higher double-booking risk", carry availability only, and are allowed only for `UNIT` room types. | S | 3 | New |
| CHM-OTA-009 | Adding a new channel needs a catalogue row and an adapter, not a change to reservation tables. | M | 2 | Extend (AUD-D06) |

## E.4 Mapping (CHM-MAP)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-MAP-001 | Rooms and rates are imported from the channel or provider, never typed, wherever the interface supports it. | M | 2 | New |
| CHM-MAP-002 | Activation is blocked while any of these is true: an external room or rate with sales open is unmapped; an external room is mapped twice; currency, tax mode or occupancy is incompatible; a mapped plan has no price in the next 30 days; the baseline comparison of bookings is unfinished. | M | 2 | New |
| CHM-MAP-003 | Name-based suggestions are shown as suggestions; a person confirms every pair. | M | 2 | New |
| CHM-MAP-004 | Two external rooms may share one Stay360 room type only after the user confirms the "shared rooms" warning. | M | 2 | New |
| CHM-MAP-005 | Mappings are versioned. A change to a live connection creates a new version, shows what will be sent, can require a second person, triggers a full sync, and can be rolled back. | M | 2 | New |
| CHM-MAP-006 | A change on the channel's side (new, renamed or removed room or rate) is detected by a daily catalogue check and raises an alert. | S | 3 | New |

## E.5 Synchronization (CHM-SYNC)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-SYNC-001 | A change to inventory, rates or restrictions is recorded for publication in the same transaction that made the change. | M | 1 | Extend (AUD-D01) |
| CHM-SYNC-002 | The sender always sends the current state, never the state at the time of the event. | M | 2 | New |
| CHM-SYNC-003 | Only differences from what the channel was last told are sent, except in a full sync. | M | 2 | New |
| CHM-SYNC-004 | Failed sends are retried with exponential backoff and jitter for 24 hours, then parked for a person with a critical alert. Validation errors are not retried. | M | 2 | New |
| CHM-SYNC-005 | Published rate limits and `Retry-After` are respected per provider and per connection. | M | 2 | New |
| CHM-SYNC-006 | "Handed to the provider" and "confirmed by the channel" are separate states in the data and on screen. The product never shows "live on Booking.com" when it only knows that a message was accepted. | M | 2 | New |
| CHM-SYNC-007 | An unreachable channel never delays or blocks any front-desk action. | M | 2 | New |
| CHM-SYNC-008 | A full sync runs nightly, after activation, after a mapping change, after recovery from an outage, and on demand. | M | 2 | New |
| CHM-SYNC-009 | Bookings are reconciled daily for arrivals in the next 30 days; availability is sampled daily where the provider can read it back. Differences become work items. | M | 2 | New |
| CHM-SYNC-010 | Any stored inbound event or failed outbound job can be replayed safely, any number of times. | M | 2 | New |
| CHM-SYNC-011 | Health statuses are computed from measurements using the rules in F §F.3.8, and an OTA or provider outage is shown separately from a Stay360 fault. | M | 2 | New |

## E.6 Reservations (CHM-RES)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-RES-001 | One reservation model for every source: header, room lines, nightly prices, policy snapshot, history. | M | 1 | Exists |
| CHM-RES-002 | An external booking is unique per tenant, connection and external reference. A second delivery changes nothing. | M | 1–2 | Extend (AUD-D02) |
| CHM-RES-003 | A channel reservation is recorded at the channel's price. | M | 2 | New (AUD-D04) |
| CHM-RES-004 | A valid channel reservation is always recorded, even with no rooms left. It then opens an oversell case. It is never discarded and never cancelled automatically. | M | 2 | New |
| CHM-RES-005 | An older version of a booking never overwrites a newer one. | M | 2 | New |
| CHM-RES-006 | A modification from a channel is applied as one transaction: old nights released, new nights taken, prices replaced. | M | 2 | New |
| CHM-RES-007 | A cancellation from a channel releases the rooms and uses the channel's penalty, not the property's own policy. A cancellation for a guest already checked in is not applied; it raises a critical alert. | M | 2 | New |
| CHM-RES-008 | A reservation for an unmapped room is quarantined, protected by a hold on the fallback room type, and raises a critical alert. | M | 2 | New |
| CHM-RES-009 | Where the channel requires acknowledgement, it is sent only after the booking is saved, and a missed deadline raises an alert. | M | 2 | New |
| CHM-RES-010 | Booking, stay, payment and channel-sync status are four separate dimensions on screen and in the API. | M | 2 | Extend |
| CHM-RES-011 | Staff can mark an OTA no-show in Stay360. Where the channel supports it, Stay360 reports it; otherwise it shows the extranet steps and the deadline. | S | 3 | Extend |
| CHM-RES-012 | Staff may change room assignment, notes and arrival time of a channel booking. Changing its dates, room type or price warns that the channel will not know, unless the channel supports property-side changes. | M | 2 | New |
| CHM-RES-013 | Typing in an OTA reference that already exists is refused, with a link to the existing booking. | M | 1 | New (AUD-D02) |

## E.7 Booking engine: website and mobile (CHM-BE)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-BE-001 | Public search returns only room types that can be booked for the dates and guests, with the full price, taxes, fees and cancellation policy in plain words. | M | 1 | New |
| CHM-BE-002 | The server decides price and availability. Any amount sent by a browser or app is ignored. | M | 1 | Exists (quote tokens) |
| CHM-BE-003 | Starting checkout holds the rooms for 15 minutes (configurable from 5 to 30) and shows the time left. | M | 1 | New |
| CHM-BE-004 | If payment arrives after the hold ended, Stay360 tries once to take the rooms again. If it cannot, it refunds or queues the refund, and tells the guest. | M | 1 | New |
| CHM-BE-005 | Payment choices per property: pay at hotel, deposit, full payment, bank transfer with a deadline. Online payment appears only once a gateway is live. | M | 1 | New |
| CHM-BE-006 | Delivered as a hosted booking page, an embeddable widget and a public API. All three use the same endpoints. | M (hosted), S (widget, API) | 1 | New |
| CHM-BE-007 | One page can sell several properties of the same tenant. | S | 1 | New |
| CHM-BE-008 | Promo codes, optional extras and packages. | S | 4 | New |
| CHM-BE-009 | Limits on holds and searches per visitor prevent anyone from locking or scraping the inventory. | M | 1 | New |
| CHM-BE-010 | The guest manages the booking through the existing booking link. | M | 1 | Exists |
| CHM-BE-011 | English and Urdu at launch; layout supports right-to-left. | S | 1 | Extend |

## E.8 Payments and commission (CHM-PAY)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-PAY-001 | Every channel booking states who collects the money: property, channel or split. | M | 2 | New (AUD-D05) |
| CHM-PAY-002 | A channel-collected booking never shows as unpaid by the guest, and never as cash received. It is a receivable from the channel until the payout is matched. | M | 2 | New |
| CHM-PAY-003 | Stay360 never stores full card numbers or CVV. A virtual card is stored as a reference to the provider's vault. | M | 2 | New |
| CHM-PAY-004 | Expected commission is recorded at import from the channel's figure if given, otherwise from the property's rate, and accrued at check-out. | M | 2 | Extend |
| CHM-PAY-005 | Commission on chargeable cancellations and no-shows is accrued when the rate's settings say so. | S | 3 | New (AUD-D07) |
| CHM-PAY-006 | OTA statements are matched to bookings and differences listed: matched, differs, not found, ambiguous, already settled. | M | 3 | Exists |
| CHM-PAY-007 | Payouts record expected and actual amount, date, deductions and reconciliation status. | M | 3 | Extend |
| CHM-PAY-008 | Payment and payout messages processed twice post once. | M | 1–3 | Exists for payments |

## E.9 Reporting (CHM-RPT)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-RPT-001 | Every KPI has one formula and one source, listed in I §I.7. | M | 3 | Extend |
| CHM-RPT-002 | Channel profitability: revenue, commission, payment cost, cancellations and net revenue per channel. | M | 3–4 | Extend |
| CHM-RPT-003 | Connectivity reports: delivery success, time to hand-off, failures, mismatches, uptime, reservation delivery time, unacknowledged events, time to resolve. | M | 2–3 | New |
| CHM-RPT-004 | Consolidated figures across properties appear only to users who may see each of those properties. | M | 1 | Exists |

## E.10 Interface (CHM-UX)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-UX-001 | Daily work, distribution and setup are three separate areas of the navigation; each role sees only its own. | M | 2 | Extend |
| CHM-UX-002 | The connection wizard can be left and resumed, and always says what is missing and how to fix it. | M | 2 | New |
| CHM-UX-003 | Every sync error is written in plain words with one recommended action. The provider's message is available under "Technical details". | M | 2 | New |
| CHM-UX-004 | The availability calendar shows, per room type and night, what is left, what is held or blocked, and what each channel was last told. | M | 2 | New |
| CHM-UX-005 | A change that affects a channel says when it was handed over, not that it is live. | M | 2 | New |
| CHM-UX-006 | All screens work on a phone and meet WCAG 2.2 AA. Front-desk screens are also available in Urdu. | M | 2 | Extend |

## E.11 Alerts and guest messages (CHM-NOT)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-NOT-001 | Critical alerts (oversell, unmapped booking, authentication failure, undeliverable availability) reach a named person by the in-app inbox and e-mail within 5 minutes, and escalate after 30 minutes unacknowledged. | M | 2 | New |
| CHM-NOT-002 | Service messages (confirmation, change, cancellation, pre-arrival, check-in, payment reminder, check-out) and marketing messages are separate types with separate consent. | M | 1–2 | Extend |
| CHM-NOT-003 | OTA guests receive service messages only, through the channel's own messaging where supported. No marketing is sent to a relay address, and none to an OTA guest without the guest's own consent. | M | 3 | New |
| CHM-NOT-004 | WhatsApp Business messages use approved templates and a recorded opt-in. Until then, click-to-chat stays. | S | 4 | Extend |
| CHM-NOT-005 | Post-stay feedback, upsell and repeat-stay offers go only to direct guests, or guests who consented, and always offer an opt-out. | S | 4 | Extend |

## E.12 Security and access (CHM-SEC)

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-SEC-001 | New permissions: `channel.view`, `channel.connect`, `channel.map`, `channel.pause`, `channel.sync`, `rate.bulk`, `oversell.resolve`, `integration.platform`. Defaults per role are in J §J.1. | M | 2 | New |
| CHM-SEC-002 | Connecting, disconnecting, remapping and viewing credential status need a fresh second factor. | M | 2 | Extend |
| CHM-SEC-003 | Channel secrets are encrypted, bound to their connection, never returned by an API and never logged. | M | 2 | New |
| CHM-SEC-004 | Inbound messages are authenticated before they are parsed. | M | 2 | New |
| CHM-SEC-005 | Every override, remap, replay and manual resolution is in the audit trail with a reason. | M | 2 | Extend |

## E.13 Out of scope for this programme

GDS connectivity as part of the phases (on request only, §E.14), a bed-level (dormitory) inventory model, owner accounting for vacation-rental managers, a metasearch bidding tool, and building a payment gateway. Each can be added later without changing the inventory core.

## E.14 Hotels with 50–200 rooms (CHM-LRG)

Decision N-19. Built in the separate track of K §K.11, not in Phases 1–5. **S** and **C** here mean "on request".

| ID | Requirement | Pri | Phase | State |
|---|---|---|---|---|
| CHM-LRG-001 | With 250 rooms and 60 staff signed in, the rack, arrivals and new bookings meet the targets in L §L.6, and the night audit ends within 30 minutes. | M | Track | Unproven |
| CHM-LRG-002 | A hotel's future bookings, group blocks, company balances and open bills are taken over from a file. A trial run shows what will be created and what is refused; totals are compared with the old system and signed by the hotel's accountant. Running it twice creates nothing twice. | M | Track | Extend (guests and companies only today) |
| CHM-LRG-003 | Check-in writes the room card. A room move, an extension and check-out change or end it. If the lock system does not answer, check-in continues and a task remains to make the card by hand. | M | Track | New |
| CHM-LRG-004 | A serious fault reported at any hour is answered by a person within 30 minutes. Serious means: nobody can check in, check out or book, or bookings do not arrive. | M | Track | New |
| CHM-LRG-005 | Staff sign in with the hotel's company account. Someone removed there loses access to Stay360 within 15 minutes. One emergency account per hotel works without it. | S | Track | New |
| CHM-LRG-006 | Telephone charges reach the guest's bill once each; the room line opens at check-in and closes at check-out. | S | Track | New |
| CHM-LRG-007 | An event has one record from enquiry to bill: halls, times, menu, guests expected and guaranteed, deposit, event sheet. Two events never share a hall at the same time. | S | Track | Extend (hall hire) |
| CHM-LRG-008 | Bookings from travel-agent systems arrive through a specialist company as one more channel, under the same inventory and import rules as an OTA. | C | Track | New |
