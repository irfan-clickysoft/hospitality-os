# Deliverable B — Existing System Audit (current state, December 2026)

**Audited:** `main` at commit `ec4f63f` (2026-12-22): 108 SQL migration files (up to `0106`), about 29,000 lines of API service code (`apps/api/src`), 126 API test files, the staff web app (`apps/staff-web`), the Phase 0 design package (`docs/phase-0/*`) and the deployment workflows (`.github/workflows/*`).
**Method:** I read the schema, the services that write inventory, reservations, rates and OTA finance, the event backbone, the public endpoints and the tests. A capability counts as **Implemented** only where code enforces it and a test exercises it. A table or a menu entry on its own is not enough.
**Live system:** production for Sunset BnB runs on AWS at `stay360.sunsetbb.com`. It is promoted from staging by `deploy-aws-production.yml`, with GitHub OIDC and a named reviewer. The only calls made to it during this audit were three unauthenticated `GET` requests to health paths (`/healthz` answered `{"status":"ok"}`; `/api/healthz` and `/v1/healthz` are not health endpoints). No tenant data was read. The test suite was read, not run, for this audit. **Any channel-manager work therefore changes a system a hotel already runs on.** That is a constraint on the roadmap (see K).

**Re-checked on 23 December 2026 at `67ced7d` (#221):** findings AUD-D01 to D04 and D10 to D12 still stand; #221 fixes none of them. Two line references moved: `night-audit.service.ts` 221 → 225 (D03) and `front-desk.service.ts` 403 → 415 (D11). New and reusable for the booking page: pictures of each branch, its common areas and rooms (`property_media`), and a list of facilities per branch (`property_feature`). The hours in K are left as they are.

**Repaired and live since 23 December 2026:** AUD-D01, D02, D03, D08, D10 and D11, by tasks P1-01 to P1-05 (status in K §K.4). The descriptions below are kept as they were found. **AUD-D04 is still open:** it is the import path of Phase 2.

Status key: **I** Implemented · **P** Partially implemented · **M** Missing · **D** Defective (works, but has a defect relevant to distribution) · **R** Needs refactoring before the channel manager can rely on it.

---

## B.1 Summary verdict

Stay360's PMS core is unusually strong for its stage, and in several places stronger than the brief assumes. These pieces are already built and tested:

- a **concurrency-safe availability engine**: per-night counters changed only by conditional atomic updates, with date-ordered row locks and an exclusion constraint on physical rooms;
- **forced row-level security on every tenant table**;
- an **immutable folio ledger**;
- **idempotent reservation creation**;
- **signed quotes**;
- an **OTA commission and statement-matching** module.

These are the hard parts of a channel manager's foundation, so the recommended architecture (D, F) **extends** them and does not replace them.

There is **no distribution layer at all** yet: no channel entity, no mappings, no outbound availability/rate/restriction (ARI) updates, no inbound reservation import, no booking engine, no sync monitoring. Five existing behaviours must change before any channel can be connected safely. They are the gating defects below:

| # | Gating defect | Why it matters for distribution |
|---|---|---|
| AUD-D01 | **The outbox is written but never relayed.** `OutboxRelay` exists (`apps/api/src/outbox/outbox.relay.ts`), but no `EVENT_DISPATCHER` is provided and no scheduler calls `drainOnce()`. `InventoryChanged`, `ReservationCreated` and the other events pile up in `outbox_event` and nothing reads them. | Outbound ARI depends on these events. Today a change in Stay360 would reach no channel. |
| AUD-D02 | **External booking references are not unique.** `reservation.external_ref` has an ordinary index (`reservation_ext_idx`, migration 0007), not a unique one per (property, channel). The same Booking.com reservation can be entered twice and take two rooms. The OTA statement matcher already has to handle `AMBIGUOUS` matches (`finance/ota-statements.ts`). | Idempotent import is impossible without a unique external identity. |
| AUD-D03 | **Holds expire only at the night audit.** `holdExpiry()` accepts holds measured in minutes. But `expireOptions()` is called only from the night-audit `OPTIONS` step (`night-audit.service.ts:221`), which staff start by hand, so an expired option keeps its rooms out of sale until someone closes the day. | A website checkout hold (10–15 min) would block inventory for up to a day, and the channels would be fed availability that is too low. |
| AUD-D04 | **Reservation creation always re-prices from Stay360 rates and refuses a sold-out night.** `createIn()` verifies a signed quote, re-prices it and throws `AvailabilityError` (409) when any night is full. | An OTA booking arrives with the OTA's price and has already been sold. It must be recorded at the channel's price, and recorded even when Stay360 shows no availability (then flagged as an oversell). Rejecting it hides a real guest. |
| AUD-D10 | **Group blocks change availability without telling anyone.** `reservations/groups.ts` calls `inv.block()` and `inv.unblock()` in four places (create, resize, book from the block, release) and publishes no event. | A wedding party that takes 8 rooms would leave those 8 rooms on sale on every OTA until the next full sync. |

None of these requires redesign. AUD-D01, AUD-D03 and AUD-D10 are scheduler, worker and event work. AUD-D02 is a migration plus a data clean-up. AUD-D04 is a new import path that keeps the existing path unchanged for staff.

---

## B.2 Feature-by-feature assessment

### Platform and tenancy
| Area | Status | Evidence | Notes for distribution |
|---|---|---|---|
| Tenant management and isolation | **I** | `0001_core_tenancy.sql`: `tenant_id` on every table, `FORCE ROW LEVEL SECURITY`, `current_tenant_id()` policies. Composite foreign keys `(tenant_id, …)` stop cross-tenant references. `packages/db/test/rls-isolation.test.ts` has 13 isolation cases, and `schema-lint.test.ts` fails CI for any tenant table without RLS. | Best-in-class foundation. All new channel tables must follow the same pattern; the lint enforces it. |
| Property-level scoping inside a tenant | **I** | `@hos/auth` scoped grants (tenant / legal entity / property / department) and the `RequirePermission` guard with `scope: req.params.propertyId`. Foreign records return 404 rather than 403. | Channel permissions slot into the same model. |
| Tenant provisioning | **P** | `provisioning.service.ts` and the `provision-tenant` CLI. There is no self-service sign-up and no platform admin console (D-22 / §AB of Phase 0 not built). | A platform-admin realm is needed to operate a channel fleet (connections across tenants, provider health). |
| Roles and permissions | **I** | `packages/auth/src/roles.ts` holds 20 role templates: group owner, GM, front desk, central bookings manager, accountant, branch finance, read-only, … Privilege-escalation guards, MFA step-up, limits that require approval. | **M** Distribution permissions (`channel.*`, `rate.bulk`, `restriction.manage`) and **revenue manager** / **auditor** role templates. |
| Audit log | **I** | `audit.service.ts`: same-transaction, redacted, append-only (`prevent_mutation` triggers), audit-trail screen behind step-up MFA. | Reused for mapping changes, connection changes and overrides. |
| Transactional outbox / inbox / idempotency keys | **D** (outbox relay) / **I** (inbox, idempotency) | `outbox.service.ts` writes inside the business transaction. `inbox.service.ts` gives exactly-once consumption. `idempotency.service.ts` stores request hash and response, and is concurrency-safe. The relay is unwired (AUD-D01). Retries have no delay (`attempts++` on every pass, dead-lettered after 8 tries), and nothing prunes published rows. | Wire up the relay, add `next_attempt_at` with exponential backoff and jitter, add per-consumer queues, a dead-letter screen and a retention job. |
| Encryption of secrets | **I** | `common/secret-box.ts`: AES-256-GCM with associated data (AAD), key from `APP_ENCRYPTION_KEY` (KMS / Secrets Manager in production). Used for TOTP seeds and ID numbers. | Fine for OTA/provider credentials **if** the AAD binds each secret to tenant + connection id. Key rotation (`v1:` prefix → `v2:`) is designed into the format but has no rotation job. |
| Deployment | **I** | AWS staging, then production by digest promotion (`deploy-aws-staging.yml`, `deploy-aws-production.yml`), plus a Docker self-host option (`docs/hosting.md`). | Workers (relay, ARI sender, pollers) need their own process or ECS service; today there is one API process with in-process timers (`owner-digest.ts`). |

### Property, rooms and inventory
| Area | Status | Evidence | Notes |
|---|---|---|---|
| Properties, buildings, floors | **I** | `0005_property_inventory.sql`, `property-setup.service.ts`, setup wizard and go-live, Rooms screen. | — |
| Room types | **I** | `room_type`: max adults / children / occupancy, base occupancy, default overbooking limit, media (`0025`). | Gives what OTA room mapping needs (occupancy). There is no "room-type class" (hotel room vs whole unit) for vacation rentals. |
| Room units | **I** | `room`: ACTIVE/INACTIVE, connecting rooms, accessibility, renumbering with history kept. | — |
| Availability engine | **I** | `inventory.service.ts` writes `inventory_day` (one exception: AUD-D11). Availability = `physical − out_of_order − out_of_service − blocked − reserved − held + overbook_limit`, changed by conditional atomic `UPDATE … WHERE avail >= n` after `SELECT … ORDER BY business_date FOR UPDATE`. The horizon is 730 days, extended at the night audit. Tests: `inventory.test.ts` (25 concurrent attempts) and `reservations.test.ts` ("12 racers for 3 rooms → exactly 3"). | The availability formula the brief asks for already exists. Missing: **channel allotments** and an **availability buffer per channel**. |
| Physical double-assignment prevention | **I** | `room_assignment` `EXCLUDE USING gist (room_id WITH =, stay_range WITH &&)`. | — |
| Out-of-order / out-of-service | **I** | `room_block` (exclusion constraint), `applyBlock()` refuses an oversell unless `inventory.overbook` plus acknowledgement. Maintenance work orders can take a room out of order (`0017`). | Each block change must produce an ARI event (it does publish `InventoryChanged`, but see AUD-D01). |
| Group blocks | **I** | `0074_group_bookings.sql`: `group_block_night` (rooms / picked), cut-off release in the night audit, pickup moves `blocked` → `reserved`. | Becomes the model for allotments. Emits no inventory event (AUD-D10). |
| Corporate allotments | **M** | Companies have negotiated rates (`rate_proposal`, company-restricted plans), but no inventory held back for a company. | Use group blocks with a company and a release schedule (F §F.3.6). |
| Holds (temporary) | **D** | `OPTION` status plus the `held` counter; expiry only at the night audit (AUD-D03). | A minute-level expiry worker is needed. |
| Invariant checker | **I** (report-only) | `checkInvariants()` re-derives `physical / OOO / OOS / blocked / reserved / held` from source tables and finds gaps, oversells and orphan assignments. It runs as a night-audit pre-check and on demand. | Reused as the core of channel reconciliation. Never auto-repairs, which is correct. |
| Inventory ledger (per-change history) | **P** | Counters carry `version`. Every change is traceable through `reservation_history`, `room_block`, `group_block` and `audit_log`, and counters can be re-derived. There is no per-delta ledger row. | Recommendation: keep the counters authoritative and add an append-only `inventory_movement` row per change (F §F.3.3). That gives "why did availability change?" answers and replay for ARI. |
| Overbooking | **I** (limits) / **M** (oversold worklist) | `overbook_limit` per room type per night (default 0, Sunset's policy). There is no oversold-resolution workflow or walk procedure in code (Phase 0 §4.8 is designed, not built). | Required for OTA imports that arrive after inventory is exhausted (Part 12). |

### Rates and pricing
| Area | Status | Evidence | Notes |
|---|---|---|---|
| Rate plans (base, derived ±% / ±fixed with rounding) | **I** | `0006_rates.sql`, `packages/rates/src/engine.ts` (pure, tested in `engine.test.ts`). | — |
| Seasons, weekend, date overrides | **I** | `rate_season`, `rate_override`, weekend days per property. | — |
| Occupancy pricing (extra adult/child/bed, meal supplements) | **I** | `rate_base.extra_*`, `rate_plan.extra_*`. | OTAs differ: some take per-occupancy prices, some take a base price plus extras. The adapter must translate (F §F.5). |
| Meal plan, audience (public/corporate/agent), residency (local/foreign) | **I** | `rate_plan.meal_plan / audience / residency`. | Residency pricing is **Pakistan-specific**. OTAs mostly cannot sell it, so map only resident **or** non-resident plans per channel. |
| Restrictions: MinLOS, MaxLOS, CTA, CTD, stop-sell, advance window | **I** | `rate_restriction` (per plan, optional room type). | **M** Per-channel restrictions and booking cut-off time. |
| Channel eligibility on a plan | **P** | `rate_plan.channels text[]` takes the coarse values `DIRECT, PHONE, WALKIN, OTA, CORPORATE, AGENT`. | Needs per-channel (Booking.com ≠ Agoda) eligibility and adjustments. |
| Channel-specific markup / discount / rounding | **M** | — | F §F.5. |
| Rate floor / ceiling | **M** | Designed in Phase 0 §0.2, not built. There is a >30% change guard rail (dry run). | Required before bulk or automated updates. |
| Approval of rate changes (maker-checker) | **I** | `0087_rate_changes.sql`: seasons, date prices and restrictions proposed by one manager go live only when *another* approves (`rate.approve`). | Exactly the control the brief asks for. Extend it to bulk ARI updates. |
| Multi-currency | **M** | One currency per property (`property.currency`). | An OTA may require USD or a different currency per listing. Needs conversion rules and FX snapshots (F §F.5). |
| Tax-inclusive pricing | **M** | Tax-exclusive only (Slice 12, "not yet built: tax-inclusive pricing"). | Some OTAs display tax-inclusive prices; the adapter must convert using the approved tax rates. |
| Quotes | **I** | Signed 15-minute quote tokens (`quote-signer.ts`); the server re-prices on booking, so the client can never set a price. | Becomes the booking-engine contract. |

### Reservations and front desk
| Area | Status | Evidence | Notes |
|---|---|---|---|
| Reservation model | **I** | Header plus room lines (`reservation_room`), per-night price snapshot (`stay_night`), policy snapshot (`policy jsonb`), immutable `reservation_history`. | Matches the CRS model in the brief. |
| Booking statuses | **I** / **R** | `OPTION, CONFIRMED, CHECKED_IN, CHECKED_OUT, CANCELLED, NO_SHOW` per line, header derived (`state-machine.ts`). Guarantee is separate (`guarantee_type`, `at_risk`, `guarantee_deadline`). There is no explicit payment-status or channel-sync-status dimension. | Do **not** split the stored status of a live system. Add derived `payment_status` and a separate `channel_sync_state` on the external-booking record (F §F.3.7). |
| Creation (idempotent, concurrency-safe) | **I** / **D** | Idempotency key plus request hash (`reservations.service.ts:121`). The staff path is excellent. AUD-D04 applies to OTA import. | Add `importExternal()` (F §F.6). |
| Sources and channels | **R** | `reservation.source` is a CHECK enum (`WALK_IN … OTA_BOOKING_COM, OTA_AIRBNB, OTA_AGODA, OTA_OTHER …`); `channel` is a CHECK enum. Expedia, Trip.com and others all fall under `OTA_OTHER`. Every new channel needs a migration across three tables (`0080_ota_sources.sql`). | Introduce a `channel` catalogue table. Keep `source` as the reporting dimension and map catalogue entries to it (F §F.3.4). |
| External reference | **D** | AUD-D02. | Add the unique index `(tenant_id, property_id, channel_code, external_ref)`; clean up existing duplicates first. |
| Modify / cancel / no-show / reinstate | **I** | `transition()` and `modifyIn()` release and re-take inventory atomically. Cancellation and no-show fees are computed from the policy snapshot, measured to the property's check-in time, and waivers need MFA. | OTA-originated modifications must bypass the staff fee logic: the OTA decides the fee. Import path flag. |
| Room assignment, moves, multi-room parties | **I** | Slices 7 and 38; commits `40643cf`, `8cb9c03`, `170af0d` (room-by-room check-in/out, extensions into another room). | — |
| Walk-in, check-in, check-out | **I** | `front-desk.service.ts` (1,058 lines), registration cards, encrypted IDs. | — |
| Guest records | **I** | `guest` (phone normalisation, duplicate warning, trigram search); ID numbers encrypted. | **M** Guest merge, and OTA alias e-mail handling (OTAs often relay masked e-mails). |
| At-risk OTA bookings, reconfirmation, guarantee-by-deposit | **I** / **P** | `at_risk`, `guarantee_deadline`, reconfirmation. The PayFast payment link is still pending its documentation. | Directly relevant: Sunset's dominant OTA problem is unpaid cancellations (Phase 0 `09` §4.8, §4.18). |
| Corporate bookings | **I** | Companies, credit limits, AR, ageing, rate proposals, bill-to-company, quotations → reservations. | Corporate becomes a "channel" for reporting only. |
| Group bookings | **I** | Blocks, pickup, rooming list, master bill (`0074`, `0078`, `0079`). | — |
| Calendar views (rack, availability) | **I** | Rack / tape chart API and screen (Slice 7, 11, 38); availability per type and night (`getAvailability`). | **M** A rates-and-availability *grid* (room type × date with price, availability and restrictions) for bulk editing, which is the core channel-manager screen. |

### Money
| Area | Status | Evidence | Notes |
|---|---|---|---|
| Billing (folio ledger) | **I** | Append-only postings, closed business dates frozen at database level, nightly room posting, tax engine, invoices with gapless numbers. | — |
| General ledger | **I** | Double-entry chart of accounts, automatic postings from the PMS, bank reconciliation, suppliers, year-end (`0063`–`0073`, `finance/finance.ts`, `finance/pms-posting.ts`). It already has *OTA receivables* (1210), *commission payable* (2020) and *OTA commission* (5120), and a folio transfer to an OTA (`OTA_TRANSFER`). | The channel accounting in I posts to these accounts; no new ledger is needed. |
| Customer payments | **I** (offline tenders) / **M** (online) | Cash, card slip, wallet, bank transfer (second-person verification); payment accounts registry. No online gateway yet (PayFast pending). | OTA virtual cards (VCC) need a PCI-scoped approach (J §J.6). |
| Refunds | **I** | Capped at what was paid; finance approval (commit `241607d`). | — |
| OTA commission | **I** | `commission_rate` (per source, effective date, `WE_PAY` / `THEY_DEDUCT`, base room or room+extras), `commission_accrual` on completed stays, settlements (`0077`). | **M** Commission on cancellation and no-show fees; commission captured at the moment of import. |
| OTA statements / payout matching | **I** | `ota_statement` with row-level match statuses (MATCHED, DIFFERS, NOT_FOUND, AMBIGUOUS, …) (`0081`, `finance/ota-statements.ts`). | Good basis for Part 11's commission reconciliation. Needs an import adapter per OTA file format. |
| OTA receivables (fees the OTA owes) | **I** | `ota_receivable` with an append-only event log (`0015`). | — |
| Payment collector model (Hotel Collect vs OTA Collect / merchant / VCC) | **M** | Only `guarantee_type = 'OTA_PREPAID'`. | I §I.2 defines the two accounting flows. |

### Operations
| Area | Status | Evidence |
|---|---|---|
| Housekeeping | **I** | Tasks, attendant flow, inspection, board (`0010`, Slice 9). |
| Maintenance | **I** | Work orders take rooms out of order; someone other than the person who did the work checks it (`0017`, `0030`, `0037`). |
| Night audit | **I** | Resumable steps, immutable daily snapshot, compare-and-set date roll (`night-audit.service.ts`). |

### Guest-facing and integrations
| Area | Status | Evidence | Notes |
|---|---|---|---|
| Booking engine (public search → hold → pay → confirm) | **M** | There is no public availability or booking endpoint. Public routes are limited to existing-booking links (`guest-portal`), quotations, rate proposals, guest app sign-in, media, the MCP server and OAuth. | Phase 1 of the roadmap. |
| Website integration | **P** | The MCP server lets an approved outside app (the voice agent) read availability and prices and leave a callback (`mcp/tools.ts`, `0088`). Read-only. | It proves the "public read API" pattern: scoped OAuth, per-branch scope, hashed keys. |
| Mobile apps | **P** | Staff and guest apps are installable PWAs (`docs/mobile-apps.md`). There is no native app and no booking from the guest app. | The booking APIs must serve the PWA and future native apps alike. |
| Guest self-service on an existing booking | **I** | Date changes requested by the guest (`guest-portal/changes.ts` calls `modifyIn` after staff approval), pre-check-in, room service, problem reports. | — |
| Notifications | **P** | E-mail via SES (`mail/`), message templates with WhatsApp click-to-chat (`messages/`), owner digest. No WhatsApp Business API, no SMS, no push. | Part 17. |
| Reporting | **I** | Management overview, pace/pickup (`booking_snapshot`), forecast, lost business (`quote_denial`), revenue by source, CSV exports, scheduled reports (`0051`). | **M** Connectivity reports; net-of-distribution-cost revenue by channel uses `source_commission` and can be extended. |

### Distribution-specific capabilities (the subject of this engagement)
| Capability | Status |
|---|---|
| Channel catalogue / connection / credentials | **M** |
| Room and rate mapping (+ validation gate, versioning) | **M** |
| Outbound ARI (availability, rates, restrictions) | **M** (blocked by AUD-D01) |
| Inbound reservations (new / modify / cancel), raw event store, de-duplication | **M** (blocked by AUD-D02, AUD-D04) |
| Acknowledgements to channels | **M** |
| Reconciliation (bookings and ARI) | **M** (invariant checker reusable) |
| Connection health and monitoring | **M** |
| iCal import/export | **M** |
| Channel allotments and buffers | **M** |
| Oversold worklist and walk procedure | **M** |
| Booking engine | **M** |
| OTA commission and statements | **I** |

---

## B.3 Defects and risks found

| ID | Severity | Category | Finding | Consequence | Fix (where in the plan) |
|---|---|---|---|---|---|
| AUD-D01 | **Critical** (for distribution) | Inaccurate availability on channels | Outbox never relayed; no backoff; no retention. | No ARI can leave Stay360; `outbox_event` grows forever. | K Phase 1, task P1-03 |
| AUD-D02 | **High** | Duplicate bookings | `external_ref` not unique per channel and property. | The same OTA booking can be entered twice, taking two rooms and sending two deposit requests; statements match ambiguously. | K Phase 1, task P1-01: clean-up report, then unique index |
| AUD-D03 | **High** | Inaccurate availability | Options expire only at the night audit. | Rooms stay unsellable after the hold should have ended; channels would receive understated availability. | K Phase 1, task P1-02: expiry worker every minute |
| AUD-D04 | **High** | Duplicate / missing bookings | No import path: always re-prices and rejects when sold out. | Staff today copy OTA bookings at Stay360 prices (folio and commission differ from the OTA's figures), and cannot record an oversold OTA booking without raising the overbooking limit. | K Phase 2, `importExternal()` |
| AUD-D05 | Medium | Missing financial records | No payment-collector model (Hotel Collect vs OTA Collect, VCC). | An OTA-prepaid booking looks like an unpaid folio at check-out, or a guest is charged for a stay the OTA already collected. | I §I.2 |
| AUD-D06 | Medium | Inaccurate availability | `source` / `channel` CHECK enums; Expedia, Trip.com etc. collapse into `OTA_OTHER`. | Commission rates, receivables and reports cannot tell OTAs apart within "other". *Closed 2 January 2027: a list of booking sources per business (migration 0205).* | F §F.3.4 |
| AUD-D07 | Medium | Missing financial records | Commission accrues only at check-out; nothing for cancellation or no-show fees that OTAs commission. | Commission costs understated. | I §I.4 |
| AUD-D08 | Low | Operability | Single API process runs timers in-process (`owner-digest.ts`). No worker tier. | With 2+ API replicas, timers run twice. Workers need leader election or queue ownership. | F §F.2 |
| AUD-D09 | Low | Inaccurate availability | `recomputePhysical()` and `ensureHorizon()` count `room.status='ACTIVE'` without regard to a room's go-live or retire *date*. | A room retired "from next month" cannot be modelled; retiring removes it from all future nights at once. | Backlog (F §F.3.2 `effective_from`) |
| AUD-D10 | **High** (for distribution) | Inaccurate availability | Group block create, resize, pick-up and release publish no `InventoryChanged` (`reservations/groups.ts`). | Channels keep selling rooms a group already holds. | K Phase 1, task P1-04: emit from inside `InventoryService`, so no caller can forget |
| AUD-D11 | Low | Inaccurate availability | `front-desk.service.ts:403` updates `inventory_day.reserved` directly for past nights when an in-house guest changes room type. | Harmless today (past nights only), but it breaks the single-writer rule that the movement ledger (F §F.3.3) depends on. | K Phase 1, task P1-04: move it into the service |
| AUD-D12 | **High** (decision conflict, not a code fault) | Data location | Phase 0 decision D-16 excludes hosting in India and chooses a Middle-East region. Both AWS deploy workflows use `ap-south-1`, which is **Mumbai** (`deploy-aws-production.yml:56`, `deploy-aws-staging.yml:49`). The region of the database and backups cannot be seen from this repository. | Guest data, including identity documents, may be stored in a country the owner ruled out. | Owner confirms the region in the AWS console, then decides (N-15) |

**Tenant data leakage:** no defect found. RLS is forced, composite foreign keys prevent cross-tenant references, and a test proves the context does not leak between pooled transactions. The new risk comes with **channel credentials and inbound webhooks**: an inbound message carries an *external* property id. Resolving it to the wrong tenant would write one hotel's booking into another's inventory. F §F.6.2 and J §J.2 specify the resolution rule (connection lookup by provider + external property id under a platform role, then switch into that tenant's context, which must exist exactly once), with a dedicated test suite (L, TC-ISO-*).

---

## B.4 Reuse map

| Brief's logical entity | Existing table / code to reuse | Action |
|---|---|---|
| `property`, `building`, `room_type`, `room_unit` | `property`, `building`, `floor`, `room_type`, `room` | Reuse; add `room_type.inventory_mode` (`POOLED` / `UNIT`) for vacation rentals. |
| `inventory_pool`, `inventory_day` | `inventory_day` (pool = property × room type) | Reuse; add channel allotment columns via a child table, not new counters on the hot row. |
| `inventory_adjustment` | `room_block`, `inventory.overbook` changes, audit | Add `inventory_movement` (append-only). |
| `inventory_block` | `room_block` (OOO/OOS), `group_block`/`group_block_night` | Reuse; allotments = group blocks with `kind = ALLOTMENT`. |
| `reservation`, `reservation_room`, `reservation_night`, `reservation_event` | `reservation`, `reservation_room`, `stay_night`, `reservation_history` | Reuse as they are. |
| `reservation_hold` | `reservation.status='OPTION'` + `held` | Reuse for staff options; add `booking_hold` for web checkout (no guest record yet) (F §F.3.5). |
| `rate_plan`, `rate_calendar`, `rate_restriction` | `rate_plan`, `rate_base`/`rate_season`/`rate_override`, `rate_restriction`, `rate_change` | Reuse; add `channel_rate_rule`, floors/ceilings. |
| `channel`, `channel_connection`, `channel_*_mapping`, `channel_sync_*`, `channel_webhook_event`, `channel_reconciliation`, `channel_error` | — | New (F §F.3). |
| `booking_payment` | `folio_posting` / payments | Reuse; add `payment_collector` on reservation and a VCC record. |
| `channel_commission`, `channel_payout` | `commission_rate`, `commission_accrual`, `commission_settlement`, `ota_statement`, `ota_receivable` | Reuse; extend. |
| `guest`, `notification`, `audit_event` | `guest`, `message_*`/`email_*`, `audit_log` | Reuse. |

**How much is reused.** As a rough judgement from the table above (not a measurement), a little over half of the logical model the brief lists already exists and is in use. The new work is concentrated in the channel layer, the booking engine and the worker tier.
