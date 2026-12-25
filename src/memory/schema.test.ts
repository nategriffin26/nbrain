import { expect, it } from "vitest";
import { freshDatabase } from "../testdb.js";
import { applySchema } from "./schema.js";

it.skipIf(!process.env.TEST_DATABASE_URL)("bug: a search running as ingest restarted deadlocked with the schema, and Postgres ended the search", async () => {
  const { pool } = await freshDatabase("schema_locks");
  const search = await pool.connect();
  try {
    await search.query("BEGIN");
    await search.query("SELECT count(*) FROM memory.session_parts");
    const applied = applySchema(pool);
    // the schema has altered memory.items by now and waits for session_parts, which this search holds
    await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND relation = 'memory.session_parts'::regclass")).rows[0].n, { interval: 20 }).toBe(1);
    await expect(search.query("SELECT count(*) FROM memory.items")).resolves.toBeDefined();
    await search.query("COMMIT");
    await expect(applied).resolves.toBeUndefined();
  } finally {
    search.release();
    await pool.end();
  }
}, 20_000);
