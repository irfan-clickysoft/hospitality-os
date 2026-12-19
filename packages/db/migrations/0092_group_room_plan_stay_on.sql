-- 0092 Groups whose guests come and go on different days (a wedding party arriving on different flights).
-- A block can hold a different number of rooms each night, 0 on a night nobody in the group needs that room type, and staff can change those numbers later.
-- A guest who stays on after their group booking gets a booking of their own: it continues the group booking's room line, in the same room, and on the
-- last day of the group booking the desk moves the guest onto it in one step. The group booking itself stays as it was.

ALTER TABLE group_block_night DROP CONSTRAINT group_block_night_rooms_check;
ALTER TABLE group_block_night ADD CONSTRAINT group_block_night_rooms_check CHECK (rooms BETWEEN 0 AND 100);

ALTER TABLE reservation_room ADD COLUMN continues_line_id uuid;
ALTER TABLE reservation_room ADD CONSTRAINT reservation_room_continues_fk FOREIGN KEY (tenant_id, continues_line_id) REFERENCES reservation_room (tenant_id, id);
ALTER TABLE reservation_room ADD CONSTRAINT reservation_room_continues_not_self CHECK (continues_line_id IS NULL OR continues_line_id <> id);
-- one live follow-on booking per room line; a cancelled one can be made again
CREATE UNIQUE INDEX reservation_room_continues_one ON reservation_room (tenant_id, continues_line_id) WHERE continues_line_id IS NOT NULL AND status IN ('OPTION','CONFIRMED','CHECKED_IN','CHECKED_OUT');
