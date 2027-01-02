-- 0204 US review, step 2 (docs/us-review/01-profiles-and-walk-in.md): the desk picks a company by name.
-- "company.view" opens a company's contacts, credit limit and debts, so the desk does not have it (0118), and could not link a guest to their company either.
-- Picking a company by its name is now a right of its own. The built-in roles get it from the role sync that runs right after the migrations.
INSERT INTO permission (key, description) VALUES
 ('company.choose', 'Pick a company by name for a guest, a booking or a walk-in, which then gets its rate and its billing. Shows names only, not what a company owes or its credit limit')
ON CONFLICT (key) DO NOTHING;

-- Whoever sees companies may pick one: also in the roles a business made itself. Someone can give a role to another person only when they hold all of its rights,
-- so a manager on such a role could otherwise no longer give anyone the front desk.
-- Row-level security is forced on these tables, so without this the owner of the schema would see, and change, no rows at all. It is put back before this transaction ends.
ALTER TABLE role_permission NO FORCE ROW LEVEL SECURITY;
INSERT INTO role_permission (tenant_id, role_id, permission_key)
SELECT tenant_id, role_id, 'company.choose' FROM role_permission WHERE permission_key = 'company.view'
ON CONFLICT DO NOTHING;
ALTER TABLE role_permission FORCE ROW LEVEL SECURITY;
