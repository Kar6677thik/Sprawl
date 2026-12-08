-- Walkthroughs as stories: a one-sentence summary (a share link's intro) and chapters for long tours.
-- Step fields (kind, reveal, notes, camera, goto) live in the steps JSON and need no column.
ALTER TABLE walkthroughs ADD COLUMN summary TEXT;
ALTER TABLE walkthroughs ADD COLUMN chapters TEXT;  -- JSON array of { title, step }
