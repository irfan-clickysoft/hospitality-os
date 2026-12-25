# 11 · User stories and acceptance criteria

Each criterion names the test that shows it: **A** = API test (`apps/api/test/revenue-protect.test.ts`), **D** = database test, **E** = engine test, **B** = browser test (`apps/staff-web/e2e/revenueprotect.mjs`).

## Front desk

**US-1 · See who needs attention.** As a receptionist, I see the bookings whose advance is outstanding, most urgent first, so I call the right guests.
- Bookings with an advance outstanding, follow-up due or an OTA case open are listed; a paid booking leaves the list. **A** *lists bookings whose advance is outstanding*
- Order: risk, then deadline, then arrival. Without the risk part, risk is not shown. **A** plan test
- The status is in words with the reason. **B**

**US-2 · Log a call.** As a receptionist, I record that I called the guest and what they said.
- One of 8 outcomes; a promise to pay needs a time in the future; a late arrival needs a time. **A** *records calls*
- A promise becomes a follow-up task when it falls due. **A**, **B**
- A cashier without the follow-up right is refused. **A**
- The call cannot be changed afterwards. **A**

**US-3 · Work my follow-up list.** As a receptionist, I see the tasks that are due and mark them done.
- Off until a manager switches it on; then due steps become tasks. **A** *is off until switched on*
- If the job starts late, only the latest step of each kind is kept, so the guest is not flooded. **A**
- Payment closes the tasks by itself. **A**
- No guest gets two messages within the set gap. **E**

**US-4 · Record an invalid card.** As a receptionist, I record an OTA guest's card that failed, and the steps I take in the extranet.
- Cannot open without the failure, how it was found and what was seen. **A**, **D**
- Cannot open for a non-OTA booking or where the OTA collects. **A**
- A card number typed anywhere is refused. **A**, **E**
- Steps in order, with the OTA's reference, after the wait. **A**
- The booking is cancelled only when the OTA's acceptance is recorded. **A**

## Manager

**US-5 · Set payment policies.** As a manager, I set what advance different bookings need.
- Conditions and requirement as in [03](03-software-requirements.md); card methods refused. **A**, **E**
- Someone else publishes; once published, never changed. **A**, **D**
- New bookings only; a changed booking keeps its policy version. **A**
- Policies across branches only in a plan that includes them. **A**

**US-6 · Try before publishing.** As a manager, I see what a booking would get under a draft, without making a booking.
- Shows the advance, due time, which policies matched and why; saves nothing. **A**, **B**

**US-7 · Make an exception.** As a manager, I waive an advance or give more time.
- Needs a fresh second factor, a reason code and a note; a waiver stops follow-up; can be revoked. **A**

**US-8 · Approve an OTA cancellation.** As a manager, I decide whether an OTA booking with an invalid card is cancelled.
- Only a manager, with a second factor. **A**
- Keeping the booking closes the case. **A**

**US-9 · Enter an OTA's terms.** As a manager, I enter from our contract whether the OTA collects and whether we may ask its guests to pay.
- "Allowed" needs where the contract says so; the database refuses it otherwise. **A**, **D**
- Once saved as *not checked* or *not allowed*, no payment request goes to that OTA's guests; saved as *OTA collects*, none is asked at all. **A**
- Not saved: no payment request goes to that OTA's guests either, from staff, the automatic rule or follow-up, and the screen says so. (Decision D-1 in [18](18-limitations-and-dependencies.md).) **A**
- Saved later as *allowed*: a flexible booking made before still waits for its free cancellation to end; follow-up counts its steps from then. **A**

**US-10 · Review a no-show.** As a manager, I see whether a booking is really a no-show and what may be charged.
- Not before the expected time plus grace. **A** *is not a no-show before the expected time*
- An OTA booking is reported to the OTA first. **A**
- The most that may be charged never exceeds the booking's no-show fees less what was posted. **E**

## Owner and accountant

**US-11 · See the results.** As an owner, I see what was secured and lost.
- Advances held are shown apart and never as revenue; refunds are taken off. **A** *the dashboard counts what was recorded*
- "Paid after follow-up" counts only payments after a call or task. **A**
- Room nights resold never exceed those given back. code review of the query; not covered by a test with resold rooms

**US-12 · Know what the provider can do.** As an owner, I see which payment features work, and on what evidence.
- The capability page says card guarantees are off and why. **A**, **B**

## Guest

**US-13 · Pay my advance.** As a guest, I pay on a secure page and the hotel knows at once.
- Existing PayFast flow (sandbox-tested, [docs/payfast.md](../payfast.md)).
- A hold confirms itself when paid, in the same transaction. **A** *a hold that confirms itself*

**US-14 · Not be asked twice.** As an OTA guest who paid the OTA, I am not asked to pay the hotel.
- No advance and no request where the OTA collects. **A**

## Vendor

**US-15 · Sell it in tiers.** As Stay360, I switch parts on per plan, with no price in the code.
- Basic refuses policies, follow-up, no-shows and risk; Professional allows them but not policies across branches. **A** plan test
- The business cannot set its own plan. **D**
