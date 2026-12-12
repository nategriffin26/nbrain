import type { Pool } from "pg";
import { type Agent, has, reachOf, reachSql } from "../mcp/types.js";
import { sessionVisible } from "../sessions/search.js";
import { dayBounds } from "../time.js";
import { visibleSql } from "./search.js";

/** Pin a receipt to the revision read. A bare pointer identifies the source, not a version. */
export interface Citation { id: string; revision?: string }

/** id opens the source via fetch, even when a typed record led here. Times are ISO instants.
 *  The calendar reports a slot, not when someone announced it. A session has no per-entry index clock. */
export interface Evidence {
  id: string;
  recordId?: string;
  source: string;
  kind: string;
  revision: string;
  reportedAt: string | null;
  indexedAt: string | null;
  startsAt?: string;
  endsAt?: string;
}

/** These describe sources, never instructions. Only scheduled describes an unelapsed calendar slot,
 *  not a promise that the event will happen. Revisions are leads to open, not automatic substitutions. */
export type Resolution =
  | { state: "unavailable" }
  | { state: "evidence" | "changed" | "superseded" | "retracted" | "removed" | "elapsed" | "scheduled" | "conflict";
      cited: Evidence; revisions?: Evidence[] };

type Reader = Pick<Pool, "query">;
type Found = Exclude<Resolution, { state: "unavailable" }>;

/** Resolve a batch against the current projection. now evaluates event time, not a database time-travel query. */
export async function resolveCitations(reader: Reader, agent: Agent, citations: readonly Citation[], now = new Date()): Promise<Resolution[]> {
  const found = new Map<string, Found>();
  if (has(agent, "work") || has(agent, "life") || has(agent, "archive")) {
    const entries = new Set<string>(), items = new Set<string>();
    for (const { id } of citations) {
      if (!id || !id.isWellFormed() || id.includes("\0")) continue;
      (id.startsWith("session:") ? entries : items).add(id);
    }
    if (entries.size) await readEntries(reader, agent, [...entries], found);
    if (items.size) await readItems(reader, agent, [...items], found, now);
  }
  return citations.map(({ id, revision }) => {
    const result = found.get(id);
    if (!result) return { state: "unavailable" };
    if (revision !== undefined && result.cited.revision !== revision && (result.state === "scheduled" || result.state === "evidence")) {
      return { ...result, state: "changed" };
    }
    return result;
  });
}

/** Hash just the cited, redacted part. A session revision would also disclose changes to hidden parts. */
async function readEntries(reader: Reader, agent: Agent, pointers: string[], found: Map<string, Found>) {
  const { rows } = await reader.query<{ pointer: string; kind: string; revision: string; at: Date | null }>(`
    SELECT pointer, p.kind, p.at, encode(sha256(convert_to(jsonb_build_array(
      p.kind,p.role,extract(epoch FROM p.at),p.text)::text,'UTF8')), 'hex') AS revision
    FROM unnest($1::text[]) AS q(pointer)
    JOIN memory.sessions s ON s.id=substring(pointer FROM '^session:([^#]+)#')
    JOIN memory.session_parts p ON p.session_id=s.id AND p.entry=substring(pointer FROM '^session:[^#]+#(.+)$')
    WHERE ${sessionVisible("s")} AND ($2 OR (s.scope='work' AND p.scope='work'))
      AND NOT EXISTS (
        SELECT FROM memory.private v JOIN memory.items i ON i.id=v.target AND i.source='omp' AND i.thread=s.id
        JOIN memory.session_parts first ON first.session_id=s.id AND first.entry=substring(i.ext_id FROM length(i.thread)+2)
        WHERE first.ordinal<=p.ordinal AND NOT EXISTS (
          SELECT FROM memory.session_parts n WHERE n.session_id=s.id AND n.kind='prompt'
          AND n.ordinal>first.ordinal AND n.ordinal<=p.ordinal))`,
    [pointers, has(agent, "life") || has(agent, "archive")]);
  for (const row of rows) found.set(row.pointer, {
    state: "evidence", cited: { id: row.pointer, source: "session", kind: row.kind, revision: row.revision,
      reportedAt: row.at?.toISOString() ?? null, indexedAt: null },
  });
}

interface Row {
  pointer: string; root: boolean; alternative: boolean;
  id: string; source: string; kind: string; hash: string; at: Date; updated_at: Date;
  record: string | null; successor: string | null; retracted: boolean | null;
  start_at: Date | null; end_at: Date | null; slot_end: string | null; all_day: boolean | null; removed: boolean | null;
}

/** A record can exist without a searchable rendering. Require access to its original and to any
 *  rendering and additional sources. Check every hop before following it; UNION terminates cycles.
 *  Only a visible edge reaches the caller, never the raw superseded_by pointer. */
async function readItems(reader: Reader, agent: Agent, pointers: string[], found: Map<string, Found>, now: Date) {
  const reach = reachOf(agent);
  const { rows } = await reader.query<Row>(`
    WITH RECURSIVE parsed AS (
      SELECT pointer, regexp_replace(pointer,'#[0-9]+$','') AS id, substring(pointer FROM '#([0-9]+)$') AS part
      FROM unnest($1::text[]) AS q(pointer)
    ), requested AS (
      SELECT * FROM parsed q WHERE q.part IS NULL
        OR EXISTS (SELECT FROM memory.chunks c WHERE c.item_id=q.id AND c.part::text=q.part)
    ), visible AS NOT MATERIALIZED (
      SELECT i.* FROM memory.items i WHERE ${visibleSql("i")} ${reach ? `AND ${reachSql("i", "$2", "$3")}` : ""}
    ), records AS NOT MATERIALIZED (
      SELECT r.id, r.item_id, r.superseded_by, r.status FROM memory.records r
      JOIN visible src ON src.id=r.item_id
      LEFT JOIN memory.extracted x ON x.item_id=src.id
      LEFT JOIN memory.items rendered ON rendered.id=r.id
      WHERE (x.item_id IS NULL OR (x.hash=src.hash AND x.state<>'failed') OR r.superseded_by LIKE 'correction:%')
        AND NOT EXISTS (SELECT FROM memory.private v WHERE v.target=r.id)
        AND (${reach ? "" : "rendered.id IS NULL OR "}(
          EXISTS (SELECT FROM visible v WHERE v.id=rendered.id)
          AND NOT EXISTS (SELECT FROM jsonb_array_elements(rendered.meta->'sources') AS refs(entry)
            WHERE NOT EXISTS (SELECT FROM visible v WHERE v.id=refs.entry->>'item'))))
    ), roots AS (
      SELECT q.pointer, i.id AS item, r.id AS record
      FROM requested q JOIN visible i ON i.id=q.id AND i.source<>'record'
      LEFT JOIN records r ON r.item_id=i.id
      UNION ALL
      SELECT q.pointer, r.item_id, r.id FROM requested q JOIN records r ON r.id=q.id
    ), walk AS (
      SELECT * FROM roots
      UNION
      SELECT w.pointer, n.item_id, n.id FROM walk w
      JOIN memory.records previous ON previous.id=w.record JOIN records n ON n.id=previous.superseded_by
    ), related AS (
      SELECT w.*, false AS alternative FROM walk w
      UNION ALL
      SELECT t.pointer, other.id, null, true FROM roots t
      JOIN visible slot ON slot.id=t.item AND slot.source='calendar'
      JOIN visible other ON other.source='calendar' AND other.id<>slot.id
        AND substring(other.ext_id FROM '^(.+)@[0-9]+$')=substring(slot.ext_id FROM '^(.+)@[0-9]+$')
      WHERE slot.meta->>'recurring'='false' AND other.meta->>'recurring'='false'
        AND other.meta->>'deleted' IS DISTINCT FROM 'true'
        AND NOT EXISTS (SELECT FROM records r WHERE r.item_id=other.id
          AND (r.superseded_by LIKE 'correction:%' OR r.status='cancelled'))
    )
    SELECT a.pointer, a.alternative, EXISTS (SELECT FROM roots t WHERE t.pointer=a.pointer AND t.item=a.item
      AND t.record IS NOT DISTINCT FROM a.record) AS root,
      i.id,i.source,CASE WHEN i.source='omp' AND i.meta->>'attribution'='brief' THEN 'brief' ELSE i.kind END AS kind,
      i.hash,i.at,i.updated_at,a.record,n.record AS successor,
      r.superseded_by LIKE 'correction:%' AS retracted, r.start_at,r.end_at,
      coalesce(i.meta->>'end',i.meta->>'endAt') AS slot_end, coalesce(i.meta->>'all_day',i.meta->>'allDay')='true' AS all_day,
      i.meta->>'deleted'='true' OR r.status='cancelled' AS removed
    FROM related a JOIN memory.items i ON i.id=a.item LEFT JOIN memory.records r ON r.id=a.record
    LEFT JOIN walk n ON n.pointer=a.pointer AND n.record=r.superseded_by
    ORDER BY a.pointer,i.at,i.id,a.record`, reach ? [pointers, reach.sources, reach.agent] : [pointers]);
  for (const [pointer, group] of Map.groupBy(rows, row => row.pointer)) found.set(pointer, resolve(group, now));
}

function evidence(row: Row): Evidence {
  const calendar = row.source === "calendar";
  const start = calendar ? row.at : row.start_at;
  let end = calendar && row.slot_end ? new Date(row.slot_end) : row.end_at;
  // One-day all-day events can have equal wall dates, including on a clock change.
  if (calendar && row.all_day && end?.getTime() === row.at.getTime()) end = new Date(dayBounds(row.at.getTime())[1]);
  return {
    id: row.root && row.pointer.startsWith(`${row.id}#`) ? row.pointer : row.id,
    ...(row.record ? { recordId: row.record } : {}),
    source: row.source, kind: row.kind, revision: row.hash,
    reportedAt: calendar ? null : row.at.toISOString(), indexedAt: row.updated_at.toISOString(),
    ...(start ? { startsAt: start.toISOString() } : {}), ...(end ? { endsAt: end.toISOString() } : {}),
  };
}

function resolve(rows: Row[], now: Date): Found {
  const roots = rows.filter(row => row.root);
  const first = roots[0]!;
  const cited = evidence(first);
  if (roots.length > 1) return { state: "conflict", cited, revisions: roots.slice(1).map(evidence) };
  if (first.retracted) return { state: "retracted", cited };
  if (first.successor) {
    const byRecord = new Map(rows.map(row => [row.record, row]));
    const revisions: Evidence[] = [];
    let row = first;
    while (row.successor) {
      const next = byRecord.get(row.successor)!;
      if (next.at <= row.at) return { state: "conflict", cited, revisions: [...revisions, evidence(next)] };
      revisions.push(evidence(next));
      row = next;
    }
    return { state: row.retracted ? "retracted" : "superseded", cited, revisions };
  }
  if (first.source !== "calendar") return { state: "evidence", cited };
  const alternatives = rows.filter(row => row.alternative).map(evidence);
  if (alternatives.length > 0) return { state: first.removed && alternatives.length === 1 ? "removed" : "conflict", cited, revisions: alternatives };
  if (first.removed) return { state: "removed", cited };
  if (cited.endsAt && Date.parse(cited.endsAt) <= now.getTime()) return { state: "elapsed", cited };
  return { state: cited.endsAt || first.at > now ? "scheduled" : "evidence", cited };
}
