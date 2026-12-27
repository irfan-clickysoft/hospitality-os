-- Phase 2, work package D3, slice 2 (docs/opera-gap-analysis/03-phase-2-plan.md): self check-in and check-out on the guest's booking page.
-- A guest may check themselves in only after someone at the desk has looked at the details and ID photos they sent and marked them checked.
-- Sending new details or photos afterwards takes the mark off again. Whether a branch offers self check-in and check-out is in property.guest_info.
ALTER TABLE pre_checkin ADD COLUMN checked_by uuid;                                            -- the member of staff, like used_by
ALTER TABLE pre_checkin ADD COLUMN checked_at timestamptz;
ALTER TABLE pre_checkin ADD CONSTRAINT pre_checkin_checked_ck CHECK ((checked_by IS NULL) = (checked_at IS NULL));
