import pg from "pg";
import { SESSION_ARCHIVE } from "../config.js";
import { repairWorkerLaunches } from "../connectors/omp.js";
import { redactStoredTurns } from "../events/store.js";
import { prepareReader } from "../memory/records.js";
import { applySchema } from "../memory/schema.js";
import { ingestSessions, rebuildSessions } from "./store.js";

export async function sessionIngestCommand(args: string[]): Promise<void> {
  if (args.some(arg => arg !== "--rebuild")) throw new Error("usage: nbrain session-ingest [--rebuild]");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
  try {
    await applySchema(pool);
    await prepareReader(pool);
    const corrected = await repairWorkerLaunches(pool);
    const count = await ingestSessions(pool, { ...SESSION_ARCHIVE, drossPool: pool });
    const again = args.includes("--rebuild");
    const rebuilt = again ? await rebuildSessions(pool) : 0, redacted = again ? await redactStoredTurns(pool) : 0;
    console.log(JSON.stringify({ projected: count, corrected, rebuilt, redacted }));
  } finally { await pool.end(); }
}
