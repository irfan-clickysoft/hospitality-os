-- Phase 2 D10 slice 3: the group statuses for the businesses that already exist. 0177 meant to give them the standard statuses and put their groups
-- in Definite, but migrations run as the schema's owner, whom forced row-level security shows no tenants and no rows: on a database that already had
-- a business it did nothing. Here the forcing is lifted for this transaction only and put back before it ends (as 0115 does).

ALTER TABLE tenant NO FORCE ROW LEVEL SECURITY;
ALTER TABLE group_block_status NO FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation_group NO FORCE ROW LEVEL SECURITY;

-- the standard statuses, for each business that has none yet
INSERT INTO group_block_status (tenant_id, code, name, name_ur, holds_rooms, lost, is_default, sort_order)
SELECT t.id, s.code, s.name, s.name_ur, s.holds, s.lost, s.dflt, s.ord FROM tenant t CROSS JOIN (VALUES
  ('INQUIRY', 'Inquiry', 'انکوائری', false, false, false, 10),
  ('TENTATIVE', 'Tentative', 'عارضی', true, false, false, 20),
  ('DEFINITE', 'Definite', 'حتمی', true, false, true, 30),
  ('LOST', 'Lost', 'نہیں ملا', false, true, false, 40)
) AS s(code, name, name_ur, holds, lost, dflt, ord)
WHERE NOT EXISTS (SELECT 1 FROM group_block_status x WHERE x.tenant_id = t.id)
ON CONFLICT DO NOTHING;

-- every group made before statuses existed held its rooms: it is Definite (a group made since always has a status)
UPDATE reservation_group g SET block_status_id = s.id FROM group_block_status s
  WHERE g.block_status_id IS NULL AND s.tenant_id = g.tenant_id AND s.code = 'DEFINITE';

ALTER TABLE tenant FORCE ROW LEVEL SECURITY;
ALTER TABLE group_block_status FORCE ROW LEVEL SECURITY;
ALTER TABLE reservation_group FORCE ROW LEVEL SECURITY;
