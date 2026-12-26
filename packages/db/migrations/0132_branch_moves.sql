-- Phase 1, work package A6: a booking moved to another branch takes its deposit along. The branch that took the money then owes it to the other:
-- the PMS posts that to the Due From / Due To accounts, so the posting map gets two keys.
ALTER TABLE gl_posting_map DROP CONSTRAINT gl_posting_map_key_check;
ALTER TABLE gl_posting_map ADD CONSTRAINT gl_posting_map_key_check CHECK (key ~ '^(GUEST_LEDGER|ADVANCE|DUE_FROM|DUE_TO|SECURITY_DEPOSIT|COMMISSION_EXPENSE|COMMISSION_PAYABLE|CARD_FEE|CASH|PETTY|SHORTOVER|CARD|WALLET|BANK_TRANSFER|AR|OTA|TAX|WHT|REV:[A-Z_]+|PAYACC:[0-9a-f-]{36})$');
