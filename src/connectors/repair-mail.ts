// `nbrain repair-mail`: read stored mail again by id, so mail an older reader kept gets the text this one reads.
// A dry run lists each item whose text read again says more than the stored text: `rewrite` when it loses nothing,
// `review` when it would lose a money figure or a link, or leave an imported record the records loop never reads again
// behind. `--apply` writes the rewrites (or every item `--ids` lists, reviewed ones included), first saving each item's
// rows to a backup; `--restore <backup>` shows what changed since (the text, and the records the loop read again: their
// amounts, chains, and any it added or removed), and with `--apply` puts the saved rows back. Private mail is left as
// stored. An item is written where its record lives: through its event, or, for mail an import or an old backfill
// stored without one, in place, keeping every field but the text.
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import pg, { type Pool } from "pg";
import { BRAIN_HOME } from "../config.js";
import { insertEvent, type NewEvent } from "../events/store.js";
import { itemOfEvent } from "../memory/events.js";
import { chain, extractionStates } from "../memory/records.js";
import { visibleSql } from "../memory/search.js";
import { type ItemInput, writeItems } from "../memory/store.js";
import { compareBodies, mailEvent, readMail, type Mail } from "./gmail.js";

const READERS = 4;

interface Found { id: string; review: boolean; event: NewEvent; body: string; direct: boolean; title: string; meta: Record<string, unknown>; modelRecord: boolean }
interface RecordRow { id: string; type: string; amount: number | null; extractor: string; same_as: string | null; supersedes: string | null; superseded_by: string | null }
/** One item's rows before the repair wrote it: a line of the backup. */
interface Saved {
  item: Omit<ItemInput, "at"> & { at: string; hash: string };
  event: { id: string; title: string | null; body: string | null; url: string | null; data: Record<string, unknown> } | null;
  records: RecordRow[];
  extracted: { hash: string; state: string } | null;
}

export interface MailRepair {
  read: number; gone: number; hidden: number;
  /** Mails Gmail refused to read (a 400 for an id it once listed): reported and left as stored. */
  unreadable: number;
  /** Items whose event already holds the text read again: the indexer has yet to write them. */
  queued: number;
  rewrite: number; review: number;
  /** What the records loop does with what is (or would be) written: model calls, skips (`clears` of them drop a record
   *  the model read before, the text no longer looking like one), and items left to an imported record. */
  calls: number; skips: number; clears: number; imports: number;
  written: number; backup?: string;
}

/** Gmail answers 429 to a long run of reads: the reader that got it waits a minute and asks again. */
async function readPatiently(id: string): Promise<Mail | null> {
  for (;;) {
    try { return await readMail(id); }
    catch (error) { if (!/\b429\b/.test((error as Error).message)) throw error; }
    await sleep(60_000);
  }
}

const SAVED = `SELECT jsonb_build_object(
    'item', (SELECT to_jsonb(x) FROM (SELECT i.id, i.source, i.kind, i.ext_id, i.thread, i.thread_title, i.title, i.at, i.sender, i.sender_name, i.recipients, i.from_me, i.url, i.body, i.meta,
       i.origin, i.event_id, i.agent, i.hash, coalesce((SELECT jsonb_agg(jsonb_build_object('id', p.person_id, 'role', p.role)) FROM memory.item_people p WHERE p.item_id = i.id), '[]') AS people) x),
    'event', (SELECT jsonb_build_object('id', e.id, 'title', e.title, 'body', e.body, 'url', e.url, 'data', e.data) FROM brain.events e WHERE e.source = 'gmail' AND e.external_id = i.ext_id),
    'records', coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM memory.records r WHERE r.item_id = i.id), '[]'),
    'extracted', (SELECT jsonb_build_object('hash', x.hash, 'state', x.state) FROM memory.extracted x WHERE x.item_id = i.id)) AS saved
  FROM memory.items i WHERE i.id = $1`;

/** Read stored mail again (sent in [since, until), or the items `ids` names), report each item the text read again says
 *  more for, and with `apply` write the rewrites (all of `ids`) after saving their rows to a backup under BRAIN_HOME. */
export async function repairMail(pool: Pool, { since, until, ids, apply }: { since?: string; until?: string; ids?: string[]; apply: boolean }, report: (line: string) => void): Promise<MailRepair> {
  const { rows } = await pool.query<{ id: string; ext_id: string; visible: boolean }>(
    `SELECT i.id, i.ext_id, ${visibleSql("i")} AS visible FROM memory.items i
     WHERE i.source = 'gmail' AND i.ext_id IS NOT NULL AND i.at >= coalesce($1::timestamptz, '-infinity') AND i.at < coalesce($2::timestamptz, 'infinity')
       AND ($3::text[] IS NULL OR i.id = ANY($3)) ORDER BY i.at DESC`, [since ?? null, until ?? null, ids ?? null]);
  const listed = rows.filter(row => row.visible);
  const counts: MailRepair = { read: 0, gone: 0, hidden: rows.length - listed.length, unreadable: 0, queued: 0, rewrite: 0, review: 0, calls: 0, skips: 0, clears: 0, imports: 0, written: 0 };
  const found: Found[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: READERS }, async () => {
    for (let row = listed[next++]; row; row = listed[next++]) {
      let mail: Mail | null;
      // one mail Gmail refuses must not end a window of thousands before anything is written
      try { mail = await readPatiently(row.ext_id); }
      catch (error) {
        counts.unreadable++;
        report(`${row.id}  unreadable  ${String((error as Error)?.message ?? error).slice(0, 160)}`);
        continue;
      }
      counts.read++;
      if (!mail) { counts.gone++; continue; }
      const { rows: [stored] } = await pool.query<{ title: string; body: string; meta: Record<string, unknown>; event_title: string | null; event_body: string | null; has_event: boolean; records: { id: string; imported: boolean }[] }>(
        `SELECT i.title, i.body, i.meta, e.title AS event_title, e.body AS event_body, e.id IS NOT NULL AS has_event,
           coalesce((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'imported', r.extractor NOT LIKE 'extraction:%') ORDER BY r.id) FROM memory.records r WHERE r.item_id = i.id), '[]') AS records
         FROM memory.items i LEFT JOIN brain.events e ON e.source = 'gmail' AND e.external_id = i.ext_id WHERE i.id = $1`, [row.id]);
      if (!stored) continue;
      const event = mailEvent(mail);
      const fresh = itemOfEvent(event)!;
      const change = compareBodies(fresh.body, stored.body);
      if (!change) continue;
      if (stored.has_event && stored.event_body === event.body && stored.event_title === event.title) {
        counts.queued++;
        report(`${row.id}  queued  its event holds this text; the indexer has yet to write it`);
        continue;
      }
      const imported = stored.records.filter(record => record.imported).map(record => record.id);
      const loses = [...change.loses, ...(imported.length ? [`the currency of imported record ${imported.join(" ")}`] : [])];
      const direct = !stored.has_event;
      found.push({ id: row.id, review: loses.length > 0, event, body: fresh.body, direct, title: direct ? stored.title : fresh.title, meta: direct ? stored.meta : fresh.meta ?? {},
        modelRecord: stored.records.some(record => record.id === `rec:${row.id}`) });
      report(`${row.id}  ${loses.length ? "review" : "rewrite"}  ${change.says}${loses.length ? `; loses ${loses.join(", ")}` : ""}${
        stored.records.length ? `; records ${stored.records.map(record => `${record.id}${record.imported ? " (imported)" : ""}`).join(" ")}` : ""}`);
    }
  }));
  counts.review = found.filter(each => each.review).length;
  counts.rewrite = found.length - counts.review;
  const chosen = ids ? found : found.filter(each => !each.review);
  const states = await extractionStates(pool, chosen.map(({ id, title, body, meta }) => ({ id, title, body, meta })));
  for (const each of chosen) {
    const state = states.get(each.id);
    if (state === "read") counts.calls++;
    else if (state === "context") counts.imports++;
    else { counts.skips++; if (each.modelRecord) counts.clears++; }
  }
  if (!apply || chosen.length === 0) return counts;

  const backup = `${BRAIN_HOME}/repairs/repair-mail-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`;
  await mkdir(`${BRAIN_HOME}/repairs`, { recursive: true, mode: 0o700 });
  for (const each of chosen) {
    const saved = (await pool.query<{ saved: Saved }>(SAVED, [each.id])).rows[0]!.saved;
    await appendFile(backup, `${JSON.stringify(saved)}\n`, { mode: 0o600 });
    if (each.direct) counts.written += await writeItems(pool, [{ ...saved.item, at: new Date(saved.item.at), body: each.body, repair: true }]);
    else if (await insertEvent(pool, each.event, "update") === "same") counts.queued++;
    else counts.written++;
  }
  return { ...counts, backup };
}

/** What changed in an item's records since they were saved: amounts, kinds and chain links, and records added or removed. */
function recordChanges(before: readonly RecordRow[], after: readonly RecordRow[]): string[] {
  const now = new Map(after.map(record => [record.id, record]));
  const out = before.flatMap(was => {
    const is = now.get(was.id);
    if (!is) return [`${was.id} removed`];
    return [
      ...(is.type !== was.type ? [`${was.id} ${was.type} → ${is.type}`] : []),
      ...(is.amount !== was.amount ? [`${was.id} amount ${was.amount ?? "none"} → ${is.amount ?? "none"}`] : []),
      ...(is.supersedes !== was.supersedes || is.superseded_by !== was.superseded_by
        ? [`${was.id} chain ${was.supersedes ?? "-"} < it < ${was.superseded_by ?? "-"} → ${is.supersedes ?? "-"} < it < ${is.superseded_by ?? "-"}`] : []),
    ];
  });
  const had = new Set(before.map(record => record.id));
  return [...out, ...after.filter(is => !had.has(is.id)).map(is => `${is.id} added (${is.type}${is.amount === null ? "" : ` ${is.amount}`})`)];
}

/** Compare each item a backup saved with what it is now; with `apply`, put the saved rows back: the event, the item
 *  (its text, fields and hash), its model-read records with their chains, and its records-loop mark, so the loop does
 *  not read it again. */
export async function restoreMail(pool: Pool, file: string, apply: boolean, report: (line: string) => void): Promise<{ items: number; changed: number }> {
  const saved = (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Saved);
  let changed = 0;
  for (const { item, event, records, extracted } of saved) {
    const { rows: [now] } = await pool.query<{ body: string; records: RecordRow[] }>(
      "SELECT i.body, coalesce((SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM memory.records r WHERE r.item_id = i.id), '[]') AS records FROM memory.items i WHERE i.id = $1", [item.id]);
    const changes = [...(now?.body === item.body ? [] : ["text rewritten"]), ...recordChanges(records, now?.records ?? [])];
    if (changes.length) changed++;
    report(`${item.id}  ${changes.join("; ") || "as saved"}`);
    if (!apply) continue;
    if (event) await pool.query("UPDATE brain.events SET title = $2, body = $3, url = $4, data = $5 WHERE id = $1", [event.id, event.title, event.body, event.url, JSON.stringify(event.data)]);
    await writeItems(pool, [{ ...item, at: new Date(item.at), force: true, repair: true }]);
    const model = records.filter(record => record.extractor.startsWith("extraction:"));
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("UPDATE memory.items SET hash = $2 WHERE id = $1", [item.id, item.hash]);
      const current = (await db.query<{ same_as: string | null }>("SELECT same_as FROM memory.records WHERE item_id = $1 AND extractor LIKE 'extraction:%' FOR UPDATE", [item.id])).rows;
      const keys = [...new Set([...current, ...model].flatMap(record => record.same_as ? [record.same_as] : []))].sort();
      for (const key of keys) await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
      await db.query("DELETE FROM memory.records WHERE item_id = $1 AND extractor LIKE 'extraction:%'", [item.id]);
      await db.query("INSERT INTO memory.records SELECT * FROM jsonb_populate_recordset(null::memory.records, $1)", [JSON.stringify(model)]);
      if (extracted) await db.query("INSERT INTO memory.extracted (item_id, hash, state) VALUES ($1, $2, $3) ON CONFLICT (item_id) DO UPDATE SET hash = excluded.hash, state = excluded.state, at = now()", [item.id, extracted.hash, extracted.state]);
      else await db.query("DELETE FROM memory.extracted WHERE item_id = $1", [item.id]);
      for (const key of keys) await chain(db, key);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      db.release();
    }
  }
  return { items: saved.length, changed };
}

const USAGE = "usage: repair-mail [--since <date>] [--until <date>] [--ids <file>] [--apply]  |  repair-mail --restore <backup> [--apply]";

export async function repairMailCommand(args: string[]): Promise<void> {
  const given = new Map<string, string>();
  let apply = false;
  for (let at = 0; at < args.length; at++) {
    const flag = /^--(since|until|ids|restore)$/.exec(args[at]!)?.[1];
    if (args[at] === "--apply") apply = true;
    else if (flag && at + 1 < args.length && !given.has(flag)) given.set(flag, args[++at]!);
    else throw new Error(USAGE);
  }
  for (const flag of ["since", "until"]) if (given.has(flag) && !Number.isFinite(Date.parse(given.get(flag)!))) throw new Error(USAGE);
  const restore = given.get("restore");
  if (restore !== undefined && given.size > 1) throw new Error(USAGE);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: READERS + 1 });
  try {
    if (restore !== undefined) {
      const { items, changed } = await restoreMail(pool, restore, apply, line => console.log(line));
      console.log(`repair-mail: ${items} saved items, ${changed} changed since; ${apply ? "all put back as saved" : "dry run; --apply puts them back"}`);
      return;
    }
    const list = given.get("ids");
    const ids = list === undefined ? undefined : (await readFile(list, "utf8")).split("\n").flatMap(line => line.trim().split(/\s+/)[0] || []);
    const result = await repairMail(pool, { since: given.get("since"), until: given.get("until"), ids, apply }, line => console.log(line));
    console.log(`repair-mail: ${result.read} read again (${result.hidden} private left as stored), ${result.gone} no longer in Gmail, ${result.unreadable} Gmail refused to read, ${result.queued} already queued for the indexer`);
    console.log(`repair-mail: ${result.rewrite} to rewrite, ${result.review} set aside for review${ids ? " (listed, so written too)" : ""}`);
    console.log(`repair-mail: of those written, the records loop reads ${result.calls} with the model and skips ${result.skips} (${result.clears} of them dropping a record it read before); ${result.imports} keep imported records`);
    console.log(apply ? `repair-mail: ${result.written} written${result.backup ? `; saved rows in ${result.backup} (--restore compares and puts back)` : ""}` : "repair-mail: dry run; --apply writes");
  } finally {
    await pool.end();
  }
}
