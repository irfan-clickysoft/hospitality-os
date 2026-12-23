-- 0121 How much of a booking's cancellation and no-show fees was waived, as an amount. One yes/no for the whole booking was overwritten by each
-- cancellation, so a party with one room's fee charged and another's waived read "waived" for both, while the bill showed the charge.
-- penalty_minor stays the fees assessed; penalty_minor - penalty_waived_minor is what was charged; penalty_waived now means all of it was waived.
ALTER TABLE reservation ADD COLUMN penalty_waived_minor bigint NOT NULL DEFAULT 0;

-- before now: what was assessed less the fees that stand on the guest's bill (posted and not taken back)
-- (the owner that runs migrations is itself held by row-level security; lifted for this one statement, inside this transaction)
ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY;
ALTER TABLE folio NO FORCE ROW LEVEL SECURITY;
ALTER TABLE folio_posting NO FORCE ROW LEVEL SECURITY;
UPDATE reservation r SET penalty_waived_minor = least(r.penalty_minor, greatest(r.penalty_minor - coalesce((
    SELECT sum(x.amount_minor) FROM folio f JOIN folio_posting x ON x.tenant_id = f.tenant_id AND x.folio_id = f.id
     WHERE f.tenant_id = r.tenant_id AND f.reservation_id = r.id AND f.folio_type = 'GUEST' AND x.source_type = 'PENALTY' AND x.reverses_posting_id IS NULL
       AND NOT EXISTS (SELECT 1 FROM folio_posting b WHERE b.tenant_id = x.tenant_id AND b.reverses_posting_id = x.id)), 0), 0)),
  penalty_waived = false
 WHERE r.penalty_minor > 0;
UPDATE reservation SET penalty_waived = true WHERE penalty_minor > 0 AND penalty_waived_minor = penalty_minor;
ALTER TABLE folio_posting FORCE ROW LEVEL SECURITY;
ALTER TABLE folio FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;

ALTER TABLE reservation ADD CONSTRAINT reservation_penalty_waived_within CHECK (penalty_waived_minor >= 0 AND penalty_waived_minor <= penalty_minor);
