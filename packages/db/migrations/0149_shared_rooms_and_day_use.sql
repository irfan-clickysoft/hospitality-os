-- 0149 Phase 2, work package D4, slice 3 (docs/opera-gap-analysis/03-phase-2-plan.md): shared rooms (04.07) and day use (04.08).
--   room_share                     a second guest who shares a booked room: their own guest record, their own bill (a window of the stay, paid by them), and a
--                                  share of each night's room charge, posted to that bill as the night is charged. Ending a share sends the later nights back to
--                                  the booking's own bill; what was charged stays where it is.
--   reservation_room.day_use_*     a one-night booking used during the day only: the hours, and how much of the night it costs (the branch's short-stay steps
--                                  for that many hours, or a price a manager sets). The room is held for that date like any booking; once the guest has
--                                  checked out the night can be sold again, as for any early departure.

CREATE TABLE room_share (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  guest_id            uuid NOT NULL,
  folio_id            uuid NOT NULL,                                       -- the sharer's own bill: a window of the stay
  share_bp            integer NOT NULL CHECK (share_bp BETWEEN 0 AND 10000),   -- of each night's room charge, in hundredths of a percent
  note                text CHECK (note IS NULL OR length(btrim(note)) BETWEEN 1 AND 300),
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  ended_at            timestamptz,
  ended_by            uuid,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  FOREIGN KEY (tenant_id, folio_id) REFERENCES folio (tenant_id, id),
  CONSTRAINT room_share_ended CHECK ((ended_at IS NULL) = (ended_by IS NULL))
);
CREATE UNIQUE INDEX room_share_guest_once ON room_share (tenant_id, reservation_room_id, guest_id) WHERE ended_at IS NULL;
CREATE INDEX room_share_line ON room_share (tenant_id, reservation_room_id);
CREATE INDEX room_share_guest ON room_share (tenant_id, guest_id);

ALTER TABLE room_share ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_share FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON room_share USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON room_share TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON room_share TO hos_app;

ALTER TABLE reservation_room
  ADD COLUMN day_use_from      time,
  ADD COLUMN day_use_to        time,
  ADD COLUMN day_use_cut_minor bigint,                                    -- how much was taken off the night for it, so it can be put back
  ADD CONSTRAINT reservation_room_day_use CHECK (
    (day_use_from IS NULL AND day_use_to IS NULL AND day_use_cut_minor IS NULL)
    OR (day_use_from IS NOT NULL AND day_use_to IS NOT NULL AND day_use_cut_minor IS NOT NULL AND day_use_cut_minor >= 0
        AND day_use_to > day_use_from AND departure = arrival + 1));
