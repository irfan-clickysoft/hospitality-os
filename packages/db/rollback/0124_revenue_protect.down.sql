-- Undoes 0124_revenue_protect.sql. Run by hand, as the schema owner (hos_owner), in one transaction, only with a backup taken first and the API stopped:
--   psql "$OWNER_URL" --single-transaction -v ON_ERROR_STOP=1 -f packages/db/rollback/0124_revenue_protect.down.sql
-- It deletes every payment policy, booking terms snapshot, follow-up task, call record, exception and OTA case. That data cannot be brought back except from the backup.
-- Bookings, payments and bills are not touched: Revenue Protect only ever added to them. Holds marked to confirm on payment become ordinary holds.
-- Deploy the previous API version before running this: the current one expects these tables.
-- Row-level security is forced on role_permission, so the schema owner would otherwise see none of its rows. Put back before the end.
ALTER TABLE role_permission NO FORCE ROW LEVEL SECURITY;
DELETE FROM role_permission WHERE permission_key LIKE 'revenue\_protect.%';
ALTER TABLE role_permission FORCE ROW LEVEL SECURITY;
DELETE FROM permission WHERE key LIKE 'revenue\_protect.%';
DROP TABLE rp_case_event;
DROP TABLE rp_case;
DROP TABLE rp_exception;
DROP TABLE rp_contact_log;
DROP TABLE rp_task;
DROP TABLE rp_settings;
DROP TABLE channel_payment_profile;
DROP TABLE reservation_payment_terms;
DROP TABLE payment_policy;
DROP FUNCTION payment_policy_frozen();
DROP TABLE revenue_protect_plan;
ALTER TABLE reservation DROP COLUMN confirm_on_payment;
DELETE FROM schema_migrations WHERE filename = '0124_revenue_protect.sql';
