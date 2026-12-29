# 06 · Channel policy and compliance matrix

What Revenue Protect may and may not do for each booking source. For OTAs, **the branch's own contract decides**. The system cannot know it, so a manager enters it per branch and OTA (Revenue Protect → Settings → OTA payment terms) and answers for it. Until then the safest rule applies.

## 1. Direct sources

| Source | Advance asked | Payment request | Who decides the terms | Notes |
|---|---|---|---|---|
| Phone | By policy, else the rate plan | Yes, PayFast link | The hotel | The guest's terms are kept with the booking |
| WhatsApp | By policy, else the rate plan | Yes. The message waits in the inbox for a person to send | The hotel | The server cannot send WhatsApp |
| Website | By policy, else the rate plan | Yes | The hotel | A hold can confirm itself when the advance is paid |
| Walk-in | No (pays at check-in) | No | The hotel | A policy's advance does not apply |
| Company | No (billed to the company) | No | The company agreement | Unless a policy aimed at companies says otherwise |
| Travel agent | By policy, else the rate plan | Yes | The agent's agreement | |

## 2. OTAs

| | Booking.com | Airbnb | Agoda | Other OTA |
|---|---|---|---|---|
| Who usually collects | Depends on the country and the property's setup. Sunset BnB reports that Booking.com offers Pakistani hotels no prepaid option, so **assume paid at the property until the extranet's Finance page says otherwise** ([channel-manager C §C.7](../channel-manager/C-ota-connectivity-research.md)) | Airbnb collects from the guest and pays the host | Agoda Collect or Property Collect, per property | Read the contract |
| Payment requests outside the OTA | Partner terms restrict contacting guests outside Booking.com's tools. **Off until the contract is read** (founder decision N-14) | Not allowed: Airbnb collects | Read the contract | Read the contract |
| Stay360 with no profile saved | **No payment request** (decision D-1): staff are refused, the automatic rule skips the booking, follow-up plans nothing. The rate plan's advance is still shown, taken at the hotel. **Save the profile on day one** ([15](15-staff-sops.md)) | Same | Same | Same |
| Profile saved as *not checked* or *not allowed* | No payment request, manual or automatic (`OTA_TERMS_UNCONFIRMED`, `OTA_FORBIDS_REQUESTS`) | — | Same | Same |
| Profile saved as *OTA collects* (or *virtual card*) | No advance, no request (`OTA_COLLECTS`). No invalid-card case where the OTA collects | Set this for Airbnb | Agoda Collect | |
| Invalid card | Staff-assisted case. Reported in the extranet only after a real card failure | Not applicable (Airbnb collects) | Staff-assisted where the property collects | Staff-assisted |
| Cancellation | Only after a manager's approval and the OTA's own confirmation, recorded with its reference | Through Airbnb | Through Agoda | Through the OTA |
| No-show | Reported in the extranet before it is marked; by the profile's deadline | Through Airbnb | Through Agoda | Through the OTA |
| Virtual card | If the profile says *virtual card*: the OTA has the guest's money, so it is treated like *OTA collects*: no advance and no request (`OTA_COLLECTS`), whatever the terms say about asking. The card is charged outside Stay360 at the card terminal, by the hotel's own process. Stay360 does not see or store it | — | Same | Same |

### Booking.com: what we could confirm

The exact windows (how long a guest has to replace a card, when a property may cancel without charge, the latest time to report) **could not be read from Booking.com's own pages while this was written**: `developers.booking.com` was not reachable from the build environment (DNS failure, 25 December 2026). Search-index summaries of those pages say:

- A partner can report a card as invalid in the extranet, or through the Reporting API (`cc_is_invalid`), from the moment the reservation arrives until midnight on the check-in day, in the property's time zone.
- Booking.com then asks the guest for a new card. Summaries quote different windows (24 hours, 12 hours, as little as one hour for same-day bookings).
- A cancellation for an invalid card (`cancel_reservation_invalid_cc`) is allowed only when Booking.com's conditions are met.
- The Credit Card Status API applies to Smart Pay-at-Property reservations.

**None of this is relied on in code.** The system uses what the manager enters from the contract: the card replacement hours (1–168, 24 by default) and the no-show report hours (1–720, 48 by default). The staff procedure ([15](15-staff-sops.md)) says to read the window the extranet shows for each booking and to enter the same. Before the pilot, someone should open those pages from a normal network and confirm the defaults.

## 3. The nine steps for an invalid card

The brief asks for a nine-step workflow. Stay360 does it as follows; steps 1–2 happen before the case is opened.

| # | Step | Who | In Stay360 |
|---|---|---|---|
| 1 | The card is tried at the terminal, the payment provider or the OTA's card tool, and it fails | Staff | Outside Stay360 |
| 2 | Record the failure: which kind (declined by the issuer, expired, invalid number, insufficient funds, card not accepted, authentication failed), how it was found, and what was seen | Staff | Opening the case. The database refuses it without these, and the API refuses it where the OTA collects |
| 3 | Report the card in the OTA's extranet and record the OTA's reference | Staff | `REPORTED_TO_OTA`. The wait starts |
| 4 | Wait for the guest to give a new card, for the time the contract allows | — | `WAIT_NOT_OVER` until the wait ends |
| 5 | Check again: new card works, so the case closes with the booking kept; or still invalid | Staff | `RECHECKED` |
| 6 | Decide: cancel or keep the booking | Manager, second factor | `CANCELLATION_APPROVED` |
| 7 | Cancel in the extranet and record the reference | Staff | `CANCELLATION_SUBMITTED` |
| 8 | Record the OTA's answer with its reference. Only *accepted* cancels the booking in Stay360 | Staff | `OTA_CONFIRMED` |
| 9 | Put the rooms back on sale at the OTA, and record it | Staff | `AVAILABILITY_REOPENED` |

## 4. What is never done

- Report a card as invalid to get out of a booking. The case needs a real failure, and every step is in the audit log under the person's name.
- Treat an unpaid payment link as a card failure.
- Release rooms because a link expired or a reminder went unanswered.
- Use a reminder schedule as grounds to cancel an OTA booking.
- Ask for money the OTA has collected.
- Ask Booking.com guests to pay outside Booking.com automatically before a manager has confirmed reading the contract, or at all once the branch has recorded that the contract forbids it or has not been checked.
