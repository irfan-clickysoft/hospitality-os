-- 0200 Purchase orders and goods received (Phase 3 G4, register 31.11). A branch raises an order from a supplier for stock items, services or anything
-- else; an order above the amount the business sets needs a second person; it is then sent. What arrives is recorded against it (in parts if need be) and
-- stock items go into stock at the order's price. The supplier's bill is recorded against the order's lines and compared with what was ordered and what was
-- received: a bill that differs cannot be paid until a second person accepts the difference. The bill itself stays an ordinary supplier bill in the books.
INSERT INTO permission (key, description) VALUES
 ('purchase.view', 'See a branch''s purchase orders, what was received and how the supplier''s bill compares'),
 ('purchase.raise', 'Raise, change, send, close and cancel a purchase order'),
 ('purchase.approve', 'Approve or reject a purchase order someone else raised'),
 ('purchase.receive', 'Record what arrived against a purchase order, and void a wrong entry')
ON CONFLICT (key) DO NOTHING;

ALTER TABLE gl_settings ADD COLUMN purchase_limit_minor bigint NOT NULL DEFAULT 0 CHECK (purchase_limit_minor >= 0);   -- up to this an order needs no second person

CREATE TABLE purchase_order (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  seq           int  NOT NULL,
  property_id   uuid NOT NULL,
  supplier_id   uuid NOT NULL,
  status        text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','REJECTED','APPROVED','SENT','RECEIVED','CLOSED','CANCELLED')),
  version       int  NOT NULL DEFAULT 1,                                   -- goes up when the order is changed, so an approver approves what they read
  currency      text NOT NULL,
  total_minor   bigint NOT NULL CHECK (total_minor > 0),
  ordered_on    date NOT NULL,
  expected_on   date,
  note          text CHECK (note IS NULL OR length(note) <= 500),          -- printed on the order
  raised_by     uuid NOT NULL,                                             -- whoever wrote the order as it stands
  raised_at     timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid,                                                      -- empty on an approved order: it was within the amount that needs no second person
  decided_at    timestamptz,
  decision_note text,
  sent_by       uuid,
  sent_at       timestamptz,
  sent_how      text CHECK (sent_how IS NULL OR sent_how IN ('EMAIL','PRINT','PHONE')),
  sent_to       text,
  ended_by      uuid,
  ended_at      timestamptz,
  end_reason    text,                                                      -- why it was closed short or cancelled
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, seq),
  FOREIGN KEY (tenant_id, property_id) REFERENCES property (tenant_id, id),
  FOREIGN KEY (tenant_id, supplier_id) REFERENCES supplier (tenant_id, id),
  CHECK (decided_by IS NULL OR decided_by <> raised_by)
);
CREATE INDEX purchase_order_branch ON purchase_order (tenant_id, property_id, status);

CREATE TABLE purchase_order_line (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id      uuid NOT NULL,
  line_no       int  NOT NULL,
  stock_item_id uuid,                                                      -- empty: a service, or goods the stock list does not hold
  description   text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),
  unit          text NOT NULL CHECK (length(btrim(unit)) BETWEEN 1 AND 20),
  price_minor   bigint NOT NULL CHECK (price_minor >= 0),                  -- for one unit
  total_minor   bigint NOT NULL CHECK (total_minor >= 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, order_id, line_no),
  FOREIGN KEY (tenant_id, order_id) REFERENCES purchase_order (tenant_id, id),
  FOREIGN KEY (tenant_id, stock_item_id) REFERENCES stock_item (tenant_id, id)
);

-- an order's lines are only written while it waits for approval or was sent back
CREATE FUNCTION purchase_order_line_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text; o uuid; t uuid;
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'a purchase order line is replaced, not changed'; END IF;
  IF TG_OP = 'DELETE' THEN o := OLD.order_id; t := OLD.tenant_id; ELSE o := NEW.order_id; t := NEW.tenant_id; END IF;
  SELECT status INTO s FROM purchase_order WHERE tenant_id = t AND id = o;
  IF s IS NOT NULL AND s NOT IN ('PENDING','REJECTED') THEN RAISE EXCEPTION 'the lines of a purchase order that is % cannot change', s; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_order_line_fixed BEFORE INSERT OR UPDATE OR DELETE ON purchase_order_line FOR EACH ROW EXECUTE FUNCTION purchase_order_line_guard();

CREATE TABLE goods_receipt (
  tenant_id    uuid NOT NULL,
  id           uuid NOT NULL DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL,
  seq          int  NOT NULL,                                              -- the order's first, second, … delivery
  received_on  date NOT NULL,
  note         text CHECK (note IS NULL OR length(note) <= 300),           -- the delivery note's number, or what was wrong
  received_by  uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  voided_by    uuid,
  voided_at    timestamptz,
  void_reason  text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, order_id, seq),
  FOREIGN KEY (tenant_id, order_id) REFERENCES purchase_order (tenant_id, id),
  CHECK ((voided_at IS NULL) = (void_reason IS NULL))
);
CREATE TABLE goods_receipt_line (
  tenant_id     uuid NOT NULL,
  receipt_id    uuid NOT NULL,
  order_line_id uuid NOT NULL,
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),                    -- in the order line's unit
  PRIMARY KEY (tenant_id, receipt_id, order_line_id),
  FOREIGN KEY (tenant_id, receipt_id) REFERENCES goods_receipt (tenant_id, id),
  FOREIGN KEY (tenant_id, order_line_id) REFERENCES purchase_order_line (tenant_id, id)
);

CREATE TABLE purchase_bill (                                               -- a supplier bill recorded against an order
  tenant_id     uuid NOT NULL,
  bill_id       uuid NOT NULL,
  order_id      uuid NOT NULL,
  created_by    uuid NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  accepted_by   uuid,                                                      -- who accepted that the bill differs
  accepted_at   timestamptz,
  accept_note   text,
  PRIMARY KEY (tenant_id, bill_id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES supplier_bill (tenant_id, id),
  FOREIGN KEY (tenant_id, order_id) REFERENCES purchase_order (tenant_id, id),
  CHECK ((accepted_at IS NULL) = (accepted_by IS NULL) AND (accepted_at IS NULL) = (accept_note IS NULL))
);
CREATE INDEX purchase_bill_order ON purchase_bill (tenant_id, order_id);
CREATE TABLE purchase_bill_line (
  tenant_id     uuid NOT NULL,
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  bill_id       uuid NOT NULL,
  order_line_id uuid,                                                      -- empty: a charge the order does not have (delivery, tax)
  description   text NOT NULL,
  qty           numeric(14,3),
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  account_code  text NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, bill_id, order_line_id),
  FOREIGN KEY (tenant_id, bill_id) REFERENCES purchase_bill (tenant_id, bill_id),
  FOREIGN KEY (tenant_id, order_line_id) REFERENCES purchase_order_line (tenant_id, id),
  CHECK ((order_line_id IS NULL AND qty IS NULL) OR (order_line_id IS NOT NULL AND qty > 0))
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['purchase_order','purchase_order_line','goods_receipt','goods_receipt_line','purchase_bill','purchase_bill_line'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t); EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id())', t);
    EXECUTE format('GRANT ALL ON %I TO hos_admin', t);
  END LOOP;
END $$;
GRANT SELECT, INSERT, UPDATE ON purchase_order, goods_receipt, purchase_bill TO hos_app;
GRANT SELECT, INSERT, DELETE ON purchase_order_line TO hos_app;
GRANT SELECT, INSERT ON goods_receipt_line, purchase_bill_line TO hos_app;

ALTER TABLE email_message DROP CONSTRAINT email_message_purpose_check;
ALTER TABLE email_message ADD CONSTRAINT email_message_purpose_check CHECK (purpose IN ('GUEST','COMPANY','QUOTATION','PROPOSAL','REPORT','BRIEF','DIGEST','SIGN_IN','NIGHT_RUN','GROUP','PASSWORD_RESET','PURCHASE'));
