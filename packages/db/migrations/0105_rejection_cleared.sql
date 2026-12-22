-- 0105 A payment finance rejected needs somebody to act: find the right slip, take the money again. Until now that alert could only be ended by recording another payment
-- on the bill, so the rejection of an entry made twice (the good one recorded before it) stayed in the bell for two weeks. It can now be marked as needing nothing more:
-- by finance in the same step as the rejection ("this is a duplicate"), or afterwards by whoever the alert is shown to.
ALTER TABLE payment ADD COLUMN reject_cleared_at timestamptz;
ALTER TABLE payment ADD COLUMN reject_cleared_by uuid;
ALTER TABLE payment ADD CONSTRAINT payment_reject_cleared_check CHECK ((reject_cleared_at IS NULL AND reject_cleared_by IS NULL) OR (status = 'REJECTED' AND reject_cleared_at IS NOT NULL AND reject_cleared_by IS NOT NULL));
