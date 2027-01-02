-- A member of staff who forgot their password can ask, from the sign-in page, for a link by email. The email is recorded like every other one the system sends.
ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST','SIGN_IN','NIGHT_RUN','GROUP','PASSWORD_RESET'));
