-- 0096 A guest reports a problem during the stay from their own booking link (the AC, hot water, noise…). It becomes a complaint case like any other,
-- marked as coming from the guest's link, with no staff member as its reporter. Staff can write a message the guest sees on their page.
ALTER TABLE case_record DROP CONSTRAINT case_record_channel_check;
ALTER TABLE case_record ADD CONSTRAINT case_record_channel_check CHECK (channel IN ('IN_PERSON','PHONE','WHATSAPP','EMAIL','ONLINE_REVIEW','STAFF','GUEST_LINK'));
ALTER TABLE case_record
  ALTER COLUMN reported_by DROP NOT NULL,
  ADD CONSTRAINT case_record_reporter_ck CHECK (channel = 'GUEST_LINK' OR reported_by IS NOT NULL),
  ADD COLUMN guest_message    text CHECK (guest_message IS NULL OR length(guest_message) <= 500),
  ADD COLUMN guest_message_at timestamptz;
-- the guest's own steps (reporting, saying it is still not right) have no staff member behind them
ALTER TABLE case_event ALTER COLUMN actor_id DROP NOT NULL;

CREATE INDEX case_record_reservation_idx ON case_record (tenant_id, reservation_id, reported_at DESC) WHERE reservation_id IS NOT NULL;
