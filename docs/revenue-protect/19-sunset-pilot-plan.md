# 19 · Sunset BnB pilot: Creek and Ramna

**Not approved, not started.** This is the plan. It sends real payment requests to real guests only after the founder approves (decision D-3 in [18](18-limitations-and-dependencies.md)).

## 1. Aim

Find out, with measured numbers, whether Revenue Protect secures more advances and reduces no-shows at two branches, without upsetting guests or costing staff time. **No result is assumed.** Boulevard keeps working without follow-up and serves as a comparison.

## 2. Scenarios tried before the pilot

Run on 25 December 2026 with `apps/staff-web/e2e/rp-scenarios.mjs` against the local demo data (the Sunset seed: Standard Room, *Best Available Rate (local)*, PKR 12,000 a night). The simulator was used, so **nothing was booked and nothing was sent**. *Advance today* is with no policy (the rate plan's deposit rule, as now). The right-hand column tries a sample policy as a draft: stays of 5 nights or more pay half, within 24 hours of booking.

| Branch | Booking | Stay (PKR) | Advance today (PKR) | With the sample policy (PKR) |
|---|---|---:|---|---|
| Creek | Phone, 2 nights in 14 days, new guest | 24,000 | 12,000 (rate plan) | 12,000 (rate plan) |
| Creek | Website, tonight, 1 night | 12,000 | 12,000 (rate plan) | 12,000 (rate plan) |
| Creek | WhatsApp, 6 nights in 30 days | 72,000 | 12,000 (rate plan) | **36,000 (policy)** |
| Creek | Phone, 3 rooms, 2 nights in 7 days | 72,000 | 36,000 (rate plan) | 36,000 (rate plan) |
| Creek | Booking.com, 2 nights in 10 days, no OTA profile saved | 24,000 | 12,000 (rate plan) | 12,000 (rate plan) |
| Creek | Phone, returning guest, 2 nights in 3 days | 24,000 | 12,000 (rate plan) | 12,000 (rate plan) |
| Ramna | (the same six bookings) | same | same | same |

What this shows:

- The demo rates are the same at both branches, so the answers are too. **Real rates and rules must be entered before the scenarios mean anything.**
- With no policy, Revenue Protect changes no amount. Only the policy changes the long stay.
- **A Booking.com booking without an OTA profile keeps the rate plan's advance.** These scenarios were run before decision D-1 (25 December 2026), which changes no amount (engine test) but means that guest is not asked to pay until the branch saves Booking.com's terms and they allow it: the advance is taken at the hotel. So the first pilot step is to save every OTA's profile.

## 3. Baseline

Taken from the live database for each branch, over the **three months before the start**, with [`pilot/baseline.sql`](pilot/baseline.sql) (read-only; run as `hos_admin`):

```bash
psql "$DATABASE_URL_ADMIN" -v branch=CREEK -v from=<start minus 3 months> -v to=<start> -f docs/revenue-protect/pilot/baseline.sql
```

The query was run against the demo data on 25 December 2026 to check it works. Creek and Ramna have no bookings there, so it returned zeros. **No real baseline has been taken.** Keep the output of each run with the date.

## 4. What is measured

| Measure | Source | Before | During |
|---|---|---|---|
| No-show rate | `baseline.sql` | ✓ | ✓ |
| Late cancellation rate (within 48 h of arrival) | `baseline.sql` | ✓ | ✓ |
| Payment assurance rate (advance secured / advance needed) | `baseline.sql`; dashboard *Secured* | ✓ | ✓ |
| Advance conversion (any advance paid) | `baseline.sql` | ✓ | ✓ |
| Average time from booking to first payment | `baseline.sql` | ✓ | ✓ |
| Unpaid exposure, next 7 days | `baseline.sql`, weekly | ✓ | ✓ |
| Fees charged (no-show, late cancellation) | `baseline.sql`; dashboard | ✓ | ✓ |
| Room nights given back, and resold | Dashboard *Inventory* | — | ✓ |
| Revenue from resold nights | Resold nights × their rate, from the bookings | — | ✓ |
| Guest complaints about payment requests | The branch's complaint log, tagged *payment* | Count by hand | ✓ |
| Payment disputes and chargebacks | PayFast's portal; OTA cases of kind *chargeback* | ✓ | ✓ |
| Staff time on follow-up | Dashboard *calls and tasks* × a timed sample (time 20 calls in week 1) | Estimate from the desk | ✓ |
| Booking conversion | Quotations to bookings (existing reports) | ✓ | ✓ |

Boulevard is measured the same way, without follow-up, to see what changed anyway (season, events).

## 5. Configuration for the pilot

1. **OTA profiles**, at both branches, from each contract and the extranet's Finance page: Booking.com, Agoda, Airbnb and any other the branch sells through. Write where the contract says it.
2. **Policies**: none at first (week 1–2: measure with the rate plans only and follow-up). Then, if the branch wants, one or two, tried in the simulator first and published by a second manager.
3. **Follow-up**: on at Creek and Ramna from week 1, automatic email on, gap 60 minutes, the standard steps. Peak periods for known events.
4. **No-show**: cut-off and grace per branch.
5. **Risk**: the defaults.
6. **Plan**: no plan row (every part on).
7. **Payments**: live PayFast keys per branch, after [docs/payfast.md § The first live payment](../payfast.md#the-first-live-payment).

## 6. Timeline

| Week | |
|---|---|
| 0 | Founder approves. Baseline taken. Staff trained on the test copy ([15](15-staff-sops.md) § F). OTA profiles saved |
| 1–2 | Follow-up on; rate plans only. Daily check of the queue by each manager |
| 3–6 | Policies if wanted. Weekly measures |
| 7 | Compare with the baseline and with Boulevard. Decide: keep, change, stop |

## 7. Stop rules

Stop follow-up at a branch at once (Settings → Follow-up → off) if: a guest complains of being asked twice for the same money; any request goes to a guest whose OTA collected; any payment is lost or posted to the wrong booking; or staff report it costs more time than it saves. Record why.

## 8. Reporting to management

Weekly, one page per branch: the measures of § 4 against the baseline and Boulevard, the open OTA cases, exceptions given (count and reasons), complaints. Written from the dashboard and `baseline.sql`, never estimated.
