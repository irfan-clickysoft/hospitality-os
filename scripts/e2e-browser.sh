#!/usr/bin/env bash
# Runs staff app browser tests (apps/staff-web/e2e/<name>.mjs) against the LOCAL stack: the staff app's development server on :3001 and the API on :3000,
# on the local demo database (hos_dev, as .env says). CI runs it on a fresh seed:   bash scripts/e2e-browser.sh smoke flows a11y
#   --reset   rebuild the demo (scripts/reset-dev.sh, which only touches hos_dev) before each test. Most tests other than smoke, flows and a11y need this:
#             they take rooms, move a branch's business day or use the demo's first refund number, and expect the demo as the reset leaves it.
# The API is restarted before each test, because it counts sign-ins in memory (15 per account in 10 minutes). Output, logs and screenshots: e2e-output/.
# Needs: pnpm install, the browser (pnpm --filter @hos/staff-web exec playwright install chromium), .env and the database (scripts/bootstrap-db.sh).
set -uo pipefail
cd "$(dirname "$0")/.."
reset=0; tests=()
for a in "$@"; do case "$a" in --reset) reset=1 ;; -*) echo "unknown option $a" >&2; exit 2 ;; *) tests+=("$a") ;; esac; done
[ ${#tests[@]} -gt 0 ] || { echo "usage: bash scripts/e2e-browser.sh [--reset] <test> [<test>...]   e.g. smoke flows a11y" >&2; exit 2; }
for t in "${tests[@]}"; do [ -f "apps/staff-web/e2e/$t.mjs" ] || { echo "no such test: apps/staff-web/e2e/$t.mjs" >&2; exit 2; }; done
[ -f .env ] || { echo ".env is missing (copy .env.example and set APP_ENCRYPTION_KEY)" >&2; exit 2; }
set -a; . ./.env; set +a
export STAFF_URL=http://localhost:3001            # the tests only ever talk to this computer
OUT="${E2E_OUT:-$PWD/e2e-output}"; mkdir -p "$OUT/shots"
# each server runs in its own session, which writes down its id, so the whole group (pnpm, tsx, node) is stopped together
api=""; web=""
start_group() { local pidfile="$OUT/$1.pid"; rm -f "$pidfile"; setsid bash -c 'echo $$ > "$0"; cd "$1" && shift && exec "$@"' "$pidfile" "${@:2}" > "$OUT/$1.log" 2>&1 &
  for _ in $(seq 1 50); do [ -s "$pidfile" ] && break; sleep 0.1; done; cat "$pidfile"; }
stop_group() { [ -n "$1" ] && kill -- "-$1" 2>/dev/null; for _ in $(seq 1 50); do kill -0 -- "-$1" 2>/dev/null || return 0; sleep 0.1; done; kill -9 -- "-$1" 2>/dev/null; return 0; }
trap 'stop_group "$api"; stop_group "$web"' EXIT
wait_for() { for _ in $(seq 1 90); do curl -fsS -m 2 "$1" 2>/dev/null | grep -q "$2" && return 0; sleep 1; done; echo "$3 did not start (see $OUT)" >&2; return 1; }

web=$(start_group web apps/staff-web ./node_modules/.bin/vite --port 3001 --strictPort)
wait_for http://localhost:3001/ '<div id="root"' 'the staff app' || exit 1

failed=()
for t in "${tests[@]}"; do
  [ -n "$api" ] && { stop_group "$api"; api=""; }
  if [ "$reset" = 1 ]; then bash scripts/reset-dev.sh --yes > "$OUT/reset-$t.log" 2>&1 || { echo "the demo could not be rebuilt for $t (see $OUT/reset-$t.log)" >&2; failed+=("$t"); continue; }; fi
  api=$(start_group "api-$t" apps/api pnpm exec tsx --env-file=../../.env src/main.ts)
  wait_for http://localhost:3000/readyz ready 'the API' || { failed+=("$t"); continue; }
  start=$(date +%s)
  (cd apps/staff-web && SHOTS="$OUT/shots" node "e2e/$t.mjs" "$OUT/shots") > "$OUT/$t.log" 2>&1; rc=$?
  printf '%-16s %s  %3ss  passed %s, failed %s\n' "$t" "$([ $rc = 0 ] && echo ok || echo FAILED)" "$(( $(date +%s) - start ))" "$(grep -cE '^(PASS|ok) ' "$OUT/$t.log")" "$(grep -c '^FAIL ' "$OUT/$t.log")"
  # on a failure, what the test printed last and what the API complained of, so the CI log alone tells what happened
  [ $rc = 0 ] || { failed+=("$t"); echo "    --- $t: last lines"; tail -n 25 "$OUT/$t.log" | sed 's/^/    /'; grep -E 'PAGEERROR' "$OUT/$t.log" | head -5 | sed 's/^/    /';
    echo "    --- API errors"; grep -iE '"level":(40|50)|error|warn' "$OUT/api-$t.log" | tail -n 10 | cut -c1-400 | sed 's/^/    /'; }
done
[ ${#failed[@]} = 0 ] || { echo "failed: ${failed[*]} (logs and screenshots in $OUT)"; exit 1; }
