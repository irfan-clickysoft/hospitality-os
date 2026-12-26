# Deliverable I — Financial and Commission Integration

**Starting point:** Stay360 already has a double-entry ledger that posts from guest bills, an *OTA receivables* account, commission accruals and settlements, and OTA statement matching (B). This deliverable adds the one thing missing: **knowing who collected the guest's money.** No new ledger is needed.

⚖ marks a treatment that a licensed local accountant or tax adviser must confirm before go-live.

---

## I.1 Payment models

| Model | Who collects | Example | Guest's bill in Stay360 | Phase |
|---|---|---|---|---|
| Pay at property | Hotel | Booking.com in Pakistan, as Sunset reports it | Guest owes the full amount | Exists |
| OTA collects, pays out | Channel | Airbnb; Agoda Collect | Guest owes only extras; the OTA owes the stay | 2–3 |
| OTA collects, virtual card | Channel | Booking.com or Agoda where offered | As above; the hotel charges the card | 3 |
| Merchant of record (net rate) | Channel | Wholesalers such as Hotelbeds | OTA owes the **net** contract rate; the hotel does not see the guest's price | 4 |
| Online payment | Hotel | Website through PayFast | Advance held until the stay | 1 |
| Partial advance | Hotel | First night as a deposit | Advance plus balance at the desk | Exists; online in 1 |
| Bank transfer | Hotel | Transfer with a deadline | Advance after a second person verifies it | Exists |
| Corporate credit | Company | Contract companies | Moves to the company account | Exists |
| Cash | Hotel | Walk-ins | Cashier shift | Exists |

**Rule:** every channel booking carries `payment_collector` = `PROPERTY`, `CHANNEL` or `SPLIT`. It comes from the channel's message when stated, otherwise from the connection's setting. If neither says, the import raises a warning and treats it as `PROPERTY`, because wrongly assuming the hotel was already paid loses money silently.

---

## I.2 Hotel Collect and OTA Collect: sample entries

**Example:** 3 nights at PKR 15,000 = 45,000 before tax. Tax 15% = 6,750. Guest total **51,750**. Commission 17% of the room price = 7,650. *(17% is only an illustration.)*

**In both cases, the night audit posts each night**, three times 17,250:

| Entry | Debit | Credit |
|---|---:|---:|
| 1250 Guest ledger | 51,750 | |
| 4010 Room revenue | | 45,000 |
| 2140 Taxes | | 6,750 |

**In both cases, commission is accrued at check-out:**

| Entry | Debit | Credit |
|---|---:|---:|
| 5120 OTA commission | 7,650 | |
| 2020 Accrued expenses (commission) | | 7,650 |

### Case A. Hotel Collect (the hotel pays commission later)

| Event | Debit | Credit | Amount |
|---|---|---|---:|
| Guest pays cash at check-out | 1010 Cash | 1250 Guest ledger | 51,750 |
| OTA's monthly invoice paid by bank | 2020 Accrued | 1100 Bank | 7,650 |

### Case B. OTA Collect (the OTA pays out net)

| Event | Debit | Credit | Amount |
|---|---|---|---:|
| Check-out: stay moves from the guest to the OTA (`OTA_TRANSFER`) | 1210 OTA receivables | 1250 Guest ledger | 51,750 |
| Payout arrives | 1100 Bank | 1210 OTA receivables | 44,100 |
| Commission the OTA kept | 2020 Accrued | 1210 OTA receivables | 7,650 |

The OTA's account returns to zero: 51,750 − 44,100 − 7,650 = 0. Anything left over is a difference to explain (§I.5).

**The front desk must see "Paid to Agoda, do not collect"** on a Case B booking. Extras such as laundry stay on the guest's own bill.

⚖ Who must charge and pay the 6,750 tax when the OTA collects, and whether commission can carry input tax, must be confirmed for Sindh and for Islamabad.

### Other events

| Event | Entry | Note |
|---|---|---|
| Virtual card charged on the hotel's terminal | Dr 2130 Card clearing / Cr 1210 | Never charge before the activation date the OTA gives |
| Bank settles that card, less its fee | Dr 1100 + Dr 5130 Bank charges / Cr 2130 | Built: Finance → Card settlements (see payfast.md, "When PayFast pays out") |
| Website payment before arrival | Dr 2130 / Cr 2100 Booking advances | A liability until the stay |
| Advance used at the stay | Dr 2100 / Cr 1250 | |
| Refund of an advance | Dr 2100 / Cr 2120, then Dr 2120 / Cr bank or gateway | Through the existing refund approval |
| Payout in another currency | Dr 1100 at the bank's rate / Cr 1210 at the booked rate | Difference to a new *Exchange gain/loss* account ⚖ |
| Tax withheld from a payout | Dr 1310 / Cr 1210 | ⚖ Account 1310 is named *Prepaid Expenses* in the standard chart; confirm the mapping |
| Chargeback on a website payment | Dr 1250 (debt re-opened) / Cr 2130 | Write-off needs approval and a *Bad debts* account, which the chart lacks today ⚖ |
| OTA refunds the guest and reduces the payout | Reverse the charge on the guest's bill; the receivable falls with it | Only with a reason and approval |

---

## I.3 Amounts kept for each external booking

| Field | Meaning | Source |
|---|---|---|
| Gross | What the guest pays, with taxes and fees | Channel message |
| Room net of tax | Gross − taxes − fees | Channel message, or calculated from approved rates |
| Taxes, fees | Listed separately | Channel message |
| Expected commission | Channel's figure if sent; otherwise rate × base | Channel, or `commission_rate` |
| Expected payout | Gross − commission − withholding (OTA Collect only) | Calculated |
| Actual payout, date, reference | From the statement or bank | Statement matching |
| Deductions | Commission, withholding, promotions, adjustments, chargebacks, one row each | Statement |
| Exchange rate | Rate, source, date | `fx_rate` |
| Reconciliation status | `NOT_DUE · EXPECTED · MATCHED · DIFFERS · OVERDUE · SETTLED · DISPUTED` | Calculated |

Channex sends a commission amount only for Booking.com and Airbnb (C §C.6). For Agoda, Expedia and others, Stay360 uses the hotel's own rate and marks the figure **estimated** until the statement arrives.

---

## I.4 Commission rules

1. **Rate:** per property, source and start date, on room only or room plus extras, before tax. Exists today.
2. **When:** expected at import; accrued at check-out. Exists for check-out.
3. **Shortened or extended stays:** the accrual follows the nights actually charged. If the OTA bills the original booking, the difference appears in statement matching.
4. **Cancellations and no-shows (new):** commission is accrued only when the hotel actually charges a fee, and only if the rate's new setting *commission applies to fees* is on.
5. **Booking.com no-shows have a deadline.** Its help page says no commission is charged if the no-show is marked in the extranet **within 48 hours of the planned check-out date** and the fee is waived; otherwise full commission applies (C [B14], an older page to re-check). Stay360 creates a task on the no-show day, reminds after 24 hours, and shows the money at stake.
6. **Overbooked guests who are moved:** Booking.com says it may charge commission *and* ask the hotel to cover relocation costs (C [B15], older page). Both go on the oversell case.
7. **Direct bookings** carry no commission. Payment fees are recorded so the comparison between channels is fair.

---

## I.5 Reconciliation

```mermaid
flowchart LR
  B[Booking imported<br/>expected commission + payout] --> C[Check-out<br/>accrual, OTA receivable]
  C --> S[Statement or payout file<br/>uploaded or fetched]
  S --> M{Match by reference,<br/>then name + dates}
  M -->|equal| OK[Matched → settle]
  M -->|differs| D[Difference with a reason]
  M -->|not in Stay360| N[Missing booking → investigate]
  C -->|expected date + 7 days| O[Overdue → task]
```

**Monthly close, per property and channel:**

1. Load the statement. Stay360 matches the rows (exists).
2. Work the differences. Each gets a reason: *shortened stay, no-show waived, wrong rate, promotion, currency, OTA error, our error*.
3. Differences up to PKR 500 or 1% (a setting, whichever is lower) may be accepted together. Larger ones need a person and a note.
4. Dispute what is wrong with the OTA before its deadline; the row becomes *Disputed*.
5. A second person approves the settlement. It posts to the ledger.

**Monthly commission report:** bookings, nights, room revenue, commission expected, billed and paid, difference, effective commission %, payouts expected and received, overdue, disputed. Per channel and property, with every number opening the bookings behind it.

---

## I.6 Rate parity

**Facts.** In the European Economic Area, Booking.com's own compliance report says it removed its parity requirements, and a European Commission factsheet of 28 September 2026 confirms that hotels there may set prices freely [1][2]. **No source was found that says which rules apply in Pakistan.** Assume a clause may exist until the contract is read (C Q8).

**What Stay360 does:** shows the website price beside each channel price; warns when they differ by more than a chosen percentage; changes nothing by itself. Members-only and phone prices are kept out of public feeds. The owner decides (decision N-13).

---

## I.7 KPI formulas

One formula and one source each. "Existing" means the night audit or a report already calculates it this way.

| KPI | Formula | Source |
|---|---|---|
| Occupancy | Rooms sold ÷ (active rooms − out of order) | `daily_property_stats`, existing |
| ADR | Room revenue before tax ÷ rooms sold | Existing. Room revenue = room + room extras − room discounts |
| RevPAR | Room revenue before tax ÷ available rooms | Existing |
| Net ADR | (Room revenue − commission − payment fees) ÷ rooms sold | New |
| Net RevPAR | (Room revenue − commission − payment fees) ÷ available rooms | New |
| Channel share | Channel room nights ÷ all room nights | Existing report, extended |
| Effective commission % | Commission accrued ÷ room revenue of the same stays | New. Replaces the estimate in *Commission and net revenue* when accruals exist |
| Channel cost % | (Commission + payment fees + relocation costs) ÷ room revenue | New |
| Cancellation rate | Bookings cancelled ÷ bookings created, by creation month | New |
| Lost to cancellation | Nights cancelled within 7 days of arrival and not resold ÷ nights cancelled within 7 days | New |
| No-show rate | No-shows ÷ expected arrivals | Existing counts |
| Lead time | Median days from booking to arrival | Existing report |
| Pick-up | Nights on the books now − nights on the books *n* days ago | `booking_snapshot`, existing |
| Direct share | Website + app + phone + WhatsApp + walk-in nights ÷ all nights | New grouping |
| Booking page conversion | Confirmed bookings ÷ visitors who searched with dates | New |
| Hold abandonment | Holds expired ÷ holds created | New |
| Payout accuracy | Payouts matched without a difference ÷ payouts received | New |
| **Hand-off time** | Time the provider accepted − time of the change; median and 95th percentile | `channel_sync_job` |
| **Delivery success** | Jobs accepted within 5 minutes ÷ jobs created | `channel_sync_job` |
| **Booking arrival time** | Time saved in Stay360 − time booked on the channel | `external_reservation` |
| **Unacknowledged** | Bookings past the acknowledgement deadline | `external_reservation` |
| **Mismatch rate** | Items that differ ÷ items compared | `channel_reconciliation_item` |
| **Oversell rate** | Oversell cases ÷ channel bookings | `oversell_case` |
| **Time to resolve** | Median hours from alert to resolution | `channel_alert` |

*Room revenue is recognised per night by the night audit. Reports by booking date use booked value and say so in the title.*

---

## I.8 Report catalogue

**E** exists (some need channel as an extra filter) · **N** new.

| Group | Reports |
|---|---|
| **Operational** | Occupancy (E) · arrivals and departures, by channel (E) · pace and pick-up (E) · lead time (E) · length of stay (E) · cancellations and no-shows by channel (E) · availability sent to each channel (N) · demand by room type, including requests refused (E, extended) · groups and companies (E) · unmapped and oversold bookings (N) · payments to collect or not collect (N) |
| **Revenue** | ADR and RevPAR (E) · room revenue and gross booking value (E, extended) · **net revenue after distribution cost** by channel (E as an estimate; actual costs N), hotel and room type (N) · commission by channel (E) · direct share (N) · losses from cancellation (N) · results of a promotion: nights, revenue and discount given (N, Phase 4) · website price against channel price (N) |
| **Finance** | Monthly commission · payouts expected and received · OTA receivables by age · statement differences · virtual cards not yet charged · duplicate charges by an OTA |
| **Connectivity** | Successful sends in % · hand-off time (median, 95%, 99%) · failures by reason · mismatches · availability of each connection · time from OTA booking to Stay360 · bookings not acknowledged · time to resolve |

**Length of stay** = room nights ÷ bookings, as today. **Gross booking value** = what guests pay including tax and fees, by booking date.

Every report exports to CSV, follows the user's property access, and can be scheduled (exists).

---

## I.9 Questions for the accountant and tax adviser ⚖

1. Sales tax on a stay collected by an OTA abroad: who charges it, on what amount, on whose invoice, in Sindh and in Islamabad?
2. Tax on commission paid to OTAs and fees paid to a foreign software provider: reverse charge, withholding, digital-services levies?
3. Revenue at the guest's price or net of commission? This document assumes **the guest's price, with commission as an expense**, except for wholesale net rates.
4. Must an invoice be issued to the guest, to the OTA or to both when the OTA collects?
5. Exchange differences, chargebacks, and withheld tax on payouts.
6. Record-keeping periods for statements and card records.

---

## I.10 Changes to existing code

| Change | Reason |
|---|---|
| `reservation.payment_collector` and automatic `OTA_TRANSFER` at check-out for `CHANNEL` bookings | §I.2 Case B |
| `ota_receivable.kind` gains `PREPAID_STAY` | Today it allows only no-show, late cancellation, other |
| `ota.service.ts` checks the source's *kind* instead of a fixed list of four sources | An Expedia or Trip.com booking could not be claimed under its own name |
| `commission_rate` gains `applies_to_fees` | §I.4 rule 4 |
| Commission accrual carries `ESTIMATED` or `FROM_CHANNEL` | §I.3 |
| Two ledger accounts: *Exchange gain/loss*, *Bad debts* | §I.2 |

---

[1] <https://bookingholdings.com/DMA-Compliance-Report> · [2] <https://digital-markets-act.ec.europa.eu/factsheet-how-dma-ensures-businesses-using-bookingcom-are-free-set-their-prices-and-bookingcom-2026-09-28_en> — both read through a search index on 22 December 2026.
