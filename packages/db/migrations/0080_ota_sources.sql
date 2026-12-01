-- 0080 Airbnb and Agoda become booking sources of their own (they settle differently from each other and from Booking.com). "Other OTA" stays for the rest.
ALTER TABLE reservation DROP CONSTRAINT reservation_source_check;
ALTER TABLE reservation ADD CONSTRAINT reservation_source_check CHECK (source IN ('WALK_IN','PHONE','WHATSAPP','WEBSITE','OTA_BOOKING_COM','OTA_AIRBNB','OTA_AGODA','OTA_OTHER','CORPORATE','TRAVEL_AGENT','CRS','OTHER'));
ALTER TABLE source_commission DROP CONSTRAINT source_commission_source_check;
ALTER TABLE source_commission ADD CONSTRAINT source_commission_source_check CHECK (source IN ('WALK_IN','PHONE','WHATSAPP','WEBSITE','OTA_BOOKING_COM','OTA_AIRBNB','OTA_AGODA','OTA_OTHER','CORPORATE','TRAVEL_AGENT','CRS','OTHER'));
ALTER TABLE ota_receivable DROP CONSTRAINT ota_receivable_source_check;
ALTER TABLE ota_receivable ADD CONSTRAINT ota_receivable_source_check CHECK (source IN ('OTA_BOOKING_COM','OTA_AIRBNB','OTA_AGODA','OTA_OTHER'));
