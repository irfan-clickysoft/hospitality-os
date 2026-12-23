-- The message that asks a guest to pay their deposit online can be worded by the hotel, like the others.
-- Three kinds of message added since 0030 (company statement, quotation, corporate rates) were never let into this list, so saving the hotel's own wording for them failed: they are let in here too.
ALTER TABLE message_template DROP CONSTRAINT message_template_event_check;
ALTER TABLE message_template ADD CONSTRAINT message_template_event_check CHECK (event IN ('RESERVATION_CONFIRMED','DEPOSIT_REQUEST','CHECK_IN','PAYMENT_RECEIVED','SERVICE_ORDER','CHECK_OUT','REFUND','DOCUMENT','MAINTENANCE_ASSIGNED','COMPANY_STATEMENT','QUOTATION','RATE_PROPOSAL'));
