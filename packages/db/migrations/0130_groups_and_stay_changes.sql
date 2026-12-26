-- 0130 Phase 1, work package A3 (docs/opera-gap-analysis/01-phase-1-plan.md): groups and stay changes.
--   frontdesk.undo_check_out   undo a check-out the same business day (06.25); the role sync gives it to the managers
--   group_block.rate_minor     the group's negotiated room rate a night for that room type, used by every booking picked up from it (08.09, 19.07)
--   property.rolling_no_show_nights   how many nights a guaranteed booking that does not arrive is kept, charged and moved on before it becomes a no-show; 0 is off (17.18)
--   reservation_room.rolled_nights    how many nights it has been moved on so far
INSERT INTO permission (key, description) VALUES
 ('frontdesk.undo_check_out', 'Undo a check-out made by mistake on the same business day: the guest is in house again and the bill reopens')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE group_block ADD COLUMN rate_minor bigint CHECK (rate_minor IS NULL OR rate_minor > 0),
  ADD COLUMN rate_set_by uuid, ADD COLUMN rate_set_at timestamptz;

ALTER TABLE property ADD COLUMN rolling_no_show_nights smallint NOT NULL DEFAULT 0 CHECK (rolling_no_show_nights BETWEEN 0 AND 7);
ALTER TABLE reservation_room ADD COLUMN rolled_nights smallint NOT NULL DEFAULT 0 CHECK (rolled_nights BETWEEN 0 AND 7);
