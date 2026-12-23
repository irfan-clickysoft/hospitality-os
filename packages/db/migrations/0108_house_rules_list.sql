-- 0108 House rules as a list, and room for a hotel's full terms.
-- Each rule has a title, details, the sign shown beside it, and whether it forbids something. The one box they were typed in before held 3,000 characters for all of them together.
-- Rules written before stay in guest_info.houseRules, as text, until the branch saves its guest information again.
ALTER TABLE property ADD COLUMN house_rules jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE property ADD CONSTRAINT property_house_rules_check CHECK (jsonb_typeof(house_rules) = 'array');
ALTER TABLE property DROP CONSTRAINT property_terms_text_check;
ALTER TABLE property ADD CONSTRAINT property_terms_text_check CHECK (terms_text IS NULL OR length(terms_text) <= 20000);
