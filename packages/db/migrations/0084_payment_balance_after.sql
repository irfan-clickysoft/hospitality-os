-- 0084 What the booking still owed right after a payment was counted (all nights, including those still to come), so a receipt can show it however many payments follow.
ALTER TABLE payment ADD COLUMN balance_after_minor bigint;
