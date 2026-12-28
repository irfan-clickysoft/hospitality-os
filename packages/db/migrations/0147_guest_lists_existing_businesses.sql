-- 0147 The standard preference list and VIP levels for every business that existed before 0130, and the VIP level for guests already marked VIP.
-- 0130 meant to do both, but the owner that runs migrations is itself held by row-level security, so its SELECT saw no business and its UPDATE
-- no guest: those businesses got empty lists (setting a level was refused) and their VIP guests no level, so no amenity and no arrival alert.
-- 0130 stays as it is (a database that ran it would refuse to start if it changed); this does what it meant to, with the same lists new
-- businesses get (guests/profile.ts). Codes a business already has are left alone, and so is a guest who already has a level.
-- Bookings made before this keep what they had: the amenity and the alert are added when a booking is made.
-- (row-level security lifted for these statements only, inside this transaction)
ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level NO FORCE ROW LEVEL SECURITY;
ALTER TABLE guest NO FORCE ROW LEVEL SECURITY;

INSERT INTO preference_option (tenant_id, category, code, name, name_ur, room_match, sort_order)
SELECT t.id, v.category, v.code, v.name, v.name_ur, v.room_match, v.sort_order FROM tenant t CROSS JOIN (VALUES
  ('PILLOW', 'SOFT_PILLOW', 'Soft pillow', 'نرم تکیہ', NULL, 10),
  ('PILLOW', 'FIRM_PILLOW', 'Firm pillow', 'سخت تکیہ', NULL, 20),
  ('PILLOW', 'EXTRA_PILLOW', 'Extra pillow', 'اضافی تکیہ', NULL, 30),
  ('FLOOR', 'HIGH_FLOOR', 'High floor', 'اوپر کی منزل', 'HIGH_FLOOR', 40),
  ('FLOOR', 'LOW_FLOOR', 'Low floor', 'نیچے کی منزل', 'LOW_FLOOR', 50),
  ('DIET', 'VEGETARIAN', 'Vegetarian', 'سبزی خور', NULL, 60),
  ('DIET', 'LESS_SPICY', 'Less spicy food', 'کم مرچ والا کھانا', NULL, 70),
  ('DIET', 'DIABETIC', 'Diabetic (no sugar)', 'شوگر کے مریض (بغیر چینی)', NULL, 80),
  ('DIET', 'NUT_ALLERGY', 'Nut allergy', 'میوے سے الرجی', NULL, 90),
  ('ROOM', 'NON_SMOKING', 'Non-smoking room', 'سگریٹ نوشی سے پاک کمرہ', 'NON_SMOKING', 100),
  ('ROOM', 'TWIN_BEDS', 'Twin beds', 'دو الگ بستر', 'TWIN', 110),
  ('ROOM', 'DOUBLE_BED', 'Double bed', 'ڈبل بیڈ', 'DOUBLE', 120),
  ('ROOM', 'ACCESSIBLE', 'Accessible room', 'معذور افراد کے لیے موزوں کمرہ', 'ACCESSIBLE', 130),
  ('ROOM', 'CONNECTING', 'Connecting rooms', 'ملحقہ کمرے', 'CONNECTING', 140),
  ('ROOM', 'QUIET_ROOM', 'Quiet room', 'پرسکون کمرہ', NULL, 150)
) AS v(category, code, name, name_ur, room_match, sort_order)
ON CONFLICT DO NOTHING;

INSERT INTO vip_level (tenant_id, code, name, name_ur, rank, amenity, arrival_alert)
SELECT t.id, v.code, v.name, v.name_ur, v.rank, v.amenity, v.arrival_alert FROM tenant t CROSS JOIN (VALUES
  ('REGULAR', 'Regular guest', 'مستقل مہمان', 1, 'Welcome note in the room', NULL),
  ('VIP', 'VIP', 'وی آئی پی', 2, 'Fruit basket and welcome note', 'VIP arriving: tell the duty manager'),
  ('VVIP', 'VVIP', 'وی وی آئی پی', 3, 'Flowers, fruit basket and welcome card', 'VVIP arriving: the general manager greets the guest')
) AS v(code, name, name_ur, rank, amenity, arrival_alert)
ON CONFLICT DO NOTHING;

-- a guest already marked VIP keeps it, at the business's VIP level (when it has one and it is in use)
UPDATE guest g SET vip_level_id = l.id FROM vip_level l
 WHERE l.tenant_id = g.tenant_id AND l.code = 'VIP' AND l.active AND g.vip AND g.vip_level_id IS NULL;

ALTER TABLE guest FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option FORCE ROW LEVEL SECURITY;
ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
