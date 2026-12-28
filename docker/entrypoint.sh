#!/bin/sh
# Brings the database up to date, then starts the server.
#   RUN_MIGRATIONS=1 (default)  apply pending SQL migrations (needs DATABASE_URL_OWNER) and add any new built-in roles/permissions to every business
#   RUN_MIGRATIONS=0            skip both (several replicas: run one with 1, the rest with 0)
#   ROLE=api|worker             `api` answers people, `worker` runs the background jobs (start it with RUN_MIGRATIONS=0, after the api); not set: this server does both
#   HOS_TEST_COPY=1             a hosted TEST copy: fill an empty database with the Sunset demo business once, and the US demo hotels beside it (needs DEMO_PASSWORD; DEMO_HOTEL_PASSWORD gives the US hotels their own). Never for real guest data.
set -eu
cd /app
if [ "${RUN_MIGRATIONS:-1}" = "1" ]; then
  echo "[hos] checking database migrations"
  node packages/db/dist/migrate-cli.js
  echo "[hos] syncing built-in roles"
  node apps/api/dist/cli/sync-roles.js
fi
if [ "${HOS_TEST_COPY:-0}" = "1" ]; then
  node apps/api/dist/cli/seed-test-copy.js
  # a second demo business, the US hotel company of docs/demo/us-hotel-demo.md. It plays three weeks of hotel life, so it loads beside the running server,
  # with little memory and low priority; nothing waits for it and its failing stops nothing. Once it is there, a restart leaves it alone.
  (nice -n 10 node --max-old-space-size=256 apps/api/dist/cli/seed-demo-hotel.js || echo "[hos] the US demo hotel was not loaded; the server is not affected") &
fi
echo "[hos] starting ${ROLE:-api} on :${PORT:-3000}"
exec node apps/api/dist/main.js
