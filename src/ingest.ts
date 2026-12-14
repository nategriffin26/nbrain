// The brain's one ingest process. Connectors read their sources into brain.events (Gmail, iMessage, Calendar, Apple Notes
// and Monarch transactions through Executor, X bookmarks through xurl; only those named in CONNECTORS run); memory_events indexes events into
// memory.items/chunks; records and library cards follow, and while the profile layer is on (BRAIN_PROFILE) the curator,
// now.md and the Sunday message. Each loop runs on its
// own schedule and never overlaps itself; a failed run is logged and tried again at the next tick (connectors also record
// the failure on their brain.cursors row).
import { readFile } from "node:fs/promises";
import pg from "pg";
import { pollCalendar } from "./connectors/calendar.js";
import { pollGmail } from "./connectors/gmail.js";
import { pollMessages } from "./connectors/messages.js";
import { pollMonarch } from "./connectors/monarch.js";
import { pollNotes } from "./connectors/notes.js";
import { pollOmp } from "./connectors/omp.js";
import { pollX } from "./connectors/x.js";
import { ingestLock } from "./events/store.js";
import { applyCorrections, nightly } from "./curator.js";
import { captureCards } from "./library/capture.js";
import { triageCards } from "./library/cards.js";
import { indexEvents } from "./memory/events.js";
import { indexPages } from "./memory/pages.js";
import { extractRecords, prepareReader } from "./memory/records.js";
import { writeNow } from "./now.js";
import { indexSkills } from "./skills/indexer.js";
import { slots } from "./time.js";
import { weeklyTick } from "./weekly.js";
import { PROFILE_ON, SESSION_ARCHIVE } from "./config.js";
import { ingestSessions } from "./sessions/store.js";

const MINUTE = 60_000;
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
pool.on("error", error => console.error("pool:", error.message));
// one ingest at a time, and none while a repair rewrites what its loops read (taken before the schema's DDL, which would
// queue behind a repair's writes); a lost connection lets go, so stop then
const lock = (await ingestLock(pool, true))!;
lock.on("error", error => { console.error("ingest lock:", error.message); process.exit(1); });
await pool.query(await readFile(new URL("./memory/schema.sql", import.meta.url), "utf8"));
await prepareReader(pool);

interface Loop { name: string; every: number; run: () => Promise<unknown> }

/** X bookmarks cost per post read: twice a day (checked each minute, read once per slot). */
const xDue = slots(["06:45", "17:45"]);
/** The curator reads the owner's words once a night; now.md is rewritten each morning before the day starts. */
const curatorDue = slots(["03:30"]);
const nowDue = slots(["05:30"]);
const connectors = new Set((process.env.CONNECTORS ?? "").split(",").map(name => name.trim()).filter(Boolean));

const LOOPS: Loop[] = [
  // mail and texts every minute: memory_events indexes what they write a minute later, so a new text is searchable within ~2 minutes
  { name: "gmail", every: MINUTE, run: () => pollGmail(pool) },
  { name: "imessage", every: MINUTE, run: () => pollMessages(pool) },
  { name: "calendar", every: 5 * MINUTE, run: () => pollCalendar(pool) },
  // a full list costs about 1.5 s for 550 notes; only notes whose modification time moved are read
  { name: "notes", every: 5 * MINUTE, run: () => pollNotes(pool) },
  // banks post a few times a day; each poll rereads the trailing month, one Executor call per 100 transactions
  { name: "monarch", every: 60 * MINUTE, run: () => pollMonarch(pool) },
  { name: "x", every: MINUTE, run: async () => { if (xDue()) await pollX(pool); } },
  { name: "omp", every: 5 * MINUTE, run: () => pollOmp(pool) },
  { name: "sessions", every: 5 * MINUTE, run: () => ingestSessions(pool, { ...SESSION_ARCHIVE, drossPool: pool }) },
].filter(loop => connectors.has(loop.name));
LOOPS.push(
  { name: "memory_events", every: MINUTE, run: () => indexEvents(pool) },
  { name: "memory_records", every: MINUTE, run: () => extractRecords(pool, Date.now() + 4 * MINUTE) },
  // a library card for each new bookmark and save (one model call each), then a screenshot for each design reference
  { name: "library_triage", every: MINUTE, run: () => triageCards(pool, Date.now() + 4 * MINUTE) },
  { name: "library_capture", every: 5 * MINUTE, run: () => captureCards(pool, Date.now() + 4 * MINUTE) },
  // skills and styles saved in the context repo (or edited by hand), searchable within a minute
  { name: "memory_skills", every: MINUTE, run: () => indexSkills(pool) },
  // agents' own pages (AGENT_PAGES): a page rewritten or deleted is searchable as it now stands within a minute
  { name: "memory_pages", every: MINUTE, run: () => indexPages(pool) },
);
// The profile layer (PROFILE_ON): corrections and private marks into the profile, the curator's nightly pass and now.md.
if (PROFILE_ON) LOOPS.push(
  // corrections land within a minute: the next brief carries them
  { name: "curator_corrections", every: MINUTE, run: () => applyCorrections(pool) },
  { name: "curator_nightly", every: MINUTE, run: async () => { if (curatorDue()) await nightly(pool); } },
  { name: "now", every: MINUTE, run: async () => { if (nowDue()) await writeNow(pool); } },
);
// The Sunday message runs in both modes; records only, it leaves out the profile changes.
LOOPS.push({ name: "weekly", every: 10 * MINUTE, run: () => weeklyTick(pool) });

const timers = new Map<Loop, NodeJS.Timeout>();
let stopping = false;
const running = new Set<Promise<void>>();

function schedule(loop: Loop, delay: number): void {
  if (stopping) return;
  timers.set(loop, setTimeout(() => {
    const started = Date.now();
    const job = loop.run().then(
      () => undefined,
      (error: unknown) => console.error(`${new Date().toISOString()} ${loop.name}:`, error instanceof Error ? error.message : error),
    ).finally(() => {
      running.delete(job);
      const ms = Date.now() - started;
      if (ms > loop.every) console.warn(`${new Date().toISOString()} ${loop.name}: took ${Math.round(ms / 1000)}s`);
      schedule(loop, Math.max(1000, loop.every - ms));
    });
    running.add(job);
  }, delay));
}

// Stagger the first runs so the connectors' Executor calls do not all land at once.
LOOPS.forEach((loop, index) => schedule(loop, 1000 + index * 2000));
console.info(`${new Date().toISOString()} brain ingest: ${LOOPS.map(loop => loop.name).join(", ")}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    stopping = true;
    for (const timer of timers.values()) clearTimeout(timer);
    // let runs in flight finish (launchd gives 20 s before SIGKILL), then close
    const grace = Promise.withResolvers<void>();
    setTimeout(grace.resolve, 15_000);
    void Promise.race([Promise.allSettled([...running]), grace.promise]).then(() => pool.end()).then(() => process.exit(0));
  });
}
