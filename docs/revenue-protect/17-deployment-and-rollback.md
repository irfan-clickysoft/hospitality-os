# 17 · Deployment and rollback

**Deployed.** Merged into `main` on 26 December 2026 (#237) and released to the live system the same day with the owner's approval (release 74a8521e58cf), which applied migration 0124. Later releases follow [docs/releases.md](../releases.md): merge to `main`, then a production run that needs the owner's approval.

## 1. What a deployment does

**Migrations and the role sync run by themselves when the API starts** ([docs/go-live.md](../go-live.md)). So deploying this code:

1. Applies migration 0124: new tables, one new column on `reservation` (with a default), 8 new rights.
2. Gives the new rights to the built-in roles. The **Revenue Protect** section appears for every role with `revenue_protect.view`.
3. Starts the `revenue-protect` job every 5 minutes. It does nothing at a branch until a manager switches follow-up on.

What does **not** change by itself:

- No policy exists, so every new booking's advance is the rate plan's deposit rule, as before. Its terms are now also kept with the booking (version 1).
- No OTA profile exists, so **no payment request goes to an OTA's guests** (decision D-1): staff are refused, the automatic deposit rule skips them, and the advance is taken at the hotel. This changes what the desk can do on the day of the deployment, at every branch, until a manager saves each OTA's terms in Revenue Protect settings and they allow requests. Bookings from the branch's own channels are not affected.
- Follow-up is off at every branch. Nothing is sent to any guest by Revenue Protect.
- Bookings made before the deployment have no terms row and work as before, except that an OTA booking's guest is asked only once that OTA's terms are saved (above).
- No business has a plan row, so every part is visible.

## 2. Before deploying

1. Back up the database and files. On a server hosted with `deploy/docker-compose.yml`: `bash scripts/backup-prod.sh` ([docs/hosting.md § Backups](../hosting.md#backups)), and check that the dump is not empty. Sunset BnB's production runs on AWS and is deployed by the hosting platform (`clickysoft-platform`), whose backups are not in this repository: check there that a recent database backup exists before the release.
2. Deploy to staging first (merging to `main` does this). On staging:
   - Sign in as a manager; open each Revenue Protect tab.
   - Make a phone booking; check *Payment terms as booked*.
   - Run `apps/staff-web/e2e/revenueprotect.mjs` against staging (`STAFF_URL=…`), with its own test bookings, never real guests.
3. Decide the plan rows, if any business should not have every part:
   ```sql
   -- as hos_admin; BASIC, PROFESSIONAL or ENTERPRISE
   INSERT INTO revenue_protect_plan (tenant_id, tier, set_by) VALUES ('<tenant id>', 'PROFESSIONAL', '<your name>');
   ```
4. Optional: to deploy with the job stopped, set `REVENUE_PROTECT_SCHEDULER=0` in the API's environment.

## 3. Deploying

Follow [docs/releases.md](../releases.md). After the run, check:

- `GET /healthz` answers `{"status":"ok"}`.
- `SELECT filename FROM schema_migrations WHERE filename = '0124_revenue_protect.sql'` returns one row.
- The API log shows the `revenue-protect` job running without errors.

## 4. Going back

**Program only** (keeps the tables and their data): start the production run with the previous release id. The old program ignores the new tables. Bookings made in the meantime keep their advance on the booking as usual; their terms rows stay unused.

**Database too** (removes Revenue Protect and **all its data**: policies, terms, calls, exceptions, cases):

1. Back up first.
2. Go back to the previous release (above). The new program must not be running.
3. As `hos_owner`:
   ```bash
   psql "$DATABASE_URL_OWNER" -v ON_ERROR_STOP=1 -f packages/db/rollback/0124_revenue_protect.down.sql
   ```
   The script also removes 0124 from `schema_migrations`, so a later deployment applies it again from scratch. The database test *the rollback script removes all of it, and the migration applies again after it* checks this.
4. The script also removes the 8 rights from every role and from the list of rights.

**A database rollback is not reversible** without the backup. Only do it with the founder's approval.

## 5. Switches

| Switch | Effect |
|---|---|
| `REVENUE_PROTECT_SCHEDULER=0` | Stops the follow-up job everywhere |
| Settings → Follow-up → off | Stops follow-up at one branch |
| `revenue_protect_plan` row | Takes parts away from one business |
| Remove `revenue_protect.view` from a role | Hides the section from that role |
