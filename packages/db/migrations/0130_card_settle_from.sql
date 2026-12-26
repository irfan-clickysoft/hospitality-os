-- 0130 Where an account's card settlements start. Before Card settlements (0126), card money was cleared out of "until the bank settles" by a
-- journal, by hand; offering those payments again would move them to the bank a second time. An account that existed then starts on the day
-- 0126 ran; one made since has no start of its own. A Bank Book opening, where the account has one, still decides where it starts.
ALTER TABLE payment_account ADD COLUMN settle_from date;
-- (the owner that runs migrations is itself held by row-level security; lifted for this one statement, inside this transaction)
ALTER TABLE payment_account NO FORCE ROW LEVEL SECURITY;
UPDATE payment_account a SET settle_from = m.applied_at::date FROM schema_migrations m
 WHERE m.filename = '0126_card_settlements.sql' AND a.kind IN ('CARD_CLEARING', 'GATEWAY', 'WALLET') AND a.created_at < m.applied_at;
ALTER TABLE payment_account FORCE ROW LEVEL SECURITY;
