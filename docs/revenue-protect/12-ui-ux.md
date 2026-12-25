# 12 · Screens

The section **Revenue Protect** (lock icon) is in the main navigation, before Finance, for anyone with `revenue_protect.view`. It uses the existing design system (cards, chips, status badges, sheets) and adds only three small layouts (`.rvp-tiles`, `.rvp-kv`, `.rvp-table` in `modern.css`). Every text is in English and Urdu (`src/i18n/rvp.ts`); Urdu is right to left. On a phone the tabs become a *Screen* menu.

Addresses: `#/protect?tab=<tab>`.

| Tab | Who sees it | What it is for |
|---|---|---|
| **Needs attention** (`attention`) | view | The queue. Filters: all, overdue or failed, high risk (only when risk is in the plan), follow-up due. Each row: guest and booking number, payment status, risk, arrival and source, outstanding of required and the deadline, the promise or last contact. Tapping opens the booking sheet |
| **Follow-up due** (`followup`) | follow_up | Tasks due now, with the guest's phone, *Log a call or message* and *Not needed* |
| **No-shows** (`noshows`) | view | Arrivals that have not come, with each check, the most that may be charged, the deposit held, the OTA's report deadline and nights given back |
| **OTA cases** (`cases`) | view | Open and recent cases; the next step and who must do it; the wait; the record of steps with references |
| **Dashboard** (`dashboard`) | report | Results for a period of arrivals. Advances held are labelled *not revenue*; what is not measured is listed |
| **Payment policies** (`policies`) | view | Published, draft and retired policies; *New policy*; *Try a booking* (the simulator); publish, retire and discard with the second factor |
| **Payment capabilities** (`capabilities`) | view | The provider matrix with evidence, the providers not built, and the parts in the business's plan |
| **Settings** (`settings`) | view (changes: manage) | Follow-up (on/off, automatic email, gap, high value, long stay, peak periods, steps per type of booking), OTA payment terms per OTA, no-show cut-off and grace, risk weights and thresholds |

## The booking sheet

Opened from any list. Top: guest, booking number, payment status, risk. Then: the reason in words; stay and total; advance needed and paid; deadline; *Not asked before*, shown only while that time is still ahead; follow-up group. Then *Why this risk level* (each factor with its points), *Payment terms as booked* (every version, its source and who booked it), *Follow-up to do*, actions (open the booking, the guest's phone, *Log a call or message*, *Exception*, *Open an OTA case*), and the calls and messages so far.

## Principles

- **Say what happened, in words.** Each status and risk comes with its reason. The capability page says *off* and why, rather than hiding the option.
- **A person decides.** No screen has a button that cancels a booking by itself. *Log a call* with *Cancellation requested* says that it does not cancel.
- **Don't invite mistakes.** Card methods are shown greyed out with the reason. The invalid-card form explains that an unpaid link is not a failed card, and says never to type the card number.
- **Business date, not the device clock.** Dates come from the branch (a test checks that no screen takes today's date from the browser).
- **Accessible.** The browser test runs axe (WCAG 2.2 AA) on the queue, the booking sheet, policies, settings and the phone and Urdu views: no serious or critical findings, and no sideways scrolling.

## Screenshots

Made by `apps/staff-web/e2e/revenueprotect.mjs` (pass a folder as its first argument). They are not committed, because the demo data changes.
