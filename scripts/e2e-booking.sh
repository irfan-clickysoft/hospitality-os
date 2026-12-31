#!/usr/bin/env bash
# The booking page end to end, as the automatic checks run it (.github/workflows/ci.yml, job booking-page) and as anyone can run it on their own
# machine: the demo data, the API, and in front of it the web server with the live system's own config (deploy/Caddyfile). Then the browser
# test of a whole booking (apps/staff-web/e2e/bookingpage.mjs), the page on a hotel's own name (e2e/hotel-address.mjs), and a short load test
# of search and hold (e2e/booking-load.mjs).
#
# Needs: Postgres with the databases of scripts/bootstrap-db.sh, a .env (from .env.example), the packages built (pnpm build), Chromium for
# Playwright, and a Caddy binary in $CADDY (the job takes the one in the caddy:2-alpine image the live system runs). Ports 3000 and 3001 free.
# The staff app is at http://localhost:3001 and the booking page at its own address, http://127.0.0.1:3001 (docs/hosting.md, "The booking
# page's own address"): two names of one machine, so the browser keeps them apart as it keeps stay360.sunsetbb.com and book.sunsetbb.com.
# A hotel's own name is http://book.creek.test:3001 (docs/hosting.md, "Each hotel's own address"): Chromium and curl are told it is this machine.
# WIPES the local hos_dev database (scripts/reset-dev.sh). Screenshots and the servers' logs go to $SHOTS (default ./e2e-shots).
set -euo pipefail
cd "$(dirname "$0")/.."
: "${CADDY:?set CADDY to a caddy binary}"
SHOTS="${SHOTS:-$PWD/e2e-shots}"; mkdir -p "$SHOTS"
WORK="$(mktemp -d)"
pids=()
stop() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$WORK"; }
trap stop EXIT

bash scripts/reset-dev.sh --yes > "$SHOTS/reset.log" 2>&1
set -a; . ./.env; set +a
# booking emails are written to a file instead of sent, for the test to read
export MAIL_DEV_OUTBOX="$WORK/mail.jsonl" MAIL_FROM=bookings@sunset.local PUBLIC_BASE_URL=http://localhost:3001 BOOK_BASE_URL=http://127.0.0.1:3001
# hotels' own names, without HTTPS on this machine
export HOTEL_ADDRESSES=on HOTEL_BASE_URL='http://{host}:3001'

# the live system's web server config, pointed at this machine's API and built pages
sed -e "s#root \* /srv#root * $PWD/apps/staff-web/dist#" -e 's#reverse_proxy api:3000#reverse_proxy localhost:3000#' deploy/Caddyfile > "$WORK/Caddyfile"
# the requests below come from this machine and stand in for a proxy in front, as on the shared server (deploy/docker-compose.shared.yml)
SITE_ADDRESS=:3001 TRUSTED_PROXIES=private_ranges BOOK_HOST=127.0.0.1 BOOK_ORIGIN=http://127.0.0.1:3001 HOTEL_SITE=http://book.creek.test:3001 HOTEL_OFF_ADDRESS=http://hotel-addresses.invalid:3001 "$CADDY" run --config "$WORK/Caddyfile" --adapter caddyfile > "$SHOTS/caddy.log" 2>&1 & pids+=($!)
(cd apps/api && exec ../../node_modules/.bin/tsx src/main.ts) > "$SHOTS/api.log" 2>&1 & pids+=($!)
for _ in $(seq 1 90); do curl -fs http://localhost:3001/healthz > /dev/null 2>&1 && break; sleep 1; done
curl -fs http://localhost:3001/healthz > /dev/null || { echo "the API did not start behind the web server; see $SHOTS/api.log and caddy.log" >&2; exit 1; }

# the address the API records is the visitor's own, as the web server passes it on (docs/hosting.md, "Each visitor's own address")
seen="$(curl -fs -H 'X-Forwarded-For: 198.51.100.7' http://localhost:3001/v1/health/address)"
[ "$seen" = '{"address":"198.51.100.7"}' ] || { echo "the API records $seen for a visitor at 198.51.100.7" >&2; exit 1; }

cd apps/staff-web
STAFF_URL=http://localhost:3001 BOOK_URL=http://127.0.0.1:3001 node e2e/bookingpage.mjs "$SHOTS"
STAFF_URL=http://localhost:3001 BOOK_URL=http://127.0.0.1:3001 HOTEL_URL=http://book.creek.test:3001 node e2e/hotel-address.mjs "$SHOTS"
STAFF_URL=http://localhost:3001 BOOK_URL=http://127.0.0.1:3001 node e2e/booking-load.mjs "${LOAD_SECONDS:-10}" "${LOAD_AT_ONCE:-20}" "$SHOTS/load.json"
