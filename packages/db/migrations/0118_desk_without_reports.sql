-- 0118 The front desk works without reports and companies.
-- Reports open through several rights, some of which the desk needs for its own work (seeing bookings, bills and rooms), so taking "report.view" away was not enough. Opening the reporting centre
-- is now a right of its own. Every built-in role that had the centre gets it from the role sync that runs right after the migrations; the front desk and the cashier do not.
INSERT INTO permission (key, description) VALUES
 ('report.center', 'Open the reporting centre, with the reports that the person''s other rights allow')
ON CONFLICT (key) DO NOTHING;

-- The sync only ever adds rights, so what the front desk no longer has is taken away here, in every business.
-- Row-level security is forced on these tables, so without this the owner of the schema would see, and change, no rows at all. It is put back before this transaction ends.
ALTER TABLE role NO FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permission NO FORCE ROW LEVEL SECURITY;
DELETE FROM role_permission rp USING role r
WHERE r.tenant_id = rp.tenant_id AND r.id = rp.role_id AND r.key = 'front_desk_agent' AND rp.permission_key IN ('report.view', 'company.view');
ALTER TABLE role FORCE ROW LEVEL SECURITY;
ALTER TABLE role_permission FORCE ROW LEVEL SECURITY;
