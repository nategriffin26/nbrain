import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pageRoots } from "../config.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { indexPages } from "./pages.js";

const write = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };

it("bug: a malformed AGENT_PAGES entry was skipped, so an agent's pages were silently never indexed; it is refused", () => {
  expect(pageRoots(" helper=/srv/helper/self, scout=/srv/scout/self/ ")).toEqual([{ owner: "helper", root: "/srv/helper/self" }, { owner: "scout", root: "/srv/scout/self" }]);
  expect(() => pageRoots("helper:/srv/helper/self")).toThrow(/AGENT_PAGES/);
  expect(() => pageRoots("helper=relative/self")).toThrow(/AGENT_PAGES/);
  // one owner with two roots would write both MEMORY.md files to one item
  expect(() => pageRoots("helper=/a,helper=/b")).toThrow(/twice/);
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("memory_pages", () => {
  let pool: pg.Pool, base: string, helper: string, scout: string;
  const ids = async () => (await pool.query<{ id: string }>("SELECT id FROM memory.items WHERE origin = 'page' ORDER BY id")).rows.map(row => row.id);
  beforeAll(async () => {
    ({ pool } = await freshDatabase("pages"));
    fakeModels(({ body }) => embedding(body.text!));
    base = mkdtempSync(`${tmpdir()}/nbrain-pages-`);
    helper = join(base, "helper"); scout = join(base, "scout");
    write(helper, "MEMORY.md", "# Memory\n\n- The owner's sister is Robin.\n");
    write(helper, "pages/people/robin.md", "---\nname: robin\ndescription: Robin, the owner's sister.\n---\n\n- Robin's birthday is May 2.\n");
    write(helper, "journal/2026-12-08.md", "# Dec 8\n\n- Robin's birthday was moved to May 3 (wrong, later fixed in the page).\n");
    write(helper, ".git/HEAD", "ref: refs/heads/main\n");
    write(helper, ".drafts/half.md", "half-written\n");
    write(helper, "notes.txt", "not a page\n");
    write(scout, "MEMORY.md", "# Memory\n\n- Work starts Jan 11.\n");
  });
  afterAll(async () => { restoreFetch(); await pool?.end(); if (base) rmSync(base, { recursive: true, force: true }); });

  it("bug: journals, hidden folders and non-Markdown files would be indexed as pages; only pages are, one item each, as source pages-<owner>", async () => {
    await indexPages(pool, [{ owner: "helper", root: helper }, { owner: "scout", root: scout }]);
    expect(await ids()).toEqual(["pages-helper:MEMORY.md", "pages-helper:pages/people/robin.md", "pages-scout:MEMORY.md"]);
    const { rows: [robin] } = await pool.query("SELECT source, kind, title, sender, body, meta FROM memory.items WHERE id = 'pages-helper:pages/people/robin.md'");
    expect(robin).toMatchObject({ source: "pages-helper", kind: "page", title: "pages/people/robin", sender: "helper", meta: { owner: "helper", path: "pages/people/robin.md" } });
    expect(robin.body).toContain("Robin's birthday is May 2.");
    const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM memory.chunks WHERE item_id = 'pages-helper:pages/people/robin.md'");
    expect(n).toBeGreaterThan(0);
  });

  it("bug: a rewritten page kept its old text in search; the newest page replaces the item and its chunks", async () => {
    write(helper, "pages/people/robin.md", "---\nname: robin\ndescription: Robin, the owner's sister.\n---\n\n- Robin's birthday is May 4.\n");
    utimesSync(join(helper, "pages/people/robin.md"), new Date(), new Date(Date.now() + 60_000));
    await indexPages(pool, [{ owner: "helper", root: helper }, { owner: "scout", root: scout }]);
    const { rows: chunks } = await pool.query<{ text: string }>("SELECT text FROM memory.chunks WHERE item_id = 'pages-helper:pages/people/robin.md'");
    expect(chunks.map(chunk => chunk.text).join("\n")).toContain("May 4");
    expect(chunks.map(chunk => chunk.text).join("\n")).not.toContain("May 2");
  });

  it("bug: a deleted page, or every page of a root no longer listed, stayed searchable; both are dropped", async () => {
    rmSync(join(helper, "pages/people/robin.md"));
    await indexPages(pool, [{ owner: "helper", root: helper }]);
    expect(await ids()).toEqual(["pages-helper:MEMORY.md"]);
    const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM memory.chunks WHERE item_id LIKE 'pages-scout:%' OR item_id = 'pages-helper:pages/people/robin.md'");
    expect(n).toBe(0);
  });

  it("bug: a root that could not be read was taken as empty and its pages were dropped; the run fails and keeps them", async () => {
    await expect(indexPages(pool, [{ owner: "helper", root: join(base, "missing") }])).rejects.toThrow(/ENOENT/);
    expect(await ids()).toEqual(["pages-helper:MEMORY.md"]);
  });
});
