-- 0109 Cancelling a payment entered by mistake.
-- Until now only those who may adjust any bill line could do it, cash only while its drawer was open, and nothing at all once the bill was closed.
-- It is now a right of its own (so a branch finance manager can have it without being able to reverse charges), cash can be cancelled until the night run,
-- and the drawer it had been counted in is corrected. Who cancelled it and when is kept on the payment, so a closed drawer can show what changed after it was closed.
INSERT INTO permission (key, description) VALUES
 ('payment.void', 'Cancel a guest payment that was entered by mistake (with a reason). Cash until the night run, also after its drawer is closed')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE payment ADD COLUMN voided_at timestamptz;
ALTER TABLE payment ADD COLUMN voided_by uuid;
-- payments cancelled before this change have neither: who and when stays in their reversal on the bill and in the audit trail
ALTER TABLE payment ADD CONSTRAINT payment_voided_check CHECK ((voided_at IS NULL AND voided_by IS NULL) OR (status = 'VOIDED' AND voided_at IS NOT NULL AND voided_by IS NOT NULL));
