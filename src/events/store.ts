// The one writer of brain.events and brain.cursors for the connectors. An event is deduped on (source, external_id);
// a read that sees the same source item again changes nothing unless its content changed.
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import { redactValue } from "../sessions/redact.js";

/** The lock ingest holds while its loops run. A repair whose writes the loops must not see half done (repair-times)
 *  takes it without waiting and refuses while ingest holds it; ingest waits for it. Answers the holding connection (its
 *  `release(true)` lets go), or undefined when `wait` is false and someone else holds it. */
export async function ingestLock(pool: Pool, wait: boolean): Promise<PoolClient | undefined> {
  const client = await pool.connect();
  if (wait) {
    await client.query("SELECT pg_advisory_lock(hashtext('nbrain ingest'))");
    return client;
  }
  if ((await client.query<{ held: boolean }>("SELECT pg_try_advisory_lock(hashtext('nbrain ingest')) AS held")).rows[0]!.held) return client;
  client.release();
  return undefined;
}

/** What the connectors and captures write. */
export type EventKind = "mail.received" | "mail.sent" | "text.received" | "text.sent" | "calendar.changed" | "x.bookmark" | "bank.transaction" | "apple.note" | "capture" | "chat.turn" | "work.turn" | "source.silent";
export type EventRoute = "memory" | "knowledge" | "ledger" | "brief" | "drop";

export interface NewEvent {
  kind: EventKind;
  source: string;
  external_id: string;
  at: Date | string | number;
  title?: string | null;
  body?: string | null;
  url?: string | null;
  data?: Record<string, unknown>;
  /** Already settled, never sent to a gate (a first read seeding the store, not news). */
  route?: EventRoute;
}

/**
 * skip: an existing event is left alone.
 * update: an existing event whose title, body or data changed takes the new ones (a text edited, a reaction added).
 * reroute: as update, and the gate reads it again (a calendar event moved).
 */
export type OnSeen = "skip" | "update" | "reroute";

/** Insert; returns whether a row was created, changed, or left alone. */
export async function insertEvent(pool: Pool, event: NewEvent, onSeen: OnSeen = "skip"): Promise<"inserted" | "changed" | "same"> {
  if (event.kind === "work.turn" || event.kind === "chat.turn") event = await redactValue(event);
  const at = new Date(event.at).toISOString();
  const values = [event.kind, event.source, event.external_id, at, event.title ?? null, event.body ?? null, event.url ?? null, JSON.stringify(event.data ?? {}), event.route ?? null];
  const conflict =
    onSeen === "skip"
      ? "DO NOTHING"
      : `DO UPDATE SET title = excluded.title, body = excluded.body, url = excluded.url, data = excluded.data${
          onSeen === "reroute" ? ", at = excluded.at, route = null, triage = null, routed_at = null" : ""
        } WHERE (brain.events.title, brain.events.body, brain.events.url, brain.events.data) IS DISTINCT FROM (excluded.title, excluded.body, excluded.url, excluded.data)`;
  const { rows } = await pool.query<{ inserted: boolean }>(
    `INSERT INTO brain.events (kind, source, external_id, at, title, body, url, data, route, routed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::text, CASE WHEN $9::text IS NULL THEN NULL ELSE now() END)
     ON CONFLICT (source, external_id) ${conflict} RETURNING (xmax = 0) AS inserted`,
    values,
  );
  return rows.length === 0 ? "same" : rows[0]!.inserted ? "inserted" : "changed";
}

/** Redacts the stored turns again: a turn keeps what the redactor of its day left in it. The indexer then writes the
 *  items of those that changed. Answers how many did. A turn that a connector rewrote meanwhile is left alone: that
 *  write redacted it. */
export async function redactStoredTurns(pool: Pool): Promise<number> {
  type Words = Pick<NewEvent, "title" | "body" | "url" | "data">;
  let changed = 0, after = "0";
  for (;;) {
    const { rows } = await pool.query<Words & { id: string; rev: string }>(
      "SELECT id, rev, title, body, url, data FROM brain.events WHERE kind IN ('work.turn', 'chat.turn') AND id > $1 ORDER BY id LIMIT 500", [after]);
    if (rows.length === 0) return changed;
    const words = rows.map(({ title, body, url, data }): Words => ({ title, body, url, data })), safe = await redactValue(words);
    for (const [at, { id, rev }] of rows.entries()) {
      if (isDeepStrictEqual(words[at], safe[at])) continue;
      const { title, body, url, data } = safe[at]!;
      const { rowCount } = await pool.query("UPDATE brain.events SET title = $3, body = $4, url = $5, data = $6::jsonb WHERE id = $1 AND rev = $2", [id, rev, title, body, url, JSON.stringify(data)]);
      changed += rowCount ?? 0;
    }
    after = rows.at(-1)!.id;
  }
}

/** Things the source no longer has: their events and the items indexed from them (an item a slow index wrote after its
 *  event left included). Only for sources whose items keep the event's source and external id. */
export async function removeEvents(pool: Pool, source: string, externalIds: readonly string[]): Promise<void> {
  if (externalIds.length === 0) return;
  await pool.query(
    `WITH events AS (DELETE FROM brain.events WHERE source = $1 AND external_id = ANY($2))
     DELETE FROM memory.items WHERE source = $1 AND ext_id = ANY($2)`,
    [source, externalIds],
  );
}

/** The external ids a source holds as events or items, with the stored event's data: what a snapshot read compares with. */
export async function storedIds(pool: Pool, source: string, since?: string): Promise<Map<string, Record<string, unknown>>> {
  const { rows } = await pool.query<{ id: string; data: Record<string, unknown> | null }>(
    `SELECT coalesce(e.external_id, i.ext_id) AS id, e.data
     FROM (SELECT external_id, data FROM brain.events WHERE source = $1 AND ($2::timestamptz IS NULL OR at >= $2)) e
     FULL JOIN (SELECT ext_id FROM memory.items WHERE source = $1 AND ($2::timestamptz IS NULL OR at >= $2)) i ON i.ext_id = e.external_id`,
    [source, since ?? null],
  );
  return new Map(rows.map(row => [row.id, row.data ?? {}]));
}

export async function readCursor(pool: Pool, source: string): Promise<string | null> {
  const { rows } = await pool.query<{ cursor: string | null }>("SELECT cursor FROM brain.cursors WHERE source = $1", [source]);
  return rows[0]?.cursor ?? null;
}

/** A successful read: the new position (kept as is when omitted) and the time. */
export async function cursorOk(pool: Pool, source: string, cursor?: string): Promise<void> {
  await pool.query(
    `INSERT INTO brain.cursors (source, cursor, last_ok_at, last_error, updated_at) VALUES ($1, $2, now(), null, now())
     ON CONFLICT (source) DO UPDATE SET cursor = coalesce($2, brain.cursors.cursor), last_ok_at = now(), last_error = null, updated_at = now()`,
    [source, cursor ?? null],
  );
}

export async function cursorFailed(pool: Pool, source: string, error: unknown): Promise<void> {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  await pool.query(
    `INSERT INTO brain.cursors (source, last_error, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (source) DO UPDATE SET last_error = $2, updated_at = now()`,
    [source, message],
  );
}
