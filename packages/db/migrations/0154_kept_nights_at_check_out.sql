-- 0154 A guest who checks out while the night audit is late (the morning after, before last night was closed) slept the night that is still open.
--   reservation_room.kept_from, kept_to  the nights [kept_from, kept_to) that check-out kept out of sale: nights the guest slept, over by the calendar,
--                                        that the audit has not closed. Check-out gives back the rest of the stay as before; these stay sold, so that a guest
--                                        who says they came last night is not sold the same night, or the same room, again. A guest who leaves before
--                                        the night is over (a short stay that evening) keeps nothing: that night can be sold again, as before.
--                                        Undoing the check-out gives them back before the whole stay is taken again. NULL when check-out kept nothing,
--                                        as for every check-out before these columns: the availability check counts kept nights only where they are set.
ALTER TABLE reservation_room ADD COLUMN IF NOT EXISTS kept_from date, ADD COLUMN IF NOT EXISTS kept_to date;
ALTER TABLE reservation_room ADD CONSTRAINT reservation_room_kept_range CHECK ((kept_from IS NULL) = (kept_to IS NULL) AND (kept_from IS NULL OR kept_from < kept_to));
