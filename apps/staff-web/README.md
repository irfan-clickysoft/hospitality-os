# Staff app (`@hos/staff-web`)

Mobile-first, installable web app for housekeeping (and, next, security / maintenance / front-desk tablet). English and Urdu (right-to-left), works with no signal.

```bash
# once: API running with the dev seed
pnpm --filter @hos/api seed:sunset          # first time only
pnpm --filter @hos/api seed:demo-staff      # adds Sana (supervisor), Bilal and Ayesha (attendants); password: sunset-demo-passphrase
pnpm --filter @hos/api dev                  # API on :3000
pnpm --filter @hos/staff-web dev            # app on http://localhost:3001 (proxies /v1 to the API, so cookies and CSRF behave as in production)
```
Sign in with company code `sunset` and:

| Person | Email | Sees |
|---|---|---|
| Front desk | `hira@sunset.local` | Today queue, Reservations (and the workspace, check-in, check-out), Calendar, Rooms, Guests, Inbox, housekeeping board |
| Property admin | `manager@sunset.local` | all of the above plus Night audit |
| Housekeeping supervisor | `sana@sunset.local` | Board, Issues, Lost & found |
| Attendants | `bilal@sunset.local`, `ayesha@sunset.local` (Urdu) | My rooms |

Start from a clean slate any time with `scripts/reset-dev.sh` (local dev database only).
Open it on your phone via your Mac's LAN address (`http://<mac-ip>:3001`) — "Add to Home Screen" installs it.

## On a phone, as an app
- **Installing:** profile → **Install the app**. On Android (Chrome) and computers (Chrome, Edge) this asks the browser's own install question; on an iPhone, which has none, it shows the steps (Safari → Share → Add to Home Screen). The same steps are in Help. Chrome's automatic install pop-up is held back, because guests open their booking pages on this same site.
- **Icons:** `public/apple-touch-icon.png` (iPhone, which cannot use the SVG), `icon-192.png`, `icon-512.png` and `icon-maskable-512.png` (Android) are made from `public/icon.svg` by `node scripts/make-app-icons.mjs`; run it again after changing the logo.
- **Full screen:** opened from the home screen there is no browser bar; the top bar keeps clear of the status bar and the bottom buttons of the iPhone home bar (`src/phone.css`). An iPhone keeps the app's sign-in apart from Safari's, so staff sign in once more inside the app.
- **New versions:** an installed app has no reload button, so when it comes back to the front (and every half hour) it compares its script with the server's and offers **Reload** (`src/lib/update.ts`). It never reloads by itself; work waiting to be sent is kept on the phone through a reload.

## How it works offline
- Every action (start, finish, put back, skip, do-not-disturb, report a problem, lost & found) is sent at once; with no signal it is saved on the phone **with the time it really happened** and sent, in order, when the signal returns.
- The server treats repeats as no-ops, so a retry or double tap never double-counts. If someone else changed the room meanwhile, the action is dropped and the person is told.
- The last room list is kept, so the app opens and shows the day's work with no signal.

## Checks
```bash
pnpm --filter @hos/staff-web test        # translation parity, offline queue
pnpm --filter @hos/staff-web build
# browser tests (need: pnpm --filter @hos/staff-web exec playwright install chromium). The runner starts the staff app and the API itself, on the local demo, restarting the API before each test (it allows 15 sign-ins per account per 10 minutes):
bash scripts/e2e-browser.sh smoke flows a11y                         # what CI runs, on a fresh demo
bash scripts/e2e-browser.sh --reset books finance refundapproval     # tests that need the demo as the reset leaves it: rebuilds hos_dev before each one
# or one at a time against a stack you started yourself:
node apps/staff-web/e2e/smoke.mjs ./shots      # housekeeping: attendant, offline, Urdu, supervisor board
node apps/staff-web/e2e/desk.mjs ./shots       # front office: book, check in, pay, check out, walk-in, rack, cashier, audit (run after scripts/reset-dev.sh)
node apps/staff-web/e2e/flows.mjs ./shots      # the three workflows (late check-in, moving a guest, check-out with a balance) with their exceptions, plus roles, phone, Urdu, keyboard (run after scripts/reset-dev.sh)
node apps/staff-web/e2e/a11y.mjs               # axe-core audit of the shell and workflow pages (run after flows.mjs); fails on serious/critical findings
node apps/staff-web/e2e/office.mjs ./shots     # owner: every tab opens, conference room (space, hire, overlap refused, done, invoice), kitchen menu, grouped tabs on a phone (run after scripts/reset-dev.sh)
node apps/staff-web/e2e/install.mjs ./shots    # as an app: installable (manifest, icons), install steps on iPhone / Android / Urdu, full screen, new-version reload (against `pnpm build && pnpm preview`)
node apps/staff-web/e2e/propertysetup.mjs ./shots  # every branch's setup page opens, contact details save, a broken screen keeps the app usable, an out-of-date page offers Reload (against `pnpm build && pnpm preview`)
node apps/staff-web/e2e/books.mjs ./shots          # Bank Book and Cash Book: opening balance, an expense with its bill, a void, cash moved to the bank, Reports, Urdu, phone; the guest names the hotel account they paid into (against `pnpm build && pnpm preview`)
node apps/staff-web/e2e/cashaccount.mjs ./shots    # cash kept with a person: a branch's earlier handovers move out of head office's Cash Book, the next handover offers the account, an expense is paid from it; phone, Urdu, accessibility (against `pnpm build && pnpm preview`)
node apps/staff-web/e2e/companycheque.mjs ./shots    # a company pays by cheque: pictures, the bank it is from, the day its money is expected, confirmed or returned by someone else; Bank Book note, Transfers to approve; phone, Urdu, accessibility (against `pnpm build && pnpm preview`)
node apps/staff-web/e2e/petty.mjs ./shots          # Petty Cash: set up a branch, first issue by bank, expenses with bills, the summary at 80%, the CEO approves from the Inbox, next issue; the report in Reports, Urdu, phone (PETTY_BRANCH=Creek for another branch; can be run again and again)
node apps/staff-web/e2e/depositrule.mjs ./shots    # deposits asked for by itself: a manager's rule with booking sites off until their terms are read, one guest emailed, another waiting in the inbox for WhatsApp, the reminder, phone, Urdu, dark, accessibility (the same server as the next one, started with MAIL_FROM and MAIL_DEV_OUTBOX set)
node apps/staff-web/e2e/onlinedeposit.mjs ./shots  # a deposit paid online: PayFast's keys, asking the guest, the message, paying from a phone (a failed try, then a good one), money that does not fit, withdrawing, Urdu, dark, accessibility (needs the stand-in server in apps/api/test/serve-fake-gateway.ts, `pnpm preview`, and DATABASE_URL_ADMIN)
```
Translations live in `src/i18n/en.ts` and `ur.ts`; Urdu must define exactly the English keys (compiler + test enforce it). **The Urdu wording is a first draft and needs a native-speaker review before go-live.**

## Structure
`src/shell/` the frame (router, navigation model, command palette, top bar) · `src/pages/` Today, Inbox, the reservation workspace and the check-in, move-room and check-out workflows · `src/ui/ds.tsx` the shared parts (status badge, banner, save state, side panel, tabs, field, inline confirm) · `src/shell.css` their styles and the contrast-checked colour tokens · `src/desk/`, `src/screens/` the earlier screens, now tabs inside the sections.

## Urdu review
The Urdu wording is a first draft. `docs/urdu-review.csv` lists every text (1,400+) with where it appears, the English and the current Urdu, and an empty "Urdu (your correction)" column. Give it to a native Urdu speaker (open in Excel or Google Sheets, UTF-8) to fill in only where the Urdu is wrong or awkward; keep `{placeholders}` such as `{n}` or `{name}` exactly as in the English. Then apply it:
```bash
pnpm exec tsx scripts/import-translations.ts path/to/reviewed.csv   # edits the Urdu source files; refuses corrections that change a placeholder or use an unknown key
git diff apps/staff-web/src/i18n && pnpm --filter @hos/staff-web test
pnpm exec tsx scripts/export-translations.ts                         # regenerates docs/urdu-review.csv after texts change
```
