# Hosting a copy of the system

This is how to put a copy of the system on a server so that other people can use it from a browser — first as a **test copy** (for example for PayFast to try the payment steps), later, when you decide, as the real thing.

Everything runs from one folder on one server with Docker: the database, the system itself, and a web server that gets and renews the HTTPS certificate by itself. Nothing else needs installing.

## What you need

1. **A server.** Any Linux server (a "VPS") with Docker installed, 2 GB of memory or more, and ports 22, 80 and 443 open. Any provider will do; where it is located decides where the data physically lives, which matters before any real guest data goes on it.
2. **A domain name** (for example `test.yourdomain.com`) with an "A record" pointing at the server's address. The HTTPS certificate cannot be issued without it, and the system will not let you sign in over plain http (the session cookie is HTTPS-only).
3. About 20 minutes.

## A test copy, step by step

On the server:

```bash
git clone https://github.com/irfan-clickysoft/hospitality-os.git hos && cd hos
cp deploy/.env.example deploy/.env
```

Edit `deploy/.env` and fill in:

| Setting | What to put |
|---|---|
| `SITE_ADDRESS` | your domain, e.g. `test.yourdomain.com` |
| `POSTGRES_PASSWORD`, `HOS_OWNER_PASSWORD`, `HOS_APP_PASSWORD`, `HOS_ADMIN_PASSWORD` | four different passwords: run `openssl rand -hex 24` four times |
| `APP_ENCRYPTION_KEY` | run `openssl rand -base64 32`. **Keep a copy somewhere safe**: without it the stored second-factor secrets cannot be read |
| `HOS_TEST_COPY` | `1` |
| `DEMO_PASSWORD` | a password you choose (12 or more characters) that the demo users will share |

Then:

```bash
chmod 600 deploy/.env
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

The first start takes a few minutes (it builds the images, creates the database, applies all migrations and loads the Sunset demo business). Watch it with `docker compose -f deploy/docker-compose.yml --env-file deploy/.env logs -f api`. When you see the line "starting api", open `https://your-domain`.

Sign in with company code `sunset`, one of the demo users (`manager@sunset.local`, `hira@sunset.local`, `accountant@sunset.local`, …) and the `DEMO_PASSWORD`.

A second demo business, two US hotels with prices in dollars, is loaded beside it for consultants and partners: see [demo/us-hotel-demo.md](demo/us-hotel-demo.md).

### Rules for a test copy

- **Test data only.** Never put real guests, real payments or real company details on it. The demo users share one password.
- **Give a visitor a limited login**, such as `manager@sunset.local` or `hira@sunset.local`. Not `owner@sunset.local`.
- **Restarting never resets it**; the demo business is loaded only into an empty database.
- **To wipe it and start again:** `docker compose -f deploy/docker-compose.yml --env-file deploy/.env down -v` (this deletes the data), then `up -d --build`.
- **To take it down** when the meeting is over: `docker compose -f deploy/docker-compose.yml --env-file deploy/.env down`.

## A server that already runs other sites (shared staging)

When the server already has a web server on ports 80/443 (other sites, other stagings), do **not** use `deploy/docker-compose.yml`: its web part would fight for those ports. Use `deploy/docker-compose.shared.yml`: the same system, but the staff app and API are published only on `127.0.0.1:8081` (plain http, nothing reachable from outside), the database has no published port and a volume of its own, memory is capped (database 768 MB, API 768 MB, web 128 MB), and the **existing proxy** sends your domain to it and does the HTTPS.

```bash
git clone https://github.com/irfan-clickysoft/hospitality-os.git hos-pms && cd hos-pms
cp deploy/.env.example deploy/.env      # fill in as in the steps above: SITE_ADDRESS=pms-s.sunsetbb.com, four passwords, APP_ENCRYPTION_KEY, HOS_TEST_COPY=1, DEMO_PASSWORD
# if 8081 is taken, add HOS_LOCAL_PORT=8082 (or another free port) to deploy/.env and use it below
chmod 600 deploy/.env
C="docker compose -p hos-pms -f deploy/docker-compose.shared.yml --env-file deploy/.env"
$C up -d --build
$C logs -f api            # wait for "starting api"
curl -s http://127.0.0.1:8081/healthz     # answered by the system through the web part (the page at http://127.0.0.1:8081/ should also load)
```
`-p hos-pms` keeps this project's containers, network and volume apart from every other stack on the machine; always use the same `C=` line (also for `down`, `logs`, updates and backups).

Then add **one block** to the existing proxy (nothing else is touched), and reload it:

*Caddy* (`/etc/caddy/Caddyfile`; reload with `sudo systemctl reload caddy`):
```
pms-s.sunsetbb.com {
	reverse_proxy 127.0.0.1:8081
}
```
*nginx* (a new file in `/etc/nginx/sites-available/`, linked into `sites-enabled/`; a certificate from `sudo certbot --nginx -d pms-s.sunsetbb.com`; test with `sudo nginx -t`, reload with `sudo systemctl reload nginx`):
```
server {
	server_name pms-s.sunsetbb.com;
	location / {
		proxy_pass http://127.0.0.1:8081;
		proxy_set_header Host $host;
		proxy_set_header X-Forwarded-For $remote_addr;
		proxy_set_header X-Forwarded-Proto $scheme;
		client_max_body_size 12m;
	}
	listen 80;   # certbot adds the 443 / certificate lines itself
}
```
If the existing proxy itself runs **in Docker**, `127.0.0.1` inside it is *itself*: point it at the host instead (`host.docker.internal:8081` with `extra_hosts: ["host.docker.internal:host-gateway"]`, or the Docker bridge address, usually `172.17.0.1:8081`) and set `HOS_BIND=0.0.0.0` in `deploy/.env` so the port is reachable from that bridge. Keep 8081 **closed** in the cloud firewall (only 22, 80 and 443 open), so it is still not reachable from the internet.

`deploy/docker-compose.shared.yml` sets `TRUSTED_PROXIES=private_ranges` for Caddy, so the address your proxy passes on in `X-Forwarded-For` (the `proxy_set_header X-Forwarded-For $remote_addr` line above) is the one the system records for sign-ins, sessions and the audit trail. Without it every request would seem to come from the proxy, and one person's failed sign-ins (60 in 10 minutes from one address) would stop everybody from signing in. That is also why 8081 must stay closed to everyone but the proxy: whoever reaches it from a private address can say they are anyone. The ordinary set-up (`deploy/docker-compose.yml`, Caddy facing the internet itself) trusts no such header.

The address in the browser must be exactly `https://pms-s.sunsetbb.com` (that is what the system accepts as its origin; change `ALLOWED_ORIGINS` in `deploy/.env` if you serve it from another name). Updating, backups and restore work as above with the `C=` line instead of the long command; for backups use `COMPOSE="$C" bash scripts/backup-prod.sh`, which makes the script talk to this project's database.

**Not tested:** this shared layout has been validated (the compose file resolves, publishes only on 127.0.0.1, sets the right origin) but not run on a server; the images were only partly built here (Docker Hub rate limits).

## Each visitor's own address

The booking page limits what one visitor can do (searches, holds, tries), so the system must see each visitor's own address, not the address of a proxy in front of it. If it sees the proxy's, all visitors look like one, and on a busy day the limits hold back everyone at once.

- **The check**, after the first start and after any change to the proxy in front: on a phone, switch Wi-Fi off and open `https://<your address>/v1/health/address`. It shows the address the system records for you. Then open a "what is my IP" page on the same phone: the two must match. If you see an address starting `172.`, `10.` or `192.168.`, or your proxy's own, the system sees the proxy.
- **How it works:** the web part (`deploy/Caddyfile`) believes the `X-Forwarded-For` header only from the proxies in `TRUSTED_PROXIES` (in `deploy/.env`), reads it from the right so a visitor cannot write their own, and gives the API just the one address. The API believes that header only from private networks, where the web part is (`TRUST_PROXY`, set only for an unusual layout).
- **`TRUSTED_PROXIES`:** by default nobody, which fits Caddy straight on the internet (`deploy/docker-compose.yml`): visitors reach it themselves. The shared-server layout above sets the private networks, for the proxy on the same server (it reaches the container from a Docker network). Behind a load balancer or CDN on its own public addresses, set its addresses or ranges, separated by spaces, and check again. Set it only where nobody but that proxy can reach Caddy from those addresses: whoever can, can write any address in the header and have it believed (for example a connection that Docker forwards itself, which reaches Caddy from Docker's own private address). The proxy in front must set `X-Forwarded-For` (the nginx and Caddy blocks above do).

## The booking page's own address

Guests book on a name of the page's own, such as `book.sunsetbb.com`, apart from the staff app (the owner's decision of 28 December 2026; docs/booking-page-security.md, T8). The staff's sign-in is never sent to that name, and that name has no staff app and no staff routes: only the page, its code and pictures, and the public routes it calls. Until it is set, the page stays at `/book/` on the staff app's address, as before.

1. **A DNS record** for the new name, pointing where the staff app's name points: on the live system `book.sunsetbb.com` beside `stay360.sunsetbb.com`, on staging a name of its own beside `pms-s.sunsetbb.com` (for example `book-s.sunsetbb.com`). The same kind of record as the staff app's (an `A` record to the server's address, or a `CNAME` to the same name).
2. **`BOOK_ADDRESS=<that name>`** in `deploy/.env` (no `https://`), then start the system again with your usual `C=` line and `up -d`. The API, its worker and the web part all take it: Caddy gets the name's HTTPS certificate by itself, as for `SITE_ADDRESS`.
   - *On a shared server* (`docker-compose.shared.yml`): add the name to the existing proxy's block too, the same way as the staff app's (`pms-s.sunsetbb.com, book-s.sunsetbb.com { reverse_proxy 127.0.0.1:8081 }`, or a second `server_name` and `certbot -d`), keeping the `Host` header as it is.
   - *On AWS* (`clickysoft-platform`): `BOOK_ADDRESS` goes into staging's and production's settings there, for the API, the worker and the web part, and the name wherever the staff app's name is set up there (its DNS and HTTPS certificate). It takes effect with the next release.
3. **Check:** open `https://<that name>/book/<business>/<branch>`: the page opens. Open the old address `https://<staff app>/book/<business>/<branch>`: it moves to the new one. Open `https://<that name>/`: the page's own *There is no booking page at this address* (or, with step 4, the page of that business). On the manager's booking page screen the address, the QR card and the website button now show the new name: print the QR card again.
4. **Optional: `BOOK_HOME=<business>`** (its address name, such as `sunset`) in `deploy/.env`, then start the system again: `https://<that name>/` then opens that business's page (`/book/sunset`, a temporary redirect that keeps what the link carried). Leave it empty where the name serves several businesses.
   - *On AWS* (`clickysoft-platform`): `BOOK_HOME` goes into the production settings in SSM (`/platform/production/stay360/BOOK_HOME`) and into the API's settings in the stay360 compose files there; its smoke check of `/` on the book name must then expect 302, not 404, or the release is rolled back.

Old links (emails already sent, posters, the hotel's website button) keep working: the system sends them on to the new name, with what they carried. The guest's own booking page (the link in their email) stays on the staff app's address. Way back: empty `BOOK_ADDRESS` and start again; links to the new name then stop working, so keep the DNS record and name while any are out.

## Each hotel's own address

A business may give its booking page a name under its own domain, such as `book.creekhotel.pk` (the owner's choice of 28 December 2026; docs/booking-page.md, "Each hotel's own address"). The page of all its branches is then at `https://book.creekhotel.pk/`, each branch at `https://book.creekhotel.pk/<branch>`. Only a name under the hotel's domain, never the bare domain: the hotel's website stays where it is, and a CNAME keeps working when this server's address changes.

**On the server, once:**

1. The web part must face the internet itself, on ports 80 and 443 (`docker-compose.yml`; the AWS set-up does). It gets each hotel's HTTPS certificate the first time a guest opens the name, and only after asking the API that the name is a hotel's address in use (`on_demand_tls` in `deploy/Caddyfile`). Behind another proxy (`docker-compose.shared.yml`) this is not offered: that proxy would have to get the certificates.
2. **`HOTEL_ADDRESSES=on`** in `deploy/.env`, then start the system again with your usual `C=` line and `up -d`. The API, its worker and the web part all take it.
   - *On AWS* (`clickysoft-platform`): `HOTEL_ADDRESSES=on` goes into staging's and production's settings there, for the API, the worker and the web part, with the web part's `HOTEL_SITE` and `HOTEL_TLS` as `deploy/docker-compose.yml` sets them from it. The values come from SSM there, so `HOTEL_ADDRESSES` (and `BOOK_ADDRESS`) are parameters under the product's SSM path.
3. Hotels point their name at the page's own address (`BOOK_ADDRESS`, such as `book.sunsetbb.com`), or at the staff app's name if there is none. Set that first: then the staff app's name never shows a hotel's page.

**For each hotel** (the owner, on the booking page screen → *Your own address*):

1. Type the name (`book.creekhotel.pk`). The screen shows two DNS records to add where the hotel's domain is managed:
   - `CNAME` `book.creekhotel.pk` → the page's own address (`book.sunsetbb.com`);
   - `TXT` `_stay360.book.creekhotel.pk` → `stay360-verify=…`, a proof that this business, and no other, was meant.
   - Where the domain is at a provider that can put its own proxy in front (Cloudflare's orange cloud), the CNAME must be *DNS only*: proxied, the record cannot be seen and the provider would hold the certificate.
2. Press *Check the records* once they are added (DNS can take up to an hour). With both found the address is *In use*: guests' links, the emails, link previews, the QR card and the website button lead there, and old `/book/…` links go on to it with what they carried. A manager's preview stays in the staff app.
3. **Check:** open `https://book.creekhotel.pk/`: the page opens (the first visit takes a few seconds while the certificate is got). Open `https://book.creekhotel.pk/v1/me`: *Not found*.

**Way back:** *Stop using it* on the same screen; links lead to the system's page address again at once. The hotel may then remove its two records. A name that is not in use, or whose business is closed, is not found on this server and gets no certificate.

**To know:** each name gets its own certificate from Let's Encrypt, which allows 50 new names a week for one domain and 300 new orders every 3 hours for one server: far above what hotels will ask. The API keeps which name is whose for 30 seconds on each server, so a change shows on other servers within 30 seconds.

## Turning on email (Amazon SES)

Guest messages and company statements can be sent by email from the staff app. It stays off until the server has these settings in `deploy/.env`:

1. **SES**, in the AWS console, in the region you will use (for example `ap-south-1`):
   - Verified identities → create one for the domain `sunsetbb.com` (add the DKIM records it shows to your DNS) or for the single address `guestcare@sunsetbb.com`.
   - Account dashboard → **Request production access**. Until it is granted, SES only delivers to addresses you have verified.
2. **An IAM user** for the server (Lightsail instances cannot take an IAM role): create a user with no console access and a policy allowing only `ses:SendEmail` (and `ses:SendRawEmail`), then create an access key for it.
3. **`deploy/.env`** on the server:
   ```
   MAIL_FROM=guestcare@sunsetbb.com
   MAIL_REPLY_TO=guestcare@sunsetbb.com
   SES_REGION=ap-south-1
   PUBLIC_BASE_URL=https://pms.sunsetbb.com   # the address staff open the app at; scheduled-report emails and "Forgot password?" links lead to it
   AWS_ACCESS_KEY_ID=...
   AWS_SECRET_ACCESS_KEY=...
   ```
   Never commit this file or paste the keys into chat.
4. Restart the API only: `docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d api` (use your `-p hos-pms -f deploy/docker-compose.shared.yml` form on a shared server).
5. Check: open a booking → a guest message → **Write an email**, send it to your own address. If the button is missing, email is still off (`MAIL_FROM` or `SES_REGION` empty). If sending fails, **Reports → email log** is not built yet; ask for `GET /v1/properties/<id>/email/recent`, which shows the reason SES gave.

### Bounces and spam complaints

So that a wrong address is not tried again and the staff can see what became of each email:

1. In SNS (same region) create a **Standard topic**, e.g. `hos-mail`. Copy its ARN into `SES_SNS_TOPIC_ARN` in `deploy/.env`, and restart the API.
2. In SES → Verified identities → your domain/address → **Notifications** → set **Bounce**, **Complaint** and (optional) **Delivery** feedback to that topic.
3. In SNS, on the topic, **Create subscription**: protocol **HTTPS**, endpoint `https://<your site>/v1/hooks/ses`. The API confirms the subscription by itself; the status turns **Confirmed** within a few seconds. (The site must be reachable from the internet over HTTPS.)
4. Staff see the result under Administration → Guest messages → **Emails sent**: Delivered, Bounced or Marked as spam. A permanent bounce or a complaint puts the address on a "not emailed any more" list; a manager can allow it again there.

Only messages signed by Amazon for exactly that topic are believed; anything else gets a 403.

## Updating it

```bash
git pull
docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build
```

Database changes are applied automatically when the system starts.

## Background work

Some work is done by the clock, not by a person: rooms on hold go back on sale when their time is up, events are handed on, online payments that were not heard of are asked about, the owners get their daily email, and once an hour the room counts are compared with the bookings.

- With the Compose files above this runs in its own container, `worker`. It uses the same image as `api` and starts after it. If it stops, staff can keep working; the jobs wait.
- `ROLE` decides what a server does: `api` answers people only, `worker` runs the jobs only, and **not set means both**. So an installation with one server needs no change. If you set `ROLE=api` anywhere, make sure a `worker` runs too: nothing else runs the jobs.
- Several workers may run at once. Each job still runs once per turn; if a worker dies, another takes over within two minutes.

| Job | How often | What it does |
|---|---|---|
| `event-relay` | 5 seconds | hands events to the parts of the system that asked for them, in order for each booking; a failure is tried again after 10 seconds, then 20, 40 … and after eight failures the event is parked for a person |
| `expire-holds` | 30 seconds | gives the rooms of holds that ran out back to sale. A hold with money on it is never let go: the night audit lists it for a person to confirm or cancel |
| `online-payments` | 5 minutes | closes online payment requests whose time is up, asks PayFast about payments not heard of (live system only), asks guests for unpaid deposits and reminds them where a branch has that switched on (see `docs/payfast.md`); all of it is off with `ONLINE_PAYMENT_SCHEDULER=0` |
| `night-run` | 5 minutes | closes the day by itself at the branches that switched it on (Reports → Night audit), from the hour they chose and for three hours, and emails the people who may run the night audit when something is in the way; off with `NIGHT_RUN_SCHEDULER=0` |
| `auto-check-out` | 5 minutes | checks out the guests leaving today whose bill is settled, at the branches that switched it on (Today → Departures), once for each booking, from the time they chose and for two hours; what the desk's own check-out would refuse is left to the desk with the reason; off with `AUTO_CHECKOUT_SCHEDULER=0` |
| `owner-digest` | 10 minutes | the owners' daily email, when it is due; off with `DIGEST_SCHEDULER=0` |
| `ar-reminders` | 30 minutes | payment reminders to companies, between 9:00 and 18:00 at the branch, for businesses that switched them on (Companies → Receivables settings); each bill is reminded once for each set day; off with `AR_REMINDER_SCHEDULER=0` |
| `guest-notices` | 30 minutes | for each live branch: a task for the front desk (and an alert at check-in) three days before a stay that includes a guest's birthday, anniversary or other date on their profile; and, between 17:00 and 22:00 at the branch, one email with the departure instructions to each guest checking out the next day, where the branch switched that on (Branch → Guest information); off with `GUEST_NOTICES_SCHEDULER=0` |
| `housekeeping-evening` | 15 minutes | for each live branch that has turndown switched on (Housekeeping → Board → Housekeeping settings): from the branch's turndown time until 23:00, makes the evening turndown tasks for the rooms in the house, once a night; rooms with do-not-disturb are skipped; off with `HK_EVENING_SCHEDULER=0` |
| `inventory-check` | 1 hour | compares the room counts with the bookings of every live hotel. It reports differences and never repairs them by itself |
| `event-cleanup` | 1 hour | deletes delivered events older than 14 days. Bookings, payments and the audit log are not touched |
| `watch` | 1 minute | writes the alarms below |

### Alarms

When something needs a person, it is told in four places:

- **Email to whoever looks after the system**, if `ALARM_EMAIL` is set in `deploy/.env` and email is on: when something changes (at most one email in 15 minutes), once a day while it lasts, and when it is over.
- **Administration → Setup check**: each hotel sees whether its own room counts agree with the bookings, and the owner sees whether the background work runs.
- **The owners' daily email** names the hotel if its room counts do not agree.
- **The log**: a line with the word `ALARM`, at once and then every hour while it lasts, for a log monitoring that notifies on ` ALARM `.

The emails are sent by the background work itself. If the whole server or worker stops, none goes out: Setup check shows a stopped worker, and only a check from outside on `/healthz` notices a stopped server.

| Alarm | What it means | What to do |
|---|---|---|
| `EVENTS_LATE` | events have waited longer than 5 minutes | see whether the worker runs. Normal for a few minutes the first time this version starts, while old events are cleared |
| `EVENTS_PARKED` | events failed eight times | list them, fix the cause, send them again (below) |
| `HOLDS_LATE` | a hold ran out more than 2 minutes ago and still keeps its rooms | the log line above it names the business and the reason |
| `JOB_FAILING`, `JOB_SILENT` | a job failed three times in a row, or has not finished for a long time | read the reason in the same line |
| `COUNTS_DIFFER` | the room counts disagree with the bookings | the log names the hotel and nights; `GET /v1/properties/{id}/inventory-movements?roomTypeId=…&date=…` shows every change to one night. Do not correct the numbers by hand before the cause is known |
| `COUNTS_BYPASSED` | something changed the room counts without the system's own bookkeeping, for example a script on the database, or the previous version still running for a moment during an update | the same |

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec worker node apps/api/dist/cli/events.js parked
```

```bash
docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec worker node apps/api/dist/cli/events.js retry all
```

For a monitoring system: set `METRICS_TOKEN`, and both containers answer `GET /metrics` on port 3000 (Prometheus format) to whoever sends `Authorization: Bearer <token>`. The address is not passed on by the web server, so it cannot be reached from the internet. It holds numbers only: no hotel, guest or booking.

## Backups

```bash
bash scripts/backup-prod.sh
```

Run it by hand or nightly from cron (`0 2 * * *  cd /srv/hos && bash scripts/backup-prod.sh`). It keeps 30 days of dumps in `backups/`, together with a `hos-files-…tar.gz` of the uploaded files (invoice copies, room photos, documents), which live in the `hos_files` volume. **A backup on the same server is not enough**: copy the files to another machine or to cloud storage.

### Restoring

Stop the system, make an empty database, load the dump, start again:

```bash
C="docker compose -f deploy/docker-compose.yml --env-file deploy/.env"
$C stop api worker
$C exec -T db psql -U postgres -c "DROP DATABASE hos" -c "CREATE DATABASE hos OWNER hos_owner"
for e in btree_gist pgcrypto pg_trgm citext; do $C exec -T db psql -U postgres -d hos -c "CREATE EXTENSION IF NOT EXISTS $e"; done
$C exec -T db pg_restore -U postgres -d hos --exit-on-error < backups/hos-YYYYMMDD-HHMMSS.dump
$C start api worker
# the uploaded files (only if you are restoring them too):
$C exec -T api tar -C /data -xzf - < backups/hos-files-YYYYMMDD-HHMMSS.tar.gz
```

## Going from a test copy to the real business

Do not turn the test copy into the real thing. Make a new, empty copy with `HOS_TEST_COPY` left at `0` and `DEMO_PASSWORD` empty, then create your business and its owner's one-time sign-up link with
`docker compose -f deploy/docker-compose.yml --env-file deploy/.env exec api node apps/api/dist/cli/provision-tenant.js --slug sunset --name "Sunset Hospitality" --owner-email you@example.com --owner-name "Your Name" --site https://your-domain`
(the link is shown once; send it to the owner yourself), and enter your real details, rooms and rates on screen. Before real guest data goes anywhere: decide where the server lives, set up the nightly backup *and* the copy off the server, keep a safe copy of `APP_ENCRYPTION_KEY`, and open only ports 22, 80 and 443 in the firewall (the database is not exposed to the internet by this setup).

## What has and has not been tested

Tested (on a build machine, not a real server): both images build from a clean checkout; the full stack starts; roles, migrations and the demo business are created; restarting does not reseed; you can sign in through the web server; **the full owner browser test (every screen, conference room, rates, rooms, safe, invoices) passes against the containers**; the backup dump restores into a fresh database with the right owners and permissions.

**Not** tested: creating a real business with the command above (it is the same code the demo seed uses, but it has not been run inside a container); a real server and domain (so the automatic HTTPS certificate and your firewall), performance with real use, and anything that depends on PayFast calling the system back (`docs/payfast.md` says how to try it).
