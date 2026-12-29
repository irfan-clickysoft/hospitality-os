-- Phase 2 D5 slice 1: travel agents.
-- A travel agent is a company record of its own kind, so it has the contacts, billing and receivables of a company and is shared by every branch.
-- It may have an IATA number and its commission terms; a booking and a quotation can name the agent that brought it, beside any company that pays.
ALTER TABLE company
  ADD COLUMN kind text NOT NULL DEFAULT 'COMPANY' CHECK (kind IN ('COMPANY','TRAVEL_AGENT')),
  ADD COLUMN iata_code text CHECK (iata_code ~ '^[0-9]{7,8}$'),
  ADD COLUMN commission_pct numeric(5,2) CHECK (commission_pct >= 0 AND commission_pct <= 100),
  ADD COLUMN commission_settlement text CHECK (commission_settlement IN ('WE_PAY','THEY_DEDUCT')),
  ADD COLUMN commission_base text CHECK (commission_base IN ('ROOM','ROOM_EXTRAS')),
  ADD COLUMN commission_on_fees boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT company_agent_only CHECK (kind = 'TRAVEL_AGENT' OR (iata_code IS NULL AND commission_pct IS NULL AND NOT commission_on_fees)),
  ADD CONSTRAINT company_commission_whole CHECK ((commission_pct IS NULL) = (commission_settlement IS NULL) AND (commission_pct IS NULL) = (commission_base IS NULL));
CREATE UNIQUE INDEX company_iata_uq ON company (tenant_id, iata_code) WHERE iata_code IS NOT NULL;

ALTER TABLE reservation ADD COLUMN agent_id uuid, ADD CONSTRAINT reservation_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES company (tenant_id, id);
CREATE INDEX reservation_agent_idx ON reservation (tenant_id, agent_id) WHERE agent_id IS NOT NULL;
ALTER TABLE quotation ADD COLUMN agent_id uuid, ADD CONSTRAINT quotation_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES company (tenant_id, id);
