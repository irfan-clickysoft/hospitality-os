-- 0117 The business day each room of a booking was cancelled on, as for check-in and check-out. Day Review lists the rooms cancelled on a day,
-- so cancelling one room of a party shows that room on that business day, not the whole booking on whatever the clock said.
ALTER TABLE reservation_room ADD COLUMN cancelled_business_date date;

-- rooms cancelled before now: the day of the booking's cancel stamp in the branch's own time, the best that was recorded
-- (the owner that runs migrations is itself held by row-level security; lifted for this one statement, inside this transaction)
ALTER TABLE reservation_room NO FORCE ROW LEVEL SECURITY;
UPDATE reservation_room l SET cancelled_business_date = (r.cancelled_at AT TIME ZONE p.timezone)::date
  FROM reservation r JOIN property p ON p.tenant_id = r.tenant_id AND p.id = r.property_id
 WHERE r.tenant_id = l.tenant_id AND r.id = l.reservation_id AND l.status = 'CANCELLED' AND r.cancelled_at IS NOT NULL;
ALTER TABLE reservation_room FORCE ROW LEVEL SECURITY;

-- a booking is cancelled only once no room is left: the stamp that cancelling one room of a party put on the whole booking comes off
-- (the room keeps its own date above, and its reason stays in its history)
ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY;
UPDATE reservation SET cancelled_at = NULL, cancel_reason = NULL WHERE cancelled_at IS NOT NULL AND status NOT IN ('CANCELLED', 'NO_SHOW');
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;

CREATE INDEX reservation_room_cancelled_bd_idx ON reservation_room (tenant_id, property_id, cancelled_business_date) WHERE cancelled_business_date IS NOT NULL;
