-- 0157 Phase 2 D7 slice 2: Arabic, and a default language for each branch.
-- Arabic joins English and Urdu as a language staff can work in and the guest page can be read in, right to left as Urdu is. Each branch has a
-- default language: its guest page opens in it for a guest who has not chosen one, and a new staff member there starts with it.
-- A guest who asks the voice agent for a callback in Arabic is recorded as asking in Arabic.

ALTER TABLE staff_user DROP CONSTRAINT staff_user_preferred_locale_check;
ALTER TABLE staff_user ADD CONSTRAINT staff_user_preferred_locale_check CHECK (preferred_locale IN ('en','ur','ar'));
ALTER TABLE callback_request DROP CONSTRAINT callback_request_language_check;
ALTER TABLE callback_request ADD CONSTRAINT callback_request_language_check CHECK (language IS NULL OR language IN ('en','ur','ar'));
ALTER TABLE property ADD COLUMN default_locale text NOT NULL DEFAULT 'en' CHECK (default_locale IN ('en','ur','ar'));
