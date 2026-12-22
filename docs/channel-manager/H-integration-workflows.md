# Deliverable H — Integration Workflows

All 25 workflows from the brief, each with the same fields. Table and function names are defined in F, screens in G, permissions in J §J.1.

---

## H.0 Rules that apply to every workflow

Each workflow lists only what differs from these.

| Field | Default |
|---|---|
| **Precondition** | Signed in, has the permission named, has access to the property. Changes carry an idempotency key. |
| **Retry, outbound** | 30 s, 1, 2, 5, 10, 20, 30, 60 min … for 24 h, with random spread; then parked with a critical alert. Refusals (validation errors) are not retried. (F §F.7) |
| **Retry, inbound** | Same steps up to 24 h, then *failed* with a critical alert. The raw message is kept, so replay is always possible. |
| **Logging** | Who, what, before, after, reason, correlation id in the audit trail. Secrets and card data never. Guest names never in system logs. |
| **Screen text on an unexpected fault** | "Something went wrong. Nothing was changed. Try again." |
| **Time** | Nights are the property's business dates |

**Through a provider or direct?** The steps below assume the provider route. "Provider" is Channex if D is approved. A direct adapter changes the adapter calls only.

---

## H.1 Connecting channels

### WF-01 Connect Booking.com

| | |
|---|---|
| **Actors** | Owner, group admin or GM; the hotel's Booking.com extranet admin; Stay360 worker |
| **Trigger** | *Connect a channel → Booking.com* |
| **Preconditions** | `channel.connect` and a fresh second factor · property set up (rooms, prices for 30+ days, approved taxes) · Booking.com property id known · no other channel manager active there |
| **Sequence** | 1 Create draft. 2 Stay360 creates the property, room types and rates at the provider (`external_property_id` recorded in `channel_route`). 3 The hotel selects the provider in the extranet: *Account → Connectivity provider*. 4 Stay360 checks access and reads the hotel name; the user confirms it is the right hotel. 5 Rooms and rates imported → WF-07, WF-08. 6 Check. 7 Future bookings fetched and compared (WF-21). 8 Switch on: full sync. |
| **API** | `POST …/channels`, `/authorize`, `GET …/external-catalogue`, `/mapping/validate`, `/activate`; adapter `verifyCredentials`, `fetchExternalCatalogue` |
| **States** | DRAFT → AUTHORIZING → MAPPING → VALIDATING → READY → ACTIVE |
| **Data** | `channel_connection`, `channel_route`, `channel_mapping_set`; first `channel_ari_state` rows |
| **Validations** | External id not used by any tenant · currency known · tax mode chosen · every open room and rate mapped · baseline comparison finished |
| **Failures** | *Property not found or access not granted*: show the extranet step again. *Another channel manager linked*: explain how to remove it and warn that dates stay as they are meanwhile. *Id already used*: stop, tell the platform team, reveal nothing about the other hotel. |
| **Retry** | Access check every 60 s for 15 min while the page is open, then by button |
| **Logging** | Each state change with user and mapping version |
| **Messages** | "Booking.com is connected. We sent 365 nights at 14:02. Booking.com decides when they appear." |
| **Accepted when** | A test change on one far-future night is accepted by the provider and seen by a person in the extranet; an existing booking is recognised, not duplicated |

```mermaid
sequenceDiagram
  autonumber
  actor GM
  participant S as Stay360
  participant P as Provider
  participant B as Booking.com
  GM->>S: Connect Booking.com (property id)
  S->>P: create property, rooms, rates
  P-->>S: external ids
  S->>S: unique channel_route saved
  GM->>B: choose the provider in the extranet
  S->>P: verify access, read hotel name
  GM->>S: confirm hotel, match rooms and rates
  S->>S: run the activation gate
  S->>P: fetch future bookings
  S->>S: compare, link existing, import missing
  GM->>S: switch on (second factor)
  S->>P: full sync (365 nights)
  P->>B: deliver
  Note over S,B: Stay360 shows "handed over", not "live"
```

### WF-02 Connect Agoda
As WF-01, with these differences.

| | |
|---|---|
| **Preconditions** | Agoda hotel id; the hotel sets channel-manager mode and picks the provider in the Agoda partner site |
| **Validations** | Pricing type (one price or per occupancy) matches the mapping · collection model per property (Agoda Collect or Property Collect) recorded, because it decides the accounting |
| **Failures** | *Access not granted*: Agoda enables properties one by one; show "Waiting for Agoda" with the date asked. Reminder after 2 working days. |
| **Accepted when** | As WF-01, and one booking of each collection model in use shows the right *collect / do not collect* label |

### WF-03 Connect Airbnb

| | |
|---|---|
| **Actors** | The person who owns the Airbnb host account must be present |
| **Preconditions** | Each listing exists on Airbnb, account verified, no other software linked |
| **Sequence** | 1 Draft. 2 Stay360 opens the provider's Airbnb sign-in link. 3 Owner signs in on Airbnb and allows access. 4 Listings imported, each mapped to a room type. 5 Check, compare, switch on. |
| **Validations** | One listing maps to one room type. *Entire place* listings need `UNIT` rooms. Several listings on one pooled room type need the shared-rooms confirmation. |
| **Failures** | *Another software linked* or *unverified account*: the provider refuses; say which. *Owner withdraws access later*: AUTHENTICATION_FAILED, sending stops, critical alert. |
| **Without the API** | iCal fallback for single units: label "Delayed. Airbnb reads the calendar about every 3 hours. Double bookings are possible." |
| **Accepted when** | A blocked night in Stay360 is blocked on the listing; the Airbnb password was never entered in Stay360 |

### WF-04 Connect Expedia
As WF-01, with these differences.

| | |
|---|---|
| **Preconditions** | Expedia property id; provider chosen in Partner Central. Covers Hotels.com as well. |
| **Validations** | Pricing model (per day, per occupancy, day + length of stay) read before mapping · maximum stay between 1 and 31 · Expedia Collect or Hotel Collect per rate |
| **Failures** | A booking not confirmed within about 2.5 hours falls back to e-mail: alert at 30 min |
| **Accepted when** | As WF-01, plus a booking confirmed back to Expedia within 5 min in the pilot |

### WF-05 Connect the website booking engine

| | |
|---|---|
| **Actors** | GM; the person who runs the website |
| **Trigger** | *Administration → Booking page → Turn on* |
| **Preconditions** | Photos, descriptions, prices, approved taxes, cancellation policy, at least one payment choice |
| **Sequence** | 1 Choose rooms, rates, languages, payment choices. 2 Preview on phone and PC. 3 Get the page address or widget code. 4 Enter the website addresses allowed to use it. 5 Test booking, automatically cancelled. 6 On. |
| **API** | `GET /v1/public/properties/:slug/offers`, `/public/holds…`; admin endpoints for the publishable key |
| **States** | OFF → TEST → ON ↔ PAUSED |
| **Data** | Publishable key (hash), allowed websites, page settings |
| **Validations** | The key works only from the listed websites · shows only rates meant for direct sale |
| **Failures** | *Widget on an unlisted website*: the widget shows a link to the hosted page. *Payment company down*: offer pay at hotel or bank transfer if allowed. |
| **Retry** | Browser retries reading; never repeats a booking without the same idempotency key |
| **Messages** | "Your booking page is on. Share this link." |
| **Accepted when** | A phone on a slow 3G connection completes a booking; the room count drops for every channel in the same transaction |

### WF-06 Connect the mobile app

| | |
|---|---|
| **Trigger** | Property switched on in the guest app |
| **Preconditions** | WF-05 done: the app uses the same endpoints |
| **Sequence** | 1 Property listed in the app. 2 Guest searches, holds, pays, confirms. 3 Signed-in guests see their stays. |
| **API** | Same public endpoints; guest sign-in as today |
| **Data** | `source = MOBILE_APP` on the reservation |
| **Validations** | App version supported · prices always from the server |
| **Failures** | *Signal lost during confirmation*: the app asks for the result by the same key; it never books again. |
| **Messages** | "We are checking your booking. Please do not book again." |
| **Accepted when** | Killing the app during confirmation and reopening shows exactly one booking |

---

## H.2 Mapping

### WF-07 Map room types

| | |
|---|---|
| **Actors** | Owner, group admin, GM; revenue manager may prepare |
| **Trigger** | Wizard step 3, or a new or changed room found on the channel |
| **Preconditions** | `channel.map`; external rooms imported within the last 24 h |
| **Sequence** | 1 Show both lists. 2 Suggest by name and guest limit. 3 Person confirms each. 4 Save as draft version. 5 Check. 6 Activate; full sync. |
| **API** | `GET …/external-catalogue`, `PUT …/mapping`, `POST …/mapping/validate` |
| **States** | Mapping set DRAFT → ACTIVE; previous → RETIRED |
| **Data** | `channel_mapping_set`, `channel_room_mapping` |
| **Validations** | No external room twice · guest limit compatible · shared rooms confirmed · types without active rooms refused |
| **Failures** | *Room removed on the channel*: mapping flagged, attention required; bookings for it still land in quarantine with a protective hold |
| **Logging** | Before and after per pair, with reason |
| **Messages** | "2 rooms on Agoda use the same Stay360 rooms. They will share one count. Is that right?" |
| **Accepted when** | An unmapped open room blocks activation; rollback restores the earlier version and sends the difference |

### WF-08 Map rate plans

| | |
|---|---|
| **Actors, trigger, API, states** | As WF-07, after rooms are mapped |
| **Sequence** | 1 Show external rates per room. 2 Match plan. 3 Choose price rule and tax mode. 4 Show a sample price for 3 dates. 5 Confirm. |
| **Data** | `channel_rate_mapping`, `channel_price_rule` |
| **Validations** | Same meal plan · cancellation terms compared and shown side by side · currency supported · price within floor and ceiling for the next 30 days · a resident-only plan is never mapped to a channel that cannot limit residency |
| **Failures** | *No approved tax rate and the channel wants tax-inclusive prices*: cannot activate; link to Taxes |
| **Messages** | "A guest on Booking.com will see PKR 17,250 including tax for 28 December." |
| **Accepted when** | The sample price equals the price sent, to the rupee |

---

## H.3 Publishing

### WF-09 Publish availability

| | |
|---|---|
| **Actors** | System |
| **Trigger** | Any change to `inventory_day`: booking, cancellation, block, group, limit |
| **Preconditions** | Connection ACTIVE; mapping active |
| **Sequence** | 1 The business transaction writes the count, the movement and the event together. 2 Collector marks the affected nights. 3 After 5 s (at most 30 s) the sender calculates what the channel should show. 4 Compares with what it was last told. 5 Sends differences. 6 Records accepted. |
| **API** | Adapter `buildAriRequests`, `send` |
| **States** | Job PENDING → SENDING → ACCEPTED (→ CONFIRMED where supported) |
| **Data** | `channel_ari_dirty`, `channel_sync_job`, `channel_sync_attempt`, `channel_ari_state` |
| **Validations** | Never below 0, never above rooms that exist, never beyond the channel's horizon |
| **Failures** | Too many requests: wait as told. Refused: Sync problems. Unreachable: circuit opens (WF-20). |
| **Messages** | Staff see "Waiting to be sent" then "Handed over at 14:02" |
| **Accepted when** | 95% of changes are accepted by the provider within 60 s in normal operation; a lost event is corrected by the nightly full sync |

```mermaid
sequenceDiagram
  autonumber
  actor D as Front desk
  participant DB as PostgreSQL
  participant W as Worker
  participant P as Provider
  D->>DB: book 1 room (count + movement + event, one transaction)
  DB-->>D: confirmed
  W->>DB: read event, mark nights as changed
  Note over W: wait 5 s for more changes
  W->>DB: calculate what each channel should show now
  W->>DB: compare with what it was last told
  W->>P: send only the differences
  alt accepted
    P-->>W: accepted → record it
  else busy or down
    P-->>W: 429 or 5xx → try later, recalculate first
  else refused
    P-->>W: 4xx → Sync problems, alert
  end
```

### WF-10 Publish rates

| | |
|---|---|
| **Actors** | Revenue manager, GM; a second person approves |
| **Trigger** | Price, season, restriction or price rule changed and approved |
| **Sequence** | 1 Select. 2 Preview. 3 Submit. 4 Approval if over the guard rail. 5 Event. 6 As WF-09 with prices calculated by F §F.5. |
| **API** | `POST …/rate-grid/changes` with `dryRun`, then with the preview's hash; `rate_change` approval |
| **States** | Change PROPOSED → APPROVED → sent, or REJECTED |
| **Validations** | Floor and ceiling · exchange rate under 48 h old · preview still current |
| **Failures** | *One channel refuses*: the others proceed; that channel keeps the old price and an alert says so. *Below floor*: the night is not sent. |
| **Messages** | "Handed to Booking.com and Airbnb. Agoda refused 2 nights." |
| **Accepted when** | The channel price equals the preview; the proposer cannot approve it |

### WF-11 Publish stop-sell

| | |
|---|---|
| **Actors** | GM, revenue manager, desk supervisor (property-wide pause) |
| **Trigger** | *Stop selling* on nights, rooms, rates, one channel or **the whole hotel** (closure for renovation, for example) |
| **Sequence** | 1 Select nights. 2 See bookings already made (they stay). 3 Confirm. 4 Sent **ahead of other changes** for that connection, without the 5 s wait. |
| **Data** | `rate_restriction` (closed), `channel_ari_state` |
| **Validations** | Does not change room counts; reopening restores the real count |
| **Failures** | *Channel unreachable*: critical alert at once with the extranet steps, because the hotel believes it has stopped selling |
| **Messages** | "Stop-sell handed over at 14:02. A booking made in the last few minutes may still arrive." |
| **Accepted when** | Handed over within 15 s in normal operation; an OTA booking arriving afterwards is still recorded |

---

## H.4 Bookings from channels

### WF-12 Receive an OTA reservation

| | |
|---|---|
| **Actors** | Guest, OTA, provider, worker |
| **Trigger** | Webhook, or the timed read every 5 min |
| **Preconditions** | Route exists; connection ACTIVE or PAUSED (bookings are accepted while paused) |
| **Sequence** | F §F.6.2: authenticate → store raw → 200 → find the tenant → revision check → map → take rooms → save prices, guest, amounts → history, audit, event → commit → acknowledge |
| **API** | `POST /v1/channel-hooks/:provider`; adapter `parseWebhook` / `pollReservations`, `acknowledge` |
| **States** | Event PENDING → APPLIED (DUPLICATE, SUPERSEDED, QUARANTINED, FAILED); reservation CONFIRMED |
| **Data** | `channel_inbound_raw`, `channel_inbound_event`, `external_reservation`, `reservation`, `reservation_room`, `stay_night`, `inventory_day`, `inventory_movement`, `oversell_case` if short |
| **Validations** | Dates in order, at least one night, amounts add up within 1 unit of currency (otherwise imported with a warning) |
| **Failures** | *Unmapped room*: quarantine and hold. *No rooms left*: recorded, WF-19. *Unknown property*: unroutable. *Database down*: the webhook answers 5xx; the provider sends again. |
| **Retry** | Inbound default. Acknowledged only after saving. |
| **Messages** | Desk: "New from Agoda: Ahmed K., 28–31 Dec, Executive. Collected by Agoda." The guest gets the OTA's own confirmation. |
| **Accepted when** | The same message delivered ten times gives one booking; saved within 60 s of reaching Stay360 (95%); never refused for lack of rooms |

### WF-13 Modify an OTA reservation

| | |
|---|---|
| **Trigger** | A newer revision of a known booking |
| **Sequence** | 1 Compare revision. 2 In one transaction: release old nights, take new ones, replace prices. 3 Keep the assigned room only if free for the new dates. 4 History shows before and after. 5 Acknowledge. |
| **States** | Unchanged (CONFIRMED or CHECKED_IN) |
| **Validations** | Older revision → superseded. A guest in the house: only the departure may change. |
| **Failures** | *New dates full*: saved, oversell case. *Conflicts with a change made by staff*: the channel wins on dates, room type and price; staff notes and room choice stay; warning shown. |
| **Messages** | "Agoda changed this booking: departure 31 Dec → 2 Jan. Room 201 is taken on 1 Jan. Choose another." |
| **Accepted when** | Modification arriving *before* the original gives the final state once both are in; counts match a manual recount |

### WF-14 Cancel an OTA reservation

| | |
|---|---|
| **Trigger** | Cancellation message |
| **Sequence** | 1 Revision check. 2 Status CANCELLED, rooms released. 3 Fee as the channel states. 4 Stop reminders, void open payment requests. 5 Acknowledge. 6 New availability goes to all channels. |
| **Validations** | The hotel's own cancellation policy is not applied |
| **Failures** | *Guest in the house*: not applied; critical alert. *Unknown booking*: created as cancelled, takes no rooms. *Advance already paid*: finance task to refund or keep under the agreed terms. |
| **Messages** | "Booking.com cancelled Ahmed K., 28–31 Dec. The room is on sale again." |
| **Accepted when** | The room is offered on every other channel in the next send; a repeated cancellation changes nothing |

### WF-15 Process a no-show

| | |
|---|---|
| **Actors** | Night auditor, desk supervisor, GM |
| **Trigger** | Night audit lists arrivals who did not come |
| **Sequence** | 1 Try to reach the guest (exists: reconfirmation). 2 Mark no-show. 3 Remaining nights released, by property setting (default: ask). 4 Fee charged or waived. 5 Report to the channel where supported; otherwise a task with extranet steps and deadline. |
| **API** | `transition('NO_SHOW')`; adapter `reportNoShow` if available |
| **States** | Line CONFIRMED → NO_SHOW (can be undone the same business day) |
| **Validations** | Not before the property's cut-off time · fee within policy; waiver needs its permission |
| **Failures** | *Guest arrives later*: reinstate if a room is free, else WF-19. *Channel refuses the report*: task to do it by hand. |
| **Messages** | "Report this no-show on Booking.com before 1 January 12:00 or full commission applies: PKR 7,650." |
| **Accepted when** | The task closes only when reported or knowingly skipped; commission follows the choice (I §I.4) |

---

## H.5 Direct bookings and room operations

### WF-16 Create a direct booking (website or app)

| | |
|---|---|
| **Actors** | Guest, payment company, system |
| **Trigger** | Guest selects a room |
| **Sequence** | 1 Offers with 15-minute price tokens. 2 Hold takes the room. 3 Details. 4 Pay, or pay at hotel, or transfer. 5 Confirm: price checked again, hold becomes a booking. 6 Confirmation and link. |
| **API** | `/public/…/offers`, `/holds`, `/holds/:t/guest`, `/payment`, `/confirm`, payment webhook |
| **States** | Hold ACTIVE → CONVERTED, EXPIRED or RELEASED; reservation CONFIRMED |
| **Data** | `booking_hold`, `reservation`, payment, `inventory_movement` |
| **Validations** | Price and rooms decided on the server · payment amount equals the hold's total · one confirmation per hold |
| **Failures** | *Hold expired before payment*: search again. *Paid after expiry*: take the room again; if impossible, refund and tell the guest. *Payment unknown*: the booking waits; the system asks the payment company for up to 30 min. |
| **Retry** | Payment status checked at 1, 3, 10 and 30 min |
| **Messages** | "Your room is held until 14:15." · "The room was taken while you were paying. We are refunding PKR 51,750 in full." |
| **Accepted when** | Twelve guests confirming the last three rooms at once gives exactly three bookings; no payment is ever left without a booking or a refund |

```mermaid
sequenceDiagram
  autonumber
  actor G as Guest
  participant S as Stay360
  participant DB as PostgreSQL
  participant Pay as Payment company
  G->>S: choose room and dates
  S->>DB: hold (count changes at once)
  S-->>G: held until 14:15
  G->>Pay: pay on the hosted page
  Pay-->>S: signed result
  alt hold still active
    S->>DB: hold becomes a booking
    S-->>G: confirmed
  else hold expired, room still free
    S->>DB: take it again, then book
    S-->>G: confirmed
  else room gone
    S->>Pay: refund
    S-->>G: apology, refund, other rooms offered
  end
```

### WF-17 Process a walk-in

| | |
|---|---|
| **Actors** | Receptionist |
| **Trigger** | Guest at the desk |
| **Sequence** | Exists today: quote → guest and ID → room → payment → checked in. **Addition:** if no room is free but at-risk bookings hold some, show them and the allowed choices (Phase 0 §4.8). |
| **States** | CHECKED_IN in one step |
| **Validations** | `reserve()` in the booking transaction; ID rules |
| **Failures** | *An OTA booking takes the last room at the same second*: whoever reaches the database first keeps it. If the desk was first, the OTA booking becomes an oversell case. |
| **Messages** | "This room was just taken. 1 Deluxe is free at PKR 14,000." |
| **Accepted when** | Channels receive the lower count by WF-09 without staff doing anything |

### WF-18 Block a room (maintenance)

| | |
|---|---|
| **Actors** | Supervisor, maintenance; GM if it causes an oversell |
| **Trigger** | Work order or manual block |
| **Sequence** | 1 Room, dates, reason. 2 System shows bookings affected. 3 If still enough rooms: applied. 4 If not: refused unless a user with `inventory.overbook` accepts, which opens an oversell case. 5 Released early when the work is checked. |
| **Data** | `room_block`, `inventory_day`, `inventory_movement` |
| **Validations** | No overlap with another block · assigned guests moved first |
| **Messages** | "Blocking room 203 leaves you short 1 room on 28 December." |
| **Accepted when** | Availability on every channel falls and returns with the block |

### WF-19 Resolve overbooking

| | |
|---|---|
| **Actors** | Desk supervisor or GM (`oversell.resolve`) |
| **Trigger** | Oversell case opened by an import, a block or the nightly check |
| **Preconditions** | — |
| **Sequence** | The standard procedure in §H.8 |
| **States** | OPEN → IN_PROGRESS → RESOLVED |
| **Data** | `oversell_case` with resolution, costs, people; room or property changes on the bookings |
| **Validations** | Cannot close while the night is still short, unless marked *false alarm* with a reason |
| **Failures** | *Nobody acts in 30 min, or arrival is today*: escalate to the GM and owner |
| **Messages** | Staff: "Short 1 Executive on 28 Dec. 3 options." Guest: templates in §H.8 |
| **Accepted when** | Every case ends with a resolution, a cost (possibly 0) and a named person; the guest was contacted before arrival whenever there was more than 24 hours |

---

## H.6 Keeping systems equal

### WF-20 Recover from an OTA or provider outage

| | |
|---|---|
| **Actors** | System; GM informed |
| **Trigger** | 5 failures in a row |
| **Sequence** | 1 Stop sending; keep recording changes. 2 One test request after 1, 2, 5, then every 10 min. 3 Screen says whose fault. 4 After 60 min with changed nights: advise closing dates in the extranet, listing them. 5 Answer returns: fetch missed bookings **first**. 6 Then a full sync of differences. 7 Compare. 8 Close the alert. |
| **States** | Health TEMPORARILY_UNAVAILABLE → SYNCHRONIZATION_DELAYED → CONNECTED |
| **Validations** | Bookings before availability, so the counts sent are already right |
| **Failures** | *Outage over 24 h*: jobs are dropped as superseded; the full sync on return replaces them |
| **Messages** | "Agoda is not accepting updates since 13:40. 4 nights have changed. If you are nearly full on 28 Dec, close it on Agoda now." |
| **Accepted when** | After a simulated 3-hour outage with 200 changes, the channel's numbers equal Stay360's with no manual step |

```mermaid
sequenceDiagram
  autonumber
  participant W as Worker
  participant P as Provider or OTA
  participant S as Stay360 data
  actor GM
  W->>P: send
  P--xW: fails 5 times
  W->>S: stop sending, note the time
  W->>GM: their fault, your changes are saved
  loop 1, 2, 5, then every 10 min
    W->>P: one test request
  end
  P-->>W: answers again
  W->>P: fetch bookings missed since the start
  W->>S: import them (repeats ignored)
  W->>S: recalculate all changed nights
  W->>P: send differences
  W->>GM: recovered at 15:10, 2 bookings arrived
```

### WF-21 Reconcile channel data

| | |
|---|---|
| **Actors** | System; supervisor resolves differences |
| **Trigger** | Daily after the night audit; on activation; on demand |
| **Sequence** | 1 Fetch bookings arriving in the next 30 days. 2 Compare reference, status, dates, room, price. 3 Import what is missing. 4 List the rest. 5 Read back 30 sample nights where supported and compare. |
| **Data** | `channel_reconciliation_run`, `_item` |
| **Validations** | Ignore bookings changed in the last 10 min, which may still be on their way |
| **Failures** | *Provider cannot list bookings*: the run is marked partial, never *all correct* |
| **Messages** | "1 booking on Agoda is not in Stay360. We added it." · "2 nights differ. We sent them again." |
| **Accepted when** | A booking deliberately dropped in a test is found and added in the next run |

---

## H.7 Money, leaving and moving

### WF-22 Process an OTA-collected payment

| | |
|---|---|
| **Actors** | System, accountant |
| **Trigger** | Check-out of a booking with collector CHANNEL; later the payout |
| **Sequence** | 1 Import marks *collected by Agoda*. 2 Desk sees *do not collect*. 3 Check-out moves the stay to OTA receivables. 4 Commission accrued. 5 Payout or card charge recorded. 6 Matched; difference explained. |
| **API** | `folio` posting `OTA_TRANSFER`; statement upload |
| **States** | Payout EXPECTED → MATCHED or DIFFERS → SETTLED; OVERDUE after 7 days |
| **Data** | `folio_posting`, `ota_receivable`, `commission_accrual`, `ota_statement` |
| **Validations** | The same payout reference posts once · extras stay on the guest's bill |
| **Failures** | *Desk took the money anyway*: recorded as an overpayment, refund task. *Virtual card declined*: task with the OTA's contact and the card's expiry. |
| **Messages** | Desk: "Paid to Agoda. Collect only extras: PKR 2,500." |
| **Accepted when** | The OTA account returns to zero in the worked example of I §I.2 |

```mermaid
sequenceDiagram
  autonumber
  participant O as OTA
  participant S as Stay360
  participant L as Ledger
  actor A as Accountant
  O->>S: booking, collected by OTA, 51,750
  S->>L: nights posted (guest bill / revenue, tax)
  S->>L: check-out: guest bill → OTA receivables 51,750
  S->>L: commission accrued 7,650
  O->>A: payout 44,100 with statement
  A->>S: load statement
  S->>S: match by reference
  A->>S: approve (second person)
  S->>L: bank 44,100 and commission kept 7,650 clear the receivable
```

### WF-23 Reconcile commission

| | |
|---|---|
| **Actors** | Accountant; a second person approves |
| **Trigger** | Monthly invoice or statement |
| **Preconditions** | `ota.claim` / finance permissions |
| **Sequence** | I §I.5: load → match → explain differences → dispute → approve → post |
| **States** | Row MATCHED, DIFFERS, NOT_FOUND, AMBIGUOUS, ALREADY SETTLED (exist); plus DISPUTED |
| **Validations** | Totals equal the invoice; no-shows waived in time are not billed |
| **Failures** | *Wrong file layout*: rejected with the first bad row. *Same file twice*: refused. |
| **Messages** | "38 of 40 bookings match. 2 differ by PKR 3,400." |
| **Accepted when** | The commission account shows only months not yet billed |

### WF-24 Disconnect a channel

| | |
|---|---|
| **Actors** | Owner, group admin; GM may ask |
| **Trigger** | *Disconnect* |
| **Preconditions** | Fresh second factor |
| **Sequence** | 1 Show future bookings from this channel: they stay valid. 2 Send zero availability for all nights. 3 Ask the user to confirm in the extranet that the dates are closed. 4 Keep reading bookings for 48 h. 5 Hotel removes the provider in the extranet. 6 Route deactivated, tokens deleted. |
| **States** | ACTIVE or PAUSED → DISCONNECTING → DISCONNECTED |
| **Validations** | Not closed while bookings are quarantined |
| **Failures** | *Closing dates cannot be delivered*: stay in DISCONNECTING with a critical alert |
| **Messages** | "12 future bookings from Agoda stay in Stay360. **Later changes to them will no longer arrive here.** Check Agoda yourself until 14 March." |
| **Accepted when** | No message is sent afterwards; a late booking within 48 h is still recorded |

### WF-25 Migrate from another channel manager

| | |
|---|---|
| **Actors** | Onboarding specialist, GM, the old provider |
| **Trigger** | New customer, or one leaving another product |
| **Preconditions** | Stay360 set up and in daily use for that hotel; list of channels, rates and rules from the old system; a quiet day chosen, not a weekend |
| **Sequence** | **One channel at a time, smallest first.** 1 Export future bookings; import with OTA references. 2 Compare counts for 365 nights; fix differences. 3 Prepare the connection and mappings as a draft. 4 At the agreed hour, stop changes in the old system, then switch the provider in the extranet. 5 Fetch bookings, compare, full sync. 6 Watch for 24 h. 7 Next channel. 8 Close the old contract only after a clean week. |
| **States** | As WF-01 per channel |
| **Validations** | The old connection is off before the new one is on · imported bookings carry OTA references, so the first fetch recognises them |
| **Failures** | *Problem in the first 24 h*: switch the extranet back to the old provider, which must still be running. *Bookings arrive during the switch*: found by the comparison in step 5. |
| **Messages** | "Agoda has moved to Stay360. 34 future bookings match. Next: Booking.com on Tuesday at 11:00." |
| **Accepted when** | No duplicate and no lost booking for 7 days; way back rehearsed |

---

## H.8 Standard procedure: a night is oversold

*For staff. Print and keep at the desk.*

**Check it is real (5 minutes).** Is a room wrongly blocked? Has a booking been entered twice? Will an unconfirmed guest not come? If so, correct it and close the case.

**Solve it inside the hotel, in this order**

1. Free a blocked room that can be finished in time.
2. Move a guest to an equal room of another type, at no cost to the guest.
3. Upgrade: first a direct guest who stays one night, then others. The price does not change.
4. Contact guests who have not confirmed (at-risk bookings) and follow their terms.
5. Offer a willing guest different dates with a benefit.

**If nobody can be placed: move a guest to another hotel ("walk")**

6. **Choose who.** Prefer a one-night guest arriving late, travelling alone, booked without a stated special need. **Never** walk: a family with small children, an elderly or disabled guest, a woman travelling alone arriving at night, a guest already in the house, or a returning guest, without the GM's agreement.
7. **Call the OTA first** if it is an OTA booking. It may have its own rules and partner hotels. Booking.com expects the hotel to find accommodation of the same or better standard and may charge relocation costs (C [B15]).
8. **Book the other hotel** before calling the guest: a sister property first (Creek ↔ Boulevard), then an agreed partner nearby. Same standard or better.
9. **Call the guest**, do not only write. Say sorry, say what has been arranged, and offer to answer questions.
10. **The hotel pays**: any price difference, transport there, and one phone call. The guest pays no more than booked. The GM may add a goodwill gesture up to the property's limit.
11. **Keep the booking open** for the following nights if the guest wants to come back.
12. **Close the case**: solution, costs, who decided. Tell the accountant. Do not cancel an OTA booking yourself unless the OTA asks you to.

**What to say.** *"[Name], this is [hotel]. I am very sorry: we do not have your room tonight. We have booked you at [other hotel], [distance] away, in a room of the same standard. We pay for the car and any difference in price. Our driver can meet you at [time]. Is that acceptable?"*

**Next day.** The GM reads the cause in the case (late update, block, wrong count) and, if it can recur, raises the channel's buffer for busy nights.

---

## H.9 What protects against overbooking

| Danger | Prevention | If it happens anyway |
|---|---|---|
| Two bookings at the same moment | One database transaction takes the room, with a lock per night | Website: refused with alternatives. OTA: oversell case |
| OTA shows old availability | Changes sent within a minute; buffer on busy nights | Oversell case |
| Channel disconnected for a time | Status and alert; after 60 min the list of nights to close in the extranet | WF-20 |
| Room type mapped wrongly | Activation check; shared rooms confirmed; daily look at the channel's rooms (Phase 3) | Correct the mapping, full sync, compare bookings |
| Staff override | Permission, reason and second factor; the affected nights are shown | Oversell case with the person's name |
| Booking entered twice | Unique OTA reference; the desk is led to the existing booking | Link the two, free the room |
| Cancellation never arrives | Daily comparison finds a different status | Applied after a person confirms |
| Changed booking | Old nights released and new ones taken in one step; old versions ignored | Oversell case for the new nights |
| **Hotel without internet** | The desk cannot sell from Stay360 without the server. Printed list of arrivals and free rooms; new guests on paper; one person calls to close the last rooms in the extranet. | Entered afterwards; the consistency check and oversell cases show conflicts |
| Part of the system fails | Bookings are stored before they are processed; changes are stored with the sale | Continued automatically |
| Room out of order | Block is refused if it leaves too few rooms, unless accepted knowingly | WF-18, WF-19 |
| Gap between Stay360 and the channel | Nightly full sync, 30 sample nights read back | Difference is sent again and reported |
