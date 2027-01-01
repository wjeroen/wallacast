-- A podcast's or video's marked stretches of transcript: a JSON array of { from, to } in
-- seconds (frontend/src/highlights.ts). Articles and texts keep their marks as <mark> inside
-- html_content, so they need no column.
ALTER TABLE content_items ADD COLUMN IF NOT EXISTS highlights JSONB;
