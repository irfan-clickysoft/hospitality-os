# Deliverable J — Security and Reliability Blueprint

Covers roles and permissions, tenant isolation, credentials, webhooks, privacy, card data, monitoring, retry, incidents and recovery. It extends the Phase 0 security design (`docs/phase-0/06`) and does not replace it.

---

## J.1 Who may do what

The brief names nine roles. Most exist as templates in Stay360; three are new.

| Brief's role | Stay360 template |
|---|---|
| Platform administrator | **New**, in a separate platform sign-in, never inside a tenant |
| Tenant owner | `group_owner` |
| Hotel group administrator | `group_gm` |
| Property general manager | `general_manager` |
| Revenue manager | **New** `revenue_manager` |
| Front-desk supervisor | `property_admin` |
| Receptionist | `front_desk_agent` |
| Accountant | `accountant`, `branch_accountant` |
| Auditor | **New** `auditor`, read-only, with the audit trail |

**Defaults.** ● allowed · ◐ allowed, but the change waits for a second person · – not allowed. Every right applies only to the properties the person has been given.

| Permission | Platform admin | Owner | Group admin | GM | Revenue mgr | Desk supervisor | Receptionist | Accountant | Auditor |
|---|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|:-:|
| `channel.view` see connections and health | health only | ● | ● | ● | ● | ● | – | ● | ● |
| `channel.connect` connect, activate, disconnect 🔐 | – | ● | ● | ◐ | – | – | – | – | – |
| `channel.map` map rooms and rates 🔐 | – | ● | ● | ● | ◐ | – | – | – | – |
| `channel.pause` stop a channel quickly | – | ● | ● | ● | ● | ● | – | – | – |
| `channel.sync` retry, full sync, reconcile | – | ● | ● | ● | ● | ● | – | – | – |
| `rate.manage` prices and restrictions | – | ● | ● | ● | ● | – | – | – | – |
| `rate.bulk` change many nights | – | ◐ | ◐ | ◐ | ◐ | – | – | – | – |
| `rate.approve` approve someone else's change 🔐 | – | ● | ● | ● | – | – | – | – | – |
| `inventory.overbook` set an overbooking limit 🔐 | – | ● | ● | ● | – | – | – | – | – |
| `oversell.resolve` resolve an oversell | – | ● | ● | ● | – | ● | – | – | – |
| Edit reservations | – | ● | ● | ● | – | ● | ● | – | – |
| See OTA statements and payouts | – | ● | ● | ● | – | – | – | ● | ● |
| Settle commission, write off 🔐 | – | ● | ● | – | – | – | – | ● | – |
| Export data | – | ● | ● | ● | ● | – | – | ● | ● |
| `integration.platform` provider keys, unroutable messages, provider health 🔐 | ● | – | – | – | – | – | – | – | – |

🔐 needs a fresh second factor. Nobody approves their own change. **A receptionist never changes prices or connections, but sees on the booking itself whether to collect payment.**

**The platform administrator cannot read guest data or bookings.** Support access to a tenant needs the owner's approval, expires after four hours, and is recorded in that tenant's audit trail.

---

## J.2 Keeping tenants apart

Today's protection is strong: forced row-level security, composite keys and tests (B). Distribution adds one new danger: **a message from outside names a property, and Stay360 must decide whose it is.**

| Layer | Rule |
|---|---|
| **Routing** | `(provider, external property id)` maps to exactly one tenant and connection through a unique index (F §F.3.7). With Channex, Stay360 creates the property through the API, so the id is known before any booking arrives. |
| **No guessing** | An unknown property id is stored, marked *unroutable* and raised to the platform team. Never matched by hotel name. |
| **One switch** | The worker sets the tenant once per transaction, from the route. No code path accepts a tenant id from a message. |
| **Second check** | Inside the transaction, the connection's own external id must equal the one in the message. A mismatch aborts and alerts. |
| **Platform tables** | The raw message store has no tenant column until it is routed. The staff API cannot read it. |
| **Moving a property** | An external property id can be re-assigned only after the old connection is *Disconnected*, by a platform administrator with a second person. |
| **Shared provider key** | One Channex key reaches all hotels. It lives only in the worker and is never used for a request started by a browser without first checking the connection's tenant. |
| **Logs** | Tenant and connection id, never guest names |

**Property isolation inside a tenant:** each connection, mapping, alert and oversell belongs to one property and is filtered by the user's property access. A person with access to Creek only gets *not found* for Boulevard.

**Proof:** the test suite `TC-ISO-*` (L §L.5) must pass on every build.

---

## J.3 Credentials and secrets

| Secret | Where | Rotation |
|---|---|---|
| Provider API key | Cloud secrets manager; read by the worker at start | Every 6 months, and at once after a suspected leak |
| Webhook secret | Encrypted in the database, bound to provider and environment | With the API key; old and new both accepted for 24 hours |
| Per-connection tokens (if a channel needs them) | `channel_credential`, AES-256-GCM, tied to tenant + connection + kind so it cannot be copied to another row | Before expiry; alert 14 days ahead |
| Hotel's **OTA password** | **Never asked for, never stored** | — |

- Screens show only *Connected on 4 January by Sara, expires 3 July*. The secret itself is never shown again.
- Airbnb: the owner signs in on Airbnb's own page. Stay360 never sees the password.
- The encryption key has a version. A rotation job re-encrypts rows in the background (new; the format already supports it).
- Test and production use different provider accounts, keys and web addresses. The staging system cannot reach a live hotel.
- Secret scanning runs in CI. Request logs drop authorisation headers and message bodies.

---

## J.4 Receiving messages safely

1. HTTPS only, one address per provider and environment.
2. Verify the provider's signature or secret header with a constant-time comparison **before** reading the body. If a provider signs nothing, use a long random secret in the address, an IP allow-list where it publishes one, and treat the message only as a hint to fetch the booking from the provider's API.
3. Reject bodies over 1 MB, and messages older than 10 minutes where a timestamp is signed.
4. Store the raw message encrypted, then answer 200. Process later.
5. A repeated event id is acknowledged and ignored.
6. Rate-limit per provider; count failures; alert at 20 bad signatures in 5 minutes.

**Default for Channex: treat a webhook as a doorbell.** It wakes the worker, which reads the unacknowledged bookings feed. A forged or lost webhook then changes nothing, and a timed read every 5 minutes covers missed ones.

---

## J.5 Privacy and guest data

- **Law.** As far as secondary sources show, Pakistan had not enacted a general data-protection law by November 2026. A bill had cleared the Cabinet but not Parliament, and drafts would require some critical data to stay on servers in Pakistan [1]. **Have a lawyer confirm** before choosing where data is hosted. **Phase 0 excluded hosting in India, but the deploy workflows point to Mumbai** (AUD-D12, decision N-15). Hotels with guests from the EU or UK may also fall under those regions' rules.
- **Encryption.** TLS 1.2 or newer on every connection, inside and outside. Disks, backups and files encrypted by the cloud. On top of that, channel tokens, stored OTA messages and ID numbers are encrypted by the application itself, as ID numbers are today.
- **Identity documents** are never sent to a channel or provider, and never taken from one. The rules of Phase 0 `06` §AJ.5 stay: extra permission, reason, record of every view.
- **Who looked at what.** Opening a stored OTA message, an unmasked ID number or a guest export is recorded with person, time and reason.
- **Minimum data.** Only guest name, contact, party size, stay, price and requests are kept from an OTA message. The rest stays in the encrypted original for 90 days.
- **OTA contact details.** Masked e-mail addresses are used only for service messages about that stay (E CHM-NOT-003).
- **Processors.** The connectivity provider is a data processor. The contract covers purpose, location, sub-processors, breach notice within 48 hours, and deletion on exit.
- **Erasure.** Guest details become anonymous; the amounts, dates and tax records remain.
- **Consent.** Service messages rest on the booking. Marketing needs a separate, recorded yes.

Retention periods are in F §F.12.

---

## J.6 Payment cards and virtual cards

**Goal: no full card number ever enters Stay360's servers, logs, database or support tools.**

| Case | Design |
|---|---|
| Website payments | The payment company's hosted page or embedded fields. The hotel's website never touches card data. PCI's guidance for the simplest self-assessment (SAQ A) requires that *all* card fields come from a compliant provider and that the site is protected against script attacks [2]. The acquiring bank confirms which form applies. |
| Virtual cards from OTAs, **pilot** | Staff open the card in the OTA's own extranet and charge it on the hotel's terminal. Stay360 shows *Virtual card: ready to charge from 3 March, PKR 44,100* and records the receipt. **Nothing to certify.** |
| Virtual cards, **later** | Only through a certified vault: Stay360 stores a reference and asks the vault to charge. Needs a written answer from the provider (C Q4) and decision N-06. |
| A card number typed into notes | Detected by pattern, blocked with a plain message, and masked if found in an incoming message |

Virtual cards are still card numbers. One Mastercard FAQ treats single-use ones as out of PCI scope only if the merchant can show they are deactivated after use [3], so assume they are **in** scope. Channex states it is not itself PCI DSS certified and uses certified providers for cards (C §C.6).

---

## J.7 Health, monitoring and alerts

The eight health statuses and their exact rules are in F §F.3.8.

**Measured per connection, every minute:** last successful send and receive; oldest unsent change; jobs waiting, failed and parked; time to hand-off (median and 95th percentile); error rate by class; the provider's response time; refusals for sending too fast; mapping failures; history of outages with start, end and cause; bookings received, waiting, quarantined and unacknowledged; last full sync and its differences; credential expiry; whether the provider answers a simple request.

| Severity | Triggers | Who is told | If nobody responds |
|---|---|---|---|
| **Critical** | Oversell · booking for an unmapped room · sign-in failed · availability undelivered for 60 min · acknowledgement 10 min late · OTA cancelled a guest in the house | GM and duty manager: app, e-mail, within 5 min | After 30 min: owner and group admin; from Phase 4 also WhatsApp |
| **Warning** | Sync delayed over 15 min · price outside its limits · mismatch found · credential expires in 14 days · price differs over 5% from expected | Revenue manager, GM: app | Daily summary |
| **Information** | New booking · full sync finished · mapping version changed | Inbox only | — |

- One problem is one alert that counts up, not fifty messages.
- An outage affecting many hotels raises **one platform alert** and a notice on each hotel's screen, not one critical alert per hotel.
- Alerts carry the next step: *"Creek is short 1 Executive room on 28 December. Open the case."*

---

## J.8 Our fault or theirs?

The screen names the cause, so a hotel does not call the wrong company.

| Signal | Shown as | Message |
|---|---|---|
| Provider errors or time-outs on **several tenants** | Provider outage | "Our connection partner is having a problem. Your changes are saved and will be sent when it recovers." |
| Failures on **one channel** across tenants, others fine | OTA outage | "Agoda is not accepting updates at the moment. Other channels are fine." |
| 401/403 on **one connection** | Access problem | "Booking.com no longer accepts our access to this hotel. Reconnect it." |
| Validation errors on **one connection** | Setup problem | "Room *Deluxe* no longer exists on Agoda. Check the mapping." |
| Changes not turning into jobs; queue growing while the provider answers | **Stay360 fault** | "We are behind with sending updates. Our team has been alerted." |

A **test probe** makes the last row reliable: every 5 minutes a test hotel in production changes one night and must see the hand-off within 2 minutes. If the probe fails while the provider's health check passes, the fault is Stay360's.

---

## J.9 Retry and replay

| Action | Why it is safe |
|---|---|
| Retry a failed send | It recalculates today's truth; it never re-sends an old number (F §F.7) |
| Full sync | Compares and sends differences only. Limited to one per connection every 15 min. |
| Replay a stored booking message | The unique keys and the revision check make a repeat do nothing |
| Skip a parked job | Needs `channel.sync` and a reason; the next full sync still corrects the channel |
| Link a quarantined booking to an existing one | Shows both side by side; records who decided |

**Never offered:** editing a message before replay, or deleting a booking message.

---

## J.10 Incidents

| Level | Example | Response |
|---|---|---|
| **1** | Data seen by the wrong tenant; provider key leaked; bookings lost | At once. Stop the affected function, rotate keys, tell affected hotels within 24 hours, written report in 5 days |
| **2** | Availability not sent for over 60 min for many hotels | 30 min. Notice on screen; advise closing dates in the extranet for hotels at risk |
| **3** | One hotel's connection down | 4 working hours |

**Runbooks to write before go-live:** provider outage · OTA outage · leaked key · booking routed wrongly · duplicate bookings · restore from backup · emergency stop for all channels.

**Emergency stop.** A platform administrator can stop *all outbound messages* with one switch and a second person. Bookings keep arriving. Used when Stay360 itself is sending wrong prices or availability.

---

## J.11 Recovery

Phase 0 targets stand: at most **5 minutes of data lost**, point-in-time backups for 35 days, monthly restore drill.

**A restore is dangerous for distribution**, because the restored database is older than what the channels were told and may lack recent bookings. Order of work:

1. Start with outbound messages **stopped**.
2. Restore the database to the latest point.
3. Fetch from the provider every booking changed since *24 hours before* the restore point. The unique keys drop those already present.
4. Re-enter direct bookings made in the lost minutes, from confirmation e-mails.
5. Run the consistency check and resolve oversells.
6. Clear what Stay360 believes the channels were told; run a full sync.
7. Turn outbound messages back on, one property at a time.

This is rehearsed on staging before the first live channel and twice a year after (L TC-20). One gap matters: Channex masks guest contacts after acknowledgement, so step 3 recovers the booking and dates but perhaps **not phone and e-mail**. Those come from the OTA extranet.

**If Stay360 is down for longer:** each hotel downloads tomorrow's arrivals and the next 7 days' availability every evening (automatic e-mail), and closes sales in the extranet if the outage passes one hour.

---

## J.12 Security work before the first live channel

- [ ] Threat model for routing, webhooks and the public booking API
  - the public booking API (the booking page): [booking-page-security.md](../booking-page-security.md), December 2026; routing and webhooks still to do
- [ ] Penetration test covering tenant isolation and the booking API; no high findings open
- [ ] Isolation suite green; secret scanning on; dependency scan clean of critical issues
- [ ] Provider contract with data-processing terms signed
- [ ] Key rotation rehearsed · restore rehearsed · emergency stop rehearsed
- [ ] Runbooks written; two named people on call

---

[1] <https://pakcec.com/data-protection-law-pakistan/> and <https://bvlogic.com/b2b/pakistan/> (secondary) · [2] <https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants> (official) · [3] Mastercard, *Virtual Card Numbers and SDP Compliance FAQs*, 30 November 2023 (official, network-specific). All read through a search index on 22 December 2026.
