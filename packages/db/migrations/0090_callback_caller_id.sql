-- 0090 A call-back number can come from the caller ID the voice platform passes (Vapi's X-Customer-Number), when the caller does not say one.
ALTER TABLE callback_request ADD COLUMN phone_source text NOT NULL DEFAULT 'GIVEN' CHECK (phone_source IN ('GIVEN','CALLER_ID'));
