-- 0098 The hotel account a guest says they paid into, chosen on their booking page when they send the slip. The desk and the person verifying
-- the money see it next to the account the desk recorded, instead of working it out from the picture.
ALTER TABLE payment_slip ADD COLUMN payment_account_id uuid;
ALTER TABLE payment_slip ADD FOREIGN KEY (tenant_id, payment_account_id) REFERENCES payment_account (tenant_id, id);
