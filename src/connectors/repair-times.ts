// `nbrain repair-times [--apply]`: bookmarks and all-day events that older connectors stored, made as the connectors now
// store them. Without --apply it only counts.
// - X bookmarks were dated by the read that found them. Each event takes its post's time and keeps that read as
//   `bookmark_found_at`. Its item is written here rather than by the indexer, so the context line its library card gave
//   every chunk stays, and the card or skip the library made of the post moves to the redated version: an unchanged post
//   never goes back to the library's model.
// - All-day events ended when their last day started. Each now ends when the next day starts, under the connector's
//   time line; calendar items are written again where they differ from their events (stored items may also repeat the
//   location and notes), and their appointments follow.
// Items are reconciled with their events, not picked by what the events lack, so running it again finishes a run cut
// short. Ingest's loops must not run meanwhile (the library would read a redated post before its card moved, the indexer
// could pass over rows this run holds): --apply holds ingest's lock and refuses while ingest runs.
import pg, { type Pool } from "pg";
import { ingestLock } from "../events/store.js";
import { cardContexts, pendingCount } from "../library/cards.js";
import { itemOfEvent } from "../memory/events.js";
import { calendarRecords } from "../memory/records.js";
import { type ItemInput, itemHash, writeItems } from "../memory/store.js";
import { allDayWhen, instant } from "./calendar.js";

interface Row {
  id: number; kind: "x.bookmark" | "calendar.changed"; external_id: string; at: Date; title: string | null; body: string | null; url: string | null; data: Record<string, unknown>;
  item_id: string | null; item_hash: string | null; card_hash: string | null; what: string | null; why: string | null; skip_hash: string | null;
}

export interface TimesRepair {
  x: { events: number; items: number; cards: number; skips: number };
  calendar: { events: number; items: number };
  /** Bookmarks the library has yet to read, before the run and after it. */
  queue: { before: number; after: number };
}

const BATCH = 32;
/** An all-day event stored with the starts of its first and last days as its time line. */
const OLD_ALL_DAY = /^(\d{4}-\d\d-\d\d)T00:00:00\S* to (\d{4}-\d\d-\d\d)T00:00:00\S*(.*)$/s;

/** The event's time, body and data as the connector now writes them, or undefined when it already does. */
function repaired(row: Row): Pick<Row, "at" | "body" | "data"> | undefined {
  if (row.kind === "x.bookmark") {
    const posted = new Date(String(row.data.posted_at));
    if ("bookmark_found_at" in row.data || !Number.isFinite(posted.getTime()) || posted.getTime() === row.at.getTime()) return undefined;
    return { at: posted, body: row.body, data: { ...row.data, bookmark_found_at: row.at.toISOString() } };
  }
  const old = row.data.all_day === true ? OLD_ALL_DAY.exec(row.body ?? "") : null;
  if (!old) return undefined;
  const [, first = "", last = "", rest = ""] = old;
  return { at: row.at, body: `${allDayWhen(first, last)}${rest}`, data: { ...row.data, end: new Date(instant(last, true, true)).toISOString() } };
}

export async function repairTimes(pool: Pool, apply: boolean): Promise<TimesRepair> {
  const lock = apply ? await ingestLock(pool, false) : undefined;
  if (apply && !lock) throw new Error("ingest is running: stop it first (docs/setup.md, Repairs)");
  try {
    const result: TimesRepair = { x: { events: 0, items: 0, cards: 0, skips: 0 }, calendar: { events: 0, items: 0 }, queue: { before: await pendingCount(pool, ["x"]), after: 0 } };
    for (let after = 0; ;) {
      const { rows } = await pool.query<Row>(
        `SELECT e.id, e.kind, e.external_id, e.at, e.title, e.body, e.url, e.data, i.id AS item_id, i.hash AS item_hash, c.hash AS card_hash, c.what, c.why, u.hash AS skip_hash
         FROM brain.events e
         LEFT JOIN memory.items i ON i.source = e.source AND i.ext_id = e.external_id
         LEFT JOIN memory.cards c ON c.item_id = i.id LEFT JOIN memory.uncarded u ON u.item_id = i.id
         WHERE e.id > $1 AND ((e.source = 'x' AND e.kind = 'x.bookmark' AND e.data ? 'posted_at') OR (e.source = 'calendar' AND e.kind = 'calendar.changed'))
         ORDER BY e.id LIMIT ${BATCH}`, [after]);
      if (rows.length === 0) break;
      after = rows.at(-1)!.id;
      const writes: ItemInput[] = [];
      const moves: { id: string; from: string; to: string; at: string; card: boolean; skip: boolean }[] = [];
      for (const row of rows) {
        const fix = repaired(row);
        const event = { ...row, ...fix };
        if (fix) {
          result[row.kind === "x.bookmark" ? "x" : "calendar"].events++;
          if (apply) await pool.query("UPDATE brain.events SET at = $2, body = $3, data = $4 WHERE id = $1", [row.id, fix.at, fix.body, JSON.stringify(fix.data)]);
        }
        const item = itemOfEvent(event)!;
        const hash = itemHash(item);
        if (row.kind === "calendar.changed") {
          if (row.item_hash !== hash) { writes.push({ ...item, repair: true }); result.calendar.items++; }
          continue;
        }
        if (typeof event.data.bookmark_found_at !== "string") continue; // dated by its post from the start
        // the card or skip the library made of this post at the date it used to carry
        const prior = itemHash({ ...item, at: new Date(event.data.bookmark_found_at) });
        const card = row.card_hash === prior, skip = row.skip_hash === prior;
        if (row.item_hash === hash && !card && !skip) continue;
        const carded = card || row.card_hash === hash ? { what: row.what!, why: row.why! } : undefined;
        writes.push({ ...item, contexts: cardContexts({ body: item.body, meta: item.meta ?? {} }, carded), force: true, repair: true });
        result.x.items++;
        if (card || skip) moves.push({ id: row.item_id!, from: prior, to: hash, at: item.at.toISOString(), card, skip });
        if (card) result.x.cards++;
        if (skip) result.x.skips++;
      }
      if (!apply) continue;
      // the item first, then its card and skip, so a run cut short between them is finished by the next
      await writeItems(pool, writes);
      if (moves.length) {
        const json = JSON.stringify(moves);
        await pool.query("UPDATE memory.cards c SET hash = m.to, at = m.at FROM jsonb_to_recordset($1) AS m(id text, \"from\" text, \"to\" text, at timestamptz, card boolean) WHERE m.card AND c.item_id = m.id AND c.hash = m.from", [json]);
        await pool.query("UPDATE memory.uncarded u SET hash = m.to FROM jsonb_to_recordset($1) AS m(id text, \"from\" text, \"to\" text, skip boolean) WHERE m.skip AND u.item_id = m.id AND u.hash = m.from", [json]);
      }
    }
    if (!apply) return { ...result, queue: { ...result.queue, after: result.queue.before } };
    await calendarRecords(pool);
    result.queue.after = await pendingCount(pool, ["x"]);
    const { rows: [left] } = await pool.query<{ events: number; items: number; appointments: number }>(`SELECT
      (SELECT count(*) FROM brain.events WHERE source = 'x' AND kind = 'x.bookmark' AND data ? 'posted_at' AND at <> (data->>'posted_at')::timestamptz)::int AS events,
      (SELECT count(*) FROM brain.events e JOIN memory.items i ON i.source = 'x' AND i.ext_id = e.external_id WHERE e.source = 'x' AND i.at <> e.at)::int AS items,
      (SELECT count(*) FROM memory.records r JOIN memory.items i ON i.id = r.item_id WHERE i.source = 'calendar' AND r.extractor = 'extraction:calendar' AND r.superseded_by IS NULL
         AND r.end_at IS DISTINCT FROM nullif(coalesce(i.meta->>'endAt', i.meta->>'end'), '')::timestamptz)::int AS appointments`);
    const wrong = [
      ...(left!.events ? [`${left!.events} bookmark events still dated by their read`] : []),
      ...(left!.items ? [`${left!.items} bookmark items dated unlike their events`] : []),
      ...(left!.appointments ? [`${left!.appointments} appointments ending unlike their events`] : []),
      ...(result.queue.after > result.queue.before ? [`${result.queue.after - result.queue.before} more bookmarks wait for the library`] : []),
    ];
    if (wrong.length) throw new Error(`after the repair, ${wrong.join("; ")}. Keep ingest stopped and run it again.`);
    return result;
  } finally {
    lock?.release(true);
  }
}

export async function repairTimesCommand(args: string[]): Promise<void> {
  if (args.some(arg => arg !== "--apply")) throw new Error("usage: repair-times [--apply]");
  const apply = args.includes("--apply");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  try {
    const { x, calendar, queue } = await repairTimes(pool, apply);
    const verb = apply ? "" : "would be ";
    console.log(`repair-times: ${x.events} bookmarks ${verb}dated by their post; ${x.items} bookmark items ${verb}written, ${x.cards} cards and ${x.skips} skips ${verb}moved to them`);
    console.log(`repair-times: ${calendar.events} all-day events ${verb}ended after their last day; ${calendar.items} calendar items ${verb}written${apply ? ", appointments updated" : ""}`);
    console.log(`repair-times: ${queue.before} bookmarks waited for the library before${apply ? `, ${queue.after} after` : ""}${apply ? "" : " (dry run; --apply writes, with ingest stopped)"}`);
  } finally {
    await pool.end();
  }
}
