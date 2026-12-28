-- The data steps of earlier migrations, for the businesses that already existed when they ran. Migrations run as the schema's owner, whom forced
-- row-level security shows no tenants and no rows, so on a database that already had a business these steps did nothing:
--   0127  the standard market segments
--   0130  the standard guest preference choices and VIP levels, and a guest already marked VIP put at the VIP level
--   0138  a free part of a package (Wi-Fi) not counted as used
--   0147  the bed type read from the words of a room type or room that said it plainly
-- (A database set up after them got all of this when its business was set up, and has nothing to change here.) Each step reaches only what its
-- migration would have reached then: a business with none of the list yet, or rows that were there when that migration ran and have the value it
-- left them with. The forcing is lifted for this transaction only and put back before it ends (as 0115 does).

ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE market_segment NO FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level NO FORCE ROW LEVEL SECURITY;
ALTER TABLE guest NO FORCE ROW LEVEL SECURITY;
ALTER TABLE package NO FORCE ROW LEVEL SECURITY;
ALTER TABLE package_part NO FORCE ROW LEVEL SECURITY;
ALTER TABLE room_type NO FORCE ROW LEVEL SECURITY;
ALTER TABLE room NO FORCE ROW LEVEL SECURITY;

-- 0127: the standard market segments, for a business with none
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
WHERE NOT EXISTS (SELECT 1 FROM market_segment x WHERE x.tenant_id = t.id)
ON CONFLICT DO NOTHING;

-- 0130: the standard preference choices and VIP levels, for a business with none
INSERT INTO preference_option (tenant_id, category, code, name, name_ur, room_match, sort_order)
SELECT t.id, v.category, v.code, v.name, v.name_ur, v.room_match, v.sort_order FROM tenant t CROSS JOIN (VALUES
  ('PILLOW', 'SOFT_PILLOW', 'Soft pillow', 'نرم تکیہ', NULL, 10), ('PILLOW', 'FIRM_PILLOW', 'Firm pillow', 'سخت تکیہ', NULL, 20), ('PILLOW', 'EXTRA_PILLOW', 'Extra pillow', 'اضافی تکیہ', NULL, 30),
  ('FLOOR', 'HIGH_FLOOR', 'High floor', 'اوپر کی منزل', 'HIGH_FLOOR', 40), ('FLOOR', 'LOW_FLOOR', 'Low floor', 'نیچے کی منزل', 'LOW_FLOOR', 50),
  ('DIET', 'VEGETARIAN', 'Vegetarian', 'سبزی خور', NULL, 60), ('DIET', 'LESS_SPICY', 'Less spicy food', 'کم مرچ والا کھانا', NULL, 70), ('DIET', 'DIABETIC', 'Diabetic (no sugar)', 'شوگر کے مریض (بغیر چینی)', NULL, 80), ('DIET', 'NUT_ALLERGY', 'Nut allergy', 'میوے سے الرجی', NULL, 90),
  ('ROOM', 'NON_SMOKING', 'Non-smoking room', 'سگریٹ نوشی سے پاک کمرہ', 'NON_SMOKING', 100), ('ROOM', 'TWIN_BEDS', 'Twin beds', 'دو الگ بستر', 'TWIN', 110), ('ROOM', 'DOUBLE_BED', 'Double bed', 'ڈبل بیڈ', 'DOUBLE', 120),
  ('ROOM', 'ACCESSIBLE', 'Accessible room', 'معذور افراد کے لیے موزوں کمرہ', 'ACCESSIBLE', 130), ('ROOM', 'CONNECTING', 'Connecting rooms', 'ملحقہ کمرے', 'CONNECTING', 140), ('ROOM', 'QUIET_ROOM', 'Quiet room', 'پرسکون کمرہ', NULL, 150)
) AS v(category, code, name, name_ur, room_match, sort_order)
WHERE NOT EXISTS (SELECT 1 FROM preference_option x WHERE x.tenant_id = t.id)
ON CONFLICT DO NOTHING;

INSERT INTO vip_level (tenant_id, code, name, name_ur, rank, amenity, arrival_alert)
SELECT t.id, v.code, v.name, v.name_ur, v.rank, v.amenity, v.arrival_alert FROM tenant t CROSS JOIN (VALUES
  ('REGULAR', 'Regular guest', 'مستقل مہمان', 1, 'Welcome note in the room', NULL),
  ('VIP', 'VIP', 'وی آئی پی', 2, 'Fruit basket and welcome note', 'VIP arriving: tell the duty manager'),
  ('VVIP', 'VVIP', 'وی وی آئی پی', 3, 'Flowers, fruit basket and welcome card', 'VVIP arriving: the general manager greets the guest')
) AS v(code, name, name_ur, rank, amenity, arrival_alert)
WHERE NOT EXISTS (SELECT 1 FROM vip_level x WHERE x.tenant_id = t.id)
ON CONFLICT DO NOTHING;

-- 0130: a guest marked VIP before levels existed, still without one, is at the VIP level
UPDATE guest g SET vip_level_id = l.id FROM vip_level l
  WHERE l.tenant_id = g.tenant_id AND l.code = 'VIP' AND g.vip AND g.vip_level_id IS NULL
    AND g.created_at < (SELECT applied_at FROM schema_migrations WHERE filename LIKE '0130\_%');

-- 0138: a free part of a package that was there before parts could be counted is not counted, unless someone has chosen otherwise since
UPDATE package_part pp SET used_on = 'NOT_COUNTED' FROM package p
  WHERE p.tenant_id = pp.tenant_id AND p.id = pp.package_id AND pp.price_minor = 0 AND pp.used_on = 'SAME_DAY'
    AND p.created_at < (SELECT applied_at FROM schema_migrations WHERE filename LIKE '0138\_%');

-- 0147: the bed type of a room type or room that was there before bed types, where its words say it plainly and nobody has set one since
UPDATE room_type SET bed_type = CASE
  WHEN bed_config ~* '(twin|two single|2\s*single)' THEN 'TWIN' WHEN bed_config ~* 'king' THEN 'KING' WHEN bed_config ~* 'queen' THEN 'QUEEN'
  WHEN bed_config ~* 'triple|three' THEN 'TRIPLE' WHEN bed_config ~* 'double' THEN 'DOUBLE' WHEN bed_config ~* 'single' THEN 'SINGLE' END
  WHERE bed_config IS NOT NULL AND bed_type IS NULL AND created_at < (SELECT applied_at FROM schema_migrations WHERE filename LIKE '0147\_%');
UPDATE room SET bed_type = CASE
  WHEN bed_config ~* '(twin|two single|2\s*single)' THEN 'TWIN' WHEN bed_config ~* 'king' THEN 'KING' WHEN bed_config ~* 'queen' THEN 'QUEEN'
  WHEN bed_config ~* 'triple|three' THEN 'TRIPLE' WHEN bed_config ~* 'double' THEN 'DOUBLE' WHEN bed_config ~* 'single' THEN 'SINGLE' END
  WHERE bed_config IS NOT NULL AND bed_type IS NULL AND created_at < (SELECT applied_at FROM schema_migrations WHERE filename LIKE '0147\_%');

ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
ALTER TABLE market_segment FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level FORCE ROW LEVEL SECURITY;
ALTER TABLE guest FORCE ROW LEVEL SECURITY;
ALTER TABLE package FORCE ROW LEVEL SECURITY;
ALTER TABLE package_part FORCE ROW LEVEL SECURITY;
ALTER TABLE room_type FORCE ROW LEVEL SECURITY;
ALTER TABLE room FORCE ROW LEVEL SECURITY;
