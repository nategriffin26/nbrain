// schema.sql, applied when ingest starts. It is safe to run again, but its DDL locks one table after another until it
// commits, while a search holds some of those tables and asks for the rest: each then waits for the other, and Postgres
// ends one of them. So an application gives up any lock it cannot get within half of deadlock_timeout (1 s), lets the
// searches through and starts over.
import { readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";
import type { Pool } from "pg";

const LOCK_NOT_AVAILABLE = "55P03";

export async function applySchema(pool: Pool): Promise<void> {
  const schema = await readFile(new URL("./schema.sql", import.meta.url), "utf8");
  const client = await pool.connect();
  try {
    for (let waited = false; ; waited = true) {
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout = '500ms'");
        await client.query(schema);
        await client.query("COMMIT");
        return;
      } catch (error) {
        await client.query("ROLLBACK");
        if ((error as { code?: string }).code !== LOCK_NOT_AVAILABLE) throw error;
        if (!waited) console.info("schema: waiting for a query that holds one of its tables");
        await setTimeout(250);
      }
    }
  } finally { client.release(); }
}
