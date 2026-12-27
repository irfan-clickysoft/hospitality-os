-- 0138 The standard market segments for every business that existed before 0127. 0127 meant to give them the list, but the owner that runs
-- migrations is itself held by row-level security, so its SELECT saw no business and it added nothing: their bookings got no segment, and
-- choosing one was refused. 0127 stays as it is (a database that ran it would refuse to start if it changed); this does what it meant to.
-- Codes a business already has are left alone, and so is one whose name a business already uses for a segment of its own.
-- (the owner that runs migrations is itself held by row-level security; lifted for this one statement, inside this transaction)
ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE market_segment NO FORCE ROW LEVEL SECURITY;
INSERT INTO market_segment (tenant_id, code, name, name_ur, sort_order)
SELECT t.id, s.code, s.name, s.name_ur, s.sort_order FROM tenant t CROSS JOIN (VALUES
  ('LEISURE', 'Individual / leisure', 'انفرادی / سیاحت', 10),
  ('CORPORATE', 'Corporate', 'کارپوریٹ', 20),
  ('GOVERNMENT', 'Government', 'سرکاری', 30),
  ('GROUP', 'Group', 'گروپ', 40),
  ('OTA', 'Online travel agency', 'آن لائن ٹریول ایجنسی', 50),
  ('TRAVEL_AGENT', 'Travel agent', 'ٹریول ایجنٹ', 60),
  ('LONG_STAY', 'Long stay', 'طویل قیام', 70),
  ('COMPLIMENTARY', 'Complimentary or house use', 'مفت یا ہوٹل کا اپنا استعمال', 80)
) AS s(code, name, name_ur, sort_order)
ON CONFLICT DO NOTHING;
ALTER TABLE market_segment FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
