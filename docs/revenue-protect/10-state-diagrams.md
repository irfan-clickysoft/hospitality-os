# 10 · Payment and booking state diagrams

Revenue Protect keeps two things apart: the **booking status** (stored, changed only by the booking's own actions) and the **payment status** (worked out every time from the facts, never stored).

## 1. Booking status (existing, unchanged)

```mermaid
stateDiagram-v2
  [*] --> OPTION: hold
  [*] --> CONFIRMED: booking
  OPTION --> CONFIRMED: confirm (or, with confirm_on_payment, the advance is paid)
  OPTION --> CANCELLED: expire / cancel
  CONFIRMED --> CHECKED_IN: check in
  CONFIRMED --> CANCELLED: cancel
  CONFIRMED --> NO_SHOW: no-show
  CHECKED_IN --> CHECKED_OUT: check out
  CHECKED_IN --> CONFIRMED: undo check-in
  CANCELLED --> CONFIRMED: reinstate (if rooms are free)
  NO_SHOW --> CONFIRMED: reinstate (if rooms are free)
```

Revenue Protect adds one thing: a hold with `confirm_on_payment` becomes `CONFIRMED` in the same transaction as the payment of its advance. Unpaid, it lapses like any other hold. Revenue Protect itself never moves a booking to `CANCELLED` or `NO_SHOW`, except through an OTA case step that records the OTA's acceptance or report, with its reference.

## 2. Payment status (`assess()`)

The first rule that holds decides. Order:

| # | If | Status | Tone |
|---|---|---|---|
| 1 | A chargeback or dispute is open | `DISPUTED` | danger |
| 2 | Money arrived online that a person must look at | `UNDER_REVIEW` | warn |
| 3 | A refund waits for approval | `REFUND_PENDING` | info |
| 4 | The booking is cancelled or a no-show | `REFUNDED` (refund made, nothing paid) or `NOT_REQUIRED` | neutral |
| 5 | The OTA collects | `OTA_COLLECTED` | ok |
| 6 | Billed to a company | `CORPORATE_CREDIT` | ok |
| 7 | A manager's exception stands | `EXCEPTION_APPROVED` | ok |
| 8 | Paid and nothing more owed | `FULLY_PAID` | ok |
| 9 | The advance is in | `SECURED` | ok |
| 10 | No advance needed, or the guest has arrived | `NOT_REQUIRED` | neutral |
| 11 | The guest opened the payment page less than an hour ago | `PAYMENT_IN_PROGRESS` | info |
| 12 | The deadline has passed | `OVERDUE` | danger |
| 13 | The last online payment failed | `PAYMENT_FAILED` | danger |
| 14 | Part of the advance is in | `PARTIALLY_PAID` | warn |
| 15 | The guest has the link | `LINK_SENT` | info |
| 16 | The terms say to ask later | `SCHEDULED` | neutral |
| 17 | Otherwise | `DEPOSIT_PENDING` | warn |

```mermaid
stateDiagram-v2
  direction LR
  [*] --> SCHEDULED: request_from later
  [*] --> DEPOSIT_PENDING
  SCHEDULED --> DEPOSIT_PENDING: time to ask
  DEPOSIT_PENDING --> LINK_SENT: guest told
  LINK_SENT --> PAYMENT_IN_PROGRESS: guest opens the page
  PAYMENT_IN_PROGRESS --> PAYMENT_FAILED: provider refuses
  PAYMENT_IN_PROGRESS --> SECURED: signed notification, full advance
  PAYMENT_IN_PROGRESS --> PARTIALLY_PAID: part paid
  PAYMENT_FAILED --> PAYMENT_IN_PROGRESS: tries again
  PARTIALLY_PAID --> SECURED: rest paid
  DEPOSIT_PENDING --> OVERDUE: deadline passes
  LINK_SENT --> OVERDUE: deadline passes
  OVERDUE --> SECURED: paid late
  DEPOSIT_PENDING --> EXCEPTION_APPROVED: manager waives
  OVERDUE --> EXCEPTION_APPROVED: manager waives or gives time
  SECURED --> FULLY_PAID: whole stay paid
  SECURED --> REFUND_PENDING: refund asked
  REFUND_PENDING --> REFUNDED: refund made, booking closed
  SECURED --> DISPUTED: chargeback
```

**`OVERDUE` does not cancel anything.** It puts the booking at the top of the queue and, with follow-up on, makes a deadline review task for a person.

## 3. Follow-up task

```mermaid
stateDiagram-v2
  [*] --> OPEN: step falls due (one per booking and step)
  OPEN --> DONE: done by staff (phone, WhatsApp, SMS, in person, not needed) or emailed by the job
  OPEN --> SKIPPED: paid · booking closed · exception · arrived · no longer due · terms changed
```

## 4. Policy

```mermaid
stateDiagram-v2
  [*] --> DRAFT: drafted
  DRAFT --> DRAFT: edited
  DRAFT --> [*]: discarded
  DRAFT --> PUBLISHED: published by someone else (second factor), the previous version retires
  PUBLISHED --> RETIRED: retired, or replaced by a new version
```

## 5. OTA case

```mermaid
stateDiagram-v2
  [*] --> OPEN
  OPEN --> OPEN: a step recorded (in order, with reference, after any wait)
  OPEN --> CLOSED: card updated · manager keeps the booking · OTA refuses
  OPEN --> DONE: last step recorded (rooms back on sale, chargeback decided)
```

The steps of each kind are in [06 § 3](06-channel-compliance-matrix.md#3-the-nine-steps-for-an-invalid-card) and `CASE_STEPS`.
