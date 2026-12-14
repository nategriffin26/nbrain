import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { Pool } from "pg";
import { afterAll, expect, it, vi } from "vitest";
import { triageSetup } from "./cards.js";

// the profile is read from $BRAIN_CONTEXT, fixed when config loads; no DATABASE_URL, so the cards model is the seed
const context = vi.hoisted(() => {
  const dir = `/tmp/nbrain-triage-${process.pid}`;
  process.env.BRAIN_CONTEXT = dir;
  delete process.env.DATABASE_URL;
  return dir;
});
afterAll(() => rmSync(context, { recursive: true, force: true }));

it("bug: triage sent the model profile lines the retired curator drew from items, which stay after an item is marked private, and the curator's now.md; it reads only the owner's own lines", async () => {
  mkdirSync(context, { recursive: true });
  writeFileSync(`${context}/projects.md`, [
    "# Projects",
    "- nbrain: a memory server.",
    "- stepper: a motor rig. <!-- owner 2026-10-22 -->",
    "- harbor: drawn from a text. <!-- imessage:41 2026-10-22 -->",
    "- dune: half from a chat. <!-- owner, chat:7 2026-10-23 -->",
  ].join("\n"));
  writeFileSync(`${context}/tastes.md`, "- Dense tables. <!-- -->\n- Quiet colour. <!-- omp:abc#4 2026-10-22 -->\n");
  writeFileSync(`${context}/now.md`, "# Now · 2026-11-07\n\n## lantern\n- Shipping the beta.\n\n## Life\n- Moving house.\n");
  const pool = { query: async () => ({ rows: [] }) } as unknown as Pool;

  const { system, projects } = await triageSetup(pool);
  expect(projects).toEqual(["nbrain", "stepper"]);
  for (const kept of ["nbrain: a memory server.", "stepper: a motor rig.", "Dense tables."]) expect(system).toContain(`- ${kept}`);
  for (const gone of ["harbor", "dune", "Quiet colour", "lantern", "Shipping the beta", "Moving house", "<!--"]) expect(system).not.toContain(gone);
});
