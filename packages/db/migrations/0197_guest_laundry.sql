-- 0197 Guest laundry (Phase 3 G2 slice 2): a guest's clothes are taken on a ticket, one per bag. The branch keeps a price list: a garment, and what it
-- costs to wash, to press and to dry clean it (a service with no price is not offered). A ticket names the stay, the pieces by garment and service at
-- the price on the day, and the day the bag is due back. Nothing is on the guest's bill until the bag is handed back: delivering the ticket posts each
-- of its lines as a laundry charge, once. A ticket that is not delivered is cancelled with a reason and charges nothing.
INSERT INTO permission (key, description) VALUES
 ('laundry.view', 'See a branch''s guest laundry: the tickets and the price list'),
 ('laundry.manage', 'Take a guest''s laundry on a ticket, change it, hand it back (which charges the guest''s bill) or cancel it'),
 ('laundry.setup', 'Set a branch''s price list for guest laundry')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE laundry_price (
  tenant_id        uuid NOT NULL,
  id               uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id      uuid NOT NULL,
  name             text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),         -- the garment: shirt, trousers, suit
  wash_minor       bigint CHECK (wash_minor IS NULL OR wash_minor > 0),                -- a piece washed and pressed; empty: not offered
  press_minor      bigint CHECK (press_minor IS NULL OR press_minor > 0),              -- a piece pressed only
  dry_clean_minor  bigint CHECK (dry_clean_minor IS NULL OR dry_clean_minor > 0),
  active           boolean NOT NULL DEFAULT true,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid,
  updated_at       timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (coalesce(wash_minor, press_minor, dry_clean_minor) IS NOT NULL)               -- a garment on the list has at least one price
);
CREATE UNIQUE INDEX laundry_price_name_uq ON laundry_price (tenant_id, property_id, lower(btrim(name)));

CREATE TABLE laundry_ticket (
  tenant_id            uuid NOT NULL,
  id                   uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id          uuid NOT NULL,
  seq                  integer NOT NULL,                                               -- GL-0001 in the business
  reservation_id       uuid NOT NULL,
  reservation_room_id  uuid NOT NULL,                                                  -- the stay the bag belongs to, and whose bill is charged
  room_number          text NOT NULL,                                                  -- the room the bag was taken from
  guest_name           text NOT NULL,
  status               text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DELIVERED','CANCELLED')),
  taken_on             date NOT NULL,                                                  -- the branch's own date
  due_on               date NOT NULL,
  note                 text CHECK (note IS NULL OR length(note) <= 300),
  total_minor          bigint CHECK (total_minor IS NULL OR total_minor > 0),          -- what went on the bill, before tax
  currency             text NOT NULL,
  created_by           uuid NOT NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           uuid,
  updated_at           timestamptz,
  delivered_on         date,
  delivered_by         uuid,
  delivered_at         timestamptz,
  cancelled_by         uuid,
  cancelled_at         timestamptz,
  cancel_reason        text CHECK (cancel_reason IS NULL OR length(btrim(cancel_reason)) BETWEEN 3 AND 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id, reservation_id) REFERENCES reservation (tenant_id, property_id, id),
  FOREIGN KEY (tenant_id, reservation_room_id) REFERENCES reservation_room (tenant_id, id),
  CHECK (due_on >= taken_on),
  CHECK ((status = 'DELIVERED') = (delivered_at IS NOT NULL) AND (status = 'DELIVERED') = (delivered_by IS NOT NULL) AND (status = 'DELIVERED') = (total_minor IS NOT NULL)
     AND (status = 'DELIVERED') = (delivered_on IS NOT NULL)),
  CHECK ((status = 'CANCELLED') = (cancelled_at IS NOT NULL) AND (status = 'CANCELLED') = (cancelled_by IS NOT NULL) AND (status = 'CANCELLED') = (cancel_reason IS NOT NULL))
);
CREATE INDEX laundry_ticket_open_idx ON laundry_ticket (tenant_id, property_id, due_on) WHERE status = 'OPEN';
CREATE INDEX laundry_ticket_stay_idx ON laundry_ticket (tenant_id, reservation_room_id);
CREATE INDEX laundry_ticket_closed_idx ON laundry_ticket (tenant_id, property_id, coalesce(delivered_on, taken_on) DESC) WHERE status <> 'OPEN';

CREATE TABLE laundry_ticket_line (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  ticket_id    uuid NOT NULL,
  price_id     uuid NOT NULL,
  name         text NOT NULL,                                                          -- the garment as it was named on the day
  service      text NOT NULL CHECK (service IN ('WASH','PRESS','DRY_CLEAN')),
  qty          integer NOT NULL CHECK (qty BETWEEN 1 AND 99),
  unit_minor   bigint NOT NULL CHECK (unit_minor > 0),                                 -- the list price when the line was written: a later change of the list does not reach it
  posting_id   uuid,                                                                   -- its line on the guest's bill, once the bag is handed back
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, ticket_id, price_id, service),
  FOREIGN KEY (tenant_id, ticket_id) REFERENCES laundry_ticket (tenant_id, id),
  FOREIGN KEY (tenant_id, price_id) REFERENCES laundry_price (tenant_id, id)
);

-- A ticket that has been handed back is on the guest's bill, and one that was cancelled is closed: neither it nor its lines change afterwards.
-- A wrong charge is taken off the bill at the desk, as any charge.
CREATE FUNCTION laundry_ticket_closed_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE st text;
BEGIN
  IF TG_TABLE_NAME = 'laundry_ticket' THEN st := OLD.status;
  ELSE SELECT t.status INTO st FROM laundry_ticket t WHERE t.tenant_id = OLD.tenant_id AND t.id = OLD.ticket_id; END IF;
  IF st IS DISTINCT FROM 'OPEN' THEN RAISE EXCEPTION 'laundry ticket is % and cannot be changed', lower(coalesce(st, 'gone')) USING ERRCODE = 'check_violation'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER laundry_ticket_closed BEFORE UPDATE ON laundry_ticket FOR EACH ROW EXECUTE FUNCTION laundry_ticket_closed_guard();
CREATE TRIGGER laundry_ticket_line_closed BEFORE UPDATE OR DELETE ON laundry_ticket_line FOR EACH ROW EXECUTE FUNCTION laundry_ticket_closed_guard();

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['laundry_price','laundry_ticket','laundry_ticket_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON laundry_price, laundry_ticket TO hos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON laundry_ticket_line TO hos_app;                -- an open ticket's lines can be rewritten; a delivered one's are on the bill
