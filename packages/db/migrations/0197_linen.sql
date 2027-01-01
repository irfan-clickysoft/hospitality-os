-- 0197 Hotel linen (Phase 3 G2 slice 1): each branch's linen by item, with how many pieces a made-up room takes and how many sets the branch should hold
-- (its par). Linen is in one of three places: the store, the floors (in the rooms and on the trolleys) or at the laundry. Every change is a movement of
-- whole pieces from one place to another, so the count can always be explained: new linen comes into the store, is issued to the floors, goes to the
-- laundry in a batch and comes back to the store; what is torn, worn out or lost leaves with a reason. A count sets a place right, and what was short is a loss.
-- The first count of a place is its opening stock, not linen that was found.
INSERT INTO permission (key, description) VALUES
 ('linen.view', 'See a branch''s linen: stock against par, movements, laundry batches and losses'),
 ('linen.manage', 'Record linen at a branch: received, issued, counted, written off, sent to the laundry and returned'),
 ('linen.setup', 'Set a branch''s linen items, their par, what a piece costs and what the laundry charges')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE linen_item (
  tenant_id         uuid NOT NULL,
  id                uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id       uuid NOT NULL,
  name              text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 60),
  per_room          integer NOT NULL CHECK (per_room BETWEEN 0 AND 50),                -- pieces in one made-up room; 0 for linen kept outside the rooms (pool towels)
  par_sets          numeric(3,1) NOT NULL DEFAULT 3 CHECK (par_sets BETWEEN 1 AND 9),  -- how many times that the branch should hold: one in the room, one in the store, one at the laundry
  cost_minor        bigint CHECK (cost_minor IS NULL OR cost_minor >= 0),              -- what a new piece costs, to value what is lost
  wash_price_minor  bigint CHECK (wash_price_minor IS NULL OR wash_price_minor >= 0),  -- what the outside laundry charges for a piece
  in_store          integer NOT NULL DEFAULT 0 CHECK (in_store >= 0),
  on_floors         integer NOT NULL DEFAULT 0 CHECK (on_floors >= 0),
  at_laundry        integer NOT NULL DEFAULT 0 CHECK (at_laundry >= 0),
  active            boolean NOT NULL DEFAULT true,
  created_by        uuid NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid,
  updated_at        timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (active OR in_store + on_floors + at_laundry = 0)                              -- an item is put away only when none of it is left
);
CREATE UNIQUE INDEX linen_item_name_uq ON linen_item (tenant_id, property_id, lower(btrim(name)));

CREATE TABLE linen_batch (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  seq           integer NOT NULL,                                                      -- LB-0001 in the business
  laundry       text NOT NULL CHECK (length(btrim(laundry)) BETWEEN 2 AND 80),          -- the outside laundry's name, or the hotel's own
  sent_on       date NOT NULL,
  due_on        date,
  note          text CHECK (note IS NULL OR length(note) <= 300),
  status        text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  bill_minor    bigint CHECK (bill_minor IS NULL OR bill_minor >= 0),                  -- what the laundry asked for this batch, as typed from its bill
  bill_ref      text CHECK (bill_ref IS NULL OR length(bill_ref) <= 60),
  bill_by       uuid,
  bill_at       timestamptz,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  closed_by     uuid,
  closed_at     timestamptz,
  close_note    text CHECK (close_note IS NULL OR length(close_note) <= 300),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  CHECK (due_on IS NULL OR due_on >= sent_on),
  CHECK ((status = 'CLOSED') = (closed_by IS NOT NULL) AND (status = 'CLOSED') = (closed_at IS NOT NULL)),
  CHECK ((bill_minor IS NULL) = (bill_by IS NULL))
);
CREATE INDEX linen_batch_branch_idx ON linen_batch (tenant_id, property_id, sent_on DESC);
CREATE INDEX linen_batch_open_idx ON linen_batch (tenant_id, property_id) WHERE status = 'OPEN';

CREATE TABLE linen_batch_line (
  tenant_id         uuid NOT NULL,
  batch_id          uuid NOT NULL,
  item_id           uuid NOT NULL,
  sent              integer NOT NULL CHECK (sent > 0),
  returned          integer NOT NULL DEFAULT 0 CHECK (returned >= 0),
  missing           integer NOT NULL DEFAULT 0 CHECK (missing >= 0),                   -- what had not come back when the batch was closed
  wash_price_minor  bigint CHECK (wash_price_minor IS NULL OR wash_price_minor >= 0),  -- the laundry's price for a piece on the day it was sent
  PRIMARY KEY (tenant_id, batch_id, item_id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES linen_batch (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES linen_item (tenant_id, id),
  CHECK (returned + missing <= sent)
);

-- The ledger. A movement takes whole pieces out of one place and puts them in another; new linen and a surplus found at a count come from nowhere,
-- a write-off and a shortage found at a count go nowhere. A place's stock is what came in less what went out.
CREATE TABLE linen_move (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  property_id   uuid NOT NULL,
  item_id       uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('RECEIVE','OPENING','ISSUE','BACK','SEND','RETURN','WRITE_OFF','COUNT')),
  qty           integer NOT NULL CHECK (qty > 0),
  from_place    text CHECK (from_place IN ('STORE','FLOOR','LAUNDRY')),
  to_place      text CHECK (to_place IN ('STORE','FLOOR','LAUNDRY')),
  reason        text CHECK (reason IN ('WORN','TORN','STAINED','LOST','GUEST','LAUNDRY','OTHER')),
  note          text CHECK (note IS NULL OR length(note) <= 300),
  batch_id      uuid,
  cost_minor    bigint CHECK (cost_minor IS NULL OR cost_minor >= 0),                  -- what a piece cost on the day, to value a loss as it was then
  day           date NOT NULL,                                                         -- the branch's own date
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES linen_item (tenant_id, id),
  FOREIGN KEY (tenant_id, batch_id) REFERENCES linen_batch (tenant_id, id),
  CHECK (from_place IS NOT NULL OR to_place IS NOT NULL),
  CHECK (from_place IS DISTINCT FROM to_place),
  CHECK (CASE kind
    WHEN 'RECEIVE'   THEN from_place IS NULL AND to_place = 'STORE'
    WHEN 'OPENING'   THEN from_place IS NULL AND to_place IN ('STORE','FLOOR')              -- what was already there at the first count of a place
    WHEN 'ISSUE'     THEN from_place = 'STORE' AND to_place = 'FLOOR'
    WHEN 'BACK'      THEN from_place = 'FLOOR' AND to_place = 'STORE'
    WHEN 'SEND'      THEN from_place IN ('STORE','FLOOR') AND to_place = 'LAUNDRY'
    WHEN 'RETURN'    THEN from_place = 'LAUNDRY' AND to_place = 'STORE'
    WHEN 'WRITE_OFF' THEN from_place IS NOT NULL AND to_place IS NULL
    ELSE (from_place IS NULL) <> (to_place IS NULL) AND coalesce(from_place, to_place) <> 'LAUNDRY' END),   -- a count is of the store or the floors
  CHECK ((kind IN ('SEND','RETURN')) = (batch_id IS NOT NULL) OR (kind = 'WRITE_OFF' AND from_place = 'LAUNDRY')),   -- what goes to and from the laundry belongs to a batch
  CHECK ((kind = 'WRITE_OFF') = (reason IS NOT NULL))
);
CREATE INDEX linen_move_branch_idx ON linen_move (tenant_id, property_id, day DESC, created_at DESC);
CREATE INDEX linen_move_item_idx ON linen_move (tenant_id, item_id, created_at DESC);
CREATE INDEX linen_move_batch_idx ON linen_move (tenant_id, batch_id) WHERE batch_id IS NOT NULL;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['linen_item','linen_batch','linen_batch_line','linen_move'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON linen_item, linen_batch, linen_batch_line TO hos_app;
GRANT SELECT, INSERT ON linen_move TO hos_app;                                         -- the ledger is only added to: a wrong movement is put right by another
