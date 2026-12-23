# Deliverable F — Architecture and Data Model

**Scope:** the central inventory and reservation engine as distribution uses it, the channel layer, the event and synchronization design, the data model, the API contracts and the adapter contract. It builds on the existing schema (Deliverable B) and changes no working behaviour for staff.

---

## F.1 Design principles (these decide every trade-off below)

1. **Stay360 is the only system of record** for inventory, prices and reservations. Channels receive *published views* of it; they never hold a second copy of truth. Website, mobile, front desk and OTAs all book through the same `inventory_day` transaction.
2. **State-based (level-triggered) outbound sync.** A business event only marks *what changed*. The sender always computes *what the channel should show now* from the database and sends that. A lost, duplicated or out-of-order event therefore cannot send a wrong value, and a replay is always safe.
3. **Accept every reservation the channel has already sold.** An inbound OTA reservation is recorded even when Stay360 shows no availability. It is flagged and worked through an oversell case; it is never silently dropped or auto-cancelled.
4. **At-least-once everywhere, idempotent at every boundary.** Outbox, queue, webhook and API retries are assumed to duplicate. Every handler has a unique key that makes the second run a no-op.
5. **Provider knowledge lives only in adapters.** The core sees a canonical contract (§F.6). Channel-specific fields needed for compliance or reconciliation are kept in raw payloads and typed adapter columns, not in the reservation domain.
6. **No claim of real-time external sync.** Stay360 controls the time from a change to the *hand-off* to the provider. What the OTA shows, and when, is outside our control, and the product says so on screen.
7. **PostgreSQL first.** The durable queues are PostgreSQL tables (`FOR UPDATE SKIP LOCKED`), like the existing outbox. Redis or SQS arrive only when throughput needs them (decision N-07).

---

## F.2 System context and process topology

```mermaid
flowchart TB
  subgraph Clients
    Staff[Staff web/PWA]
    Web[Hotel website widget / hosted page]
    App[Guest PWA / mobile apps]
    Voice[Voice agent via MCP]
  end
  subgraph Stay360[Stay360 - one deployable per role, one codebase]
    API[API service<br/>NestJS]
    WK[Worker service<br/>relay, ARI, inbound, holds, reconcile]
  end
  subgraph PG["PostgreSQL: system of record"]
    INV[(inventory_day)]
    RES[("reservation tables")]
    OB[(outbox / job tables)]
    CH[("channel tables")]
  end
  subgraph Outside[Connectivity]
    AGG["Connectivity provider API<br/>(aggregator)"]
    DIR[Direct OTA APIs<br/>where certified]
    ICAL[iCal feeds]
  end
  OTA["Booking.com, Agoda,<br/>Airbnb, Expedia, …"]
  Staff & Web & App & Voice --> API --> PG
  WK <--> PG
  WK -->|ARI push| AGG & DIR
  AGG & DIR -->|webhooks| API
  WK -->|polling| AGG & DIR & ICAL
  AGG --- OTA
  DIR --- OTA
```

**Processes.** The same container image runs in two roles, selected by `ROLE=api|worker`. When `ROLE` is not set, one server does both, so an installation with one server needs no change (built in P1-05; how to run it: [`docs/hosting.md`](../hosting.md), "Background work"):

| Role | Runs | Scaling |
|---|---|---|
| `api` | HTTP: staff, booking engine, webhook ingress (persist raw event, return 2xx, nothing else) | Horizontal |
| `worker` | Outbox relay · hold/option expiry (every 30 s) · ARI collector and sender (per connection lease) · inbound processor · pollers (per connection, provider interval) · reconciliation · full sync · health roll-up · retention | Horizontal; every job claims its rows with `FOR UPDATE SKIP LOCKED`, a job lease (`platform_job`) or a connection lease, so running two workers is always safe |

This also fixes AUD-D08 (in-process timers in the API).

---

## F.3 Data model

All tenant tables follow the house rules: `tenant_id` + composite primary key `(tenant_id, id)`, composite foreign keys, forced RLS with `current_tenant_id()`, enforced by the schema lint. **Platform tables** (catalogue, routing, raw inbound) have no tenant column. They are readable by the runtime role only where marked, and written only by the platform role.

### F.3.1 Entity relationship (new entities highlighted)

```mermaid
erDiagram
  property ||--o{ room_type : has
  room_type ||--o{ room : has
  room_type ||--o{ inventory_day : "counters per night"
  inventory_day ||--o{ inventory_movement : "each change"
  room_type ||--o{ channel_allotment : "held for a channel"
  rate_plan ||--o{ rate_base : prices
  rate_plan ||--o{ rate_restriction : restricts
  channel ||--o{ channel_connection : "is connected as"
  connectivity_provider ||--o{ channel_connection : "through"
  property ||--o{ channel_connection : has
  channel_connection ||--o{ channel_mapping_set : versions
  channel_mapping_set ||--o{ channel_room_mapping : contains
  channel_mapping_set ||--o{ channel_rate_mapping : contains
  room_type ||--o{ channel_room_mapping : "maps to external room"
  rate_plan ||--o{ channel_rate_mapping : "maps to external rate"
  channel_connection ||--o{ channel_ari_state : "last sent"
  channel_connection ||--o{ channel_sync_job : outbound
  channel_sync_job ||--o{ channel_sync_attempt : tries
  channel_connection ||--o{ channel_inbound_event : receives
  channel_inbound_event ||--o| external_reservation : updates
  external_reservation }o--|| reservation : "links to"
  reservation ||--o{ reservation_room : lines
  reservation_room ||--o{ stay_night : nights
  reservation ||--o{ oversell_case : "may open"
  channel_connection ||--o{ channel_reconciliation_run : checks
  channel_reconciliation_run ||--o{ channel_reconciliation_item : finds
  booking_hold }o--|| property : "web checkout"
```

### F.3.2 Existing tables — changes

| Table | Change |
|---|---|
| `room_type` | `inventory_mode text NOT NULL DEFAULT 'POOLED' CHECK IN ('POOLED','UNIT')`: `UNIT` for vacation rentals where each room type has exactly one unit and is sold as that unit. |
| `room` | `sellable_from date`, `sellable_to date` (exclusive), used by `ensureHorizon()` and `recomputePhysical()` (AUD-D09). |
| `reservation` | Drop the source CHECK; `source` becomes a foreign key to the platform table `booking_source` (seeded with today's values). Add `payment_collector text CHECK IN ('PROPERTY','CHANNEL','SPLIT')` NULL for direct bookings, and `external_reservation_id uuid NULL`. |
| `reservation_room` | `price_origin text NOT NULL DEFAULT 'STAY360' CHECK IN ('STAY360','CHANNEL')`. |
| `stay_night` | `source` additionally allows `'CHANNEL'` (the price the channel delivered). |
| `rate_plan` | `channels text[]` stays for the coarse eligibility; per-channel eligibility moves to `channel_rate_mapping`. Add `price_floor_minor`, `price_ceiling_minor` (NULL = none), checked by the rate engine and by every publish. |
| `inventory_day` | No new counters on the hot row. `version` is already there and is used as the ARI version. |
| `outbox_event` | **Built (migration 0114):** `next_attempt_at timestamptz`; indexes for "is an earlier event of the same thing waiting?", for the clean-up and for parked events. |
| `reservation` uniqueness | **Built (migration 0112):** unique index `reservation_ota_ref_uq` on `(tenant_id, property_id, source, lower(btrim(external_ref)))`, only `WHERE source LIKE 'OTA\_%'`, the reference is not empty, the booking is not `CANCELLED` and it is not marked `ext_ref_duplicate`. Two differences from the first draft of this document: **only OTA bookings**, because elsewhere the field holds a quotation or purchase order number that several bookings share on purpose; and **duplicates that already exist are marked, not blocked**, because a migration that fails would keep the system from starting. Setup check lists them for a person to settle. A cancelled booking can be entered again under its reference. Known limit: "Other OTA" is one source for several sites; if two of them ever give the same number, staff add the site's name to it. |

### F.3.3 New: inventory movement (the auditable ledger)

**Built (migration 0113).** `inventory_movement` (append-only; tenant): key `(tenant_id, property_id, room_type_id, business_date, day_version)`, where `day_version` is the version of the counter row after the change; `delta_reserved`, `delta_held`, `delta_blocked`, `delta_ooo`, `delta_oos`, `delta_physical`, `delta_overbook`, `after_available` (the formula's value after the change), `cause` (`RESERVE | RELEASE | HOLD | RELEASE_HOLD | BLOCK | UNBLOCK | OOO | OOS | PHYSICAL | OVERBOOK`; `IMPORT_FORCE` and `REPAIR` come with Phase 2), `ref_type` / `ref_id` (reservation, group, room block), `actor_id`, `txid`, `at`.

- Written by `InventoryService` in the same statement as the counter update; the service is the only writer of `inventory_day`, and a test fails if other code writes to it.
- Because the key carries the counter row's version, a change made around the service is found: the newest movement no longer matches the counter. The hourly check reports it.
- Not partitioned yet and nothing is deleted yet: at one row per night changed, three small hotels add little. Partitioning by month and the 25-month roll-up (§F.12) are needed before the first large hotel.
- Answers "why did availability on 28 December drop?" and is the audit trail the brief asks for. Counters remain authoritative; the invariant checker compares both.

### F.3.4 New: platform catalogue

| Table | Columns (key ones) | Notes |
|---|---|---|
| `booking_source` | `code` PK, `label`, `kind` (`DIRECT, OTA, METASEARCH, CORPORATE, AGENT, OTHER`), `active` | Replaces the CHECK enums. Seeded: `WALK_IN, PHONE, WHATSAPP, WEBSITE, MOBILE_APP, OTA_BOOKING_COM, OTA_AGODA, OTA_AIRBNB, OTA_EXPEDIA, OTA_VRBO, OTA_TRIP, OTA_OTHER, CORPORATE, TRAVEL_AGENT, CRS, OTHER`. |
| `channel` | `code` PK (`BOOKING_COM, AGODA, AIRBNB, EXPEDIA, VRBO, TRIP_COM, GOOGLE_HOTELS, ICAL_GENERIC, …`), `name`, `booking_source`, `commercial_model` (`AGENCY, MERCHANT, MIXED`), `active` | The OTA itself, whichever route reaches it. |
| `connectivity_provider` | `code` PK (e.g. `CHANNEX, DIRECT_BOOKING_COM, ICAL`), `base_url`, `auth_type`, `default_capabilities jsonb`, `rate_limit jsonb` (tokens/sec, burst, batch size) | How a channel is reached. |
| `provider_channel` | PK (`provider`, `channel`), `capabilities jsonb`, `supported_countries text[]`, `status` (`AVAILABLE, BETA, UNAVAILABLE`) | "Booking.com via Channex", "Airbnb via iCal". |

Capabilities (per provider × channel), used by the UI and the sender:
`{ availability, rates, restrictions: {min_los, max_los, cta, ctd, stop_sell, min_stay_through}, occupancy_pricing: 'NONE|PER_OCCUPANCY|BASE_PLUS_EXTRA', derived_rates, reservations: 'PUSH|PULL|BOTH', modifications, cancellations, ack_required, ack_deadline_minutes, no_show_report, messaging, content, photos, virtual_card, max_days_per_request, horizon_days, tax_mode: 'INCLUSIVE|EXCLUSIVE|EITHER', currencies, reads_back_ari }`

### F.3.5 New: booking hold (website / mobile checkout)

`booking_hold`: `id`, `property_id`, `token_hash` (the public id is a random 128-bit token; only its hash is stored), `status` (`ACTIVE, CONVERTED, EXPIRED, RELEASED`), `expires_at`, `lines jsonb` (room type, plan, dates, occupancy, quote token), `client_ref` (session/IP hash for abuse limits), `reservation_id` (once converted), timestamps.

- Takes `held` through `InventoryService.hold()`; released through `releaseHold()`.
- Expiry worker: every 30 s, `SELECT … WHERE status='ACTIVE' AND expires_at <= now() ORDER BY expires_at LIMIT 200 FOR UPDATE SKIP LOCKED`, releasing each in its own transaction. **Reservations with `status='OPTION'` are expired by the same worker** (this fixes AUD-D03), and the night-audit step becomes a safety net.
- Limits: ≤ 3 active holds per client reference and ≤ 20% of a room type's availability in active web holds per night (configurable), so a script cannot empty the hotel.

### F.3.6 New: allotments (channel, company, group)

`channel_allotment` (tenant): `property_id`, `room_type_id`, `kind` (`CHANNEL, COMPANY, WHOLESALE`), `connection_id` or `company_id`, `release_days` (rooms go back to general sale N days before the night), `free_sale_after` (may the holder also sell from the shared pool once its allotment is gone?), plus one `channel_allotment_night (business_date, units, picked, released_at)` row per night.

- Units not yet picked are added to `inventory_day.blocked`, exactly like group blocks (`group_block_night`), so **the existing availability formula stays true**.
- Pick-up moves one unit `blocked → reserved` in the booking transaction. Release (cut-off or manual) returns units to general sale.

### F.3.7 New: channel connection, mapping, sync, inbound, reconciliation

| Table | Purpose and key columns | Constraints |
|---|---|---|
| `channel_connection` | One property on one channel through one provider. `property_id`, `channel`, `provider`, `external_property_id`, `status` (state machine §F.3.8), `credentials_ref`, `price_mode` (`TAX_EXCLUSIVE/TAX_INCLUSIVE`), `currency`, `publish_overbook boolean DEFAULT false`, `availability_buffer int DEFAULT 0`, `max_published int NULL`, `paused_reason`, `activated_at`, `last_ari_ok_at`, `last_inbound_ok_at` | `UNIQUE (tenant_id, property_id, channel) WHERE status <> 'DISCONNECTED'`: one live route per property and channel, so two providers can never both publish the same property to the same OTA |
| `channel_credential` | `connection_id` or provider-level, `kind`, `sealed` (`SecretBox`, AAD = `tenant|connection|kind`), `rotated_at`, `expires_at` | Never returned by any API; see J §J.3 |
| **`channel_route`** (platform) | `(provider, external_property_id) → tenant_id, connection_id` | **`UNIQUE (provider, external_property_id) WHERE active`**: an external property can belong to exactly one tenant. This is the tenant-isolation gate for inbound traffic. |
| `channel_mapping_set` | A version: `connection_id`, `version`, `status` (`DRAFT, ACTIVE, RETIRED`), `created_by`, `activated_by`, `activated_at`, `change_reason` | One `ACTIVE` set per connection (partial unique index) |
| `channel_room_mapping` | `mapping_set_id`, `room_type_id`, `external_room_id`, `external_room_name`, `external_max_occupancy`, `max_adults`, `max_children` | `UNIQUE (mapping_set_id, external_room_id)`. One external room maps to one Stay360 type. Several external rooms may map to one Stay360 type (shared inventory) only with an explicit `shared_ack`. |
| `channel_rate_mapping` | `mapping_set_id`, `room_mapping_id`, `rate_plan_id`, `external_rate_id`, `external_meal_plan`, `external_cancellation_policy`, `price_rule_id` | `UNIQUE (mapping_set_id, room_mapping_id, external_rate_id)` |
| `channel_price_rule` | `percent_bp` (basis points, + or −), `fixed_minor`, `round_to_minor`, `round_mode` (`NEAREST, UP, DOWN`), `floor_minor`, `ceiling_minor`, `currency_override`, `fx_source` | Applied in the order: base → occupancy → percent → fixed → FX → tax mode → round → floor/ceiling |
| `channel_ari_state` | What the channel was last told, per `connection_id, external_room_id, external_rate_id NULL, date`: `available`, `price_minor`, `min_los`, `max_los`, `cta`, `ctd`, `closed`, `source_version` (max `inventory_day.version` + rate version used), `sent_at`, `acked_at`, `job_id` | PK on the key columns. This is what makes *diff-only* pushes and drift detection possible. |
| `channel_ari_dirty` | Coalescing marker: `connection_id, room_type_id, rate_plan_id NULL, from_date, to_date, reasons[], first_marked_at` | Upsert merges overlapping ranges |
| `channel_sync_job` | An outbound message: `connection_id`, `kind` (`ARI_DELTA, ARI_FULL, RATE_ONLY, CONTENT, ACK, NO_SHOW, MESSAGE`), `payload_ref`, `items` (count), `state` (`PENDING → SENDING → ACCEPTED → CONFIRMED | RETRY | FAILED | DEAD | SUPERSEDED`), `attempts`, `next_attempt_at`, `provider_ref`, `error_class` | `ACCEPTED` = provider took the message; `CONFIRMED` = provider said the channel applied it (only where supported) |
| `channel_sync_attempt` | `job_id`, `started_at`, `latency_ms`, `http_status`, `response_excerpt` (redacted), `error_class` | Detail kept 30 days; aggregates kept |
| `channel_inbound_raw` (platform) | `provider`, `provider_event_id`, `received_at`, `headers`, `payload_sealed`, `signature_ok`, `routed_tenant_id NULL`, `state` (`RECEIVED, ROUTED, UNROUTABLE, PROCESSED, DUPLICATE`) | `UNIQUE (provider, provider_event_id)`. Payload encrypted (contains guest data). Kept 90 days. |
| `channel_inbound_event` (tenant) | `connection_id`, `raw_id`, `event_type` (`NEW, MODIFY, CANCEL, NO_SHOW, MESSAGE, CONNECTION, OTHER`), `external_ref`, `external_revision`, `occurred_at`, `state` (`PENDING, APPLIED, DUPLICATE, SUPERSEDED, QUARANTINED, FAILED`), `failure_code`, `attempts` | `UNIQUE (tenant_id, connection_id, external_ref, external_revision, event_type)` |
| `external_reservation` | The channel's side of a booking: `connection_id`, `channel`, `external_ref`, `external_revision`, `external_status`, `reservation_id`, `payment_collector`, `virtual_card_ref`, `gross_minor`, `net_minor`, `commission_minor`, `commission_bp`, `currency`, `cancellation_policy_text`, `guest_email_alias`, `last_event_id`, `ack_state` (`NOT_REQUIRED, PENDING, SENT, FAILED`), `ack_deadline_at` | **`UNIQUE (tenant_id, connection_id, external_ref)`**: the idempotency anchor |
| `oversell_case` | `reservation_id`, `business_dates[]`, `room_type_id`, `short_by`, `state` (`OPEN, IN_PROGRESS, RESOLVED`), `resolution` (`UPGRADED, MOVED_PROPERTY, WALKED, GUEST_CANCELLED, INVENTORY_ADDED, FALSE_ALARM`), `costs`, `resolved_by` | Opened by the import path and by the invariant checker |
| `channel_reconciliation_run` / `_item` | `kind` (`RESERVATIONS, ARI`), window, counts; item: `external_ref` or `(room, rate, date)`, `mismatch` (`MISSING_IN_STAY360, MISSING_ON_CHANNEL, DATES_DIFFER, PRICE_DIFFERS, STATUS_DIFFERS, AVAILABILITY_DIFFERS …`), `resolution`, `resolved_by` | — |
| `channel_alert` | `connection_id NULL`, `severity`, `code`, `first_at`, `last_at`, `count`, `acknowledged_by`, `resolved_at` | One open row per (connection, code) |

### F.3.8 State machines

**Connection:**
```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> AUTHORIZING: choose channel + provider
  AUTHORIZING --> MAPPING: credentials verified, external property found
  MAPPING --> VALIDATING: mapping set complete
  VALIDATING --> MAPPING: gate failed
  VALIDATING --> READY: gate passed + baseline reconciliation done
  READY --> ACTIVE: activation confirmed
  ACTIVE --> PAUSED: staff pause / automatic safety stop
  PAUSED --> ACTIVE: resume (triggers full sync)
  ACTIVE --> DISCONNECTING: disconnect requested
  PAUSED --> DISCONNECTING
  DISCONNECTING --> DISCONNECTED: closed on channel, last bookings drained
```

**Reservation: four separate dimensions.** One field never carries two meanings.

| Dimension | Values | Where |
|---|---|---|
| **Booking** (commercial) | `PENDING` (waiting for payment or approval) · `HELD` · `CONFIRMED` · `CANCELLED` | `HELD` is a `booking_hold` or status `OPTION`; the others derive from the existing line status |
| **Stay** (operations) | `DUE` · `CHECKED_IN` · `CHECKED_OUT` · `NO_SHOW` · `COMPLETED` (checked out and the bill settled) | Existing line status plus the folio |
| **Payment** | `NOT_DUE` · `UNPAID` · `PART_PAID` · `PAID` · `REFUND_DUE` · `REFUNDED` · `COLLECTED_BY_CHANNEL` | **Derived** from the folio and `payment_collector`, never typed in |
| **Channel** | `NOT_APPLICABLE` · `RECEIVED` · `ACKNOWLEDGED` · `ACK_OVERDUE` · `CHANGED_HERE_ONLY` (staff changed something the channel does not know) | `external_reservation` |

The stored statuses of the live system stay as they are; the API adds the derived ones. *Modified* is not a state but an entry in the history, with old and new values. Allowed moves:

| From | To | Who |
|---|---|---|
| Held | Confirmed · expired · released | Guest, payment company, expiry worker |
| Confirmed | Checked in · cancelled · no-show · changed | Staff; channel (not check-in) |
| Checked in | Checked out · departure changed | Staff; the channel may change the departure only |
| No-show | Confirmed or checked in, the same business day | Staff with permission, if a room is free |
| Cancelled | Confirmed again | Staff, as a new inventory commitment; the channel by a newer revision |

**Health** (computed, not stored as truth; Part 14 statuses):

| Status | Rule (evaluated every minute from the last 60 min) |
|---|---|
| `CONNECTED` | ACTIVE; last ARI ok < 15 min or nothing pending; error rate < 5%; no open critical alert |
| `CONNECTING` | connection in AUTHORIZING / MAPPING / VALIDATING / READY |
| `ATTENTION_REQUIRED` | open non-critical alert: quarantined reservation, oversell, unverified drift, ack overdue |
| `SYNCHRONIZATION_DELAYED` | oldest dirty range > 15 min or queue > 200 jobs |
| `AUTHENTICATION_FAILED` | last call 401/403 or credential expired → sending stops, retries stop (retrying a bad password risks a lock-out) |
| `MAPPING_INCOMPLETE` | active set missing a sellable room type or an external room with bookings |
| `TEMPORARILY_UNAVAILABLE` | provider/OTA 5xx or timeouts ≥ 5 in a row → circuit open; next probe in 1, 2, 5, 10 min |
| `DISCONNECTED` | terminal |

---

## F.4 Availability: the authoritative algorithm

### F.4.1 Formula

For property *p*, room type *t*, night *d*:

```
general(d)  = physical − out_of_order − out_of_service − blocked − reserved − held + overbook_limit
              (this is today's AVAIL_EXPR; "blocked" now contains unpicked group rooms AND unpicked allotments)

For channel c (connection settings: buffer, cap, publish_overbook, allotment):
  shared(c,d)    = general(d) − (publish_overbook ? 0 : overbook_limit) − buffer(c)
  own(c,d)       = unpicked allotment of c on d            (0 if none)
  published(c,d) = clamp( max(0, shared(c,d)) + own(c,d), 0, cap(c) )
  if channel stop-sell or restriction "closed" on d → published = 0 and closed flag sent

Internal sellability (front desk, website, direct app) = general(d) + (own allotment if the seller holds one)
```

Rules:
1. **Who decides:** the database, inside the booking transaction (`reserve()`), never a cached or published figure.
2. `blocked` never becomes negative: pick-up reduces `blocked` and increases `reserved` in one statement.
3. `published` is a *view*. It can be wrong for a few seconds; `general` cannot.
4. Rooms out of order reduce availability by configuration (`out_of_service` may be configured not to; default yes, as today).
5. An overbooking allowance is internal by default (`publish_overbook = false`): staff may sell into it, channels never see it.

### F.4.2 Shared inventory versus channel-assigned inventory

| | **Shared pool** (default) | **Allotment (assigned)** |
|---|---|---|
| Meaning | Every channel sees the same rooms. The first booking takes one, and every other channel is reduced. | N rooms per night belong to one channel, company or wholesaler until picked or released. |
| Pros | Highest occupancy, simplest to run | Contracted guarantee (wholesaler, corporate, group) |
| Cons | Race window between channels (the time until the last channel is updated) | Rooms can sit unsold in the wrong channel |
| Use | All OTAs, website, front desk | Hotelbeds-type wholesalers, corporate contracts, groups |

**Never split the pool "per OTA" to avoid overbooking.** That trades a rare race for guaranteed lost sales. The race is handled by concurrency control plus the oversell workflow.

### F.4.3 Worked example: 10-room property (Sunset BnB Creek, Executive type: 5 rooms)

Night of 28 December: physical 5; one room out of order (AC repair); 2 reserved; 1 held (a website guest is paying); no group; overbooking limit 0.

`general = 5 − 1 − 0 − 0 − 2 − 1 + 0 = 1`

| View | Calculation | Result |
|---|---|---|
| Front desk | general | **1** |
| Booking.com (buffer 0) | 1 − 0 | **1** |
| Agoda (buffer 0) | 1 − 0 | **1** |
| If policy is "last room for direct" (OTA buffer 1) | 1 − 1 | **0** on both OTAs; website still sells 1 |

Then a Booking.com reservation arrives while the website guest finishes paying. The hold already took the room (`held`), so `reserve()` for the Booking.com import would push `general` to −1. The import is accepted (rule 3 in F.1), `oversell_case` opens, and the desk sees "1 room short on 28 December". Without the hold, the website guest would instead have been refused at confirm with a fresh alternative.

### F.4.4 Worked example: 100-room property, Deluxe type 60 rooms

Night: physical 60; out of order 2; group block 10 (4 picked → 6 unpicked); wholesaler allotment 5 (0 picked); reserved 38 (incl. the 4 picked); web holds 2; overbooking limit 2.

`blocked = 6 + 5 = 11` → `general = 60 − 2 − 0 − 11 − 38 − 2 + 2 = 9`

| View | Calculation | Result |
|---|---|---|
| Front desk | general (incl. overbooking 2) | **9** |
| Booking.com / Agoda / Expedia (buffer 1, no overbooking published) | (9 − 2) − 1 = 6 | **6** each |
| Wholesaler (allotment 5, buffer 1 on the shared part, free sale allowed) | max(0, 6) + 5 | **11** |
| Wholesaler, 7 days before (release_days = 7) | allotment released to the pool: blocked 6 → general 14; shared 14 − 2 − 1 | **11** (same rooms, now shared) |

Publishing "6" to three OTAs at once is deliberate. They are the same 6 rooms. If two bookings arrive in the same second, the database gives the last room to one of them and the other becomes an oversell case. The risk window is the provider's delivery delay, so the buffer is the hotel's lever: raise it for high-demand nights.

---

## F.5 Price publication

For each mapped `(room type, rate plan, external rate)` and date:

```
base price  = rate engine: override > season > weekend/weekday > base (existing engine.ts)
occupancy   = adapter's model: per-occupancy grid (1..max_adults) or base + extras
+ channel_price_rule (percent bp → fixed)
× FX (if connection.currency ≠ property currency): rate from fx_rate(date, source), stored with the push
→ tax mode: if the channel wants tax-inclusive prices, add the approved tax rate for ROOM in the property's jurisdiction
→ round (mode, unit) → floor/ceiling: below the floor ⇒ the night is NOT pushed, an alert is raised, the previous price stays
```

- **Derived rates are computed in Stay360 and pushed as values**, even when the channel supports derivation, so the hotel sees one source of truth for every published price. (Exception: a channel that only accepts derivation rules.)
- **Restrictions** come from `rate_restriction` plus an optional channel override. If a channel lacks a restriction type (capability `false`), the UI says so at mapping time; Stay360 falls back to closing the date when `CTA` would otherwise be lost and the plan requires it.
- **Rate parity** is a contractual matter with each OTA. Stay360 shows a warning when a channel price is above the website price, but never changes prices to enforce or avoid parity (I §I.6, decision N-13).

---

## F.6 Inbound reservations

### F.6.1 Canonical contract (adapter output)

```ts
interface ExternalReservationEvent {
  provider: string; channel: string;                    // 'CHANNEX' / 'BOOKING_COM'
  externalPropertyId: string; externalRef: string;
  externalRevision: string;                             // provider version, or ISO timestamp of last change
  type: 'NEW' | 'MODIFY' | 'CANCEL' | 'NO_SHOW';
  bookedAt: string; modifiedAt?: string; cancelledAt?: string;
  currency: string;                                     // ISO 4217 of every amount below
  payment: { collector: 'PROPERTY' | 'CHANNEL' | 'SPLIT'; virtualCard?: { ref: string; activeFrom?: string; expiresOn?: string }; prepaidMinor?: string };
  totals: { grossMinor: string; netMinor?: string; commissionMinor?: string; taxesMinor?: string; feesMinor?: string; taxesIncluded: boolean };
  guest: { fullName: string; email?: string; emailIsAlias: boolean; phone?: string; country?: string; language?: string };
  lines: Array<{
    externalRoomId: string; externalRateId: string; arrival: string; departure: string;
    adults: number; children: number; childAges?: number[];
    nights: Array<{ date: string; priceMinor: string; currency: string }>;
    guestName?: string; status?: 'ACTIVE' | 'CANCELLED'; cancellationPolicy?: string; mealPlan?: string;
  }>;
  specialRequests?: string; channelNotes?: string;
  raw: { rawId: string };                               // link to the encrypted original
}
```

Anything a channel sends that does not fit this contract is kept in the raw payload and in adapter-typed columns on `external_reservation`. It is never thrown away.

### F.6.2 Pipeline

```mermaid
sequenceDiagram
  autonumber
  participant O as OTA / provider
  participant API as Webhook ingress
  participant W as Inbound worker
  participant DB as PostgreSQL
  participant A as Adapter
  O->>API: POST /v1/channel-hooks/{provider} (signed)
  API->>API: authenticate (HMAC / token / IP list per provider)
  API->>DB: INSERT channel_inbound_raw (sealed) — UNIQUE(provider,event_id)
  API-->>O: 200 (duplicates also 200)
  W->>DB: claim raw event (SKIP LOCKED)
  W->>A: parse → ExternalReservationEvent
  W->>DB: route: channel_route(provider, external_property_id)
  Note over W,DB: no route ⇒ UNROUTABLE + platform alert (never guess a tenant)
  W->>DB: BEGIN, set the tenant context
  W->>DB: upsert external_reservation, compare revision
  alt older or same revision
    W->>DB: mark event DUPLICATE/SUPERSEDED, commit
  else newer
    W->>DB: resolve mapping (ACTIVE set)
    alt room not mapped
      W->>DB: QUARANTINE + protective hold (policy) + critical alert
    else mapped
      W->>DB: importExternal(): reserve (forced), nights at channel price, history, audit, outbox
      W->>DB: oversell? → oversell_case + alert
    end
    W->>DB: COMMIT
    W->>O: acknowledge (if required, after commit)
  end
```

### F.6.3 Import rules (business rules the engineer must not invent)

| Rule | Behaviour |
|---|---|
| R1 Routing | `(provider, external_property_id)` must match exactly one active `channel_route`. No match → `UNROUTABLE`, platform alert, **no tenant is guessed**. |
| R2 De-duplication | Same `(provider, provider_event_id)` → 200, no work. Same `(connection, external_ref, revision, type)` → DUPLICATE. |
| R3 Ordering | Apply only if the incoming revision is newer than the stored one. Older → SUPERSEDED (recorded, not applied). A CANCEL with no known booking creates the booking as CANCELLED (no inventory taken) so a late NEW is recognised as superseded. |
| R4 Price | Nights are stored at the channel's price (`stay_night.source='CHANNEL'`, `price_origin='CHANNEL'`), after subtracting tax when the channel's prices are tax-inclusive. Stay360's own rates are not consulted. A difference of more than the property's threshold (default 5%) raises an informational alert ("Agoda sold Deluxe at 11,200; your Agoda price was 12,000"). |
| R5 Inventory | Taken with `reserveForImport()`: same row locks, same counters, but **no availability condition**. If the result is below zero, an `oversell_case` opens. |
| R6 Unmapped room | Policy per connection: `FALLBACK_TYPE` (hold one unit of a chosen room type, reservation status CONFIRMED with note "room type not mapped — sort out before arrival") or `ALERT_ONLY`. Always critical alert. Default `FALLBACK_TYPE`. |
| R7 Unmapped rate only | Import at channel price on the property's "OTA default" plan; warning alert. |
| R8 Modification | Line by line: match by external room id, then by order. Release old nights, take new ones (forced), replace the night prices. If a physical room was assigned and the dates changed, keep it only if it is free for the new dates; otherwise unassign and add a front-desk task. A checked-in line changes only its departure. |
| R9 Cancellation | Status CANCELLED, inventory released, fee = the channel's stated penalty if given, else none (Stay360's own policy is **not** applied to channel bookings). Checked-in lines cannot be cancelled: critical alert "Booking.com cancelled a guest who is in the house". |
| R10 Guest | A guest record is created or matched by phone/e-mail. Alias e-mails (`emailIsAlias`) are stored on the external reservation, not as the guest's address, and never used for marketing. |
| R11 Guarantee | `payment_collector = CHANNEL` → `guarantee_type = OTA_PREPAID`, not at risk. `PROPERTY` → the property's OTA policy applies (Sunset: at-risk, reconfirmation, guarantee-by-deposit where the OTA's terms allow). |
| R12 Acknowledge | Only after commit, and only after the guest's contact details are stored: Channex, for example, masks them in its API once a booking is acknowledged (C §C.6). Missed deadline → alert; many OTAs e-mail the hotel as fallback, and the desk must not enter that e-mail as a second booking. The unique index stops it anyway. |

---

## F.7 Outbound ARI

```mermaid
flowchart LR
  T[Business transaction<br/>reserve, block, rate change…] -->|same tx| E["outbox: InventoryChanged<br/>property, roomType, from, to"]
  E --> R[relay] --> C[ARI collector]
  C --> D[(channel_ari_dirty<br/>merged ranges)]
  D --> S[ARI sender<br/>1 lease per connection]
  S --> V[compute desired state from DB<br/>F.4 + F.5]
  V --> X{differs from<br/>channel_ari_state?}
  X -->|no| N[nothing sent]
  X -->|yes| J[channel_sync_job] --> P[adapter → provider] --> K[ack → update channel_ari_state]
```

- **Event fix 1, range (built in P1-04):** `InventoryChanged` version 2 carries `{roomTypeId, from, to, reason}`; `to` is not included in the range. Before, most events said only the reason. `RateChanged` and `RestrictionChanged` already exist in `rates.service.ts`; a missing range on them means "the whole horizon".
- **Event fix 2, coverage (built in P1-04):** `InventoryChanged` is published **by `InventoryService` itself**, in the same call that changes a counter, and the callers' own publishes are gone. Group blocks (AUD-D10) are therefore covered, and a future caller cannot forget it.
- **Coalescing:** a connection's dirty ranges wait 5 s after the last change, at most 30 s after the first. A bulk update of 365 days × 5 rooms becomes a few requests instead of 1,825.
- **Rate limiting:** token bucket per provider and per connection from the capability record; a 429 with `Retry-After` is honoured.
- **Retry:** exponential backoff with full jitter: 30 s, 1, 2, 5, 10, 20, 30, 60 min … for 24 h; then the job goes DEAD with a critical alert. 4xx errors other than 429 are not retried; they go to the Sync Error Center with the provider's message.
- **Circuit breaker:** 5 consecutive failures open the circuit; one probe job at 1, 2, 5, then every 10 min. When it closes, a full sync for the period of the outage runs (from `channel_ari_state`, only differences).
- **Full sync:** nightly after the audit (staggered by property), after activation, after a mapping change, after the circuit closes and on demand. Horizon 365 days by default (or the channel's maximum, whichever is lower).
- **Verification:** where the provider can read back ARI, a sample of 30 dates per connection per night is compared with `channel_ari_state`; a mismatch raises an alert and re-sends.
- **Automatic safety stop:** if availability cannot be delivered to an active channel for more than 60 minutes (configurable) while reservations for affected dates exist, the connection raises a critical alert that offers "Close this channel in its extranet now". Stay360 never closes sales on its own without a rule the owner turned on.

---

## F.8 Event catalogue

All events go through the existing outbox (`aggregate_type`, `aggregate_id`, `event_type`, `event_version`, `property_id`, `business_date`, `payload`). New or changed ones:

| Event | Producer | Payload (v1) | Consumers |
|---|---|---|---|
| `InventoryChanged` v2 (exists) | `InventoryService` | `{roomTypeId, from, to, reason}` | ARI collector |
| `RateChanged` v2 (exists) | rates service, rate_change approval | `{planId, roomTypeIds?, from?, to?, reason}` | ARI collector |
| `RestrictionChanged` v2 (exists) | rates service, rate_change approval | `{planId, roomTypeId?, from, to}` | ARI collector |
| `PropertyClosureChanged` (new) | rate grid: *close the hotel* for a date range | `{from, to, closed}` | ARI collector (stop-sell on every type and channel; existing bookings stay, and are listed for staff) |
| `ChannelPriceRuleChanged` (new) | channel administration | `{connectionId, mappingSetId}` | ARI collector |
| `ReservationCreated/Modified/Cancelled/NoShow/Reinstated` (existing) | reservations | existing + `{sourceKind, externalRef?}` | notifications, reconciliation, channel no-show report |
| `ExternalReservationReceived` | inbound worker | `{connectionId, externalRef, type, reservationId?}` | front-desk inbox, notifications |
| `OversellDetected` | import, invariant checker | `{reservationId?, roomTypeId, dates[], shortBy}` | alerts, oversell case |
| `ChannelConnectionChanged` | connection service | `{connectionId, from, to, by}` | alerts, audit |
| `ChannelSyncFailed` / `ChannelRecovered` | sender | `{connectionId, errorClass, since}` | alerts |
| `BookingHoldCreated/Expired/Converted` | booking engine | `{holdId, expiresAt}` | analytics |

Versioning: a payload change that breaks a consumer increments `event_version`; consumers handle the current and previous version during a rollout.

---

## F.9 API contracts

Conventions already in place are kept: `/v1`, RFC 9457 problem details, `Idempotency-Key` on every money or booking mutation, `RequirePermission` with property scope, optimistic `version`.

### F.9.1 Channel administration (staff)

| Method and path | Permission | Purpose |
|---|---|---|
| `GET /v1/properties/:p/channels` | `channel.view` | Connections with health |
| `GET /v1/properties/:p/channels/catalogue` | `channel.view` | Channels available for the property's country, with access method and provider |
| `POST /v1/properties/:p/channels` | `channel.connect` + MFA | Create a DRAFT connection |
| `POST …/channels/:c/authorize` | `channel.connect` + MFA | Store credentials / complete OAuth / record the external property id |
| `GET …/channels/:c/external-catalogue` | `channel.map` | Rooms and rates imported from the provider |
| `PUT …/channels/:c/mapping` | `channel.map` | Save a draft mapping set |
| `POST …/channels/:c/mapping/validate` | `channel.map` | Run the gate; returns issues with severity and field |
| `POST …/channels/:c/activate` | `channel.connect` + MFA + second person if configured | Baseline reconciliation, first full sync, ACTIVE |
| `POST …/channels/:c/pause` · `/resume` · `/disconnect` | `channel.connect` + MFA (pause: `channel.pause`, no MFA — it must be quick in an emergency) | Lifecycle |
| `POST …/channels/:c/full-sync` | `channel.sync` | Queue a full ARI push |
| `GET …/channels/:c/jobs?state=` · `POST …/jobs/:j/retry` · `POST …/jobs/:j/discard` | `channel.sync` | Sync Error Center |
| `GET /v1/properties/:p/inbound?state=QUARANTINED` · `POST …/inbound/:e/replay` · `POST …/inbound/:e/link` | `channel.sync` / `reservation.modify` | Inbox: resolve quarantined reservations |
| `GET /v1/properties/:p/oversells` · `POST …/oversells/:o/resolve` | `reservation.view` to see, `oversell.resolve` to resolve | Oversell worklist |
| `GET /v1/properties/:p/channels/:c/reconciliations` · `POST …/reconcile` | `channel.sync` | Reconciliation |

### F.9.2 Rates and availability grid

`GET /v1/properties/:p/rate-grid?from&to&roomTypeIds&planIds&channel?`
→ per room type and night: `{ available, sold, held, blocked, ooo, prices: {planId: {price, source}}, restrictions, publishedToChannel? }`

`POST /v1/properties/:p/rate-grid/changes` (Idempotency-Key; `rate.manage`, plus `rate.bulk` when more than one night or room type changes)
```json
{ "target": {"roomTypeIds": ["…"], "planIds": ["…"], "from": "2026-12-28", "to": "2027-01-03", "weekdays": [5,6]},
  "change": {"kind": "PRICE_SET|PRICE_PERCENT|PRICE_FIXED|MIN_LOS|MAX_LOS|CTA|CTD|STOP_SELL|OVERBOOK", "value": "12500.00"},
  "channelId": null, "reason": "New Year", "dryRun": true }
```
- `dryRun: true` returns the diff (cells changed, highest and lowest change %, floor breaches). `dryRun: false` needs the diff's hash, so what is applied is exactly what was shown.
- Changes above the property's guard rail (default ±30%) or below the floor become a `rate_change` awaiting a second person's approval (`rate.approve`, existing 0087 flow).
- Maximum 5,000 cells per request.

### F.9.3 Booking engine (public)

Authentication: a **publishable key** per property (or per tenant website) bound to allowed web origins. It gives read access and lets a guest create holds and bookings. It never gives staff access. Requests are rate-limited per key and IP.

| Method and path | Purpose |
|---|---|
| `GET /v1/public/properties?key=` | Properties this key may sell (multi-property portal) |
| `GET /v1/public/properties/:slug/offers?arrival&departure&adults&children&promo&residency` | Bookable room types with quotes (15-min signed tokens), taxes and total, cancellation policy in words |
| `POST /v1/public/holds` `{quoteTokens[]}` | Takes `held` for 15 min → `{holdToken, expiresAt, total}` |
| `PATCH /v1/public/holds/:t/guest` | Guest details, requests, consent flags |
| `POST /v1/public/holds/:t/payment` | Payment intent / redirect (PayFast first) or "pay at hotel" / bank transfer |
| `POST /v1/public/holds/:t/confirm` (Idempotency-Key) | Converts the hold to a reservation (`createIn`: re-price, `held → reserved`) → confirmation number + booking link |
| `POST /v1/public/webhooks/payments/:provider` | Payment result (signature verified, deduplicated) — confirms bookings that were waiting for payment |
| `GET /v1/public/bookings/:token` | The existing guest-portal link |

Rules: the price and the inventory are always decided server-side; the client never sends an amount. A payment that succeeds after the hold expired tries once to re-take the inventory. If that fails, the payment is refunded automatically, and the guest is told in plain words.

**How a website connects**

| Way | For | Decision |
|---|---|---|
| **Hosted booking page** under the hotel's name, optionally its own web address | Every hotel; a link is enough | **First** (Phase 1) |
| **Widget**: a small script that shows the search box and opens the hosted page | Hotels with a website | Phase 1 |
| **WordPress** | Many small hotels | The widget pasted into a page. No separate plug-in to maintain until ten hotels ask. |
| **React or Next.js websites, headless** | Hotels with their own developers | The public API and a typed client generated from its OpenAPI description. Payment always on the payment company's page. |
| **Portal for several hotels** | Groups | The same page with a hotel selector (Phase 1) |
| **White-label booking page** (logo, colours, texts, web address) | All | Settings, not a separate product |
| **iPhone, Android, installable web app** | Guest app | The same API with the app's own key. The existing web app comes first. |

### F.9.4 Webhook ingress

`POST /v1/channel-hooks/:provider` — authenticated per provider (J §J.4). It writes the raw event and returns 200 within 200 ms. Body limit 1 MB. Unknown provider or bad signature → 401, counted, no detail in the response.

---

## F.10 Adapter contract

```ts
interface ChannelAdapter {
  readonly provider: string;
  capabilities(channel: string): Capabilities;
  // setup
  verifyCredentials(c: Connection): Promise<{ ok: boolean; externalPropertyId?: string; detail?: string }>;
  fetchExternalCatalogue(c: Connection): Promise<ExternalCatalogue>;        // rooms, rates, occupancy, meal plans
  // outbound
  buildAriRequests(c: Connection, delta: AriDelta[]): AriRequest[];         // split by the provider's batch limits
  send(c: Connection, req: AriRequest): Promise<SendResult>;                // ACCEPTED | RETRYABLE | REJECTED(code, message)
  acknowledge(c: Connection, r: ExternalReservationRef): Promise<SendResult>;
  reportNoShow?(c: Connection, r: ExternalReservationRef, waive: boolean): Promise<SendResult>;
  // inbound
  authenticateWebhook(req: RawRequest): Promise<{ ok: boolean; reason?: string }>;
  parseWebhook(raw: RawEvent): ExternalReservationEvent[];
  pollReservations?(c: Connection, since: string): Promise<{ events: ExternalReservationEvent[]; cursor: string }>;
  // verification
  readAri?(c: Connection, from: string, to: string): Promise<ExternalAri[]>;
}
```

- `classifyError()` in each adapter maps provider errors to `AUTH | RATE_LIMIT | VALIDATION | CONFLICT | PROVIDER_DOWN | UNKNOWN`. The core acts on the class, never on provider codes.
- Every adapter ships with **contract tests** against recorded provider fixtures and a **simulator** (a fake provider that can delay, duplicate, reorder, fail and rate-limit) used by the QA suite (L).
- Adapter families: `AggregatorAdapter` (one provider reaches many channels; `external_property_id` is the provider's property id and `channel` comes from the payload), `DirectOtaAdapter` (certified partner), `IcalAdapter` (import/export; availability only, no prices, polled).

---

## F.11 Concurrency, transactions and time

| Topic | Rule |
|---|---|
| Isolation | READ COMMITTED with explicit row locks (as today). SERIALIZABLE is not needed, because every inventory decision is a conditional `UPDATE` on locked rows. |
| Lock order | 1. The reservation row 2. `inventory_day` rows by `(business_date, room_type_id)` 3. `external_reservation`. Any code that needs more than one takes them in this order. (The first draft had 1 and 2 the other way round; the code has always locked the booking first.) |
| Sender lease | `channel_connection` row claimed with `FOR UPDATE SKIP LOCKED` for one send cycle; two workers never send to the same connection at once. |
| Dates | Nights are property business dates (`date`, no time zone). Provider dates are parsed as calendar dates; a UTC timestamp is converted using `property.timezone` (default `Asia/Karachi`, which has no daylight saving; other countries do). Date arithmetic uses `@hos/domain-types` dates, never `Date`. |
| Time stamps | `timestamptz`, UTC in transit. Hold and option expiry are instants; check-in cut-offs use the property's local time (`zoned.ts`). |
| Money | `Money` in minor units; every amount carries its currency. FX rate stored with the quote and the push. |

---

## F.12 Retention

| Data | Kept |
|---|---|
| `channel_inbound_raw` payload (encrypted, guest data) | 90 days, then payload deleted; metadata 25 months |
| `channel_sync_attempt` detail | 30 days; daily aggregates 25 months |
| `channel_ari_state` | Dates before the business date are deleted nightly |
| `inventory_movement` | 25 months detail, then monthly roll-up (the roll-up is not built yet) |
| `external_reservation`, `reservation*`, `folio*` | With the reservation (property retention policy; tax records per local law) |
| `outbox_event` published rows | 14 days (built in P1-03; fixes unbounded growth, AUD-D01). Waiting and parked events are never deleted |

---

## F.13 What this changes for the existing system

Additive only: 20 new tenant tables, 7 platform tables (including `fx_rate`), 9 new columns, one index, a worker process and an import path beside `create()`. **No existing endpoint changes behaviour for staff**, apart from two intended ones: options now expire on time (AUD-D03), and entering an OTA reference that already exists is refused with a link to the existing booking (AUD-D02). While building, one rule was added to the first: **a hold the guest has paid something for never expires by itself**; the night audit lists it for a person.

---

## F.14 Door locks and telephones: a small program in the hotel

For hotels with 50–200 rooms only (N-19, tasks LH-04 and LH-07). Lock encoders and telephone systems sit in the hotel's own network, and Stay360 runs in the cloud. A small Windows program at the front desk joins them.

| Rule | Reason |
|---|---|
| **The program calls out over HTTPS; nothing calls in.** No port is opened in the hotel's network. | Safety; no change by the hotel's IT |
| Paired once with a code valid for 10 minutes, shown to a manager after a second factor. Afterwards it holds its own key, for **one property**, which can be withdrawn at once. | A stolen program reaches one hotel only |
| It fetches jobs from `device_job`: `CARD_ISSUE`, `CARD_EXTEND`, `CARD_CANCEL`, `LINE_OPEN`, `LINE_CLOSE`. A job expires after 60 seconds, and only one card job runs per encoder. | A late job must never write a card for the wrong guest |
| Job creation is part of the check-in, move, extension or check-out transaction; **the result never decides it**. A failed or expired job becomes a task: "make the card by hand". | A lock fault must not stop a check-in |
| Stay360 stores that a card was made, by whom, for which room and until when. It never stores the card's contents. | Nothing worth stealing |
| Calls from the telephone system arrive with the system's own call number, unique per property. | No call is charged twice |
| Updates are signed, and installed only after the program has checked the signature. | Supply-chain safety |
| Each maker is one adapter behind the same five jobs. | A second maker needs no change in Stay360 |

Two new tenant tables, `device_agent` and `device_job`, under the same row-level security as all others. They come **in addition** to the count in §F.13 and only with this track. Which lock maker comes first follows from the meetings in LH-01.

