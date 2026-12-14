import { readFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { indexEvents } from "../memory/events.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";

afterEach(() => restoreFetch());

it.skipIf(!process.env.TEST_DATABASE_URL)("bin/repair-times.sql dates stored bookmarks by their posts and ends stored all-day events after their last day, once", async () => {
  const { pool } = await freshDatabase("repair_times");
  fakeModels(({ body }) => embedding(body.text!));
  try {
    // As the connectors stored them before: a bookmark dated by the read that found it, one already dated by its post,
    // a two-day event ending when its last day starts, a one-day event on the day clocks go back, and a timed event.
    await pool.query(`INSERT INTO brain.events (kind, source, external_id, at, title, body, data) VALUES
      ('x.bookmark', 'x', '1', '2026-12-02T17:45:00Z', '@a', 'A thread', '{"author":"a","posted_at":"2026-12-02T04:30:00.000Z"}'),
      ('x.bookmark', 'x', '2', '2026-03-01T10:00:00Z', '@b', 'Older', '{"author":"b","posted_at":"2026-03-01T10:00:00.000Z"}'),
      ('calendar.changed', 'calendar', 'trip@1', '2026-12-01', 'Lake trip', E'2026-12-11T00:00:00-06:00 to 2026-12-12T00:00:00-06:00 (Family)\n\nBring the cooler',
        '{"all_day":true,"start":"2026-12-11T06:00:00.000Z","end":"2026-12-12T06:00:00.000Z","notes":"Bring the cooler"}'),
      ('calendar.changed', 'calendar', 'fall@2', '2026-10-20', 'Fall back', '2026-11-01T00:00:00-05:00 to 2026-11-01T00:00:00-05:00 (Family)',
        '{"all_day":true,"start":"2026-11-01T05:00:00.000Z","end":"2026-11-01T05:00:00.000Z"}'),
      ('calendar.changed', 'calendar', 'call@3', '2026-12-01', 'Call', E'2026-12-03T09:00:00-06:00 to 2026-12-03T09:30:00-06:00 (Work) at Office\n\nAgenda first',
        '{"all_day":false,"start":"2026-12-03T15:00:00.000Z","end":"2026-12-03T15:30:00.000Z","location":"Office","notes":"Agenda first"}')`);
    await indexEvents(pool);
    const repair = await readFile(new URL("../../bin/repair-times.sql", import.meta.url), "utf8");
    const items = async () => (await pool.query("SELECT id, at, meta->>'end' AS end, meta->>'bookmark_found_at' AS found, body FROM memory.items ORDER BY id")).rows;
    for (let run = 0; run < 2; run++) {
      const client = await pool.connect();
      try { await client.query("SET TIME ZONE 'America/Chicago'"); await client.query(`BEGIN; ${repair} COMMIT;`); } finally { client.release(); }
      await indexEvents(pool);
      expect((await items()).map(({ id, at, end, found, body }) => ({ id, at: at.toISOString(), end, found, body }))).toEqual([
        { id: "calendar:call@3", at: "2026-12-03T15:00:00.000Z", end: "2026-12-03T15:30:00.000Z", found: null, body: "Call\n2026-12-03T09:00:00-06:00 to 2026-12-03T09:30:00-06:00 (Work) at Office\n\nAgenda first" },
        { id: "calendar:fall@2", at: "2026-11-01T05:00:00.000Z", end: "2026-11-02T06:00:00.000Z", found: null, body: "Fall back\n2026-11-01, all day (Family)" },
        { id: "calendar:trip@1", at: "2026-12-11T06:00:00.000Z", end: "2026-12-13T06:00:00.000Z", found: null, body: "Lake trip\n2026-12-11 to 2026-12-12, all day (Family)\n\nBring the cooler" },
        { id: "x:1", at: "2026-12-02T04:30:00.000Z", end: null, found: "2026-12-02T17:45:00.000Z", body: "A thread" },
        { id: "x:2", at: "2026-03-01T10:00:00.000Z", end: null, found: null, body: "Older" },
      ]);
    }
  } finally { await pool.end(); }
});
