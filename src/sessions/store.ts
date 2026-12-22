import { dirname, join } from "node:path";
import type { Pool } from "pg";
import { archiveSessions, pruneSupersededArchives, readArchivedSession, type ArchiveOptions } from "./archive.js";
import { redactTexts, RedactionError } from "./redact.js";
import type { ArchivedSession } from "./types.js";
import { cursorFailed, cursorOk } from "../events/store.js";
import { sha256 } from "../memory/text.js";

class SessionProjectionError extends Error {
  constructor(error: unknown) {
    const code = error && typeof error === "object" && "code" in error && /^[A-Z0-9]{5}$/.test(String(error.code)) ? String(error.code) : "unknown";
    super(`Session projection failed (SQLSTATE ${code}).`);
    this.name = "SessionProjectionError";
  }
}

/** Clip only after redaction, without splitting a UTF-8 character or a secret marker. */
export function clipToolResult(text: string): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= 2048) return text;
  const start = bytes.subarray(0, 1739).toString("utf8").replace(/\ufffd$/, "").replace(/\[REDACTED:[^\]]*$/, "");
  const end = bytes.subarray(bytes.length - 300).toString("utf8").replace(/^\ufffd+/, "");
  return `${start}\n…\n${end}`;
}

export async function storeSession(pool: Pool, archived: ArchivedSession): Promise<void> {
  const s = archived.transcript;
  const texts = await redactTexts([s.title ?? "", s.project ?? "", s.cwd ?? "", ...s.parts.map(part => part.text)]);
  const parts = s.parts.map((part, index) => ({ ...part, text: (part.kind === "tool_result" ? clipToolResult(texts[index + 3]!) : texts[index + 3]!).replaceAll("\u0000", "").toWellFormed() }));
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO memory.sessions
      (id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,parent_id,cwd,project,title,started,ended,scope,scratch,prompt_count,part_count,chat_runs,forked_from)
      VALUES ($1,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
      ON CONFLICT (id) DO UPDATE SET harness=excluded.harness,original_path=excluded.original_path,archive_path=excluded.archive_path,
      source_fingerprint=excluded.source_fingerprint,source_bytes=excluded.source_bytes,parent_id=excluded.parent_id,cwd=excluded.cwd,
      project=excluded.project,title=excluded.title,started=excluded.started,ended=excluded.ended,scope=excluded.scope,scratch=excluded.scratch,
      chat_runs=memory.merge_chat_runs(memory.sessions.chat_runs,excluded.chat_runs),
      prompt_count=excluded.prompt_count,part_count=excluded.part_count,forked_from=excluded.forked_from,updated_at=now()`,
    [s.id, s.harness, s.originalPath, archived.archivePath, archived.sourceFingerprint, archived.sourceBytes, s.parentId,
      texts[2] || null, texts[1] || null, texts[0] || null, s.started, s.ended, s.scope, s.scratch,
      parts.filter(part => part.kind === "prompt").length, parts.length, s.harness === "dross" ? s.chatRuns ?? {} : null, s.forkedFrom ?? null]);
    // Publish ancestry with the parts, so a new child cannot escape its parent's private mark.
    await client.query(`UPDATE memory.sessions SET
      root_id=coalesce((SELECT root_id FROM memory.sessions WHERE id=$2),$2,id),
      ancestor_ids=ARRAY[id] || coalesce((SELECT ancestor_ids FROM memory.sessions WHERE id=$3),CASE WHEN $3::text IS NULL THEN '{}'::text[] ELSE ARRAY[$3] END)
      WHERE id=$1`, [s.id, s.parentId, s.parentId ?? s.forkedFrom ?? null]);
    await client.query("DELETE FROM memory.session_parts WHERE session_id=$1", [s.id]);
    for (let offset = 0; offset < parts.length; offset += 1000) {
      await client.query(`INSERT INTO memory.session_parts (session_id,entry,ordinal,at,role,kind,tool,scope,text,cites)
        SELECT $1,x.entry,x.ordinal,x.at,x.role,x.kind,x.tool,x.scope,x.text,x.cites
        FROM jsonb_to_recordset($2::jsonb) AS x(entry text,ordinal integer,at timestamptz,role text,kind text,tool text,scope text,text text,cites text[])`,
      [s.id, JSON.stringify(parts.slice(offset, offset + 1000))]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    // Database errors can include a transcript-bearing row in their detail.
    throw new SessionProjectionError(error);
  } finally { client.release(); }
}

export async function resolveSessionRoots(pool: Pool, parents: ReadonlyMap<string, string> = new Map()): Promise<void> {
  // root_id follows workers up to the session that started them; ancestor_ids, which privacy reads, also crosses forks.
  await pool.query(`WITH RECURSIVE tree AS (
    SELECT id,coalesce($1::jsonb ->> id,parent_id) AS parent_id,forked_from FROM memory.sessions
  ), climb AS (
    SELECT id,parent_id,parent_id AS next_id,id AS root_id,ARRAY[id] AS path,false AS forked,coalesce(parent_id,forked_from) AS up FROM tree
    UNION ALL
    SELECT c.id,c.parent_id,s.parent_id,CASE WHEN c.forked OR c.next_id IS NULL THEN c.root_id ELSE s.id END,c.path || s.id,c.forked OR c.next_id IS NULL,coalesce(s.parent_id,s.forked_from)
    FROM climb c JOIN tree s ON s.id=c.up WHERE NOT s.id=ANY(c.path)
  ), roots AS (SELECT DISTINCT ON (id) id,parent_id,root_id,path FROM climb ORDER BY id,cardinality(path) DESC)
  UPDATE memory.sessions s SET parent_id=r.parent_id,root_id=r.root_id,ancestor_ids=r.path FROM roots r
  WHERE s.id=r.id AND (s.parent_id,s.root_id,s.ancestor_ids) IS DISTINCT FROM (r.parent_id,r.root_id,r.path)`, [Object.fromEntries(parents)]);
}

async function recoverArchivedRuns(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ id: string; archive_path: string; original_path: string }>(
    "SELECT id,archive_path,original_path FROM memory.sessions WHERE harness='dross' AND chat_runs IS NULL");
  for (const row of rows) {
    const session = await readArchivedSession(row.archive_path, "dross", row.original_path);
    if (session.id !== row.id || !session.chatRuns) throw new Error("Inconsistent chat archive.");
    await pool.query(`UPDATE memory.sessions SET chat_runs=memory.merge_chat_runs(chat_runs,$2)
      WHERE id=$1`, [row.id, session.chatRuns]);
  }
}

// A retry can reuse a prompt without changing any message or the archive fingerprint.
async function retainLiveRuns(pool: Pool): Promise<void> {
  const { rows: [tables] } = await pool.query(`SELECT to_regclass('public.messages') AS messages, to_regclass('public.runs') AS runs`);
  const links = [];
  if (tables.messages) links.push(`SELECT "threadId" AS thread,id AS message,"runId" AS run FROM public.messages WHERE "runId" IS NOT NULL`);
  if (tables.runs) links.push(`SELECT "threadId","sourceMessageId",id FROM public.runs WHERE "sourceMessageId" IS NOT NULL`);
  if (links.length) await pool.query(`WITH links(thread,message,run) AS (${links.join(" UNION ALL ")}),
    messages AS (SELECT thread,message,jsonb_agg(distinct run) AS runs FROM links GROUP BY thread,message),
    updates AS (SELECT 'dr:'||thread AS id,jsonb_object_agg(message,runs) AS runs FROM messages GROUP BY thread)
    UPDATE memory.sessions s SET chat_runs=memory.merge_chat_runs(s.chat_runs,u.runs)
    FROM updates u WHERE s.id=u.id AND NOT s.chat_runs @> u.runs`);
}

/** Rebuild links without rewriting immutable archives, redacted parts or their clocks. */
export async function backfillChatRuns(pool: Pool): Promise<void> {
  await recoverArchivedRuns(pool);
  await retainLiveRuns(pool);
}

/** Project again, from their immutable archives, the sessions with a work part naming Apple Notes or Monarch (apps whose
 *  replies are the owner's life) or with text holding a bot token or a secret passed as a command flag. Ingest skips a
 *  session whose source is unchanged, so a stored session keeps what the parser and redactor of its day stored until
 *  rebuilt; one projected again that was already right stores the same parts. Answers how many were projected. */
export async function rebuildSessions(pool: Pool): Promise<number> {
  const lock = await pool.connect();
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('brain.sessions'))");
    const { rows } = await pool.query<{ id: string; harness: ArchivedSession["transcript"]["harness"]; original_path: string; archive_path: string; source_fingerprint: string; source_bytes: string }>(
      `SELECT s.id, s.harness, s.original_path, s.archive_path, s.source_fingerprint, s.source_bytes FROM memory.sessions s
       WHERE EXISTS (SELECT 1 FROM memory.session_parts p WHERE p.session_id = s.id
         AND ((p.scope = 'work' AND (p.text ~* $1 OR p.tool ~* $1)) OR p.text ~ $2))`,
      [String.raw`apple[-_ .]notes|monarch`, String.raw`[0-9]{8,10}:AA[A-Za-z0-9_-]{33}|--(client-secret|api-key|access-token|auth-token|token|secret|password)(=|[ \t]+)(?!\[)\S`]);
    for (const row of rows) {
      const transcript = await readArchivedSession(row.archive_path, row.harness, row.original_path);
      await storeSession(pool, { transcript, archivePath: row.archive_path, sourceFingerprint: row.source_fingerprint, sourceBytes: Number(row.source_bytes) });
    }
    return rows.length;
  } finally {
    await lock.query("SELECT pg_advisory_unlock(hashtext('brain.sessions'))");
    lock.release();
  }
}

/** The existing ingest scheduler owns retries; the catalog fingerprint advances only with committed parts. */
export async function ingestSessions(pool: Pool, options: ArchiveOptions): Promise<number> {
  const lock = await pool.connect();
  let acquired = false;
  try {
    acquired = (await lock.query("SELECT pg_try_advisory_lock(hashtext('brain.sessions')) AS acquired")).rows[0].acquired;
    if (!acquired) return 0;
    await recoverArchivedRuns(pool);
    const { rows } = await pool.query<{ id: string; parent_id: string | null; original_path: string; source_fingerprint: string }>(
      "SELECT id,parent_id,original_path,source_fingerprint FROM memory.sessions");
    const known = new Map(rows.map(row => [row.original_path, row]));
    const parents = new Map<string, string>();
    let count = 0, failures = 0;
    for await (const archived of archiveSessions({ ...options, onError: failure => {
      failures++;
      options.onError?.(failure);
      console.error(`sessions: ${failure.harness} source ${sha256(failure.originalPath).slice(0, 12)} failed (${failure.name})`);
    } }, source => {
      const row = known.get(source.originalPath);
      if (row?.source_fingerprint !== source.sourceFingerprint) return false;
      // Resolve old worker links without rewriting the archive, its parts or its timestamps.
      if (source.parentId && source.parentId !== row.parent_id) parents.set(row.id, source.parentId);
      return true;
    })) {
      try {
        await storeSession(pool, archived);
        count++;
        if (count % 100 === 0) console.info(`sessions: projected ${count}`);
      } catch (error) {
        failures++;
        const reason = error instanceof RedactionError || error instanceof SessionProjectionError ? error.message : "projection failed";
        console.error(`sessions: ${archived.transcript.harness} source ${sha256(archived.transcript.originalPath).slice(0, 12)}: ${reason}`);
      }
    }
    await retainLiveRuns(pool);
    await resolveSessionRoots(pool, parents);
    const { rows: heads } = await pool.query<{ archive_path: string }>("SELECT archive_path FROM memory.sessions");
    const pruned = await pruneSupersededArchives(heads.map(head => ({ archivePath: head.archive_path })), join(dirname(options.archiveRoot), "backup-stage"));
    if (pruned.backup) console.info("sessions: a backup is running; nothing pruned");
    else if (pruned.pruned) console.info(`sessions: pruned ${pruned.pruned} redundant versions (${pruned.bytes} bytes)`);
    if (failures) {
      const error = new Error(`${failures} session sources failed; ${count} projected. Failed sources remain retryable.`);
      throw error;
    }
    await cursorOk(pool, "sessions", String(count));
    return count;
  } catch (cause) {
    const error = new Error(cause instanceof Error && /^\d+ session sources failed;/.test(cause.message)
      ? cause.message : "Session discovery or maintenance failed; source archives and prior catalog commits are retained.");
    await cursorFailed(pool, "sessions", error);
    throw error;
  } finally {
    if (acquired) await lock.query("SELECT pg_advisory_unlock(hashtext('brain.sessions'))");
    lock.release();
  }
}
