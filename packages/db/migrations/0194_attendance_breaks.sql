-- Attendance days, two corrections.
--
-- A day read from the attendance machine can hold two shifts on the same date (a split shift: 09:00-13:00 and 17:00-21:00). Its time in is the first
-- punch and its time out the last; the time between the shifts is kept here and is not worked, so it is taken off before overtime is worked out.
--
-- A day marked by hand (absent, say) that approved leave then covers is kept with the leave day, so that cancelling the leave, or ending it early, puts
-- that mark back instead of leaving the day unmarked.
ALTER TABLE attendance_day ADD COLUMN break_minutes integer NOT NULL DEFAULT 0 CHECK (break_minutes BETWEEN 0 AND 1439);
ALTER TABLE attendance_day ADD CONSTRAINT attendance_day_break_check CHECK (break_minutes = 0 OR time_out IS NOT NULL);
ALTER TABLE attendance_day ADD COLUMN replaced jsonb;
ALTER TABLE attendance_day ADD CONSTRAINT attendance_day_replaced_check CHECK (replaced IS NULL OR (source = 'LEAVE' AND jsonb_typeof(replaced) = 'object'));
