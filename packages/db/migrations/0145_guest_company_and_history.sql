-- 0145 Who the guest is at their company, what they like to drink, their parking, and VIP preparations that follow the booking.
--   guest.company_id, guest.designation   the company the guest travels for and their job there (Owner, CEO...), beside the VIP level
--   preference_option                     two more kinds: DRINK (the welcome drink) and PARKING
--   trace.vip, reservation_alert.vip      made from a guest's VIP level, so they can follow a change of level or of arrival date

ALTER TABLE guest
  ADD COLUMN company_id  uuid,
  ADD COLUMN designation text CHECK (designation IS NULL OR length(btrim(designation)) BETWEEN 2 AND 80),
  ADD CONSTRAINT guest_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id);
CREATE INDEX guest_company_idx ON guest (tenant_id, company_id) WHERE company_id IS NOT NULL;

ALTER TABLE preference_option DROP CONSTRAINT preference_option_category_check;
ALTER TABLE preference_option ADD CONSTRAINT preference_option_category_check CHECK (category IN ('PILLOW','FLOOR','DIET','DRINK','ROOM','PARKING','OTHER'));

ALTER TABLE trace ADD COLUMN vip boolean NOT NULL DEFAULT false;
ALTER TABLE reservation_alert ADD COLUMN vip boolean NOT NULL DEFAULT false;

-- Row-level security is forced on these tables, so without this the owner of the schema would see, and change, no rows at all. It is put back before this transaction ends.
-- 0130 did not do it, so a business that was already there then got neither the standard preferences nor the VIP levels: they are added here.
ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level NO FORCE ROW LEVEL SECURITY;
ALTER TABLE guest NO FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation NO FORCE ROW LEVEL SECURITY;
ALTER TABLE trace NO FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation_alert NO FORCE ROW LEVEL SECURITY;

INSERT INTO preference_option (tenant_id, category, code, name, name_ur, room_match, sort_order)
SELECT t.id, v.category, v.code, v.name, v.name_ur, v.room_match, v.sort_order FROM tenant t CROSS JOIN (VALUES
  ('PILLOW', 'SOFT_PILLOW', 'Soft pillow', 'نرم تکیہ', NULL, 10), ('PILLOW', 'FIRM_PILLOW', 'Firm pillow', 'سخت تکیہ', NULL, 20), ('PILLOW', 'EXTRA_PILLOW', 'Extra pillow', 'اضافی تکیہ', NULL, 30),
  ('FLOOR', 'HIGH_FLOOR', 'High floor', 'اوپر کی منزل', 'HIGH_FLOOR', 40), ('FLOOR', 'LOW_FLOOR', 'Low floor', 'نیچے کی منزل', 'LOW_FLOOR', 50),
  ('DIET', 'VEGETARIAN', 'Vegetarian', 'سبزی خور', NULL, 60), ('DIET', 'LESS_SPICY', 'Less spicy food', 'کم مرچ والا کھانا', NULL, 70), ('DIET', 'DIABETIC', 'Diabetic (no sugar)', 'شوگر کے مریض (بغیر چینی)', NULL, 80), ('DIET', 'NUT_ALLERGY', 'Nut allergy', 'میوے سے الرجی', NULL, 90),
  ('ROOM', 'NON_SMOKING', 'Non-smoking room', 'سگریٹ نوشی سے پاک کمرہ', 'NON_SMOKING', 100), ('ROOM', 'TWIN_BEDS', 'Twin beds', 'دو الگ بستر', 'TWIN', 110), ('ROOM', 'DOUBLE_BED', 'Double bed', 'ڈبل بیڈ', 'DOUBLE', 120),
  ('ROOM', 'ACCESSIBLE', 'Accessible room', 'معذور افراد کے لیے موزوں کمرہ', 'ACCESSIBLE', 130), ('ROOM', 'CONNECTING', 'Connecting rooms', 'ملحقہ کمرے', 'CONNECTING', 140), ('ROOM', 'QUIET_ROOM', 'Quiet room', 'پرسکون کمرہ', NULL, 150),
  ('DIET', 'FAVOURITE_DISHES', 'Favourite dishes', 'پسندیدہ کھانے', NULL, 95),
  ('DRINK', 'WELCOME_BLACK_COFFEE', 'Welcome drink: black coffee, no sugar', 'خیرمقدمی مشروب: بلیک کافی، بغیر چینی', NULL, 96),
  ('DRINK', 'WELCOME_TEA', 'Welcome drink: tea', 'خیرمقدمی مشروب: چائے', NULL, 97),
  ('PARKING', 'PARKING_INSIDE', 'Parking inside the hotel', 'ہوٹل کے اندر پارکنگ', NULL, 160),
  ('PARKING', 'WITH_DRIVER', 'Comes with a driver', 'ڈرائیور کے ساتھ آتے ہیں', NULL, 170)
) AS v(category, code, name, name_ur, room_match, sort_order)
ON CONFLICT (tenant_id, code) DO NOTHING;

INSERT INTO vip_level (tenant_id, code, name, name_ur, rank, amenity, arrival_alert)
SELECT t.id, v.code, v.name, v.name_ur, v.rank, v.amenity, v.arrival_alert FROM tenant t CROSS JOIN (VALUES
  ('REGULAR', 'Regular guest', 'مستقل مہمان', 1, 'Welcome note in the room', NULL),
  ('VIP', 'VIP', 'وی آئی پی', 2, 'Fruit basket and welcome note', 'VIP arriving: tell the duty manager'),
  ('VVIP', 'VVIP', 'وی وی آئی پی', 3, 'Flowers, fruit basket and welcome card', 'VVIP arriving: the general manager greets the guest')
) AS v(code, name, name_ur, rank, amenity, arrival_alert)
WHERE NOT EXISTS (SELECT 1 FROM vip_level x WHERE x.tenant_id = t.id AND (x.code = v.code OR lower(x.name) = lower(v.name)));

-- a guest marked VIP before there were levels gets the VIP level (only where nobody chose one)
UPDATE guest g SET vip_level_id = l.id FROM vip_level l WHERE l.tenant_id = g.tenant_id AND l.code = 'VIP' AND l.active AND g.vip AND g.vip_level_id IS NULL AND g.merged_into IS NULL;

-- what a VIP level already put on bookings, recognised by its own words
UPDATE trace x SET vip = true FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN vip_level l ON l.tenant_id = g.tenant_id AND l.id = g.vip_level_id
WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.department = 'HOUSEKEEPING' AND x.message = left(l.name || ': ' || l.amenity, 500);
UPDATE reservation_alert x SET vip = true FROM reservation r JOIN guest g ON g.tenant_id = r.tenant_id AND g.id = r.guest_id JOIN vip_level l ON l.tenant_id = g.tenant_id AND l.id = g.vip_level_id
WHERE x.tenant_id = r.tenant_id AND x.reservation_id = r.id AND x.moment = 'CHECK_IN' AND x.message = l.arrival_alert;

ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
ALTER TABLE preference_option FORCE ROW LEVEL SECURITY;
ALTER TABLE vip_level FORCE ROW LEVEL SECURITY;
ALTER TABLE guest FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation FORCE ROW LEVEL SECURITY;
ALTER TABLE trace FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation_alert FORCE ROW LEVEL SECURITY;
