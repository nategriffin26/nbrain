import type pg from "pg";
import { afterEach, expect, it } from "vitest";
import { ingestLock } from "../events/store.js";
import { cardContexts, pendingCount } from "../library/cards.js";
import { indexEvents } from "../memory/events.js";
import { calendarRecords } from "../memory/records.js";
import { writeItems } from "../memory/store.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { repairTimes } from "./repair-times.js";

afterEach(() => restoreFetch());
const integration = it.skipIf(!process.env.TEST_DATABASE_URL);

/** What the library does with a post it keeps: a card on the item's version, its what and why on every chunk. */
async function card(pool: pg.Pool, id: string): Promise<void> {
  const { rows: [item] } = await pool.query("SELECT * FROM memory.items WHERE id = $1", [id]);
  await writeItems(pool, [{ ...item, contexts: cardContexts(item, { what: "A retrieval library.", why: "Fits the brain." }), force: true }]);
  await pool.query("INSERT INTO memory.cards (id, item_id, kind, what, why, model, hash, at) SELECT 'card:' || id, id, 'tool', 'A retrieval library.', 'Fits the brain.', 'test', hash, at FROM memory.items WHERE id = $1", [id]);
}
const bookmark = (id: string, at: string, posted: string) =>
  `('x.bookmark', 'x', '${id}', '${at}', '@a', 'Post ${id}', '{"author":"a","posted_at":"${posted}"}')`;
const library = async (pool: pg.Pool) => (await pool.query(`SELECT i.id, i.at = c.at AS card_dated, c.hash = i.hash AS card, u.hash = i.hash AS skip,
    (SELECT array_agg(DISTINCT k.context) FROM memory.chunks k WHERE k.item_id = i.id) AS contexts
  FROM memory.items i LEFT JOIN memory.cards c ON c.item_id = i.id LEFT JOIN memory.uncarded u ON u.item_id = i.id WHERE i.source = 'x' ORDER BY i.id`)).rows;

integration("repair-times dates bookmarks by their posts and ends all-day events after their last day, keeping what the library made of each post", async () => {
  const { pool } = await freshDatabase("repair_times");
  fakeModels(({ body }) => embedding(body.text!));
  try {
    // As the connectors stored them before: bookmarks dated by the read that found them (one kept, one skipped), one
    // already dated by its post, a two-day event ending when its last day starts, a one-day event on the day clocks go
    // back, and a timed event whose item repeats its location and notes.
    await pool.query(`INSERT INTO brain.events (kind, source, external_id, at, title, body, data) VALUES
      ${bookmark("1", "2026-12-02T17:45:00Z", "2026-12-02T04:30:00.000Z")}, ${bookmark("2", "2026-11-20T09:00:00Z", "2026-03-01T10:00:00.000Z")},
      ${bookmark("3", "2026-03-01T10:00:00Z", "2026-03-01T10:00:00.000Z")},
      ('calendar.changed', 'calendar', 'trip@1', '2026-12-01', 'Lake trip', E'2026-12-11T00:00:00-06:00 to 2026-12-12T00:00:00-06:00 (Family)\n\nBring the cooler',
        '{"all_day":true,"start":"2026-12-11T06:00:00.000Z","end":"2026-12-12T06:00:00.000Z","notes":"Bring the cooler"}'),
      ('calendar.changed', 'calendar', 'fall@2', '2026-10-20', 'Fall back', '2026-11-01T00:00:00-05:00 to 2026-11-01T00:00:00-05:00 (Family)',
        '{"all_day":true,"start":"2026-11-01T05:00:00.000Z","end":"2026-11-01T05:00:00.000Z"}'),
      ('calendar.changed', 'calendar', 'call@3', '2026-12-01', 'Call', E'2026-12-03T09:00:00-06:00 to 2026-12-03T09:30:00-06:00 (Work) at Office\n\nAgenda first',
        '{"all_day":false,"start":"2026-12-03T15:00:00.000Z","end":"2026-12-03T15:30:00.000Z","location":"Office","notes":"Agenda first"}')`);
    await indexEvents(pool);
    await pool.query("UPDATE memory.items SET body = body || E'\\nLocation: Office\\nAgenda first', hash = 'older' WHERE id = 'calendar:call@3'");
    await card(pool, "x:1");
    await pool.query("INSERT INTO memory.uncarded (item_id, hash) SELECT id, hash FROM memory.items WHERE id IN ('x:2', 'x:3')");
    await calendarRecords(pool);
    const events = async () => (await pool.query("SELECT external_id, at, body, data FROM brain.events ORDER BY id")).rows;
    const stored = await events();

    expect(await repairTimes(pool, false)).toEqual({ x: { events: 2, items: 2, cards: 1, skips: 1 }, calendar: { events: 2, items: 3 }, queue: { before: 0, after: 0 } });
    expect(await events()).toEqual(stored);

    // a repair is not a change: Dross's arrivals read a calendar item's updated_at as one
    const updated = async () => (await pool.query("SELECT id, updated_at FROM memory.items ORDER BY id")).rows.map(row => [row.id, row.updated_at.toISOString()]);
    const before = await updated();
    expect(await repairTimes(pool, true)).toEqual({ x: { events: 2, items: 2, cards: 1, skips: 1 }, calendar: { events: 2, items: 3 }, queue: { before: 0, after: 0 } });
    expect(await updated()).toEqual(before);
    const items = async () => (await pool.query("SELECT id, at, meta->>'end' AS end, meta->>'bookmark_found_at' AS found, body FROM memory.items ORDER BY id")).rows
      .map(({ id, at, end, found, body }) => ({ id, at: at.toISOString(), end, found, body }));
    const repaired = [
      { id: "calendar:call@3", at: "2026-12-03T15:00:00.000Z", end: "2026-12-03T15:30:00.000Z", found: null, body: "Call\n2026-12-03T09:00:00-06:00 to 2026-12-03T09:30:00-06:00 (Work) at Office\n\nAgenda first" },
      { id: "calendar:fall@2", at: "2026-11-01T05:00:00.000Z", end: "2026-11-02T06:00:00.000Z", found: null, body: "Fall back\n2026-11-01, all day (Family)" },
      { id: "calendar:trip@1", at: "2026-12-11T06:00:00.000Z", end: "2026-12-13T06:00:00.000Z", found: null, body: "Lake trip\n2026-12-11 to 2026-12-12, all day (Family)\n\nBring the cooler" },
      { id: "x:1", at: "2026-12-02T04:30:00.000Z", end: null, found: "2026-12-02T17:45:00.000Z", body: "Post 1" },
      { id: "x:2", at: "2026-03-01T10:00:00.000Z", end: null, found: "2026-11-20T09:00:00.000Z", body: "Post 2" },
      { id: "x:3", at: "2026-03-01T10:00:00.000Z", end: null, found: null, body: "Post 3" },
    ];
    expect(await items()).toEqual(repaired);
    // the kept post keeps its card and its context line; the skipped one stays skipped
    expect(await library(pool)).toEqual([
      { id: "x:1", card_dated: true, card: true, skip: null, contexts: ["A retrieval library. Fits the brain."] },
      { id: "x:2", card_dated: null, card: null, skip: true, contexts: [""] },
      { id: "x:3", card_dated: null, card: null, skip: true, contexts: [""] },
    ]);
    expect((await pool.query("SELECT item_id, end_at FROM memory.records WHERE item_id LIKE 'calendar:%' ORDER BY item_id")).rows.map(row => [row.item_id, row.end_at.toISOString()])).toEqual([
      ["calendar:call@3", "2026-12-03T15:30:00.000Z"], ["calendar:fall@2", "2026-11-02T06:00:00.000Z"], ["calendar:trip@1", "2026-12-13T06:00:00.000Z"],
    ]);

    // a second run, and the indexer reading the rewritten events, change nothing
    expect(await repairTimes(pool, true)).toEqual({ x: { events: 0, items: 0, cards: 0, skips: 0 }, calendar: { events: 0, items: 0 }, queue: { before: 0, after: 0 } });
    expect(await indexEvents(pool)).toBe(0);
    expect(await items()).toEqual(repaired);
  } finally { await pool.end(); }
});

integration("a run after the indexer rewrote a redated post finishes it: the card moves and the context line comes back", async () => {
  const { pool } = await freshDatabase("repair_times_race");
  fakeModels(({ body }) => embedding(body.text!));
  try {
    await pool.query(`INSERT INTO brain.events (kind, source, external_id, at, title, body, data) VALUES ${bookmark("1", "2026-12-02T17:45:00Z", "2026-12-02T04:30:00.000Z")}`);
    await indexEvents(pool);
    await card(pool, "x:1");
    // the event redated with ingest running: the indexer writes the item before its card moves, and the card goes stale
    await pool.query(`UPDATE brain.events SET at = (data->>'posted_at')::timestamptz, data = data || jsonb_build_object('bookmark_found_at', '2026-12-02T17:45:00.000Z')`);
    await indexEvents(pool);
    expect(await pendingCount(pool, ["x"])).toBe(1);

    expect(await repairTimes(pool, true)).toMatchObject({ x: { events: 0, items: 1, cards: 1, skips: 0 }, queue: { before: 1, after: 0 } });
    expect(await library(pool)).toEqual([{ id: "x:1", card_dated: true, card: true, skip: null, contexts: ["A retrieval library. Fits the brain."] }]);
  } finally { await pool.end(); }
});

integration("repair-times will not write while ingest runs", async () => {
  const { pool } = await freshDatabase("repair_times_lock");
  try {
    const ingest = (await ingestLock(pool, false))!;
    try {
      await expect(repairTimes(pool, true)).rejects.toThrow(/ingest is running/);
      expect((await repairTimes(pool, false)).x.events).toBe(0);
    } finally { ingest.release(true); }
    expect((await repairTimes(pool, true)).x.events).toBe(0);
  } finally { await pool.end(); }
});
