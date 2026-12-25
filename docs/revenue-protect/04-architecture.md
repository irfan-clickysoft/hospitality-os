# 04 · Architecture and integration

## 1. Where it sits

```mermaid
flowchart LR
  subgraph Staff app
    RP[Revenue Protect section<br/>protect/Work.tsx, Manage.tsx]
    BK[Bookings, Bill tab]
  end
  subgraph API
    C[RevenueProtectController]
    T[TermsService<br/>decide · record · mayAsk · features]
    S[RevenueProtectService<br/>queue · booking · no-shows · dashboard]
    PO[PoliciesService]
    CA[RpCasesService]
    F[FollowUpService + scheduler]
    R[ReservationsService]
    O[OnlinePaymentsService<br/>deposit rule]
    M[Messages · Mail]
  end
  E[[@hos/revenue-protect<br/>pure rules]]
  DB[(PostgreSQL<br/>row-level security)]
  PF[PayFast hosted checkout]
  OTA[OTA extranet<br/>used by a person]

  RP --> C
  BK --> R
  C --> S & PO & CA
  R -- "terms when booked or changed" --> T
  O -- "may we ask?" --> T
  S & PO & CA & F & T --> E
  S & PO & CA & F & T & R & O --> DB
  F --> M
  F -- "reminder with the open link" --> O
  O --> PF
  PF -- "signed IPN" --> O
  CA -. "staff record each step and reference" .- OTA
```

The engine (`packages/revenue-protect`) holds every rule: no database, no clock, no input or output. The services gather the facts, call the engine, and write the results. So the rules are tested quickly and in isolation, and the services can be tested against a real database.

## 2. A booking is made

```mermaid
sequenceDiagram
  participant D as Desk or website
  participant R as ReservationsService
  participant T as TermsService
  participant E as Engine
  participant DB as Database
  D->>R: create booking (idempotency key)
  R->>T: decide(facts, source, channel, hold?)
  T->>DB: published policies, OTA profile, plan
  T->>E: decideTerms(...)
  E-->>T: required, per line, due, request from, basis, reasons
  R->>DB: reservation, lines (deposit due per line), at_risk, deadline
  R->>T: record(BOOKED)
  T->>DB: reservation_payment_terms v1 (append-only)
```

Everything is one transaction. If the terms cannot be decided, the booking is not made.

## 3. Asking the guest to pay

```mermaid
sequenceDiagram
  participant S as Staff or the deposit rule
  participant O as OnlinePaymentsService
  participant T as TermsService
  participant P as PayFast
  participant G as Guest
  S->>O: ask for the advance
  O->>T: mayAsk(booking)
  alt OTA collects / contract forbids / not checked / too early
    T-->>O: refused (code)
    O-->>S: 409 with the reason
  else allowed
    O->>O: payment request with its own order number
    O-->>S: link for the guest
    G->>P: pays on PayFast's page (3-D Secure there)
    P->>O: signed IPN
    O->>O: check signature, order, amount, currency
    O->>O: payment on the bill; a hold that confirms on payment becomes CONFIRMED in the same transaction
  end
```

Stay360 never sees the card. A returning browser proves nothing: only PayFast's signed message counts ([docs/payfast.md](../payfast.md)).

## 4. Follow-up round (every five minutes)

```mermaid
flowchart TD
  A[round] --> B{plan includes follow-up?}
  B -- no --> Z[stop]
  B -- yes --> C[close tasks that no longer apply:<br/>paid, closed, exception, arrived]
  C --> D[for each branch with follow-up switched on]
  D --> E[bookings with an advance outstanding]
  E --> F[segment → steps → due steps]
  F --> G[insert rp_task ... ON CONFLICT DO NOTHING]
  G --> H{reminder, email set up, guest has an address,<br/>link open, no message within the gap?}
  H -- yes --> I[send email, mark task done EMAIL]
  H -- no --> J[task waits for the desk]
```

The job runs for each business in turn. One business's failure does not stop the others (`jobs/platform-jobs.ts`).

## 5. Staff-assisted OTA case

```mermaid
sequenceDiagram
  participant S as Staff
  participant M as Manager
  participant API as RpCasesService
  participant X as OTA extranet
  S->>API: open INVALID_CARD (failure, how found, what was seen)
  S->>X: report the card in the extranet
  S->>API: REPORTED_TO_OTA + OTA reference (wait starts)
  Note over API: wait = the OTA profile's card replacement hours
  S->>API: RECHECKED: CARD_UPDATED (case closed, booking kept) or STILL_INVALID
  M->>API: CANCELLATION_APPROVED (second factor) or KEEP_BOOKING
  S->>X: cancel in the extranet
  S->>API: CANCELLATION_SUBMITTED + reference
  S->>API: OTA_CONFIRMED: ACCEPTED + reference → booking cancelled
  S->>API: AVAILABILITY_REOPENED
```

No step is pretended. When an OTA connection is approved and built, the same steps can be done by the connection, and the references will come from the OTA's answers.

## 6. Where Revenue Protect touches existing code

| Existing part | Change |
|---|---|
| `reservations.service.ts` | Booking: terms from `TermsService.decide` instead of the rate plan alone, written as version 1. Change of dates or rooms: `afterChange` writes a new version. New flag `confirm_on_payment` for holds |
| `online-payments.service.ts` | Before a request: `mayAsk`. A hold that confirms on payment is confirmed when its advance is paid |
| `deposit-rule.service.ts` | The automatic request skips OTA bookings that may not be asked and bookings before their `request_from` |
| `jobs/platform-jobs.ts` | New job `revenue-protect`, every 5 minutes |
| `packages/auth/src/roles.ts` | 8 new rights, given to roles; 3 of them sensitive |
| Staff app | New section `protect` with 8 tabs |

## 7. Provider independence

Gateways follow one contract (`apps/api/src/online-payments/provider.ts`): `startCheckout`, `verifyCallback`, optionally `checkStatus`. The rest of the system never sees a gateway's field names or signing rules. A second provider is one more adapter and one more line in the capability matrix ([05](05-provider-capability-matrix.md)). Money always goes to the hotel's own merchant account. Keys are stored encrypted per gateway account, which belongs to one business and either one branch or several.
