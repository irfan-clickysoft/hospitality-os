# 01 · Audit of the existing system

Done on 24–25 December 2026, from the code on `main` at commit `74d3683`, before any Revenue Protect code was written. The question was: what does Stay360 already do to secure a booking's money, and what is missing?

## 1. The system

| | |
|---|---|
| Shape | pnpm monorepo (turbo). `apps/api` NestJS 11 on Fastify, Kysely 0.28; `apps/staff-web` React 18 + Vite; `packages/*` shared code (db, auth, domain types) |
| Database | PostgreSQL 16. Every business's rows are kept apart by **forced row-level security** (`current_tenant_id()`). Three roles: `hos_owner` runs migrations, `hos_app` runs the system (row security applies), `hos_admin` is for jobs that work across businesses |
| Money | Whole minor units (`bigint`) everywhere. No floating point |
| Time | One clock for the whole system (`CLOCK`), so tests can move time. Each branch has a business date and its own time zone |
| Safety rails already there | Rights per role and per branch; a second factor (MFA) is asked again for sensitive rights; an idempotency key on bookings and payments; an append-only audit log; an outbox for events; database triggers that stop financial records being changed |
| Languages | English and Urdu on every screen, checked by a test |
| Tests | About 840 API tests against a real database, plus unit, database and browser tests |

## 2. What already secured a booking's money

| Area | What existed | Where |
|---|---|---|
| Advance required | Each rate plan had a deposit rule. A booking that needed one was marked *at risk*, with a deadline and a guarantee type | `rates`, `reservations` |
| Holds | A booking could be a hold (`OPTION`) that lapses by itself if it is not confirmed | `reservations`, job `expire-holds` |
| Online payment | PayFast Pakistan: hosted checkout and signed IPN, **tried in PayFast's sandbox on 24 December 2026**. A status query exists for the live system only | `online-payments/payfast.ts`, [docs/payfast.md](../payfast.md) |
| Merchant keys | Stored encrypted per gateway account. An account can belong to one branch or serve several. Test and live keys cannot be mixed up | `payment-accounts` |
| Asking automatically | A per-branch rule that sends the deposit request 10–15 minutes after the booking, plus one reminder. OTA sources stay off until the manager confirms having read the OTA's terms (founder decision N-14) | `online-payments/deposit-rule.service.ts` |
| Money that does not fit | A wrong amount, a second payment or a payment for a cancelled booking waits for a person and never goes on the bill by itself | `online-payments` review |
| Guest page | A private booking page where the guest pays | `guest-portal` |
| Messages | Email goes by itself where it is set up. WhatsApp messages wait in the inbox for a person to send, because the server cannot send WhatsApp | `messages`, `mail` |
| No-shows | The night audit marks bookings that did not arrive. Each booking line has a no-show fee | `night-audit`, `reservations/state-machine.ts` |
| OTA money | OTA claims record what an OTA collected and its commission | `ota` |
| OTA connectivity | **None.** The channel manager is a draft blueprint ([docs/channel-manager](../channel-manager/00-index.md)) | — |

## 3. What was missing

| # | Gap | Effect |
|---|---|---|
| G1 | The advance came only from the rate plan. There was no rule by source, length of stay, number of rooms, value, lead time, season or type of guest | One rule for very different risks |
| G2 | A booking did not keep the terms it was made under. A later change to the rate plan changed what older bookings seemed to owe | No record to show a guest or settle a dispute |
| G3 | Payment state was one flag (`at_risk`) next to the booking status | The desk could not see *link sent*, *guest on the payment page*, *failed*, *partly paid* or *overdue* |
| G4 | Follow-up was one automatic reminder. Nothing recorded the calls, what the guest said or what had to be done next | Follow-up depended on memory. Two staff could call the same guest |
| G5 | No list of the bookings that needed someone to act on their payment, most urgent first | Unpaid bookings were found late |
| G6 | The OTA rule was one yes/no ("I have read the terms"). It did not say whether the OTA collects the money, gives a virtual card or leaves it to the hotel | Risk of asking an OTA guest for money the OTA had already taken |
| G7 | No record of the steps taken at an OTA (invalid card, cancellation, no-show), or of the OTA's references | Disputes with OTAs could not be backed up; rooms could be released too early |
| G8 | No check before a no-show: was it late enough, did anyone promise a late arrival, what may be charged, when must the OTA be told | Wrong no-shows and fees above what the terms allow |
| G9 | No measure of money secured, follow-up worked or nights given back | Nothing to judge whether anything helped |
| G10 | No way to switch parts of it on per subscription plan | Could not be sold in tiers |

## 4. What must not change

- Bookings made before Revenue Protect keep working exactly as before. They have no terms row; a test checks this. The one exception (decision D-1): an OTA booking's guest is asked to pay only once the branch has saved that OTA's terms and they allow it.
- Without a payment policy and without OTA terms, a booking's advance is the rate plan's deposit rule, exactly as before. A test checks this too.
- The night audit's own no-show step is unchanged, with one later exception: a guaranteed booking whose recorded late-arrival time has not passed is held, not marked a no-show. The audit keeps the room and charges that night on the night itself; if the guest has not come by the next audit, the night is taken off and the no-show fee charged (migration 0125, `apps/api/src/night-audit/late-arrivals.ts`). Otherwise Revenue Protect only advises.
- The PayFast connection and its review of money that does not fit are reused as they are.

## 5. Decisions taken from the audit

1. Build the rules as **pure functions** in a package of their own (`@hos/revenue-protect`). They are easy to test and know nothing about the database.
2. Keep a **versioned copy of the terms on each booking** (`reservation_payment_terms`, append-only).
3. Keep **payment status apart from booking status**, worked out from the facts each time, never stored and left to go stale.
4. Make every OTA step **staff-assisted**, with the OTA's own reference, until an OTA connection is approved and built.
5. Keep **card methods off** until a provider is shown to support them, in a sandbox or in writing.
6. Put the screens in one new **Revenue Protect** section of the staff app, using the existing design system.

The plan that followed is in [13 · Roadmap](13-roadmap.md).
