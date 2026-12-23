-- 0119 The kitchen's own work: something that is not on the menu can be ordered and charged, and the hotel's repairs are no longer on the kitchen's screens.

-- A line without a menu item is something the kitchen named and priced itself; its name and price are on the line, as they always were.
ALTER TABLE fnb_order_line ALTER COLUMN menu_item_id DROP NOT NULL;

-- Cooks and chefs keep "maintenance.request" (they can say that something is broken) and lose the list of the hotel's repairs, contractors and bills. The role sync only adds rights, so it is taken away here.
-- Row-level security is forced on these tables, so without this the owner of the schema would see, and change, no rows at all. It is put back before this transaction ends.
ALTER TABLE role NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permission NO FORCE ROW LEVEL SECURITY;
DELETE FROM role_permission rp USING role r
WHERE r.tenant_id = rp.tenant_id AND r.id = rp.role_id AND r.key IN ('kitchen_cook', 'head_chef') AND rp.permission_key = 'maintenance.view';
ALTER TABLE role FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permission FORCE ROW LEVEL SECURITY;
