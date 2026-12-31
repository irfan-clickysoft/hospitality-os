-- 0189 A hotel's home country. Until now every guest who is not Pakistani counted as a foreign guest, so a hotel in Chicago could check an American in only
-- with a passport, on the "international" rate. Who is local now follows the business's country. A business in Pakistan works exactly as before.
ALTER TABLE property ADD COLUMN country char(2) NOT NULL DEFAULT 'PK' CHECK (country ~ '^[A-Z]{2}$');
COMMENT ON COLUMN property.country IS 'The country the branch is in, ISO 3166 alpha-2.';

-- One per business, as a guest is known to the whole business: that of its first open branch, like business_currency().
CREATE FUNCTION business_country() RETURNS char(2)
  LANGUAGE sql STABLE AS $$
  SELECT coalesce((SELECT country FROM property WHERE tenant_id = current_tenant_id() ORDER BY status = 'ARCHIVED', created_at, id LIMIT 1), 'PK')::char(2)
$$;
COMMENT ON FUNCTION business_country() IS 'The home country of the current business: that of its first open branch, PK when it has none. Its nationals are local guests.';

-- Migrations run as the schema's owner, whom forced row-level security shows no rows: the forcing is lifted for this transaction only (as in 0178).
ALTER TABLE property NO FORCE ROW LEVEL SECURITY;
ALTER TABLE guest NO FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY;
ALTER TABLE stay_guest NO FORCE ROW LEVEL SECURITY;

-- The branches that exist are in Pakistan, but for those that work in US dollars on American time (the US demo hotels).
UPDATE property SET country = 'US' WHERE currency = 'USD' AND timezone LIKE 'America/%';

-- There, Americans become local guests, and so do their bookings and their registration cards.
CREATE TEMP TABLE us_business ON COMMIT DROP AS
  SELECT DISTINCT tenant_id FROM property p WHERE country = 'US' AND NOT EXISTS (SELECT 1 FROM property x WHERE x.tenant_id = p.tenant_id AND x.country <> 'US');
UPDATE guest g SET residency = CASE WHEN g.nationality IS NULL OR g.nationality = 'US' THEN 'RESIDENT' ELSE 'NON_RESIDENT' END
  FROM us_business b WHERE g.tenant_id = b.tenant_id;
UPDATE reservation r SET residency = g.residency FROM guest g, us_business b
  WHERE r.tenant_id = b.tenant_id AND g.tenant_id = r.tenant_id AND g.id = r.guest_id AND r.residency <> g.residency;
UPDATE stay_guest s SET guest_type = NULL FROM us_business b WHERE s.tenant_id = b.tenant_id AND s.guest_type IS NOT NULL;   -- those kinds are Pakistan's document rules

ALTER TABLE property FORCE ROW LEVEL SECURITY;
ALTER TABLE guest FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;
ALTER TABLE stay_guest FORCE ROW LEVEL SECURITY;
