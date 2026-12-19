-- Read-only check: did a save on the Rates screen quietly reset a rate plan or a room type?
--
-- Until the fix that ships with this file, a change that sent only some fields put every other field that has a default back to that default:
--   * Rates screen, changing the extra-bed price → the plan's meal plan, guests (audience), residency, channels, companies, minimum stay,
--     booking-ahead days, meal extras and order were reset;
--   * Rates screen, changing max adults / occupancy, and archiving or restoring a room type → its max children, base occupancy,
--     overbooking limit and order were reset.
-- The audit log keeps the plan and the room type as they were before and after every save, so this lists each setting that a save
-- changed to exactly its default. Some may be deliberate; each one is worth a look. It changes nothing.
--
-- Two settings cannot be read back this way: the audit log masks any field whose name contains "pan" (meant for card numbers), which also
-- catches "occupancy" and "companyIds". So: a plan listed as going from CORPORATE (or AGENT) to PUBLIC also lost its list of companies in
-- that same save; and a room type listed here may also have had its base occupancy put back to 2. Check both on the screen.
--
-- Run with a connection that can read every company's audit log (the database owner or admin), e.g.
--   psql "$DATABASE_URL_ADMIN" -f scripts/check-partial-update-damage.sql
WITH plan_defaults(k, v) AS (VALUES
  ('mealPlan', '"ROOM_ONLY"'::jsonb), ('audience', '"PUBLIC"'), ('residency', '"ANY"'),
  ('channels', '["DIRECT", "PHONE", "WALKIN", "OTA", "CORPORATE", "AGENT"]'),
  ('minLos', '1'), ('minAdvanceDays', '0'), ('sortOrder', '0'), ('extraAdultMeal', NULL), ('extraChildMeal', NULL)
), type_defaults(k, v) AS (VALUES
  ('maxChildren', '0'::jsonb), ('defaultOverbookLimit', '0'), ('sortOrder', '0')
)
SELECT a.occurred_at, t.name AS company, p.name AS branch, 'rate plan' AS what, a.after->>'code' AS code, d.k AS setting, a.before->d.k AS was, a.after->d.k AS became
FROM audit_log a
JOIN plan_defaults d ON a.before->d.k IS DISTINCT FROM a.after->d.k
  AND (CASE WHEN d.v IS NULL THEN (a.after->d.k->>'amount')::numeric = 0 ELSE a.after->d.k = d.v END)
JOIN tenant t ON t.id = a.tenant_id
LEFT JOIN property p ON p.tenant_id = a.tenant_id AND p.id = a.property_id
WHERE a.action = 'rate_plan.update'
UNION ALL
SELECT a.occurred_at, t.name, p.name, 'room type', a.after->>'code', d.k, a.before->d.k, a.after->d.k
FROM audit_log a
JOIN type_defaults d ON a.before->d.k IS DISTINCT FROM a.after->d.k AND a.after->d.k = d.v
JOIN tenant t ON t.id = a.tenant_id
LEFT JOIN property p ON p.tenant_id = a.tenant_id AND p.id = a.property_id
WHERE a.action = 'room_type.update'
ORDER BY 1, 2, 3, 5, 6;
