-- 0095 Why a cashier drawer opened with different cash than the last drawer at the same desk left in it.
-- What the last drawer left is not stored: it is the opening float of the previous closed drawer at that desk,
-- because a closed drawer's envelope takes out everything but that float. The app asks for this note when the two differ.
ALTER TABLE cashier_session ADD COLUMN open_note text CHECK (open_note IS NULL OR length(open_note) BETWEEN 1 AND 300);
