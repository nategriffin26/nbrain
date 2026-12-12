-- Run once with psql -1 -v ON_ERROR_STOP=1 after updating the importer.
-- Keep dates and prices from existing keys. Leave imports and retracted records alone.
LOCK TABLE memory.records IN SHARE ROW EXCLUSIVE MODE;
WITH numbered AS (
  SELECT r.id, r.same_as AS old_key, r.type, lower(trim(r.org)) AS org,
         lower(regexp_replace(trim(r.ref), '^#\s*', '')) AS number, lower(i.title) AS subject
  FROM memory.records r JOIN memory.items i ON i.id = r.item_id
  WHERE r.type IN ('order', 'appointment', 'payment') AND r.extractor LIKE 'extraction:%'
    AND r.same_as IS NOT NULL AND r.ref IS NOT NULL
    AND coalesce(r.superseded_by, '') NOT LIKE 'correction:%'
), keys AS (
  SELECT id, old_key, CASE
    WHEN type IN ('order', 'appointment') THEN type || '|' || org || '|' || number
    WHEN old_key ~ '^payment\|[^|]+\|[^|]+\|[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND position(number IN subject) > 0
      THEN old_key || '|' || number
  END AS new_key
  FROM numbered WHERE number <> ''
), changed AS (
  SELECT * FROM keys WHERE new_key <> old_key
), linked AS (
  SELECT r.id, coalesce(c.new_key, r.same_as) AS new_key, lag(r.id) OVER w AS prev, lead(r.id) OVER w AS next
  FROM memory.records r LEFT JOIN changed c ON c.id = r.id
  WHERE r.same_as IN (SELECT old_key FROM changed UNION SELECT new_key FROM changed)
    AND coalesce(r.superseded_by, '') NOT LIKE 'correction:%'
  WINDOW w AS (PARTITION BY coalesce(c.new_key, r.same_as) ORDER BY r.at, r.id)
)
UPDATE memory.records r SET same_as = l.new_key, supersedes = l.prev, superseded_by = l.next
FROM linked l WHERE r.id = l.id
  AND (r.same_as, r.supersedes, r.superseded_by) IS DISTINCT FROM (l.new_key, l.prev, l.next);
