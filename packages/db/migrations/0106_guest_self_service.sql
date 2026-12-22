-- 0106 The guest's booking page as a full self-service page.
-- A guest can ask to change the dates, add or take away a room, or cancel, from their page. The page shows the price first, by the hotel's own rules; the front desk then makes the change in one press.
-- These travel as guest requests, so the bell, the Inbox, the list the desk answers from and the reports carry them without anything new. `change` holds what was asked and the price the guest was shown.
ALTER TABLE guest_request DROP CONSTRAINT guest_request_kind_check;
ALTER TABLE guest_request ADD CONSTRAINT guest_request_kind_check CHECK (kind IN ('AIRPORT_PICKUP','AIRPORT_DROP','GROUND_FLOOR','WHEELCHAIR','EARLY_CHECKIN','LATE_CHECKOUT','EXTRA_BED','OTHER',
  'CHANGE_DATES','ADD_ROOM','REMOVE_ROOM','CANCEL_BOOKING'));
ALTER TABLE guest_request DROP CONSTRAINT guest_request_status_check;
ALTER TABLE guest_request ADD CONSTRAINT guest_request_status_check CHECK (status IN ('NEW','ACKNOWLEDGED','DONE','DECLINED','WITHDRAWN'));       -- WITHDRAWN: the guest took it back before it was answered
ALTER TABLE guest_request ADD COLUMN change jsonb;
ALTER TABLE guest_request ADD CONSTRAINT guest_request_change_check CHECK ((kind IN ('CHANGE_DATES','ADD_ROOM','REMOVE_ROOM','CANCEL_BOOKING')) = (change IS NOT NULL));
-- one change at a time on a booking: a second one would be priced on a booking that is about to be different
CREATE UNIQUE INDEX guest_request_one_open_change ON guest_request (tenant_id, reservation_id) WHERE change IS NOT NULL AND status IN ('NEW','ACKNOWLEDGED');

-- The branch's second phone number (`phone` is the mobile), and its house rules as a document.
ALTER TABLE property ADD COLUMN landline text CHECK (landline IS NULL OR length(landline) <= 40);
ALTER TABLE property ADD COLUMN house_rules_file text;

-- The wording of the house rules and terms the guest accepted when they sent their details, kept as it was that day.
ALTER TABLE pre_checkin ADD COLUMN agreed_text jsonb;
