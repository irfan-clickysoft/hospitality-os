# 19 · Sunset BnB pilot: Creek, Ramna and Boulevard

**Approved on 26 December 2026 for Creek, Ramna and Boulevard (decision D-3 in [18](18-limitations-and-dependencies.md)). Not started** (31 December 2026). Revenue Protect has been merged and on the live system since 26 December 2026 (decision D-4), so the pilot can start once the week-0 steps in § 6 are done. Nothing is sent to a branch's guests until a manager switches follow-up on there.

## 1. Aim

Find out, with measured numbers, whether Revenue Protect secures more advances and reduces no-shows at the three Sunset BnB branches, Creek, Ramna and Boulevard, without upsetting guests or costing staff time. **No result is assumed.** Boulevard was first planned as a comparison branch without follow-up. It was added to the pilot when the pilot was approved, so no branch is left to compare against (§ 4).

## 2. Scenarios tried before the pilot

Run with `apps/staff-web/e2e/rp-scenarios.mjs` against the local demo data (the Sunset seed: Standard Room, *Best Available Rate (local)*, PKR 12,000 a night, business date 25 December 2026). It was first run on 25 December 2026 at Creek and Ramna. It was run again on 26 December 2026 at all three branches on the code that was merged, which includes decision D-1; the table is from that run. It was not run again after risk when booked was added on 29 December 2026. The simulator was used, so **nothing was booked and nothing was sent**. *Advance today* is with no policy (the rate plan's deposit rule, as now). *Who is asked* is whether the guest may be asked to pay online. The right-hand column tries a sample policy as a draft: stays of 5 nights or more pay half, within 24 hours of booking.

| Branch | Booking | Stay (PKR) | Advance today (PKR) | Who is asked | With the sample policy (PKR) |
|---|---|---:|---|---|---|
| Creek | Phone, 2 nights in 14 days, new guest | 24,000 | 12,000 (rate plan) | Guest | 12,000 (rate plan) |
| Creek | Website, tonight, 1 night | 12,000 | 12,000 (rate plan) | Guest | 12,000 (rate plan) |
| Creek | WhatsApp, 6 nights in 30 days | 72,000 | 12,000 (rate plan) | Guest | **36,000 (policy)** |
| Creek | Phone, 3 rooms, 2 nights in 7 days | 72,000 | 36,000 (rate plan) | Guest | 36,000 (rate plan) |
| Creek | Booking.com, 2 nights in 10 days, no OTA terms saved | 24,000 | 12,000 (rate plan) | **Nobody: taken at the hotel** | 12,000 (rate plan) |
| Creek | Phone, returning guest, 2 nights in 3 days | 24,000 | 12,000 (rate plan) | Guest | 12,000 (rate plan) |
| Ramna | (the same six bookings) | same | same | same | same |
| Boulevard | (the same six bookings) | same | same | same | same |

What this shows:

- The demo rates are the same at all three branches, so the answers are too. **Real rates and rules must be entered before the scenarios mean anything.**
- With no policy, Revenue Protect changes no amount. Only the policy changes the long stay.
- **A Booking.com booking without saved OTA terms keeps the rate plan's advance, but its guest is not asked to pay us: the advance is taken at the hotel** (decision D-1). That lasts until the branch saves Booking.com's terms and they allow requests. So the first pilot step is to save every OTA's terms.

## 3. Baseline

Taken from the live database for each of the three branches (`CREEK`, `RAMNA`, `BLVD`) with [`pilot/baseline.sql`](pilot/baseline.sql) (read-only; run as `hos_admin`). It is run twice per branch: over the **three months before the start**, and over **the pilot's weeks one year earlier**, which § 4 uses as the comparison:

```bash
psql "$DATABASE_URL_ADMIN" -v branch=CREEK -v from=<start minus 3 months> -v to=<start> -f docs/revenue-protect/pilot/baseline.sql
```

```bash
psql "$DATABASE_URL_ADMIN" -v branch=CREEK -v from=<start minus 1 year> -v to=<end minus 1 year> -f docs/revenue-protect/pilot/baseline.sql
```

The query was run against the demo data to check it works: first on 25 December 2026, then again at all three branches on 26 December 2026. The demo data has no bookings at any branch in the three months before, so those figures were zeros. Boulevard's demo data has six upcoming bookings, with PKR 88,000 unpaid in the next 7 days. **No real baseline has been taken.** Keep the output of each run with the date.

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

**There is no comparison branch.** With all three branches in the pilot, a change in these measures cannot be told apart for certain from the season, events or prices. To narrow that, each branch is also compared with the same weeks a year earlier (the second baseline run). Each weekly report says that the comparison is with the past, not with a branch without follow-up.

## 5. Configuration for the pilot

1. **OTA profiles**, at all three branches, from each contract and the extranet's Finance page: Booking.com, Agoda, Airbnb and any other the branch sells through. Write where the contract says it.
2. **Policies**: none at first (week 1–2: measure with the rate plans only and follow-up). Then, if the branch wants, one or two, tried in the simulator first and published by a second manager. Since 29 December 2026 a policy can be aimed at risk when booked (Medium, High, Critical), for example the whole stay in advance for High and Critical; risk only chooses the terms and never refuses a booking.
3. **Follow-up**: on at Creek, Ramna and Boulevard from week 1, automatic email on, gap 60 minutes, the standard steps. Peak periods for known events.
4. **No-show**: cut-off and grace per branch.
5. **Risk**: the defaults: Medium from 25 points, High from 50, Critical from 80; a source or lead time counts as no-show-prone at 15% or more, once 20 bookings in the last 365 days show it. Bookings that were High or Critical when booked and arrive after tomorrow follow the *High risk when booked* steps (today's and tomorrow's arrivals keep their own, quicker steps).
6. **Plan**: no plan row (every part on).
7. **Payments**: PayFast stays on staging until the owner says its testing is complete (decided 26 December 2026). Until then no live PayFast keys are entered, and guests cannot pay online on the live system: follow-up still plans the calls and tasks, and advances are paid the ways each branch takes them now. Once the owner says so, live keys per branch, after [docs/payfast.md § The first live payment](../payfast.md#the-first-live-payment).

## 6. Timeline

| Week | |
|---|---|
| 0 | Done: approved (26 December 2026); merged and deployed (D-4, 26 December 2026). To do: baseline taken at each branch; staff trained on the test copy ([15](15-staff-sops.md) § F); OTA profiles saved; no-show cut-off and grace set |
| 1–2 | Follow-up on; rate plans only. Daily check of the queue by each manager |
| 3–6 | Policies if wanted. Weekly measures |
| 7 | Compare each branch with its baseline and with the same weeks a year earlier. Decide per branch: keep, change, stop |

## 7. Stop rules

Stop follow-up at a branch at once (Settings → Follow-up → off) if: a guest complains of being asked twice for the same money; any request goes to a guest whose OTA collected; any payment is lost or posted to the wrong booking; or staff report it costs more time than it saves. Record why.

## 8. Reporting to management

Weekly, one page per branch: the measures of § 4 against the baseline and the same weeks a year earlier, the open OTA cases, exceptions given (count and reasons), complaints. Written from the dashboard and `baseline.sql`, never estimated.
