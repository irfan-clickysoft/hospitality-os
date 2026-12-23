# Deliverable G — User Journeys and Screen Specifications

The screens follow the existing design rules (`docs/design/ux-foundation.md`): one main action per screen, plain hospitality words, English and Urdu, and nothing hidden about what the system is doing.

---

## G.1 Navigation

The brief asks for three groups. They fit into the existing menu, so staff do not have to learn a new one.

| Group | Menu | Items | Who sees it |
|---|---|---|---|
| **Daily operations** | Today, Reservations, Calendar, Rooms, Housekeeping, Guests, Inbox (exist) | *New:* **Booking inbox** and **Oversells** under Reservations | Desk, supervisors, managers |
| **Distribution & revenue** | **Channels** (new item) | Overview · Rates & availability · Channel performance · Sync problems | GM, revenue manager, group admin, owner |
| **Setup & administration** | Administration (exists) | *New:* **Connections** · Room and rate mapping · Booking page · Price rules | Owner, group admin, GM |

**Where the brief's menu items went**

| Brief | Place in Stay360 |
|---|---|
| Today's arrivals, departures, in-house | *Today* (exists) |
| Availability calendar | *Channels → Rates & availability*; the room plan stays under *Calendar* |
| Payments | *Reservations → Cashier* (exists) |
| Alerts | Bell and *Inbox* (exist) |
| Channel manager, booking sources, synchronization health | *Channels → Overview* and *Channel performance* |
| Channel connections, mapping | *Administration → Connections*: changed rarely, so kept out of daily work |
| Rate plans, restrictions | Prices and restrictions for dates: *Rates & availability*. Creating a plan: *Administration → Rates* (exists) |
| Revenue dashboard | *Channels → Channel performance* and *Reports* |
| Properties, buildings, rooms, taxes, users, finance settings | *Administration* (exists) |

A receptionist sees no *Channels* item at all. Channel facts they need ("Paid to Agoda, do not collect") appear on the booking.

---

## G.2 Dashboard

One page, *Channels → Overview*. Filters stay in the address so the view can be shared: **property, channel, dates, room type**.

| Row | Content |
|---|---|
| 1. Needs you | Oversells, unmapped bookings, failed connections, unresolved differences. Empty: "Nothing needs you." |
| 2. Connections | One card per channel: logo, status in words, last update handed over, last booking received, updates waiting and refused |
| 3. Next 14 nights | Rooms left per type and night; red at zero, amber at one |
| 4. Results | Occupancy, ADR, RevPAR; bookings, room nights, revenue, commission and net revenue by channel; cancellation rate; direct share |
| 5. Activity | Last bookings and changes, with who or what made them |

Owners with several properties see a table first (one row per property) and open one from there.

---

## G.3 Main journeys

**J1. Connect a channel (GM, about 30 minutes).** Channels → *Connect a channel* → choose → sign in or select the provider in the extranet → match rooms → match rates → check → compare bookings → switch on. The wizard saves every step.

**J2. An OTA booking arrives (receptionist, no action).** Inbox shows *New from Booking.com: Ahmed K., 2 nights, Executive, 28 Dec. Pay at property.* The room count has already changed.

**J3. Change New Year prices (revenue manager, 3 minutes).** Rates & availability → select nights → *Change prices* → preview → send for approval → GM approves on the phone → "Handed to 3 channels at 14:02".

**J4. Rooms are oversold (supervisor, 10 minutes).** Red alert → case shows who is affected and the options in order → choose → guest told → case closed with its cost.

**J5. A channel stops working (GM, 2 minutes).** Alert states whose fault it is and what to do. Usually: nothing, wait.

**J6. A guest books on the website (guest, under 3 minutes).** Dates → rooms with full price → details → pay or choose pay at hotel → confirmation and link.

---

## G.4 Words used on screen

| State | Text |
|---|---|
| Change recorded | "Saved. Waiting to be sent." |
| Provider took it | "Handed over at 14:02." |
| Channel confirmed it (only where supported) | "Confirmed by Agoda at 14:03." |
| Delayed | "Not sent yet. Trying again in 4 minutes." |
| Refused | "Agoda refused this price: below its minimum. Change the price or the rule." |

**The words "live", "instant" and "real-time" are not used for external channels.**

---

## G.5 Screen specifications

### S1. Channels overview

```
┌ Creek ▾   Tue 22 Dec ──────────────── [Connect a channel] ┐
│ NEEDS YOU                                                 │
│ ● Short 1 Executive room on 28 Dec           [Open case]  │
│ ● Agoda: room "Deluxe Twin" is not matched   [Match it]   │
├───────────────┬───────────────┬───────────────┬───────────┤
│ Booking.com   │ Agoda         │ Airbnb        │ Website   │
│ ✔ Connected   │ ! Attention   │ ⏸ Paused      │ ✔ On      │
│ Sent 14:02    │ Sent 13:58    │ by Sara 09:10 │           │
│ Booking 11:20 │ Booking 08:41 │ [Resume]      │ 3 today   │
└───────────────┴───────────────┴───────────────┴───────────┘
```
- **Actions:** open, pause, resume. Pause asks: "New bookings will still arrive. We stop sending changes. Dates already open stay open on Airbnb." It offers *Close all dates first*.
- **Empty:** "No channels connected yet. Most hotels start with Booking.com." **Error:** the last known state with its time.

### S2. Connection wizard

```
Connect Agoda                              Step 3 of 6
① Channel ② Access ③ Rooms ④ Rates ⑤ Check ⑥ Switch on
```
| Step | Content | Cannot continue until |
|---|---|---|
| 1 Channel | List with the access method: *Through our partner* / *Calendar file, delayed* / *By hand* | Chosen |
| 2 Access | Pictures of the exact extranet steps. Warns that Agoda will show **Channex** as the provider, and asks whether another channel manager is connected. | Property found and its name confirmed |
| 3 Rooms | S3 | Every open room matched |
| 4 Rates | S3 | Every open rate matched and priced for 30 days |
| 5 Check | List of ✔ and ✖ with a *Fix* link; future OTA bookings compared with Stay360 | No ✖ |
| 6 Switch on | Summary of what will be sent; second person if required | Confirmed |

Can be left and resumed. Shows who did what.

### S3. Room and rate mapping

```
On Agoda (from their system)       In Stay360
Executive King · 2 guests      →   [Executive ▾]   suggested
Deluxe Twin · 3 guests         →   [choose…    ▾]  ! not matched
Family Suite · 5 guests        →   [Family Suite▾] ✔ confirmed
  └ Best Flexible, breakfast   →   [Flexible B&B▾] PKR 15,400 on 28 Dec
```
- Shows guest limits, meals, cancellation terms and a **sample price** as the guest would see it.
- Warnings: *guest limits differ* · *two Agoda rooms use the same Stay360 rooms* · *currency differs* · *one uses breakfast, the other does not*.
- Changing a live mapping shows what will change and asks for a second factor.
- **History** tab with *Go back to version 3*.

### S4. Availability calendar

```
              Mon 28   Tue 29   Wed 30   Thu 31
Executive (5)    0        2        1        0 ⛔
  sold/held     4/1      3/0      4/0      5/0
  Booking.com    0        2        1        0
  Agoda          0        2       1→0…      0
```
- Large number = rooms left. A cell opens: active, out of order, blocked, sold, held, buffer, and **the history of changes** ("−1 at 11:20, Booking.com, Ahmed K.").
- A channel row shows what it was last told; `1→0…` means a change is on its way.
- Phone: one room type at a time, swipe by week.

### S5. Rate editing (one night or a few)
Select cells → side panel: price, minimum stay, closed to arrival/departure, stop selling, channel (*all* or one). Shows the resulting price on each channel. Below the floor, the button is disabled with the reason. Reason required over the guard rail.

### S6. Bulk rate update

```
Dates 28 Dec – 3 Jan   Days [Fri][Sat]   Rooms: All ▾  Rates: Flexible ▾
Change: Increase by 15 %                        [Preview]
─────────────────────────────────────────────────────────
42 prices change. Lowest 12,000 → 13,800. Highest 20,000 → 23,000.
2 prices would pass the highest allowed price and are left out. [See]
                          [Cancel]  [Send for approval]
```
The button applies exactly what was previewed. If prices changed meanwhile: "Someone changed prices. Preview again."

### S7. Booking inbox
Columns: received, channel, guest, dates, room, amount, who collects, state. Tabs: **New · Changed · Cancelled · Needs attention**. *Needs attention* holds unmapped and unmatched bookings with *Match room*, *Link to existing*, *Replay*. Empty: "All bookings are in order."

### S8. Booking details (channel panel added to the existing page)

```
Agoda · booking 88123441              Collected by Agoda
Do not collect the room price. Extras are paid here.
Guest total 51,750 · Commission 7,650 (estimated) · Expected payout 44,100
Dates, room or price can only be changed on Agoda.   [How?]
History: Booked 08:41 · Changed 09:15 (29 → 30 Dec) · Acknowledged
```
Four separate labels: **booking, stay, payment, channel**. *Mark no-show* explains the 48-hour deadline for Booking.com (I §I.4).

### S9. Sync problems

```
Agoda refused 6 prices for "Executive" (28 Dec – 2 Jan)
The price is below the minimum set on Agoda.
[Change the price rule]   Try again   Skip…      ▸ Technical details
```
Grouped by cause, not by message. Technical details show codes and the redacted reply. Filter by channel, age and cause.

### S10. Channel profitability
Table by channel: nights, revenue, ADR, commission, payment fees, relocation costs, **net revenue, net ADR, cost %**, cancellations. A bar chart compares net revenue. Warns when a figure is estimated. Every number opens its bookings.

### S11. Connection health
Status and since when · last send and receipt · waiting, failed, parked · hand-off time over 24 hours · outage history · *Send everything again*, *Compare bookings now*, *Reconnect*. A sentence at the top names the cause (J §J.8).

### S12. Property setup checklist
Exists; gains a *Selling online* section: room types have photos and guest limits · prices for 365 days · taxes approved · cancellation policy · payment account · booking page on · first channel connected · alert contacts set. Each item links to its screen and says who can do it.

---

## G.6 States every screen must have

| State | Behaviour |
|---|---|
| Loading | Outline of the page, never a blank screen |
| Empty | One sentence and the first action |
| No permission | "You can see this but not change it. Ask Sara (GM)." |
| Offline | Last saved view with its time; changes disabled |
| Partly failed | What worked, what did not, and *Try again* for the rest |
| Changed by someone else | Shows the difference; nothing is overwritten |

---

## G.7 Views by role

| Role | Lands on | Sees first |
|---|---|---|
| Receptionist | Today | Arrivals with *collect / do not collect*; new bookings |
| Desk supervisor | Today | Same, plus oversells and bookings needing attention |
| GM | Today | Needs you, connections, approvals |
| Revenue manager | Rates & availability | Next 30 nights, low availability, prices on each channel |
| Accountant | Reports | Statements, payouts overdue, differences |
| Owner | Overview, all properties | Net revenue by channel, direct share, open problems |
| Auditor | Audit trail | Read-only everything they are given |

---

## G.8 Guest messages

| Message | When | Direct guests | OTA guests |
|---|---|---|---|
| Confirmation | Booking saved | E-mail, WhatsApp link | The OTA sends its own. Stay360 sends none by default. |
| Changed / cancelled | At once | E-mail | The OTA informs the guest |
| Payment reminder | Before the deadline | E-mail, WhatsApp link | Only where the OTA's terms allow (decision N-14) |
| Before arrival | 2 days before | Directions, check-in time, pre-check-in link | Through the OTA's messages, no links to other booking pages |
| Check-in / check-out | On the day | In the guest app | Same, once in the house |
| Feedback | After departure | E-mail with opt-out | Only with the guest's consent |
| Upgrade or extras | 3 days before | With consent | During the stay only |
| Come back | 60–90 days later | With consent | **Never to a masked address**, never without consent |

- **Service or marketing** is a property of the template, not a choice of the sender. Marketing templates check consent and carry an opt-out.
- **WhatsApp:** today a click opens the chat (exists). The business interface, with approved *utility* and *marketing* templates charged per message [1], comes in Phase 4.
- **SMS** only as a fallback, once a local provider is chosen.
- No guest gets a marketing message between 21:00 and 09:00 local time.

[1] <https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing>, read through a search index on 22 December 2026.
