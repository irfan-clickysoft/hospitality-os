# 02 · Product requirements

## 1. The problem

A hotel loses money when a guest books, does not pay the advance and does not come; when a room is held for a guest who has already gone elsewhere; when a late cancellation is not charged as the terms allow; and when staff spend hours chasing payments without knowing who has already been called. In Pakistan most direct bookings come by phone and WhatsApp, and many OTA bookings are paid at the property. So the hotel itself has to secure the money.

## 2. Who it is for

| Person | Wants |
|---|---|
| Front desk / reservations | One list of who to call today and why, the right message, a record of what the guest said |
| Branch manager | Sensible terms per type of booking, the power to make exceptions, the final decision on any cancellation |
| Owner, group | What was secured, what was lost, and whether follow-up helped. Across branches |
| Accountant | Advances held apart from revenue; refunds taken off; nothing counted twice |
| Guest | Clear terms, an easy way to pay, no pressure beyond what was agreed |
| Stay360 (the vendor) | Parts that can be sold in tiers, with no price written into the code |

## 3. Goals and measures

| Goal | Measured by (only from recorded data, see [19](19-sunset-pilot-plan.md)) |
|---|---|
| More bookings secured before arrival | Share of bookings needing an advance that were secured |
| Fewer no-shows | No-shows as a share of arrivals, before and after |
| Faster payment | Time from booking to advance received |
| Less unpaid exposure | Advance still outstanding on bookings arriving in the next 7 days |
| Fees that may be charged are charged | No-show and late-cancellation fees charged against what the terms allowed |
| Rooms back on sale | Room nights given back by a Revenue Protect cancellation, and how many were sold again |
| Staff time used well | Calls and messages logged per booking secured |

No figure is promised. The pilot measures them.

## 4. What it must do

| # | Requirement | Built |
|---|---|---|
| P1 | Payment policies with conditions (branch, source and channel, room type, rate plan, refundability, length of stay, rooms, value, company, lead time, arrival season, type of guest) and a requirement (none, first night, nights, fixed, percent, full, per room, staged schedule, company credit), with a due rule | Yes |
| P2 | Policies are versioned. Drafted by one person, published by another. Never changed once published | Yes |
| P3 | The terms a booking was made under are kept with it. A change to the booking re-applies the same policy version | Yes |
| P4 | A simulator: "what would this booking get, and why?" | Yes |
| P5 | A payment status apart from the booking status, with 17 values and the reason in words | Yes |
| P6 | Follow-up steps per type of booking (8 segments), off until a manager switches them on. No guest gets two messages closer together than the set gap | Yes |
| P7 | A queue of bookings that need attention, most at risk first | Yes |
| P8 | Calls and messages logged with one of 8 outcomes. A promise to pay or a late arrival becomes a follow-up when it falls due | Yes |
| P9 | Managers waive an advance or give more time, with a reason and a fresh second factor | Yes |
| P10 | Per OTA and branch: who collects the money, whether the contract allows payment requests (and where it says so), how long a guest has to replace a card, and by when a no-show must be reported | Yes |
| P11 | OTA cases (invalid card, cancellation, no-show, chargeback), recorded step by step with the OTA's references, a manager's approval and waits | Yes, **staff-assisted**: no OTA connection exists |
| P12 | A no-show review before marking: checks, the most that may be charged, what to tell the OTA, nights given back | Yes |
| P13 | A risk level that explains itself, with weights a manager can change. No protected characteristics | Yes |
| P14 | A dashboard of recorded results, advances apart from revenue | Yes |
| P15 | A capability page: what each payment provider can do, and on what evidence | Yes |
| P16 | A hold that confirms itself when its advance is paid | Yes |
| P17 | Parts switched on by plan (Basic, Professional, Enterprise). No prices in the code | Yes |
| P18 | Card guarantee, pre-authorisation, card-on-file and no-show charge to a card | **No.** Behind the capability check: no provider is approved for them |
| P19 | Matching the provider's settlement report; reconciliation exceptions | **No.** The existing review of money that does not fit is used |
| P20 | A second provider (Safepay) | **No.** The contract an adapter must follow exists; the adapter does not. See [05](05-provider-capability-matrix.md) |
| P21 | WhatsApp and SMS sent by the system | **No.** Messages wait in the inbox for a person, as before |

## 5. What it must never do

The list in [00 · Index](00-index.md#rules-that-hold-everywhere) applies to every requirement above. In addition:

- Cancel or release anything because of a timer, an expired link or an unpaid request.
- Use a reminder schedule as grounds to cancel an OTA booking.
- Ask an OTA guest to pay where the branch has recorded that the OTA collects, that the contract forbids it, or that nobody has checked; or automatically where no manager confirmed reading the OTA's terms.
- Charge an amount the OTA has already collected.
- Show a simulated provider or OTA answer as a real one.

## 6. Tiers

| Tier | Parts |
|---|---|
| Basic | Payment links (the existing PayFast deposit request) |
| Professional | Basic, follow-up, policies, risk, no-show review, OTA cases, reconciliation (not built yet) |
| Enterprise | All of Professional, plus policies across branches and card capabilities (not built) |

The tier is set by Stay360 in `revenue_protect_plan`. The business itself can only read it. A business with no row has every part, so businesses that started before plans existed lose nothing. Prices live in the subscription system, not here.
