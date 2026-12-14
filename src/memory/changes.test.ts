import { expect, it } from "vitest";
import { freshDatabase } from "../testdb.js";
import { changes, parseSince } from "./changes.js";
const now = new Date("2026-11-02T18:00:00Z");
it("uses the owner's midnight, including the DST transition", () => {
  expect(parseSince("yesterday", now).toISOString()).toBe("2026-11-01T05:00:00.000Z");
  expect(parseSince("this morning", now).toISOString()).toBe("2026-11-02T06:00:00.000Z");
  expect(parseSince("2 days ago", now).toISOString()).toBe("2026-10-31T05:00:00.000Z");
  expect(parseSince("2026-11-01", now).toISOString()).toBe("2026-11-01T05:00:00.000Z");
  expect(parseSince("2026-11-01T12:30:00Z", now).toISOString()).toBe("2026-11-01T12:30:00.000Z");
  expect(parseSince(" 2026-11-01T12:30:00Z ", now).toISOString()).toBe("2026-11-01T12:30:00.000Z");
});
it("rejects ambiguous and impossible dates instead of silently rolling them over", () => {
  expect(() => parseSince("last sometime", now)).toThrow();
  expect(() => parseSince("2026-02-30", now)).toThrow();
  expect(() => parseSince("2026-02-30T12:30:00Z", now)).toThrow();
});

it("resolves weekday names to the latest local day, including today and DST", () => {
  expect(parseSince("Monday", now).toISOString()).toBe("2026-11-02T06:00:00.000Z");
  expect(parseSince("Sunday", now).toISOString()).toBe("2026-11-01T05:00:00.000Z");
  expect(parseSince("Tuesday", now).toISOString()).toBe("2026-10-27T05:00:00.000Z");
  expect(parseSince("since Thursday", now).toISOString()).toBe("2026-10-29T05:00:00.000Z");
});

it.skipIf(!process.env.TEST_DATABASE_URL)("bug: a bookmark of an older post was missing from what came in; it is listed when it was found", async () => {
  const { pool } = await freshDatabase("changes_bookmarks");
  try {
    await pool.query(`INSERT INTO memory.items (id, source, kind, ext_id, title, at, body, meta, hash, origin) VALUES
      ('x:1', 'x', 'post', '1', '@a', '2026-03-01T10:00:00Z', 'An old post, bookmarked today', '{"bookmark_found_at":"2026-11-02T12:00:00.000Z"}', 'x1', 'event'),
      ('x:2', 'x', 'post', '2', '@b', '2026-03-02T10:00:00Z', 'An old post, bookmarked in March', '{"bookmark_found_at":"2026-03-03T10:00:00.000Z"}', 'x2', 'event'),
      ('gmail:1', 'gmail', 'message', '1', 'Lunch', '2026-11-02T10:00:00Z', 'Lunch on Friday?', '{}', 'g1', 'event')`);
    const { counts, threads } = await changes(pool, { since: "yesterday" }, now);
    expect(counts).toEqual({ x: 1, gmail: 1 });
    expect(threads.map(thread => [thread.latest.id, thread.last])).toEqual([["x:1", "2026-11-02T12:00:00.000Z"], ["gmail:1", "2026-11-02T10:00:00.000Z"]]);
  } finally { await pool.end(); }
});
