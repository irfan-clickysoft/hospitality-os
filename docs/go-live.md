# Go-live runbook: Sunset BnB (Creek, Boulevard, Ramna) on the new AWS account

> **How Sunset's live system is actually deployed.** Production is at `https://stay360.sunsetbb.com` and is deployed by the GitHub pipeline in `.github/workflows`, not by hand on a server. Sections 1 to 4 below describe setting up a *new* server from nothing (for example another customer, or rebuilding); for Sunset use "Releasing an update" first, and treat the rest as the checklist of what the environment must contain (settings, first-time setup, email, backups).

## Releasing an update (how new work reaches production)
1. **Merge to `main`.** Every push to `main` runs the tests, builds one release (API and web images, pinned by digest in Amazon ECR) and deploys it to **AWS staging**, a test copy with no real guests and no email. The run's summary shows the **release id** (12 characters).
2. **Check it on staging.** Open the new screens on staging and try them.
3. **Promote to production.** In GitHub: Actions, "Deploy to AWS production", "Run workflow" on `main`, and paste the release id from the green staging run. Production never builds: it runs exactly the images staging ran, and refuses a release that did not succeed on staging.
4. **Approval.** The run waits in the `aws-production` environment for the named reviewer to approve it; the approver is recorded. Until someone approves, the run shows "waiting" and nothing changes on production.
5. **After it deploys,** the API image applies any new database migrations and syncs roles and permissions by itself when it starts (unless the deployment sets `RUN_MIGRATIONS=0`; I have not seen the platform's settings, so confirm). Check `https://stay360.sunsetbb.com/healthz`.
6. **Rolling back:** run "Deploy to AWS staging" manually with an earlier release id to test it, then promote that older release the same way.

Things to know: a "waiting" production run for a release that is already live can simply be cancelled; the ids to use are the ones from staging runs, not commit hashes; settings such as email (SES), `PUBLIC_BASE_URL` and the second-factor switch are environment settings kept with the deployment, so check them there, not in this repository.


Owners: Irfan A. Rehman (`irfan@sunsetbb.com`, created by the seed) and Farooq Saleh (`farooq@sunsetbb.com`, invited by Irfan as Group Owner): equal partners, no extra approval rules.
Domain: `stay360.sunsetbb.com`. One server, one business ("sunset"), three properties.
Do the steps in order. Nothing here uses the demo seed: `HOS_TEST_COPY` stays `0`.

## 1. DNS (you do this at the domain registrar / Route 53)
| Record | Name | Value |
|---|---|---|
| A | `stay360.sunsetbb.com` | the server's **static public IP** (Lightsail static IP or an Elastic IP; never a changing one) |
| A | `book.sunsetbb.com` | the same IP: the guests' booking page, on a name of its own (docs/hosting.md, "The booking page's own address") |
| (SES) 3 × CNAME DKIM | shown by SES for `sunsetbb.com` | copy exactly from SES → Verified identities |
| (optional) TXT SPF/DMARC | `sunsetbb.com` | only if SES asks; do not replace an existing SPF record, merge `include:amazonses.com` into it |

Caddy gets the HTTPS certificates by itself once the A records point at the server and ports **80 and 443** are open in the AWS firewall. Keep 22 (SSH) limited to your own IP. Do not open 3000 or 5432.

## 2. `deploy/.env` on the server (never commit, never paste keys in chat)
```
SITE_ADDRESS=stay360.sunsetbb.com
PUBLIC_BASE_URL=https://stay360.sunsetbb.com
BOOK_ADDRESS=book.sunsetbb.com                   # the booking page's own name; empty keeps it at https://stay360.sunsetbb.com/book/…
HOTEL_ADDRESSES=                                  # on: each hotel's owner may give its page a name of its own (docs/hosting.md); empty keeps it off
POSTGRES_PASSWORD=<openssl rand -hex 24>
HOS_OWNER_PASSWORD=<openssl rand -hex 24>
HOS_APP_PASSWORD=<openssl rand -hex 24>
HOS_ADMIN_PASSWORD=<openssl rand -hex 24>
APP_ENCRYPTION_KEY=<openssl rand -base64 32>     # keep a copy off the server, or second-factor secrets are lost
MFA_ISSUER=Sunset BnB
HOS_TEST_COPY=0
DEMO_PASSWORD=
ONLINE_PAYMENT_LIVE=0                            # 1 opens real online payments through PayFast; leave it at 0 until they are wanted (docs/payfast.md)
MAIL_FROM=guestcare@sunsetbb.com
MAIL_REPLY_TO=guestcare@sunsetbb.com
SES_REGION=<region where SES is verified>
AWS_ACCESS_KEY_ID=<IAM user allowed only ses:SendEmail / ses:SendRawEmail>
AWS_SECRET_ACCESS_KEY=...
SES_SNS_TOPIC_ARN=<optional, for bounces; see docs/hosting.md>
# Second-factor prompts are OFF at launch (owners' decision, Dec 2026): sensitive actions (finance approvals, refunds, ID views, voids...) do not ask for an authenticator code.
# TO TURN THEM BACK ON LATER: delete the next line (or set it to 0), run `docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d api`,
# then each person enrols an authenticator in the app (their profile) and sensitive actions start asking for a fresh code. Nothing else changes.
STEP_UP_DISABLED=1
```

## 3. Start it
```
git clone https://github.com/irfan-clickysoft/hospitality-os.git /srv/hos && cd /srv/hos
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
curl -s https://stay360.sunsetbb.com/healthz        # expect ok
```
Migrations and built-in role/permission sync run automatically on every start.

## 4. Create Sunset and its three properties (once)
```
C="docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec -e SEED_OWNER_EMAIL=<owner's real email> -e SEED_TENANT_SLUG=sunset api"
$C node apps/api/dist/cli/seed-sunset.js           # tenant, owner, Boulevard (9 rooms), Creek (10), Ramna (8), live from today
$C node apps/api/dist/cli/seed-sunset-rates.js     # BAR + INTL rate plans with the owner's rate card
$C node apps/api/dist/cli/seed-sunset-accounts.js  # banks / cash accounts
$C node apps/api/dist/cli/seed-sunset-tax.js       # tax matrix as DRAFTS (an approver signs each off; nothing is charged until then)
```
`seed-sunset.js` prints a **one-time owner sign-up link/token** (shown once). The owner sets a password and enrols the authenticator app. These scripts refuse to run twice for the same slug.
The compose file already gives the api container all three database URLs these scripts use. They have not been run inside a container yet; if one fails, send me the message.

## 5. First-day setup in the app (owner)
1. Sign in and set the password. (The authenticator is not needed at launch; see `STEP_UP_DISABLED` above.)
2. Finance → Chart of accounts → **Load the standard hotel chart**; Finance → PMS posting → **Turn on**.
3. Approve the tax drafts (a second person with finance approval, with the advisor's reference).
4. Administration → Staff: invite managers, front desk, cashiers per property; assign roles per property.
5. Check each property's rooms, room types, rates, check-in/out times.
6. Reservations → Groups: create a test group, then cancel it, to confirm the tab shows for your roles.
7. Daily owners' summary: **one email for all branches** to every active Group Owner, with the figures in the message and charts (HTML, with a plain-text copy): who closed each night and when, what has not been done (branches not closed, open cashier drawers, transfers waiting, overdue departures, unanswered requests, urgent repairs, finance posting off), the day branch by branch, the last 7 days of revenue, tomorrow's arrivals/departures/bookings and the next 7 days booked, with revenue. It is sent as soon as the last branch closes its night; if some branch has not closed by 8 am the next morning it is sent then, saying which one. Needs email switched on (step 2). Preview it with `GET /v1/daily-summary?date=YYYY-MM-DD` and send by hand with `POST /v1/daily-summary/send` (a manager screen is not built yet). Switch off with `DAILY_SUMMARY_EMAIL=0`; the 8 am check can be switched off with `DIGEST_SCHEDULER=0`.
8. Email: open a booking → guest message → Write an email → send to yourself.

## 5b. Help and feedback for the team
Each person sees a **Help** button at the top: a first-day checklist for their kind of work, a how-to for each screen they may open (English and Urdu), and answers for when they are stuck. A new person gets a welcome card on Today once. **Report a problem** (profile menu or Help) sends a report to the owners' queue at `/feedback`; owners and general managers (permission `feedback.manage`) move it through Seen → Being worked on → (question) → Fixed, and the reporter confirms or reopens it. New reports ring the owners' bell.

## 6. Backups (before real guests)
Cron: `0 2 * * *  cd /srv/hos && bash scripts/backup-prod.sh`, and copy `backups/` off the server (S3 or another machine). Test one restore (docs/hosting.md).

## 7. Smoke test after go-live (10 minutes)
Per property: book a room, check in, take a payment, check out, issue the invoice. Group: block 3 rooms, book one, rooming list, group bill. Finance: trial balance shows the entries and the "hotel records and the books agree" check passes.

## Not verified here
This repo cannot be deployed from the build machine: the AWS steps, DNS, SES approval (production access) and the real HTTPS certificate are verified only once done on the server.
