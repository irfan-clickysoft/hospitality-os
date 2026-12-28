-- 0142 The booking page at the desk (docs/booking-page.md, step 6): each new web booking waits in the desk's inbox until someone there has looked
-- at it. The booking's own hold records who and when; nothing else about the booking changes.
ALTER TABLE booking_hold ADD COLUMN desk_seen_at timestamptz, ADD COLUMN desk_seen_by uuid;

-- the inbox reads only the converted holds nobody has looked at yet
CREATE INDEX booking_hold_unseen_idx ON booking_hold (tenant_id, property_id, ended_at) WHERE status = 'CONVERTED' AND desk_seen_at IS NULL;
