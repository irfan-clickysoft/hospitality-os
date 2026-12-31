-- Changes of a room's housekeeping state made in the same millisecond (two steps of one action) still have one definite order:
-- a running number beside the time, for the room history and for anything else that reads them in turn.
ALTER TABLE room_status_event ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX room_status_event_seq_idx ON room_status_event (tenant_id, room_id, occurred_at, seq);
