-- 0092 What guests see about a branch on their booking page: Wi-Fi (shown only while they are checked in), WhatsApp, meal times, house rules,
-- parking and anything else good to know. Kept with the branch; edited by the people who run it day to day.
INSERT INTO permission (key, description) VALUES
 ('property.guest_info', 'Edit what guests see about a branch on their booking page: Wi-Fi, WhatsApp, meal times, house rules, parking')
ON CONFLICT (key) DO NOTHING;
ALTER TABLE property ADD COLUMN guest_info jsonb;
