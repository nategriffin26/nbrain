import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pageRoots } from "../config.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { indexPages } from "./pages.js";
import { resolveCitations } from "./citations.js";
import { read, search } from "./search.js";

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

it.runIf(!!process.env.TEST_DATABASE_URL)("reads only committed blobs and removes derived text before embedding and between indexing passes", async () => {
  const { pool, url } = await freshDatabase("mirrors");
  const reader = new pg.Pool({ connectionString: url, options: "-c role=memory_reader" });
  const root = mkdtempSync(join(tmpdir(), "nbrain-pages-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const page = "pages-keeper:MEMORY.md";
  const roots = [{ owner: "keeper", root }];
  const sent: string[] = [];
  fakeModels(({ body }) => { sent.push(JSON.stringify(body)); return embedding(body.text!); });
  try {
    git("init", "-q");
    write(root, "MEMORY.md", [
      "# Memory", "- public summary", "- magenta directions [source: session:dr:t#msg; added: 2026-02-01]",
      "- violet note [source: other.txt, imessage:42#0; updated: 2026-01-01]",
      "- stale note [source: session:dr:t#msg; revision: old]", "- missing note [source: session:dr:t#absent]",
    ].join("\n"));
    git("add", "MEMORY.md");
    const head = git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit-tree", git("write-tree"), "-m", "First page");
    git("update-ref", "HEAD", head);
    write(root, "MEMORY.md", "unstaged words");
    write(root, "new.md", "untracked words");
    await pool.query(`INSERT INTO memory.sessions(id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count,chat_runs)
      VALUES ('dr:t','dr:t','dross','t','t','test',1,'life',1,1,'{"msg":["run"]}');
      INSERT INTO memory.session_parts(session_id,entry,ordinal,role,kind,scope,text) VALUES ('dr:t','msg',0,'user','prompt','life','the original');
      INSERT INTO memory.private(target,by) VALUES ('imessage:42','test')`);
    await indexPages(pool, roots);
    expect(sent.join("")).not.toMatch(/unstaged|untracked|violet|missing note|stale note/);
    expect((await read(reader, page)).text).toContain("magenta directions");
    expect((await reader.query("SELECT id FROM memory.items")).rows).toEqual([{ id: page }]);
    await pool.query("INSERT INTO memory.private(target,by) VALUES ('chat:turn:run','test')");
    for (const db of [pool, reader]) {
      await expect(read(db, page)).rejects.toThrow("Nothing in memory");
      expect((await search(db, { query: "magenta", exact: true })).results).toEqual([]);
      expect(await resolveCitations(db, { name: "keeper", signer: "keeper", scopes: ["life"] }, [{ id: page }])).toEqual([{ state: "unavailable" }]);
    }
    expect((await reader.query("SELECT text FROM memory.chunks WHERE item_id=$1", [page])).rows).toEqual([]);
    sent.length = 0;
    await indexPages(pool, roots);
    expect(sent.join("")).not.toMatch(/magenta|violet/);
    expect((await read(reader, page)).text).toBe("# Memory\n- public summary");
    await pool.query("DELETE FROM memory.private WHERE target='chat:turn:run'");
    await indexPages(pool, roots);
    expect((await read(reader, page)).text).toContain("magenta directions");
  } finally {
    restoreFetch();
    await Promise.all([reader.end(), pool.end()]);
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("pins only the primary source, checks the others and retires events but not overdue promises", async () => {
  const { pool } = await freshDatabase("linked_lines");
  const root = mkdtempSync(join(tmpdir(), "nbrain-lines-"));
  const roots = [{ owner: "keeper", root }];
  const page = "pages-keeper:MEMORY.md";
  const sent: string[] = [];
  fakeModels(({ body }) => { sent.push(JSON.stringify(body)); return embedding(body.text!); });
  try {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,body,hash,origin) VALUES
      ('note:a','note','note',now(),'source one','first','event'),
      ('note:b','note','note',now(),'source two','second','event')`);
    write(root, "MEMORY.md", [
      "- active choice [source: note:a, note:b; revision: first]",
      "- stale choice [source: note:a, note:b; revision: second]",
      "- retired example [source: note:a; history: true]",
      "- withdrawn example [source: note:a; kind: end]",
      "- expired example [source: note:a; kind: event; end: 2000-01-01T00:00:00Z]",
      "- future event [source: note:a; kind: event; end: 3000-01-01T00:00:00Z]",
      "- open promise [source: note:a; kind: commitment; due: 2000-01-01T00:00:00Z]",
    ].join("\n"));
    await indexPages(pool, roots);
    const result = await read(pool, page);
    expect(result.text).toContain("active choice");
    expect(result.text).toContain("future event");
    expect(result.text).toContain("open promise");
    expect(sent.join("")).not.toMatch(/stale choice|retired example|withdrawn example|expired example/);
    await pool.query("INSERT INTO memory.private(target,by) VALUES ('note:b','test')");
    await expect(read(pool, page)).rejects.toThrow("Nothing in memory");
    await indexPages(pool, roots);
    expect((await read(pool, page)).text).not.toContain("active choice");
  } finally {
    restoreFetch();
    await pool.end();
    rmSync(root, { recursive: true, force: true });
  }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: a line citing an Apple Note or a bank transaction was not read as a receipt; a pinned one stays, and one whose source left goes", async () => {
  const { pool } = await freshDatabase("source_receipts");
  const root = mkdtempSync(join(tmpdir(), "nbrain-receipts-"));
  const roots = [{ owner: "keeper", root }];
  fakeModels(({ body }) => embedding(body.text!));
  try {
    await pool.query(`INSERT INTO memory.items(id,source,kind,ext_id,at,body,hash,origin) VALUES
      ('notes:n1','notes','note','n1',now(),'packing list','first','event'),
      ('monarch:t1','monarch','transaction','t1',now(),'Charge of $23.40','second','event')`);
    write(root, "MEMORY.md", ["- pinned packing note [source: notes:n1; revision: first]", "- subscription charge [source: monarch:t1]"].join("\n"));
    await indexPages(pool, roots);
    expect((await read(pool, "pages-keeper:MEMORY.md")).text).toBe("- pinned packing note [source: notes:n1; revision: first]\n- subscription charge [source: monarch:t1]");
    await pool.query("DELETE FROM memory.items WHERE id = 'monarch:t1'");
    await indexPages(pool, roots);
    expect((await read(pool, "pages-keeper:MEMORY.md")).text).toBe("- pinned packing note [source: notes:n1; revision: first]");
  } finally {
    restoreFetch();
    await pool.end();
    rmSync(root, { recursive: true, force: true });
  }
});
