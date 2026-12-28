-- 0149 Amounts that were kept in PKR unless told otherwise now start in the business's own currency: that of its first open branch.
-- Without this a hotel that works in dollars got PKR payment accounts (which its own payments then could not use), company accounts, rate proposals and books.
-- A business with no branch yet, and every business that works in PKR, gets PKR as before. Rows that exist keep the currency they have.
CREATE FUNCTION business_currency() RETURNS char(3)
  LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT currency FROM property WHERE tenant_id = current_tenant_id() ORDER BY status = 'ARCHIVED', created_at, id LIMIT 1), 'PKR')::char(3)
$$;
COMMENT ON FUNCTION business_currency() IS 'The currency of the current business: that of its first open branch, PKR when it has none.';

ALTER TABLE company         ALTER COLUMN currency      SET DEFAULT business_currency();
ALTER TABLE payment_account ALTER COLUMN currency      SET DEFAULT business_currency();
ALTER TABLE rate_proposal   ALTER COLUMN currency      SET DEFAULT business_currency();
ALTER TABLE gl_settings     ALTER COLUMN base_currency SET DEFAULT business_currency();
ALTER TABLE voucher         ALTER COLUMN currency      SET DEFAULT business_currency();
ALTER TABLE booking_agent   ALTER COLUMN currency      SET DEFAULT business_currency();
