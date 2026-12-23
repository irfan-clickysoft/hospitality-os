# Deliverable L — QA and Acceptance Test Plan

What must be proven, how, and with which numbers. Requirement IDs come from E, workflows from H.

---

## L.1 Levels of testing

| Level | What it proves | Tools | Runs |
|---|---|---|---|
| **Unit** | Price rules, rounding, tax split, date handling, state machines, error classes | vitest (in use) | Every commit |
| **Integration** | Each service against a real PostgreSQL 16 with row-level security forced | vitest + test database (in use) | Every commit |
| **Contract** | Our adapter and the provider agree on every message shape | Recorded provider messages, checked against the zod schemas; weekly run against the provider's test system | Every commit; weekly live |
| **Concurrency** | Counts stay right when many act at once | 20–200 parallel transactions, real database | Every commit (short), nightly (long) |
| **End to end** | A person can do the job in the browser, in English and Urdu, on a phone | Playwright | Before each release |
| **Load** | The targets in §L.6 hold at 10 times today's volume | Load generator against staging | Before each phase ends |
| **Security** | Isolation, permissions, webhooks, secrets | Automated suite (§L.5) plus outside penetration test | Every commit; before Phase 3 |
| **Outage** | Nothing is lost when a part fails | Provider simulator with faults (§L.2) | Nightly |
| **Recovery** | A restored system becomes correct again | Rehearsal on staging | Before Phase 3, then twice a year |

**Rules.** Tests use invented guests, never production data. A failing test is fixed or the feature waits; it is not skipped. Every defect found in production gets a test first, then the fix.

---

## L.2 The provider simulator

A small service that behaves like the provider and the OTAs behind it. It lets the team test situations no real OTA will produce on request.

**It can:** accept rooms, prices and availability and keep what it was told · create, change and cancel bookings · deliver webhooks once, several times, late, in the wrong order or never · answer 429 with `Retry-After`, 401, 422, 500, or nothing · accept a message and apply it later, or never · sell a room at the same moment as another channel · change or delete a room or rate · report its state for comparison.

**Fault run.** 24 hours, 20 hotels, 5,000 bookings, 3% of all messages lost, doubled, delayed or refused, and three outages of 10 to 180 minutes. **Pass:** afterwards every count equals a manual rebuild, every channel shows what Stay360 calculates, no booking is missing or doubled, and every oversell has a case.

---

## L.3 The 20 mandatory scenarios

The brief's list, in its order. "Counts right" means the nightly consistency check finds no difference (CHM-INV-013).

### TC-01 Two guests want the last room
**Start:** 1 Executive left on 28 December. **Do:** the website confirms and an OTA booking arrives in the same second; repeat 200 times with random timing. Then 12 website guests confirm the last 3 rooms.
**Expect:** website against website: exactly as many bookings as rooms, the others see "just taken" with alternatives. Website against OTA: if the website was first, the OTA booking is still recorded and opens an oversell case; if the OTA was first, the website guest is refused and not charged. Counts right. *CHM-INV-002, RES-004 · WF-16, WF-12*

### TC-02 The same booking arrives twice
**Do:** deliver one new booking 10 times: in a row, in parallel, by webhook and by timed read, with the same and with a new event id. A receptionist then types the same OTA reference.
**Expect:** one booking, one room taken, one acknowledgement recorded. The receptionist gets "This booking is already here" with a link. *CHM-RES-002, RES-013, SYNC-010 · WF-12*

### TC-03 A Booking.com booking reduces availability
**Start:** 2 left, published to Booking.com, Agoda and the website. **Do:** Booking.com sells 1.
**Expect:** the website shows 1 at once. Agoda is sent 1 within 60 s (95%). Booking.com is sent 1 as well only if its last known figure differs. *CHM-INV-001, SYNC-001…003 · WF-12, WF-09*

### TC-04 An Agoda booking reduces availability
As TC-03 with the channels exchanged, and with a buffer of 1 on Booking.com.
**Expect:** Booking.com receives 0; the website still sells 1. *CHM-INV-010*

### TC-05 A direct booking reduces OTA availability
**Do:** the website holds a room; the guest pays; a second guest's hold expires.
**Expect:** the count falls at the *hold*, not at payment, and OTAs are told. After expiry the room returns within 60 s and OTAs are told again. *CHM-INV-005, BE-003 · WF-16*

### TC-06 A receptionist blocks a room while updates are waiting
**Start:** provider unreachable, 3 changes waiting. **Do:** block a room, unblock it, block it again; the provider returns.
**Expect:** the block takes effect at the desk at once and is not delayed by the outage. The channel receives **one** message with the final number. *CHM-SYNC-002, 003, 007, INV-007 · WF-18*

### TC-07 A cancellation gives the room back
**Do:** an OTA cancels a 3-night booking; the cancellation is delivered twice.
**Expect:** 3 nights returned once; every other channel is told; the channel's fee is recorded, not the hotel's own. A cancellation for a guest in the house is not applied and raises a critical alert. *CHM-RES-007 · WF-14*

### TC-08 Dates are changed
**Do:** 28–31 Dec becomes 30 Dec–2 Jan. 1 January is full. Room 201 is taken on 1 January.
**Expect:** 28 and 29 are free again, the new nights are taken in the same transaction, 1 January opens an oversell case, room 201 is released from the booking with a task for the desk, new prices replace old. No moment exists in which another transaction sees half of the change. *CHM-RES-006 · WF-13*

### TC-09 A price update fails on one channel
**Do:** change 6 nights on 3 channels; Agoda refuses 2 nights.
**Expect:** the other channels are updated; Agoda keeps the old price for those 2 nights; *Sync problems* shows one entry with one action; the message says "Agoda refused 2 nights". The refusal is not retried by itself. *CHM-SYNC-004, UX-003 · WF-10*

### TC-10 The channel's interface is down
**Do:** 3 hours without an answer; 200 changes and 2 new bookings meanwhile.
**Expect:** front desk speed unchanged. After 5 failures sending stops and the screen names the provider as the cause. After 60 minutes a critical alert lists the nights at risk. On return the bookings are imported **before** availability is sent, and the channel equals Stay360 without any manual step. *CHM-SYNC-007, 008, 011 · WF-20*

### TC-11 An old message arrives after a newer one
**Do:** deliver revision 3, then 2, then 1; also a cancellation before the booking it cancels.
**Expect:** revision 3 stands; 2 and 1 are marked *superseded*. The booking that arrives after its cancellation stays cancelled and takes no room. *CHM-RES-005*

### TC-12 A rate plan is mapped wrongly
**Do:** try to activate with (a) an unmapped open rate, (b) breakfast mapped to room-only, (c) a guest limit that differs, (d) a currency that differs, (e) no price in the next 30 days. Then map a live rate wrongly and correct it.
**Expect:** (a), (c), (d) and (e) block activation; (b) shows a warning that must be confirmed by name. The correction creates a new version, sends the difference, and the old version can be restored. *CHM-MAP-002…005 · WF-08*

### TC-13 The connection ends while a booking is being processed
**Do:** press *Disconnect* while a new booking is between "stored" and "saved"; then let another arrive 20 hours later.
**Expect:** both are saved. The connection becomes *Disconnected* only after 48 h and with nothing in quarantine. Nothing is sent after that. *CHM-OTA-005 · WF-24*

### TC-14 Currencies and rounding
**Do:** (a) sell PKR 12,345 plus 15% tax to a tax-inclusive channel rounding to the nearest 10; (b) import a 3-night booking totalling PKR 40,000.00; (c) send USD prices with an exchange rate 49 hours old.
**Expect:** (a) 12,345 × 1.15 = 14,196.75 → **14,200** sent. (b) nights of 13,333.33, 13,333.33 and 13,333.34 add up exactly. (c) nothing sent, alert raised. No calculation uses floating-point numbers. *CHM-RATE-005, 009, 010*

### TC-15 Time zones and clock changes
**Do:** hotels in Karachi, London and New York; bookings across the night the clocks change; a booking made at 23:30 UTC; a late arrival after midnight before the night audit; same-day cut-off at 18:00 local time.
**Expect:** the number of nights never changes with the clock; each night belongs to the hotel's own business date; the cut-off follows local time. *CHM-RATE-003 · F §F.11*

### TC-16 A payment is reported twice
**Do:** the payment company sends "paid" 5 times, once after the hold has expired and the room is gone.
**Expect:** one payment posted; one booking or one full refund, never both, never neither. *CHM-PAY-008, BE-004 · WF-16*

### TC-17 A payout is reconciled
**Do:** load a statement with 40 bookings: 36 match, 2 differ, 1 is unknown, 1 was settled last month. Load the same file again.
**Expect:** exactly those groups; nothing is posted before a second person approves; the example in I §I.2 ends with the OTA account at zero; the second upload is refused. *CHM-PAY-006, 007 · WF-22, WF-23*

### TC-18 One tenant tries to reach another
The suite in §L.5. *CHM-INV-015, OTA-004, SEC-001…005*

### TC-19 A bulk price change without permission
**Do:** a receptionist calls the bulk endpoint directly; a revenue manager submits +45% and approves it with the same account; someone applies a preview after prices have changed; someone goes below the floor.
**Expect:** 403 and an audit entry; self-approval refused; "Preview again"; nights below the floor are left out and listed. Nothing reaches a channel in any case. *CHM-RATE-006…008, SEC-001 · WF-10*

### TC-20 Recovery replay
**Do:** restore a copy that is 5 minutes old, with 4 OTA bookings and 1 direct booking made in those minutes; follow J §J.11.
**Expect:** no message leaves before step 7; the 4 OTA bookings return once each; the direct booking is found from its confirmation; oversells have cases; every channel equals Stay360 at the end. The time taken is written down. *CHM-SYNC-008, 010*

---

## L.4 Further tests

| Area | Tests |
|---|---|
| **Overbooking** (WF-19) | A case cannot be closed while the night is short · escalation after 30 min · costs required |
| **Unmapped room** (WF-12) | Quarantine, protective hold, critical alert, then mapping it completes the booking |
| **No-show** (WF-15) | Deadline shown; commission follows waived or charged; late arrival is reinstated |
| **Health** | Each of the eight statuses is reached and left by its rule in F §F.3.8 |
| **Alerts** | One problem, one alert; escalation on time; an outage across hotels raises one platform alert |
| **Emergency stop** | Nothing leaves within 10 s; bookings keep arriving |
| **Booking page** | Slow 3G, keyboard only, screen reader, Urdu layout; a price changed in the browser is ignored |
| **Consent** | No marketing message without consent, none to a masked address, opt-out works at once |
| **iCal** (Phase 3) | Only `UNIT` rooms; "delayed" label shown; wrong files refused |
| **Migration** (WF-25) | 34 existing bookings recognised, none doubled; way back works |
| **Take-over of a larger hotel** (LH-03) | Run twice, nothing doubled · a refused row names its reason · sums of company balances and open bills equal the old system's · a room type sold out in the file becomes a visible case, never a lost booking |
| **Door locks** (LH-04) | Program off, encoder missing, job older than 60 s: check-in completes, a task appears · a room move ends the old card · a program of hotel A cannot fetch a job of hotel B |
| **On-request items** (LH-06 to LH-09) | Removed staff lose access within 15 min · the same call sent twice is charged once · two events in one hall at one time are refused · a travel-agent booking passes TC-02, 08 and 11 |
| **Regression** | All existing API test files stay green. Staff booking, night audit and folio behave as before. |

---

## L.5 Tenant and property isolation (`TC-ISO`)

Two tenants, A and B; A has two hotels, A1 and A2. **Every one must pass on every build. A single failure stops the release.**

| ID | Attempt | Expected |
|---|---|---|
| TC-ISO-01 | User of A reads, changes or lists each new channel table of B, through the API and in the database | Not found / zero rows |
| TC-ISO-02 | User with access to A1 opens a connection, alert, oversell or report of A2 | Not found |
| TC-ISO-03 | A message names a property id nobody owns | Stored, unroutable, no tenant changed |
| TC-ISO-04 | Tenant B registers an external property id that A already uses | Refused; the message does not say who has it |
| TC-ISO-05 | Message with A's route but B's external id inside the body | Transaction aborted, security alert |
| TC-ISO-06 | 1,000 mixed messages for A and B on one worker with shared database connections | Each lands in its own tenant; no context left behind |
| TC-ISO-07 | An encrypted credential of A copied into B's row | Cannot be decrypted |
| TC-ISO-08 | B replays, retries or skips a job of A by guessing its id | Not found |
| TC-ISO-09 | B's website key asks for A's rooms; A's key used from an unlisted website | Refused |
| TC-ISO-10 | Platform administrator opens a booking without the owner's approval | Refused and recorded |
| TC-ISO-11 | A hold token or booking link of A used with B's key | Not found |
| TC-ISO-12 | New tenant table without forced row-level security | Build fails (schema lint, in use) |

---

## L.6 Service targets

**What Stay360 controls and what it does not are measured and shown separately.** The product never promises the second group.

### Stay360's own targets (per calendar month)

| Target | Value | Measured by |
|---|---|---|
| Staff API available | 99.9% | Existing Phase 0 target |
| Booking page available | 99.9% | Outside check every minute |
| Change recorded → accepted by the provider | 95% in 60 s, 99% in 5 min, while the provider is answering | `channel_sync_job` |
| Stop-sell → accepted by the provider | 95% in 15 s, same condition | `channel_sync_job` |
| Booking received by Stay360 → saved and visible | 95% in 60 s, 99.5% in 5 min | `channel_inbound_event` |
| Expired hold → room back on sale | 99% in 60 s | `booking_hold` |
| Counts correct at the nightly check | 100% of nights | Consistency check |
| Bookings lost | 0 | Daily comparison |
| Duplicate bookings | 0 | Unique index and daily comparison |
| Critical alert → named person | 99% in 5 min | `channel_alert` |
| Search / rack / create a booking | 95% under 500 / 700 / 800 ms | Existing Phase 0 targets |
| Data loss after a disaster / back in service | 5 min / 1 h within the region, 4 h if the region is lost | Rehearsal; existing Phase 0 targets |

### Watched, not promised

| Measure | Who controls it | Used for |
|---|---|---|
| Provider accepted → visible on the OTA | Provider and OTA | Choosing a buffer; sampled by a person monthly |
| Booked on the OTA → received by Stay360 | OTA and provider | Alert if the median passes 5 min |
| **Provider's availability** | Provider | **Target 99.5% a month, measured by our probe.** Missed for two months in a quarter → review of the provider (D §D.7) |
| OTA outages | OTA | Notice to hotels |

The target values are proposals. Confirm them against the measurements of the trial (P0-02) and the first pilot month.

---

## L.7 Load

| Situation | Volume | Pass |
|---|---|---|
| Today × 10 | 30 hotels, 300 rooms, 4 channels each | All targets above |
| Phase 4 | 200 hotels, 4 channels | All targets; under 50% of the provider's 600 requests a minute |
| Phase 5 | 1,000 hotels, 4 channels | All targets with more workers, no redesign |
| New Year price change | 200 hotels change 365 nights within 10 min | Done within 30 min; stop-sells still go first |
| Booking page peak | 50 searches and 5 holds a second | 95% of searches under 500 ms |
| **One hotel with 250 rooms** (track of K §K.11) | 60 staff signed in; 80 check-outs and 80 check-ins within two hours; 4 channels | All targets of §L.6; night audit within 30 minutes |

---

## L.8 Gates

**Every release:** all automated tests green · isolation suite green · no open critical or high security finding · way back written · hotel told about changes staff will see.

| Before | Also required |
|---|---|
| **Booking page on** (Phase 1) | TC-01, 02 (typed reference), 05, 15, 16 · 14 days without a count difference · 5 hotel staff complete a booking without help |
| **Phase 2 accepted** | TC-01 to TC-16, 18, 19, 20 against the simulator (17 with sample statements) · fault run · provider certification · penetration test · rehearsals |
| **First live channel** | Watch-only week with every booking matched · test change seen in the extranet · emergency numbers at the desk · oversell procedure practised once |
| **Next hotel or channel** | 14 days live without an oversell caused by Stay360 and without a wrong price |
| **Phase 3 accepted** | K §K.6 acceptance over 30 days · TC-17 with a real statement |

### Acceptance by the hotel

The GM signs after staff have done these without help: find an OTA booking and say whether to collect money · stop selling a night · read why a channel is not updating · handle an oversell drill · change a weekend's prices with approval · find what a channel earned after commission.

---

## L.9 Requirements and where they are proven

| Requirements | Proven by |
|---|---|
| CHM-INV-001…003 | TC-01, 03, 05; existing tests |
| CHM-INV-004 | TC-01 and iCal tests with a `UNIT` type |
| CHM-INV-005…008 | TC-05, 06; group-block event test (AUD-D10) |
| CHM-INV-009 | Allotment release test (Phase 4) |
| CHM-INV-010, 011 | TC-04; the worked examples in F §F.4 as tests |
| CHM-INV-012…015 | Movement rows re-add to the counter; nightly check; TC-18 |
| CHM-RATE-001, 002, 011 | Existing tests |
| CHM-RATE-003…010 | TC-09, 12, 14, 15, 19 |
| CHM-RATE-012, 013 | A suggestion without approval changes nothing (Phase 5); package price tests (Phase 4) |
| CHM-OTA-001…009 | TC-12, 13, 18; iCal tests; "add a channel with a catalogue row only" test |
| CHM-MAP-001…006 | TC-12; room deleted on the channel (simulator) |
| CHM-SYNC-001…011 | TC-03, 06, 09, 10, 20; health tests |
| CHM-RES-001…010, 013 | TC-01, 02, 07, 08, 11; unmapped-room tests |
| CHM-RES-011, 012 | No-show tests; warning shown when staff change an OTA booking |
| CHM-BE-001…011 | TC-01, 05, 16; booking-page tests; abuse tests |
| CHM-PAY-001…008 | TC-16, 17; card-number pattern test |
| CHM-RPT-001…004 | One data set with results calculated by hand; TC-ISO-02 |
| CHM-UX-001…006 | End-to-end tests per role, phone and Urdu; staff trial |
| CHM-NOT-001…005 | Alert and consent tests |
| CHM-SEC-001…005 | TC-18, 19; each cell of the table in J §J.1 as a test |
| CHM-LRG-001…008 | Load test with 250 rooms (§L.7); take-over, lock, sign-in, telephone and event tests (§L.4); a night call-out drill |
