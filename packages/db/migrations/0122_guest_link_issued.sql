-- 0122 When the guest's private booking link was made. A link stops working 30 days after the stay ends (or the rooms were cancelled,
-- or became a no-show) unless the bill is still open, and a link made in the last 30 days works whatever the stay's dates, so the hotel
-- can send one again later. Links made before now have no time and go by the stay alone.
ALTER TABLE reservation ADD COLUMN guest_token_issued_at timestamptz;
