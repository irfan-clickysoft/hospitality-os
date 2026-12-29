-- 0187 A hotel's own address (0148) belongs to the business that proves it, not to the first to type it (D-101).
-- 0148 made the name unique whatever its state, so a business that typed another hotel's name, and never proved it, held it for good: the
-- hotel that owns the domain was told the address was taken, and got no proof to add. A name is now unique only among LIVE addresses. Any
-- number of businesses may wait on the same name, each with its own proof; the one whose proof the domain's owner puts in DNS turns LIVE,
-- and the others can never be checked LIVE, as their proof is not there. Waiting claims hold nothing, so none has to expire.
ALTER TABLE booking_domain DROP CONSTRAINT booking_domain_host_key;
CREATE UNIQUE INDEX booking_domain_live_host ON booking_domain (host) WHERE status = 'LIVE';
CREATE INDEX booking_domain_host ON booking_domain (host);
