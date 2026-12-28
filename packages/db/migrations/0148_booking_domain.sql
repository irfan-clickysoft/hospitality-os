-- 0148 A hotel's own address for its booking page, such as book.creekhotel.pk (the owner's choice of 28 December 2026; docs/booking-page.md,
-- "Each hotel's own address"). One per business: its page of all branches at https://<host>/, each branch at https://<host>/<branch>.
-- The business's owner types the name on the booking page screen; the hotel then adds two DNS records: a CNAME from the name to the
-- system's page address, and a TXT record at _stay360.<name> holding `token`, which proves the name's owner meant this business. The check
-- (apps/api/src/booking-page/hotel-address.ts) turns it LIVE; only then does the web server get it an HTTPS certificate, and links lead to it.
CREATE TABLE booking_domain (
  tenant_id    uuid PRIMARY KEY REFERENCES tenant(id),
  -- a sub-name (book.creekhotel.pk), lower case: at least three labels, as a CNAME cannot sit on a bare domain; unique across all businesses
  host         citext NOT NULL UNIQUE CHECK (length(host) <= 253
                 AND host ~ '^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.){2,}([a-z]{2,63}|xn--[a-z0-9-]{1,59})$'),
  token        text NOT NULL CHECK (token ~ '^[a-z0-9]{32}$'),
  status       text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'LIVE')),
  checked_at   timestamptz,
  -- what the last check did not find: CNAME (the name does not point to the system), TXT (the proof is missing or differs)
  problems     text[] NOT NULL DEFAULT '{}' CHECK (problems <@ ARRAY['CNAME', 'TXT']::text[]),
  live_since   timestamptz,
  version      integer NOT NULL DEFAULT 1,
  updated_by   uuid,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'LIVE') = (live_since IS NOT NULL))
);
COMMENT ON TABLE booking_domain IS 'A business''s own address for its booking page; LIVE once its DNS records were found (docs/booking-page.md).';

ALTER TABLE booking_domain ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_domain FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON booking_domain USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
-- A request names a host before its business is known (the page on that host, the web server asking whether to get a certificate for it).
-- Allow a transaction to read ONE row by its host, as tenant_slug_lookup does for a business's slug.
CREATE POLICY booking_domain_host_lookup ON booking_domain FOR SELECT
  USING (host = NULLIF(current_setting('app.lookup_host', true), '')::citext);

GRANT ALL ON booking_domain TO hos_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON booking_domain TO hos_app;
