-- 0166 Phase 2 D5 slice 1: what the commission agents of 0146 still lacked for travel agencies (07.03, 11.02, 27.04, 04.04).
-- An agent can have an IATA number (one agent per number) and a company account it is billed through, whose contacts, address and receivables are
-- the agent's. Its terms also say who settles the commission (we pay it against their invoice, or they keep it out of what they pay us) and, for a
-- percentage, whether cancellation and no-show fees earn commission too. A booking keeps these with the rest of the terms it was given (0146).
-- A quotation can name the agent it comes through, and a rate plan for agents names its agents among its company_ids (08.06).
ALTER TABLE booking_agent
  ADD COLUMN iata_code  text CHECK (iata_code ~ '^[0-9]{7,8}$'),
  ADD COLUMN company_id uuid,
  ADD COLUMN settlement text NOT NULL DEFAULT 'WE_PAY' CHECK (settlement IN ('WE_PAY','THEY_DEDUCT')),
  ADD COLUMN on_fees    boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT booking_agent_company_fk FOREIGN KEY (tenant_id, company_id) REFERENCES company (tenant_id, id),
  ADD CONSTRAINT booking_agent_fees_pct CHECK (kind = 'PERCENT' OR NOT on_fees);
CREATE UNIQUE INDEX booking_agent_iata_uq ON booking_agent (tenant_id, iata_code) WHERE iata_code IS NOT NULL;

ALTER TABLE reservation_agent
  ADD COLUMN settlement text NOT NULL DEFAULT 'WE_PAY' CHECK (settlement IN ('WE_PAY','THEY_DEDUCT')),
  ADD COLUMN on_fees    boolean NOT NULL DEFAULT false;

ALTER TABLE quotation ADD COLUMN agent_id uuid, ADD CONSTRAINT quotation_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES booking_agent (tenant_id, id);
