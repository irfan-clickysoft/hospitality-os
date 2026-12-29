-- Phase 2, work package D4, slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): bed types (03.08), suggested rooms (05.15) and room moves planned for a
-- later night (06.26).
--   room_type.bed_type / room.bed_type  the beds, as a choice from a list: a room has its own or that of its type. The words of bed_config stay for guests.
--   reservation_room.bed_wish           the beds a booking asks for: two beds (TWIN) or one big bed (DOUBLE, which a queen or king bed also meets).
--   room_move                           a move to another room of the same type from a later night of the stay. The new room is held from that night
--                                       with an assignment of its own (assignment_ref is the move), so nothing else can take it; on the day the desk
--                                       moves the guest from that day's list. A change to the booking's room or dates calls the plan off.

ALTER TABLE room_type ADD COLUMN bed_type text CHECK (bed_type IN ('SINGLE','TWIN','DOUBLE','QUEEN','KING','TRIPLE','QUAD'));
ALTER TABLE room ADD COLUMN bed_type text CHECK (bed_type IN ('SINGLE','TWIN','DOUBLE','QUEEN','KING','TRIPLE','QUAD'));
ALTER TABLE reservation_room ADD COLUMN bed_wish text CHECK (bed_wish IN ('TWIN','DOUBLE'));

-- what the words already said, where they say it plainly
UPDATE room_type SET bed_type = CASE
  WHEN bed_config ~* '(twin|two single|2\s*single)' THEN 'TWIN' WHEN bed_config ~* 'king' THEN 'KING' WHEN bed_config ~* 'queen' THEN 'QUEEN'
  WHEN bed_config ~* 'triple|three' THEN 'TRIPLE' WHEN bed_config ~* 'double' THEN 'DOUBLE' WHEN bed_config ~* 'single' THEN 'SINGLE' END
  WHERE bed_config IS NOT NULL;
UPDATE room SET bed_type = CASE
  WHEN bed_config ~* '(twin|two single|2\s*single)' THEN 'TWIN' WHEN bed_config ~* 'king' THEN 'KING' WHEN bed_config ~* 'queen' THEN 'QUEEN'
  WHEN bed_config ~* 'triple|three' THEN 'TRIPLE' WHEN bed_config ~* 'double' THEN 'DOUBLE' WHEN bed_config ~* 'single' THEN 'SINGLE' END
  WHERE bed_config IS NOT NULL;

CREATE TABLE room_move (
  tenant_id           uuid NOT NULL REFERENCES tenant(id),
  id                  uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id         uuid NOT NULL,
  reservation_id      uuid NOT NULL,
  reservation_room_id uuid NOT NULL,
  from_room_id        uuid NOT NULL,
  to_room_id          uuid NOT NULL,
  move_date           date NOT NULL,                                                        -- the first night in the new room
  reason              text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 300),
  status              text NOT NULL DEFAULT 'PLANNED' CHECK (status IN ('PLANNED','DONE','CANCELLED')),
  hold_id             uuid,                                                                 -- the assignment that holds the new room
  created_by          uuid NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  done_by             uuid,
  done_at             timestamptz,
  cancelled_by        uuid,                                                                 -- no one: called off by a change to the booking
  cancelled_at        timestamptz,
  cancel_reason       text,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, from_room_id) REFERENCES room (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, property_id, to_room_id) REFERENCES room (tenant_id, property_id, id),
  CHECK (from_room_id <> to_room_id),
  CHECK ((status = 'DONE') = (done_at IS NOT NULL)),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL))
);
CREATE UNIQUE INDEX room_move_one_planned ON room_move (tenant_id, reservation_room_id) WHERE status = 'PLANNED';
CREATE INDEX room_move_day ON room_move (tenant_id, property_id, move_date) WHERE status = 'PLANNED';

ALTER TABLE room_move ENABLE ROW LEVEL SECURITY;
ALTER TABLE room_move FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON room_move USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON room_move TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON room_move TO hos_app;
