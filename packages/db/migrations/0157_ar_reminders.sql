-- Phase 2, work package D2, slice 3: payment reminders (16.11). Once a business switches them on, the system emails a company's bills contact a few
-- days before a billing falls due and on set days after it, while anything is still open. Each reminder, sent or not, is kept on the company's account
-- history. A company can be left out (it pays by an arrangement). One reminder per billing per stage: a billing is never reminded twice for the same day.

ALTER TABLE ar_policy
  ADD COLUMN reminders_on        boolean NOT NULL DEFAULT false,
  ADD COLUMN remind_before_days  smallint NOT NULL DEFAULT 3 CHECK (remind_before_days BETWEEN 0 AND 30),
  ADD COLUMN remind_after_days   smallint[] NOT NULL DEFAULT '{1,15,30}'
    CHECK (cardinality(remind_after_days) <= 5 AND 1 <= ALL (remind_after_days) AND 180 >= ALL (remind_after_days));

ALTER TABLE company ADD COLUMN no_reminders boolean NOT NULL DEFAULT false;

CREATE TABLE ar_reminder (
  tenant_id     uuid NOT NULL REFERENCES tenant(id),
  id            uuid NOT NULL DEFAULT gen_random_uuid(),
  company_id    uuid NOT NULL,
  property_id   uuid NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('BEFORE_DUE', 'OVERDUE')),
  automatic     boolean NOT NULL,
  sent_to       text,
  status        text NOT NULL DEFAULT 'SENDING' CHECK (status IN ('SENDING', 'SENT', 'FAILED', 'NO_ADDRESS')),
  error         text CHECK (error IS NULL OR length(error) <= 300),
  email_id      uuid,
  amount_minor  bigint NOT NULL CHECK (amount_minor > 0),
  currency      char(3) NOT NULL,
  items         jsonb NOT NULL,
  created_by    uuid,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id)
);
CREATE INDEX ar_reminder_company ON ar_reminder (tenant_id, company_id, created_at DESC);
ALTER TABLE ar_reminder ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_reminder FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_reminder USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON ar_reminder TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON ar_reminder TO hos_app;

-- Which billing each automatic reminder named, and at which stage: 0 before the due date, n for n days after it.
CREATE TABLE ar_reminder_line (
  tenant_id    uuid NOT NULL REFERENCES tenant(id),
  reminder_id  uuid NOT NULL,
  item_id      uuid NOT NULL,
  stage        smallint NOT NULL CHECK (stage BETWEEN 0 AND 180),
  PRIMARY KEY (tenant_id, item_id, stage),
  FOREIGN KEY (tenant_id, reminder_id) REFERENCES ar_reminder (tenant_id, id),
  FOREIGN KEY (tenant_id, item_id) REFERENCES ar_item (tenant_id, id)
);
ALTER TABLE ar_reminder_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE ar_reminder_line FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON ar_reminder_line USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON ar_reminder_line TO hos_admin;
GRANT SELECT, INSERT ON ar_reminder_line TO hos_app;
