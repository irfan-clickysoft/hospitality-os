-- 0120 Changing the menu is a right of its own.
-- "fnb.manage" let every cook change dishes and prices. Those now need "menu.manage", which the role sync that runs right after the migrations gives to the head chef and to the managers who already ran the
-- kitchen. A cook keeps "fnb.manage": accepting orders, charges, recipes, and saying that a dish has run out. Nothing is taken away from any role, so there is nothing to delete here.
INSERT INTO permission (key, description) VALUES
 ('menu.manage', 'Change the menu: outlets, dishes, prices, sizes, extras and pictures')
ON CONFLICT (key) DO NOTHING;
UPDATE permission SET description = 'Run the kitchen: accept orders, add food charges, keep recipes and stock, and mark dishes sold out' WHERE key = 'fnb.manage';
