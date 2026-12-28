-- 0145 The booking page: the owner's decision of 28 December 2026 on bookings with nothing paid (docs/booking-page-security.md, T2).
-- Web bookings that have paid nothing yet (to pay at the hotel, or a bank transfer still awaited), with the web holds still open, may take at
-- most this share of a room type's rooms on any night: always at least one room. Past it, the page shows those nights as full and gives the
-- hotel's phone; the desk and the channels still sell them. A booking stops counting once anything is paid on it.

ALTER TABLE booking_page ADD COLUMN unpaid_share_pct integer NOT NULL DEFAULT 50 CHECK (unpaid_share_pct BETWEEN 1 AND 100);
COMMENT ON COLUMN booking_page.unpaid_share_pct IS 'The most of a room type''s rooms, in percent, that the page''s bookings with nothing paid and its open holds may take on one night; at least one room.';

-- The page's bookings, to count those with nothing paid on the nights a guest searches.
CREATE INDEX booking_hold_converted ON booking_hold (tenant_id, property_id, reservation_id) WHERE status = 'CONVERTED';
