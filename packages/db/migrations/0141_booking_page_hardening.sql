-- 0141 The booking page, step 8: hardening (docs/booking-page.md, docs/booking-page-security.md). The keyed hash of a visitor's address stays on
-- a hold for one day after the hold ends, so that how many times a visitor held and booked today can be counted, and is then cleared: the
-- hash could be matched back to an address by anyone holding the key.
ALTER TABLE booking_hold ALTER COLUMN visitor DROP NOT NULL;
COMMENT ON COLUMN booking_hold.visitor IS 'Keyed hash of the visitor''s address (per business). Kept one day after the hold ends, then cleared.';
-- a visitor's holds of the last day, open or ended
CREATE INDEX booking_hold_visitor_day ON booking_hold (tenant_id, visitor, created_at) WHERE visitor IS NOT NULL;
