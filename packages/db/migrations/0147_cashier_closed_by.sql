-- 0147 Who counted and closed a cashier drawer. A cashier who goes home with the drawer open stops the night audit, which cannot be run past an open drawer;
-- a manager or whoever runs the audit can count and close it for them, with a note. Whoever counted a drawer does not review it, nor cancel cash that was in it.
-- Null for drawers closed before this; nearly all of those were closed by their own cashier.
ALTER TABLE cashier_session ADD COLUMN closed_by uuid;
ALTER TABLE cashier_session ADD CONSTRAINT cashier_session_closed_by_fk FOREIGN KEY (tenant_id, closed_by) REFERENCES staff_user (tenant_id, id);
