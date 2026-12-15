-- 0085 Closing a business day before it is over (night audit before 20:00 on that day) is for the owner or a General Manager only.
-- Everyone else who may override the audit's other blocks waits for the evening. Granted to the built-in roles by sync-roles.
INSERT INTO permission (key, description) VALUES
 ('nightaudit.close_early', 'Close the business day before it is over (night audit before 20:00 on that day), with a reason')
ON CONFLICT (key) DO NOTHING;
