#!/usr/bin/env bash
# Backup of the hosted database (the one in deploy/docker-compose.yml): a compressed dump, kept for KEEP_DAYS days.
# Run it from the project folder on the server, by hand or from cron:   0 2 * * *  cd /srv/hos && bash scripts/backup-prod.sh
#   BACKUP_DIR (default ./backups)   KEEP_DAYS (default 30)   COMPOSE (default: docker compose -f deploy/docker-compose.yml --env-file deploy/.env)
# It also saves the uploaded files (invoice copies, room photos, documents) as hos-files-<date>.tar.gz.
# A backup on the same disk is not enough: copy the files somewhere else too (another machine or cloud storage).
# Restore (tested): stop the api; create an empty database and its extensions, then load the dump —  see docs/hosting.md, "Restoring".
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="${COMPOSE:-docker compose -f deploy/docker-compose.yml --env-file deploy/.env}"
DIR="${BACKUP_DIR:-backups}"; KEEP="${KEEP_DAYS:-30}"
mkdir -p "$DIR"
f="$DIR/hos-$(date +%Y%m%d-%H%M%S).dump"; tmp="$f.partial"
# written under another name and kept only when complete, so a failed backup never looks like a good one
if ! $COMPOSE exec -T db pg_dump -U postgres -Fc hos > "$tmp"; then rm -f "$tmp"; echo "backup failed" >&2; exit 1; fi
if [ ! -s "$tmp" ] || [ "$(head -c 5 "$tmp")" != "PGDMP" ]; then rm -f "$tmp"; echo "backup failed: empty or unreadable dump" >&2; exit 1; fi
mv "$tmp" "$f"
# the uploaded files, same moment, same all-or-nothing rule
ff="$DIR/hos-files-$(date +%Y%m%d-%H%M%S).tar.gz"; ftmp="$ff.partial"
if ! $COMPOSE exec -T api tar -C /data -czf - files > "$ftmp" || [ ! -s "$ftmp" ]; then rm -f "$ftmp"; echo "the database was saved to $f but the uploaded files could not be: backup failed" >&2; exit 1; fi
mv "$ftmp" "$ff"
find "$DIR" \( -name 'hos-*.dump' -o -name 'hos-files-*.tar.gz' \) -mtime +"$KEEP" -delete
echo "backed up to $f ($(wc -c < "$f" | tr -d ' ') bytes) and $ff ($(wc -c < "$ff" | tr -d ' ') bytes)"
