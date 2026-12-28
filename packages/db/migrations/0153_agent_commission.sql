-- 0153 Phase 2 D5 slice 2: commission per travel agent and per rate plan, rate plans that earn none, and commission on cancellation and no-show fees.
-- A stay's commission comes from the travel agent on the booking (its own terms, 0152) or else from the booking source's rate (0077); a rate plan can
-- set its own percentage in place of either, or earn no commission at all. A fee earns commission when the agent's terms or the source's rate say so.

ALTER TABLE rate_plan
  ADD COLUMN commissionable boolean NOT NULL DEFAULT true,                                       -- false: stays on this rate earn no commission, whoever booked them
  ADD COLUMN commission_pct numeric(5,2) CHECK (commission_pct >= 0 AND commission_pct <= 100),  -- this rate's own percentage, in place of the agent's or the source's
  ADD CONSTRAINT rate_plan_commission_ok CHECK (commissionable OR commission_pct IS NULL);

ALTER TABLE commission_rate ADD COLUMN on_fees boolean NOT NULL DEFAULT false;                   -- the source's cancellation and no-show fees earn commission too

ALTER TABLE commission_accrual
  ADD COLUMN agent_id uuid,                                                                      -- the travel agent the booking came through, when it names one
  ADD COLUMN kind text NOT NULL DEFAULT 'STAY' CHECK (kind IN ('STAY','FEE')),                   -- a completed stay (one per room), or a booking's cancellation or no-show fee
  ADD COLUMN rule_from text NOT NULL DEFAULT 'SOURCE' CHECK (rule_from IN ('SOURCE','AGENT','RATE_PLAN')),   -- where the percentage came from
  ADD COLUMN cancelled_reason text,                                                              -- a fee's commission called off because the fee was taken back before it was settled
  ALTER COLUMN reservation_room_id DROP NOT NULL,
  ADD CONSTRAINT commission_accrual_agent_fk FOREIGN KEY (tenant_id, agent_id) REFERENCES company (tenant_id, id),
  ADD CONSTRAINT commission_accrual_kind_ok CHECK ((kind = 'STAY') = (reservation_room_id IS NOT NULL)),
  DROP CONSTRAINT commission_accrual_status_check,
  ADD CONSTRAINT commission_accrual_status_check CHECK (status IN ('ACCRUED','SETTLED','CANCELLED')),
  ADD CONSTRAINT commission_accrual_cancelled_ok CHECK ((status = 'CANCELLED') = (cancelled_reason IS NOT NULL));
-- one accrual per stay line stays as it was (UNIQUE (tenant_id, reservation_room_id)); a fee's accruals have no line and may be several, one for each fee added
CREATE INDEX commission_accrual_agent_idx ON commission_accrual (tenant_id, agent_id, checkout_date) WHERE agent_id IS NOT NULL;
CREATE INDEX commission_accrual_fee_idx ON commission_accrual (tenant_id, reservation_id) WHERE kind = 'FEE';
