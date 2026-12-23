-- 0115 A discount limit for the people at the desk.
-- A role could always carry a limit, but nobody at the desk ever had one: the staff screen did not ask for it, and one sent through the API was stored under a name the
-- rules do not read. From now on the desk's roles are given with 10% unless the administrator says otherwise. This brings the people already added in line.

-- Row-level security is forced on these tables, so without this the owner of the schema would see, and change, no rows at all. It is put back before this transaction ends.
ALTER TABLE role NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_assignment NO FORCE ROW LEVEL SECURITY;

-- a limit that was stored under a name the rules never read (none came from the staff screen) now counts as it was meant to
UPDATE role_assignment SET limits = (limits - 'max_discount_pct') || jsonb_build_object('maxDiscountPct', limits -> 'max_discount_pct') WHERE limits ? 'max_discount_pct' AND NOT limits ? 'maxDiscountPct';
UPDATE role_assignment SET limits = (limits - 'max_refund_minor') || jsonb_build_object('maxRefundMinor', limits -> 'max_refund_minor') WHERE limits ? 'max_refund_minor' AND NOT limits ? 'maxRefundMinor';

-- Front desk, and the two roles that are handed out with it and can also take something off a bill: a limit on one of them alone would be no limit at all.
-- Reservation agents only where the same person is also at the desk. Managers, and anyone who already has a limit, keep what they have. Roles that have ended are left as they were.
UPDATE role_assignment ra SET limits = ra.limits || '{"maxDiscountPct": 10}'::jsonb
FROM role r
WHERE r.tenant_id = ra.tenant_id AND r.id = ra.role_id AND NOT ra.limits ? 'maxDiscountPct' AND (ra.valid_to IS NULL OR ra.valid_to > now())
  AND (r.key IN ('front_desk_agent', 'cashier', 'night_auditor')
    OR (r.key = 'reservation_agent' AND EXISTS (SELECT 1 FROM role_assignment d JOIN role dr ON dr.tenant_id = d.tenant_id AND dr.id = d.role_id
      WHERE d.tenant_id = ra.tenant_id AND d.user_id = ra.user_id AND dr.key = 'front_desk_agent' AND (d.valid_to IS NULL OR d.valid_to > now()))));

ALTER TABLE role FORCE ROW LEVEL SECURITY;
ALTER TABLE role_assignment FORCE ROW LEVEL SECURITY;
COMMENT ON COLUMN role_assignment.limits IS 'What the holder may do alone, e.g. {"maxDiscountPct":10,"maxRefundMinor":500000}. Above it a manager must approve. A missing key means no limit.';
