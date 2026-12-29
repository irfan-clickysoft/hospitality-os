-- 0167 Phase 2 D5 slice 2: commission per rate plan, rate plans that earn none, and commission on cancellation and no-show fees (11.08, 11.09, 11.11).
-- A stay's commission comes from the agent on the booking, on the terms the booking keeps (0146, 0166), or else from the booking source's rate (0077).
-- A rate plan can set its own percentage in place of a percentage from either (an agent paid a fixed amount keeps it), or earn no commission at all.
-- A fee earns commission when the agent's terms or the source's rate say so; it is called off when the fee is taken back before it is settled.

ALTER TABLE rate_plan
  ADD COLUMN commissionable boolean NOT NULL DEFAULT true,                                       -- false: stays on this rate earn no commission, whoever booked them
  ADD COLUMN commission_pct numeric(5,2) CHECK (commission_pct >= 0 AND commission_pct <= 100),  -- this rate's own percentage, in place of the agent's or the source's
  ADD CONSTRAINT rate_plan_commission_ok CHECK (commissionable OR commission_pct IS NULL);

ALTER TABLE commission_rate ADD COLUMN on_fees boolean NOT NULL DEFAULT false;                   -- the source's cancellation and no-show fees earn commission too

-- what an accrual is earned on (kind, from 0146, says how it was worked out: a percentage or a fixed amount), and where its terms came from
ALTER TABLE commission_accrual
  ADD COLUMN earned_on text NOT NULL DEFAULT 'STAY' CHECK (earned_on IN ('STAY','FEE')),          -- a completed stay (one per room), or a booking's cancellation or no-show fee
  ADD COLUMN rule_from text NOT NULL DEFAULT 'SOURCE' CHECK (rule_from IN ('SOURCE','AGENT','RATE_PLAN')),
  ADD COLUMN cancelled_reason text,                                                              -- a fee's commission called off because the fee was taken back before it was settled
  ALTER COLUMN reservation_room_id DROP NOT NULL,
  ADD CONSTRAINT commission_accrual_earned_on_ok CHECK ((earned_on = 'STAY') = (reservation_room_id IS NOT NULL)),
  ADD CONSTRAINT commission_accrual_fee_pct CHECK (earned_on = 'STAY' OR kind = 'PERCENT'),
  DROP CONSTRAINT commission_accrual_status_check,
  ADD CONSTRAINT commission_accrual_status_check CHECK (status IN ('ACCRUED','SETTLED','CANCELLED')),
  ADD CONSTRAINT commission_accrual_cancelled_ok CHECK ((status = 'CANCELLED') = (cancelled_reason IS NOT NULL));
-- one accrual per stay line stays as it was (UNIQUE (tenant_id, reservation_room_id)); a fee's accruals have no line and may be several, one for each fee added
CREATE INDEX commission_accrual_fee_idx ON commission_accrual (tenant_id, reservation_id) WHERE earned_on = 'FEE';

-- accruals made since 0146 for a booking's agent came from the agent's terms. Forced row-level security would hide them from the schema's owner, so it
-- is lifted for this one step and put back before the transaction ends.
ALTER TABLE commission_accrual NO FORCE ROW LEVEL SECURITY;
UPDATE commission_accrual SET rule_from = 'AGENT' WHERE agent_id IS NOT NULL;
ALTER TABLE commission_accrual FORCE ROW LEVEL SECURITY;
