-- Revenue Protect pilot: baseline and follow-up measures for one branch and one period of arrival dates.
-- Read-only. Run as hos_admin (it reads across row-level security), for example:
--   psql "$DATABASE_URL_ADMIN" -v branch=CREEK -v from=2026-10-01 -v to=2026-12-31 -f docs/revenue-protect/pilot/baseline.sql
-- A booking counts once, by its first arrival date. Holds that lapsed are left out. Money is in the branch's currency (minor units / 100).
\set ON_ERROR_STOP on
WITH p AS (SELECT id, tenant_id FROM property WHERE code = :'branch'),
b AS (
  SELECT r.*, (SELECT min(l.arrival) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) AS arrival,
         (SELECT coalesce(sum(l.departure - l.arrival), 0) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) AS room_nights
  FROM reservation r JOIN p ON p.id = r.property_id AND p.tenant_id = r.tenant_id
  WHERE r.group_id IS NULL
    AND NOT (r.status = 'CANCELLED' AND EXISTS (SELECT 1 FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id AND l.cancel_code = 'OPTION_EXPIRED'))
),
d AS (SELECT * FROM b WHERE arrival >= :'from'::date AND arrival < :'to'::date),
paid AS (
  SELECT f.reservation_id, min(y.created_at) AS first_paid_at
  FROM payment y JOIN folio f ON f.tenant_id = y.tenant_id AND f.id = y.folio_id
  WHERE y.status = 'CAPTURED' AND y.kind IN ('DEPOSIT','PAYMENT') GROUP BY f.reservation_id
)
SELECT
  count(*)                                                                                           AS bookings,
  count(*) FILTER (WHERE status IN ('CHECKED_IN','CHECKED_OUT','NO_SHOW'))                          AS arrivals_due,
  count(*) FILTER (WHERE status = 'NO_SHOW')                                                         AS no_shows,
  round(100.0 * count(*) FILTER (WHERE status = 'NO_SHOW') / nullif(count(*) FILTER (WHERE status IN ('CHECKED_IN','CHECKED_OUT','NO_SHOW')), 0), 1) AS no_show_pct,
  count(*) FILTER (WHERE status = 'CANCELLED' AND cancelled_at >= arrival - 2)                       AS late_cancellations_48h,
  round(100.0 * count(*) FILTER (WHERE status = 'CANCELLED' AND cancelled_at >= arrival - 2) / nullif(count(*), 0), 1) AS late_cancel_pct,
  count(*) FILTER (WHERE deposit_required_minor > 0)                                                 AS needing_advance,
  count(*) FILTER (WHERE deposit_required_minor > 0 AND deposit_paid_minor >= deposit_required_minor) AS advance_secured,
  round(100.0 * count(*) FILTER (WHERE deposit_required_minor > 0 AND deposit_paid_minor >= deposit_required_minor) / nullif(count(*) FILTER (WHERE deposit_required_minor > 0), 0), 1) AS assurance_pct,
  round(100.0 * count(*) FILTER (WHERE deposit_required_minor > 0 AND deposit_paid_minor > 0) / nullif(count(*) FILTER (WHERE deposit_required_minor > 0), 0), 1) AS advance_conversion_pct,
  round(avg(extract(epoch FROM (paid.first_paid_at - d.created_at)) / 3600) FILTER (WHERE deposit_required_minor > 0 AND paid.first_paid_at IS NOT NULL), 1) AS avg_hours_to_first_payment,
  (coalesce(sum(penalty_minor) FILTER (WHERE NOT coalesce(penalty_waived, false)), 0) / 100.0)::numeric(14,2) AS fees_charged,
  coalesce(sum(room_nights) FILTER (WHERE status = 'NO_SHOW'), 0)                                    AS no_show_room_nights
FROM d LEFT JOIN paid ON paid.reservation_id = d.id;

-- Unpaid exposure now: advance still outstanding on confirmed bookings arriving in the next 7 days of the branch's business date.
WITH p AS (SELECT id, tenant_id, business_date FROM property WHERE code = :'branch')
SELECT (coalesce(sum(r.deposit_required_minor - r.deposit_paid_minor), 0) / 100.0)::numeric(14,2) AS unpaid_exposure_next_7_days, count(*) AS bookings
FROM reservation r JOIN p ON p.id = r.property_id AND p.tenant_id = r.tenant_id
WHERE r.status = 'CONFIRMED' AND r.deposit_required_minor > r.deposit_paid_minor
  AND (SELECT min(l.arrival) FROM reservation_room l WHERE l.tenant_id = r.tenant_id AND l.reservation_id = r.id) BETWEEN p.business_date AND p.business_date + 7;
