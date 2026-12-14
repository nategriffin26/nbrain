-- Run once after updating the connectors, in the owner's zone: PGTZ="$TZ" psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f bin/repair-times.sql
-- Ingest's event indexer then rewrites the items, and the records loop the appointments. Running it again changes nothing.

-- X bookmarks were dated by the read that found them: date each by its post, and keep that read as bookmark_found_at.
UPDATE brain.events
SET at = (data->>'posted_at')::timestamptz,
    data = data || jsonb_build_object('bookmark_found_at', to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
WHERE source = 'x' AND kind = 'x.bookmark' AND data ? 'posted_at' AND NOT data ? 'bookmark_found_at'
  AND at <> (data->>'posted_at')::timestamptz;

-- All-day events ended when their last day started: end them when the next day starts, and name the days.
UPDATE brain.events e
SET data = e.data || jsonb_build_object('end', to_char((d.last + 1)::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')),
    body = d.first || CASE WHEN d.first = d.last::text THEN '' ELSE ' to ' || d.last END || ', all day' || d.rest
FROM (
  SELECT id, m[1] AS first, m[2]::date AS last, m[3] AS rest
  FROM brain.events, regexp_matches(body, '^(\d{4}-\d\d-\d\d)T00:00:00\S* to (\d{4}-\d\d-\d\d)T00:00:00\S*(.*)$', 's') AS m
  WHERE source = 'calendar' AND kind = 'calendar.changed' AND data->>'all_day' = 'true'
) d
WHERE e.id = d.id;

-- The indexer used to add an event's location and notes after a body that already holds them: index every event again.
UPDATE brain.events SET rev = nextval('brain.events_rev_seq') WHERE source = 'calendar' AND kind = 'calendar.changed';
