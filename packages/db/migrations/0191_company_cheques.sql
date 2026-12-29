-- 0191 Cheques and pay orders from companies. A cheque drawn on another bank reaches the hotel's account two or three working days after it is paid in,
-- and it can come back unpaid. A company payment now says which bank the cheque is drawn on, when it was paid into which hotel account, by when it should
-- arrive, and the day it did. The money counts (company's account, Bank Book, ledger) from the day it cleared, never before. A picture of the cheque or
-- of the bank's slip is kept with the payment.
ALTER TABLE ar_receipt DROP CONSTRAINT ar_receipt_method_check;
ALTER TABLE ar_receipt ADD CONSTRAINT ar_receipt_method_check CHECK (method IN ('BANK_TRANSFER','CHEQUE','PAY_ORDER','WALLET'));
ALTER TABLE ar_receipt
  ADD COLUMN drawn_on     text CHECK (drawn_on IS NULL OR length(btrim(drawn_on)) BETWEEN 2 AND 80),   -- the bank that must pay it
  ADD COLUMN cheque_date  date,                                                                         -- the date written on it: it cannot be paid in before
  ADD COLUMN deposited_on date,                                                                         -- the day it was paid into payment_account_id; NULL: still with the hotel
  ADD COLUMN deposited_by uuid,
  ADD COLUMN expected_on  date,                                                                         -- the money should be in the account by then
  ADD COLUMN cleared_on   date,                                                                         -- the day it arrived, from the bank statement; NULL on payments that did not have to clear
  ADD COLUMN returned     boolean NOT NULL DEFAULT false;                                               -- the bank sent it back unpaid
ALTER TABLE ar_receipt
  ADD CONSTRAINT ar_receipt_cleared_chk  CHECK (cleared_on IS NULL OR (status = 'CAPTURED' AND deposited_on IS NOT NULL AND cleared_on >= deposited_on)),
  ADD CONSTRAINT ar_receipt_returned_chk CHECK (NOT returned OR (status = 'REJECTED' AND deposited_on IS NOT NULL)),
  ADD CONSTRAINT ar_receipt_cheque_chk   CHECK (method IN ('CHEQUE','PAY_ORDER') OR (drawn_on IS NULL AND cheque_date IS NULL AND deposited_on IS NULL AND expected_on IS NULL AND cleared_on IS NULL));

-- pictures and PDFs kept with a company payment
ALTER TABLE finance_attachment DROP CONSTRAINT finance_attachment_owner_type_check;
ALTER TABLE finance_attachment ADD CONSTRAINT finance_attachment_owner_type_check CHECK (owner_type IN ('VOUCHER','REQUEST','BOOK_ENTRY','AR_RECEIPT'));
