-- 0095 Room service from the guest's own booking link. An outlet takes orders from guests only once the hotel switches it on (off for every outlet until then).
-- An order remembers that a guest placed it, and then no staff member created it.
ALTER TABLE outlet ADD COLUMN guest_orders boolean NOT NULL DEFAULT false;

ALTER TABLE fnb_order
  ADD COLUMN source text NOT NULL DEFAULT 'STAFF' CHECK (source IN ('STAFF','GUEST')),
  ALTER COLUMN created_by DROP NOT NULL,
  ADD CONSTRAINT fnb_order_creator_ck CHECK (source = 'GUEST' OR created_by IS NOT NULL);

CREATE INDEX fnb_order_reservation_idx ON fnb_order (tenant_id, reservation_id, created_at);
