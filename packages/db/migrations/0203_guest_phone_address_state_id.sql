-- 0203 US review, step 1 (docs/us-review/01-profiles-and-walk-in.md): phone numbers read by the hotel's country, where a guest lives, and the State ID.

-- Where the guest lives. Every part is optional. Region is the state, province or county.
ALTER TABLE guest
  ADD COLUMN address_line        text CHECK (length(address_line) <= 200),
  ADD COLUMN address_city        text CHECK (length(address_city) <= 100),
  ADD COLUMN address_region      text CHECK (length(address_region) <= 100),
  ADD COLUMN address_postal_code text CHECK (length(address_postal_code) <= 20),
  ADD COLUMN address_country     char(2) CHECK (address_country ~ '^[A-Z]{2}$');

-- A state ID card, for adults in the United States who do not drive.
ALTER TABLE stay_guest DROP CONSTRAINT stay_guest_id_type_check;
ALTER TABLE stay_guest ADD CONSTRAINT stay_guest_id_type_check CHECK (id_type IN ('CNIC','NICOP','PASSPORT','DRIVING_LICENSE','STATE_ID','OTHER'));

COMMENT ON COLUMN guest.phone_norm IS 'The phone number as digits with its country code. One typed without a country code is read as a number of the hotel''s own country (business_country(); apps/api/src/guests/phone.ts).';

-- Until now every number was read as a Pakistani one, so at a hotel in Chicago (312) 555-0142 and +1 312 555 0142 were two people. The numbers already saved are
-- read again from what was typed, by the rules of apps/api/src/guests/phone.ts. A business in Pakistan keeps its numbers as they are.
-- Migrations run as the schema's owner, whom forced row-level security shows no rows: the forcing is lifted for this transaction only (as in 0189).
ALTER TABLE property NO FORCE ROW LEVEL SECURITY;
ALTER TABLE guest NO FORCE ROW LEVEL SECURITY;

WITH home AS (
  SELECT DISTINCT ON (tenant_id) tenant_id, country FROM property ORDER BY tenant_id, status = 'ARCHIVED', created_at, id
), typed AS (
  SELECT g.tenant_id, g.id, h.country, regexp_replace(g.phone, '\D', '', 'g') AS d, regexp_replace(g.phone, '[^0-9+]', '', 'g') LIKE '+%' AS plus
  FROM guest g JOIN home h ON h.tenant_id = g.tenant_id WHERE h.country <> 'PK' AND g.phone IS NOT NULL
), dialled AS (
  SELECT tenant_id, id, country,
         CASE WHEN country IN ('US','CA') AND NOT plus AND d ~ '^011\d{7,}$' THEN substr(d, 4) WHEN d LIKE '00%' THEN substr(d, 3) ELSE d END AS d,
         plus OR d LIKE '00%' OR (country IN ('US','CA') AND d ~ '^011\d{7,}$') AS abroad
  FROM typed
), read AS (
  SELECT x.tenant_id, x.id,
         CASE WHEN x.country IN ('US','CA') AND NOT x.abroad AND x.d ~ '^[2-9]\d{9}$' THEN '1' || x.d
              WHEN z.code IS NOT NULL AND x.d ~ '^0\d{8,10}$' THEN z.code || substr(x.d, 2)
              ELSE x.d END AS norm
  FROM dialled x LEFT JOIN (VALUES ('GB','44'),('AE','971'),('SA','966'),('IN','91'),('BD','880'),('AU','61')) AS z(country, code) ON z.country = x.country
)
UPDATE guest g SET phone_norm = CASE WHEN length(r.norm) BETWEEN 7 AND 15 THEN r.norm END
  FROM read r WHERE g.tenant_id = r.tenant_id AND g.id = r.id AND g.phone_norm IS DISTINCT FROM CASE WHEN length(r.norm) BETWEEN 7 AND 15 THEN r.norm END;

ALTER TABLE property FORCE ROW LEVEL SECURITY;
ALTER TABLE guest FORCE ROW LEVEL SECURITY;
