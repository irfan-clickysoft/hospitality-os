-- 0125 A guest changes room while the kitchen still has an order of theirs: the order goes to the new room, and the kitchen can see which room is on the ticket it already has.
ALTER TABLE fnb_order ADD COLUMN moved_from text;                    -- the room it was ordered for, when the guest has changed room since
