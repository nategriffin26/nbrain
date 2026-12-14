import { expect, it } from "vitest";
import { freshDatabase } from "../testdb.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { repairWorkerLaunches } from "../connectors/omp.js";
import { indexEvents } from "../memory/events.js";
import { listSessions } from "./search.js";
import { workerTask } from "./attribution.js";

it("does not cut a human's headings unless the launcher added its report instructions", () => {
  const note = "Explain this:\n\n## Report to the originating Helper thread\nThis is a heading.";
  const envelope = "\n\n## Decisions and notes that apply to this work\nExtra notes\n\n## Report to the originating Helper thread\nSend blockers immediately to helper on bridge thread t; continue.";
  for (const task of [note, `Plan\n\n## Decisions and notes that apply to this work\n${note}`, "界".repeat(8100), ...Array.from({ length: 64 }, (_, i) => `Use ${String.fromCodePoint(0x1f100 + i)}\n${note}`)]) {
    expect(workerTask(task)).toBeNull();
    expect(workerTask(task + envelope)).toBe(task);
  }
  const loop = "# Research owner run abcd\n\nYou are one run of Alex's Research owner: a standing loop that works toward their outcomes overnight, one fresh worker per run.";
  expect(workerTask(`<attachment>\n${loop}`)).toContain(loop);
});

it("takes a launcher's one-line pointer to BRIEF.md as a launch, and the same words inside a longer message as the owner's", () => {
  const pointer = "Read BRIEF.md in this folder and do it. Follow its finish contract.";
  expect(workerTask(pointer)).toBe(pointer);
  expect(workerTask(`^[[200~${pointer}\n`)).not.toBeNull();
  expect(workerTask(`${pointer} Then tell me what changed.`)).toBeNull();
});

it.runIf(!!process.env.TEST_DATABASE_URL)("corrects a clipped launch once without replaying history as new evidence or losing the owner's reply", async () => {
  const { pool } = await freshDatabase("launches");
  fakeModels(call => embedding(call.body.text!));
  try {
    const launch = `Check the API\n\n## How Alex works (from Helper's notes)\n${"z".repeat(8050)}\n\n## Report to the originating Helper thread\nSend blockers immediately to helper on bridge thread t; continue.`;
    await pool.query(`INSERT INTO memory.sessions (id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count)
      VALUES ('job','job','omp','/job','/job.zst','test',0,'work',2,2)`);
    await pool.query(`INSERT INTO memory.session_parts(session_id,entry,ordinal,at,role,kind,scope,text) VALUES
      ('job','open',0,'2026-10-02','user','prompt','work',$1),('job','change',1,'2026-10-03','user','prompt','work','Use the mobile API')`, [launch]);
    await pool.query(`INSERT INTO brain.events(kind,source,external_id,at,body,data) VALUES
      ('work.turn','omp','job:open','2026-10-02',$1,'{"session":"job"}'),('work.turn','omp','job:change','2026-10-03','Alex: Use the mobile API','{"session":"job"}')`, [`Alex: ${launch.slice(0, 8000)}\n\nAgent: Complete`]);
    await indexEvents(pool);
    await pool.query("UPDATE memory.items SET updated_at='2026-10-04'");
    expect(await repairWorkerLaunches(pool)).toBe(1);
    expect(await repairWorkerLaunches(pool)).toBe(0);
    expect(await indexEvents(pool)).toBe(1);
    const items = await pool.query(`SELECT body,from_me,updated_at='2026-10-04' AS original_time FROM memory.items ORDER BY at`);
    expect(items.rows).toEqual([
      { body: "Worker brief: Check the API\n\nAgent: Complete", from_me: false, original_time: true },
      { body: "Alex: Use the mobile API", from_me: true, original_time: true },
    ]);
    const { sessions } = await listSessions(pool, { from: "2026-10-02" }, { life: false });
    expect(sessions).toMatchObject([{ prompt_count: 1, first_prompt_line: "Use the mobile API" }]);
  } finally { restoreFetch(); await pool.end(); }
});
