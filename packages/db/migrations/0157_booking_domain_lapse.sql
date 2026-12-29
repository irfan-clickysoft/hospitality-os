-- 0157 A hotel's own address that no longer leads to the system stops being used (D-106).
-- Once LIVE (0148), an address stayed LIVE whatever later checks found: a hotel that lost its domain, or pointed it elsewhere, kept the
-- system's own links, redirects and emails sending its guests to a name the system no longer serves. The API now checks LIVE addresses
-- again every hour (booking-page/hotel-address.ts). When a check finds the name no longer pointing to the system, it notes since when;
-- a check an hour or more later that still finds it so puts the address back to waiting for its records, and links lead to the system's
-- page address again. A check that finds the name pointing to the system again clears the note.
ALTER TABLE booking_domain ADD COLUMN missing_since timestamptz;
