-- 0123 What a cook sells that is not on the menu waits for someone who sets the menu's prices (menu.manage: the head chef and the managers) before it is cooked or billed.

-- TO_APPROVE comes before NEW. Approved, an order goes to the kitchen as NEW; a charge for something the guest already had goes on the bill at once and is DELIVERED. Refused, it is CANCELLED with the reason.
ALTER TABLE fnb_order DROP CONSTRAINT fnb_order_status_check;
ALTER TABLE fnb_order
  ADD CONSTRAINT fnb_order_status_check CHECK (status IN ('TO_APPROVE','NEW','PREPARING','READY','DELIVERED','CANCELLED')),
  ADD COLUMN already_given boolean NOT NULL DEFAULT false,           -- a charge for something the guest already had: there is nothing to cook
  ADD COLUMN approval      text CHECK (approval IN ('WAITING','APPROVED','REFUSED','WITHDRAWN')),   -- empty when nobody had to be asked
  ADD COLUMN approval_by   uuid,
  ADD COLUMN approval_at   timestamptz,
  ADD CONSTRAINT fnb_order_waiting_ck CHECK ((status = 'TO_APPROVE') = (coalesce(approval, '') = 'WAITING')),
  ADD CONSTRAINT fnb_order_decided_ck CHECK ((coalesce(approval, 'WAITING') = 'WAITING') = (approval_at IS NULL) AND (approval_at IS NULL) = (approval_by IS NULL));
