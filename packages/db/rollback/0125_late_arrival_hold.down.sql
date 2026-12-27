-- Undoes 0125_late_arrival_hold.sql. Run by hand, as the schema owner (hos_owner), in one transaction, only with a backup taken first and the API stopped:
--   psql "$OWNER_URL" --single-transaction -v ON_ERROR_STOP=1 -f packages/db/rollback/0125_late_arrival_hold.down.sql
-- It deletes the record of which nights the night audit held for late arrivals. The room charges those audits posted stay on the bills.
-- Deploy the previous API version before running this: the current one expects this table.
DROP TABLE late_arrival_hold;
