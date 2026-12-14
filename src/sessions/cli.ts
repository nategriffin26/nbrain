import { readFile } from "node:fs/promises";
import pg from "pg";
import { SESSION_ARCHIVE } from "../config.js";
import { repairWorkerLaunches } from "../connectors/omp.js";
import { prepareReader } from "../memory/records.js";
import { ingestSessions, rebuildSessions } from "./store.js";

export async function sessionIngestCommand(args: string[]): Promise<void> {
  if (args.some(arg => arg !== "--rebuild")) throw new Error("usage: nbrain session-ingest [--rebuild]");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  try {
    await pool.query(await readFile(new URL("../memory/schema.sql", import.meta.url), "utf8"));
    await prepareReader(pool);
    const corrected = await repairWorkerLaunches(pool);
    const count = await ingestSessions(pool, { ...SESSION_ARCHIVE, drossPool: pool });
    const rebuilt = args.includes("--rebuild") ? await rebuildSessions(pool) : 0;
    console.log(JSON.stringify({ projected: count, corrected, rebuilt }));
  } finally { await pool.end(); }
}
