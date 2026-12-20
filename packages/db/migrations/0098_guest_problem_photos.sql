-- 0098 A guest can add pictures to a problem they reported on their booking link (the leak, the broken lock). They are kept with the complaint's
-- evidence pictures, marked as the guest's, with no staff member as their uploader.
ALTER TABLE case_media
  ALTER COLUMN uploaded_by DROP NOT NULL,
  ADD COLUMN by_guest boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT case_media_uploader_ck CHECK (by_guest OR uploaded_by IS NOT NULL);
