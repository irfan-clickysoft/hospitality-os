-- Phase 2, work package D2, slice 2: standing billing instructions per company (11.04). What the company pays for, as the kinds of charge the bill
-- routing of Phase 1 (A5) knows, and a note for the desk ("quote our PO number", "guest pays own laundry"). A new booking for the company gets a
-- window paid by the company and those kinds routed to it; the desk can apply them to a booking made before. An empty list means no standing
-- instruction: the desk bills the company by hand, as before.

ALTER TABLE company
  ADD COLUMN billing_pays text[] NOT NULL DEFAULT '{}' CHECK (billing_pays <@ ARRAY['ROOM','FNB','LAUNDRY','MINIBAR','TRANSPORT','PAID_OUT','OTHER']::text[]),
  ADD COLUMN billing_note text CHECK (billing_note IS NULL OR length(billing_note) <= 500);
