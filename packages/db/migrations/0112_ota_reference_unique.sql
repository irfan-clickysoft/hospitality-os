-- 0112 One OTA booking, one entry. The same OTA reference typed in twice takes two rooms out of sale for one guest, so a second live booking with the
-- same reference is refused. Only for bookings that came from an OTA: elsewhere the field holds a purchase order or quotation number, which several
-- bookings share on purpose (a quotation for more than ten rooms becomes several bookings).
-- Bookings that already share a reference are not touched and do not stop this migration: the later ones are marked, and Setup check lists them for a
-- person to decide which one is real.
ALTER TABLE reservation ADD COLUMN ext_ref_duplicate boolean NOT NULL DEFAULT false;

-- the owner that runs migrations is itself held by row-level security; lifted for this one statement, inside this transaction
ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY;
UPDATE reservation r SET ext_ref_duplicate = true
 WHERE r.source LIKE 'OTA\_%' AND btrim(r.external_ref) <> '' AND r.status <> 'CANCELLED'
   AND EXISTS (SELECT 1 FROM reservation e WHERE e.tenant_id = r.tenant_id AND e.property_id = r.property_id AND e.source = r.source
                 AND lower(btrim(e.external_ref)) = lower(btrim(r.external_ref)) AND e.status <> 'CANCELLED' AND (e.created_at, e.id) < (r.created_at, r.id));
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;

-- a cancelled booking does not count, so one cancelled by mistake can be entered again under its reference
CREATE UNIQUE INDEX reservation_ota_ref_uq ON reservation (tenant_id, property_id, source, lower(btrim(external_ref)))
  WHERE source LIKE 'OTA\_%' AND btrim(external_ref) <> '' AND status <> 'CANCELLED' AND NOT ext_ref_duplicate;
