-- 0158 Phase 2, work package D3 slice 1 (docs/opera-gap-analysis/03-phase-2-plan.md): what a guest tells the hotel about themselves, and what the hotel tells them before they leave.
--   guest_occasion      birthdays, anniversaries and other dates on a guest's profile, put there by the desk or by the guest on their booking page (14.10)
--   occasion_reminder   each occasion that falls in a stay is reminded once for that booking: a task for the desk a few days before arrival, and an alert at check-in (14.10)
--   departure_notice    the message sent the evening before check-out, once a booking (14.08)
--   guest_preference.source   a preference the guest chose on their booking page, not the desk (22.05)
--   trace and reservation_alert made by the system (the morning round) have no person who made them
--   message_template    the departure message is a template like the others, to send by hand or automatically

CREATE TABLE guest_occasion (
  tenant_id  uuid NOT NULL REFERENCES tenant(id),
  id         uuid NOT NULL DEFAULT gen_random_uuid(),
  guest_id   uuid NOT NULL,
  kind       text NOT NULL CHECK (kind IN ('BIRTHDAY','ANNIVERSARY','OTHER')),
  month      smallint NOT NULL CHECK (month BETWEEN 1 AND 12),
  day        smallint NOT NULL CHECK (day BETWEEN 1 AND 31),
  year       smallint CHECK (year IS NULL OR year BETWEEN 1900 AND 2100),       -- the desk may keep the year; the guest page never asks for it
  note       text CHECK (note IS NULL OR length(note) <= 100),                   -- whose it is, or what it is ("Wedding anniversary", "Daughter's birthday")
  source     text NOT NULL CHECK (source IN ('STAFF','GUEST')),
  added_by   uuid,                                                               -- the staff member; none when the guest added it
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, guest_id) REFERENCES guest (tenant_id, id),
  CHECK (day <= CASE month WHEN 2 THEN 29 WHEN 4 THEN 30 WHEN 6 THEN 30 WHEN 9 THEN 30 WHEN 11 THEN 30 ELSE 31 END),
  CHECK (source = 'GUEST' OR added_by IS NOT NULL)
);
CREATE UNIQUE INDEX guest_occasion_day_uq ON guest_occasion (tenant_id, guest_id, kind, month, day);     -- one of each kind a day; also finds a guest's dates
ALTER TABLE guest_occasion ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_occasion FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON guest_occasion USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON guest_occasion TO hos_admin;
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_occasion TO hos_app;                  -- an occasion taken off is gone; the audit log keeps the change

CREATE TABLE occasion_reminder (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  reservation_id  uuid NOT NULL,
  occasion_id     uuid NOT NULL,
  on_date         date NOT NULL,                                                 -- the day it falls in the stay
  trace_id        uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id, occasion_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id),
  FOREIGN KEY (tenant_id, occasion_id) REFERENCES guest_occasion (tenant_id, id) ON DELETE CASCADE
);
ALTER TABLE occasion_reminder ENABLE ROW LEVEL SECURITY;
ALTER TABLE occasion_reminder FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON occasion_reminder USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON occasion_reminder TO hos_admin;
GRANT SELECT, INSERT ON occasion_reminder TO hos_app;

CREATE TABLE departure_notice (
  tenant_id       uuid NOT NULL REFERENCES tenant(id),
  reservation_id  uuid NOT NULL,
  property_id     uuid NOT NULL,
  status          text NOT NULL CHECK (status IN ('SENDING','SENT','FAILED','NO_ADDRESS','DECLINED')),   -- DECLINED: the guest said no to messages about their stay by email
  sent_to         text CHECK (sent_to IS NULL OR length(sent_to) <= 320),
  email_id        uuid,
  error           text CHECK (error IS NULL OR length(error) <= 300),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, reservation_id),
  FOREIGN KEY (tenant_id, reservation_id) REFERENCES reservation (tenant_id, id)
);
ALTER TABLE departure_notice ENABLE ROW LEVEL SECURITY;
ALTER TABLE departure_notice FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON departure_notice USING (tenant_id = current_tenant_id()) WITH CHECK (tenant_id = current_tenant_id());
GRANT ALL ON departure_notice TO hos_admin;
GRANT SELECT, INSERT, UPDATE ON departure_notice TO hos_app;

ALTER TABLE guest_preference ADD COLUMN source text NOT NULL DEFAULT 'STAFF' CHECK (source IN ('STAFF','GUEST')),
  ALTER COLUMN added_by DROP NOT NULL,
  ADD CONSTRAINT guest_preference_added_by_check CHECK (source = 'GUEST' OR added_by IS NOT NULL);

ALTER TABLE trace ALTER COLUMN created_by DROP NOT NULL;
ALTER TABLE reservation_alert ALTER COLUMN created_by DROP NOT NULL;

ALTER TABLE message_template DROP CONSTRAINT message_template_event_check;
ALTER TABLE message_template ADD CONSTRAINT message_template_event_check CHECK (event IN ('RESERVATION_CONFIRMED','DEPOSIT_REQUEST','DEPOSIT_REMINDER','CHECK_IN','PAYMENT_RECEIVED','SERVICE_ORDER','CHECK_OUT','REFUND','DOCUMENT','MAINTENANCE_ASSIGNED','COMPANY_STATEMENT','QUOTATION','RATE_PROPOSAL','DEPARTURE'));
