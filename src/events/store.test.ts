import { expect, it, vi } from "vitest";
import { indexEvents } from "../memory/events.js";
import { freshDatabase } from "../testdb.js";
import { redactStoredTurns } from "./store.js";

it.skipIf(!process.env.TEST_DATABASE_URL || !process.env.BETTERLEAKS_BIN)("bug: turns stored before the redactor kept their keys in search; redacting them again rewrites the event and its item", async () => {
  const { pool } = await freshDatabase("stored_turns");
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) =>
    Response.json({ embeddings: (JSON.parse(String(init.body)) as { input: string[] }).input.map(() => [1, ...Array<number>(1023).fill(0)]) }));
  try {
    const key = `sk-ant-api03-${"Qz7".repeat(12)}`;
    await pool.query(
      `INSERT INTO brain.events (kind, source, external_id, at, title, body, data)
       VALUES ('work.turn', 'omp', 'old', now(), 'Session', $1, '{"session": "s"}'), ('work.turn', 'omp', 'clean', now(), 'Session', 'Nothing secret here', '{"session": "s"}')`,
      [`Use api_key=${key} for this`]);
    expect(await redactStoredTurns(pool)).toBe(1);
    expect(await redactStoredTurns(pool)).toBe(0);
    await indexEvents(pool);
    const { rows } = await pool.query<{ body: string }>("SELECT body FROM brain.events UNION ALL SELECT body FROM memory.items UNION ALL SELECT text FROM memory.chunks");
    expect(rows.length).toBeGreaterThan(3);
    expect(rows.filter(row => row.body.includes(key))).toHaveLength(0);
    expect(rows.filter(row => row.body.includes("[REDACTED:")).length).toBeGreaterThan(1);
  } finally {
    vi.unstubAllGlobals();
    await pool.end();
  }
});
