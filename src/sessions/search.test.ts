import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import pg from "pg";
import { freshDatabase } from "../testdb.js";
import { fetchSession, listSessions, searchSessions, SessionPageError, sessionPages } from "./search.js";
import { clipToolResult, ingestSessions, rebuildSessions, resolveSessionRoots, storeSession } from "./store.js";
import type { SessionPart, SessionTranscript } from "./types.js";

const part = (entry: string, text: string, extra: Partial<SessionPart> = {}): SessionPart => ({ entry, ordinal: 0, at: "2026-01-03T12:00:00Z", role: "user", kind: "prompt", tool: null, scope: "work", text, ...extra });
const transcript = (id: string, parts: SessionPart[], extra: Partial<SessionTranscript> = {}): SessionTranscript => ({ id, harness: "omp", originalPath: `/synthetic/${id}.jsonl`, parentId: null, cwd: "/synthetic/project", project: "project", title: id, started: "2026-01-01T00:00:00Z", ended: "2026-01-04T00:00:00Z", scope: "work", scratch: false, parts, ...extra });

it("keeps every multibyte prompt byte across 8 KB fetch pages", () => {
  const text = "界".repeat(8000);
  const pages = sessionPages([part("entry", text)]);
  expect(pages.every(page => Buffer.byteLength(page.text) <= 8192)).toBe(true);
  expect(pages.map(page => page.text).join("")).toContain(text);
  expect(pages.every(page => page.entries.includes("entry"))).toBe(true);
});
it("clips tool output to 2 KB without losing its final diagnostic", () => {
  const result = clipToolResult("界".repeat(3000) + "FINAL_DIAGNOSTIC");
  expect(Buffer.byteLength(result)).toBeLessThanOrEqual(2048);
  expect(result).toMatch(/FINAL_DIAGNOSTIC$/);
  expect(result).not.toContain("\ufffd");
});
it("bug: opening a neighbouring entry showed a one-line result past its 2 KB clip; every result shows only what was indexed", () => {
  const result = `{"rows":"${"a".repeat(3000)}MIDDLE_MARKER${"b".repeat(3000)}"}`;
  const parts = [part("call", "bash {}", { kind: "tool_call", role: "assistant" }), part("result", result, { kind: "tool_result", role: "toolResult" }), part("next", "Done", { kind: "answer", role: "assistant" })];
  for (const expanded of [undefined, "call", "result", "next"]) {
    const text = sessionPages(parts, expanded).map(page => page.text).join("");
    expect(text).not.toContain("MIDDLE_MARKER");
    expect(text).toContain(clipToolResult(result).split("\n", 1)[0]);
  }
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("session projection and retrieval", () => {
  let pool: pg.Pool, reader: pg.Pool;
  let archive: string;
  const work = { life: false }, life = { life: true };
  beforeAll(async () => {
    let url: string;
    ({ pool, url } = await freshDatabase("session_recall"));
    reader = new pg.Pool({ connectionString: url, options: "-c role=memory_reader" });
    archive = await mkdtemp(join(tmpdir(), "nbrain-session-test-"));
    const save = (s: SessionTranscript) => storeSession(pool, { transcript: s, archivePath: join(archive, `${s.id}.jsonl.zst`), sourceFingerprint: "fixture", sourceBytes: 0 });
    await save(transcript("root", [part("owner", "quartz deployment"), part("life", "orchid appointment", { ordinal: 1, kind: "tool_result", role: "toolResult", scope: "life" })]));
    await save(transcript("child", [part("tool", "quartz boundary regression exact-identifier-247", { kind: "tool_result", role: "toolResult" })], { parentId: "root" }));
    await save(transcript("grandchild", [part("deep", "nested heliotrope discovery")], { parentId: "child" }));
    await save(transcript("later", [part("other", "quartz deployment", { at: "2026-01-04T12:00:00Z" })]));
    await save(transcript("chat", [part("chat-entry", "orchid appointment", { scope: "life" })], { harness: "dross", scope: "life" }));
    const synthetic = `sk-or-v1-${"a1b2c3d4".repeat(8)}`;
    await save(transcript("secret", [part("secret-entry", `credential ${synthetic}`)]));
    await resolveSessionRoots(pool);
  }, 30_000);
  afterAll(async () => { await reader?.end(); await pool?.end(); if (archive) await rm(archive, { recursive: true, force: true }); });

  it("lists sessions by prompts inside the window even when they started earlier", async () => {
    const found = await listSessions(pool, { from: "2026-01-03T00:00:00Z", to: "2026-01-04T00:00:00Z", harness: "omp" }, work);
    expect(found.sessions.map(row => row.id)).toEqual(["session:root", "session:secret"]);
    expect(found.complete).toBe(true);
  });
  it("returns the matching subagent entry while ranking its root only once", async () => {
    const found = await searchSessions(pool, { query: "exact-identifier-247", exact: true }, work);
    expect(found.results[0]).toMatchObject({ id: "session:root", receipt: "session:child#tool", via: "session:child" });
  });
  it("can return both original prompts from one session instead of a newer quotation by an agent", async () => {
    const id = "repeated";
    const parts = [
      part("earlier", "blueprint revision A", { at: "2026-02-01" }),
      part("later", "blueprint revision B", { ordinal: 1, at: "2026-02-02" }),
      part("echo", "blueprint revision B", { ordinal: 2, at: "2026-02-03", kind: "answer", role: "assistant" }),
      part("hidden", "blueprint revision B", { ordinal: 3, at: "2026-02-04", scope: "life" }),
    ];
    await storeSession(pool, { transcript: transcript(id, parts), archivePath: "repeated", sourceFingerprint: "fixture", sourceBytes: 0 });
    const found = await searchSessions(reader, { query: "blueprint", exact: true, prompts_only: true }, work);
    expect(found.results.map(r => r.entry)).toEqual(["later", "earlier"]);
  });

  it("never returns life results to a work token", async () => {
    expect((await searchSessions(pool, { query: "orchid" }, work)).results).toEqual([]);
    expect((await searchSessions(pool, { query: "orchid" }, life)).results.map(row => row.id).sort()).toEqual(["session:chat", "session:root"]);
    expect((await listSessions(pool, { harness: "dross" }, work)).sessions).toEqual([]);
  });
  it("lists and searches through the reader's row security when no session is private", async () => {
    const listed = await listSessions(reader, { from: "2026-01-03T00:00:00Z", to: "2026-01-04T00:00:00Z", harness: "omp" }, work);
    expect(listed.sessions.map(row => [row.id, row.first_prompt_line])).toEqual([["session:root", "quartz deployment"], ["session:secret", expect.stringContaining("credential")]]);
    expect((await searchSessions(reader, { query: "quartz" }, work)).results.map(row => row.id).sort()).toEqual(["session:later", "session:root"]);
    expect((await searchSessions(reader, { query: "exact-identifier-247", exact: true }, work)).results[0]).toMatchObject({ id: "session:root", receipt: "session:child#tool" });
    // "_" and "%" are literal: unescaped, "exact_identifier" would match "exact-identifier".
    expect((await searchSessions(reader, { query: "exact_identifier", exact: true }, work)).results).toEqual([]);
    expect((await searchSessions(reader, { query: "exact%247", exact: true }, work)).results).toEqual([]);
  });
  it("redacts a planted key before it reaches the part table or exact results", async () => {
    const synthetic = `sk-or-v1-${"a1b2c3d4".repeat(8)}`;
    expect((await pool.query("SELECT text FROM memory.session_parts WHERE session_id='secret'")).rows[0].text).toMatch(/\[REDACTED:/);
    expect((await searchSessions(pool, { query: synthetic, exact: true }, life)).results).toEqual([]);
  });
  it("hides a private omp turn and its answer without losing the next correction in the same transcript", async () => {
    const raw = [
      { type: "session", id: "mixed", timestamp: "2026-03-02T00:00:00Z" },
      { type: "message", id: "private", message: { role: "user", attribution: "user", content: "marigold estimate" } },
      { type: "message", id: "reply", message: { role: "assistant", content: "marigold answer" } },
      { type: "message", id: "visible", message: { role: "user", attribution: "user", content: "daffodil correction" } },
    ].map(r => JSON.stringify(r)).join("\n");
    const archivePath = join(archive, "mixed.jsonl.zst");
    await writeFile(archivePath, zstdCompressSync(Buffer.from(raw)));
    const parts = [
      part("private", "marigold estimate", { at: "2026-03-02" }),
      part("reply", "marigold answer", { ordinal: 1, role: "assistant", kind: "answer", at: "2026-03-02" }),
      part("visible", "daffodil correction", { ordinal: 2, at: "2026-03-03" }),
    ];
    await storeSession(pool, { transcript: transcript("mixed", parts), archivePath, sourceFingerprint: "mixed", sourceBytes: Buffer.byteLength(raw) });
    await pool.query(`INSERT INTO memory.items(id,source,kind,thread,ext_id,at,body,hash,origin)
      VALUES ('omp:mixed:private','omp','message','mixed','mixed:private','2026-03-02','marigold estimate','test','event');
      INSERT INTO memory.private(target,by) VALUES ('omp:mixed:private','test')`);
    expect((await searchSessions(reader, { query: "marigold", prompts_only: true, exact: true }, work)).results).toEqual([]);
    expect((await searchSessions(reader, { query: "marigold" }, life)).results).toEqual([]);
    expect((await listSessions(reader, { from: "2026-03-02T00:00Z" }, work)).sessions).toMatchObject([{ first_prompt_line: "daffodil correction", prompt_count: 1 }]);
    await expect(fetchSession(reader, "session:mixed#reply", undefined, work)).rejects.toThrow("No entry");
    const page = await fetchSession(reader, "session:mixed#visible", undefined, work);
    expect(page.text).toContain("daffodil correction");
    expect(page.text).not.toContain("marigold");
  });

  it.each(["session:child", "thread:omp:root"])("hides private ancestors marked %s from list, search, fetch and reader SQL", async target => {
    await pool.query("INSERT INTO memory.private(target,by) VALUES($1,'test')", [target]);
    try {
      expect((await searchSessions(pool, { query: "heliotrope" }, life)).results).toEqual([]);
      await expect(fetchSession(pool, "session:child#tool", undefined, life)).rejects.toThrow("No session");
      expect((await listSessions(pool, { include_subagents: true }, life)).sessions.map(row => row.id)).not.toContain("session:grandchild");
      expect((await listSessions(reader, { include_subagents: true, from: "2026-01-01" }, life)).sessions.map(row => row.id)).not.toContain("session:grandchild");
      expect((await searchSessions(reader, { query: "heliotrope" }, life)).results).toEqual([]);
      expect((await searchSessions(reader, { query: "heliotrope", exact: true }, life)).results).toEqual([]);
      expect((await reader.query("SELECT session_id FROM memory.session_parts WHERE session_id IN ('child','grandchild')")).rows).toEqual([]);
      expect((await reader.query("SELECT session_id FROM memory.session_parts WHERE text ||| 'heliotrope'")).rows).toEqual([]);
      expect((await reader.query("SELECT session_id FROM memory.session_parts_containing('heliotrope')")).rows).toEqual([]);
      // A pattern ending in an escape errors only when a row matches what precedes it, which would test hidden text.
      expect((await reader.query("SELECT session_id FROM memory.session_parts_containing($1)", ["%heliotrope disc\\"])).rows).toEqual([]);
    } finally { await pool.query("DELETE FROM memory.private WHERE target=$1", [target]); }
  });
  it("fetches full answers at the exact entry from the archive after the source is gone", async () => {
    const raw = [
      { type: "session", id: "root", cwd: "/synthetic/project", timestamp: "2026-01-01T00:00:00Z" },
      { type: "message", id: "full", timestamp: "2026-01-03T12:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "A complete archived answer." }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(join(archive, "root.jsonl.zst"), zstdCompressSync(Buffer.from(raw)));
    const found = await fetchSession(pool, "session:root", undefined, work);
    expect(found.text).toContain("A complete archived answer.");
    const pointer = found.entries[0]!;
    expect((await fetchSession(pool, pointer, undefined, work)).text).toContain("A complete archived answer.");
    await expect(fetchSession(pool, "session:root#absent", undefined, work)).rejects.toThrow("No entry");
    for (const page of [-1, 0.5, 1]) await expect(fetchSession(pool, "session:root", page, work)).rejects.toBeInstanceOf(SessionPageError);
  });
  it("reads the new head when ingest pruned the version a fetch had just selected", async () => {
    const named = join(archive, "root.jsonl.zst"), next = join(archive, "root-next.jsonl.zst"), pruned = join(archive, "root-pruned");
    const raw = [
      { type: "session", id: "root", cwd: "/synthetic/project", timestamp: "2026-01-01T00:00:00Z" },
      { type: "message", id: "full", timestamp: "2026-01-03T12:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "A complete archived answer." }] } },
      { type: "message", id: "more", timestamp: "2026-01-03T12:01:00Z", message: { role: "assistant", content: [{ type: "text", text: "A later answer." }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    await writeFile(next, zstdCompressSync(Buffer.from(raw)));
    let raced = false;
    const racing = { query: async (...args: Parameters<pg.Pool["query"]>) => {
      const result = await (pool.query as (...each: unknown[]) => Promise<unknown>)(...args);
      if (!raced) {
        raced = true;
        await pool.query("UPDATE memory.sessions SET archive_path=$1 WHERE id='root'", [next]);
        await rename(named, pruned);
      }
      return result;
    } } as unknown as pg.Pool;
    try {
      expect((await fetchSession(racing, "session:root", undefined, work)).text).toContain("A later answer.");
    } finally {
      await rename(pruned, named);
      await pool.query("UPDATE memory.sessions SET archive_path=$1 WHERE id='root'", [named]);
    }
  });
  it("opens the whole matching receipt even when its header just fits on the preceding page", async () => {
    const ompRoot = join(archive, "page-boundary");
    await mkdir(ompRoot);
    const text = "Build log\n" + "界".repeat(500) + "\ncompiler diagnostic";
    await writeFile(join(ompRoot, "build.jsonl"), [
      { type: "session", id: "build" },
      { type: "message", id: "previous", message: { role: "assistant", content: "x".repeat(8100) } },
      { type: "message", id: "log", message: { role: "toolResult", toolName: "bash", content: text } },
    ].map(row => JSON.stringify(row)).join("\n"));
    await ingestSessions(pool, { ompRoot, archiveRoot: join(archive, "page-archive") });
    const hit = (await searchSessions(reader, { query: "compiler diagnostic", exact: true }, work)).results[0]!;
    const page = await fetchSession(reader, hit.receipt, undefined, work);
    expect(page.text).toContain(text);
    expect((await fetchSession(reader, hit.receipt, page.page, work)).text).toBe(page.text);
    expect(page.page).toBeGreaterThan(0);
    const previous = await fetchSession(reader, hit.receipt, page.page - 1, work);
    expect(previous.text).toContain("x".repeat(8100));
    expect(previous.entries).not.toContain(hit.receipt);
  });

  it("bug: Apple Notes and Monarch replies in a coding session were work-searchable; they are life, and a rebuild projects stored sessions again", async () => {
    const ompRoot = join(archive, "life-apps");
    await mkdir(ompRoot);
    await writeFile(join(ompRoot, "apps.jsonl"), [
      { type: "session", id: "apps" },
      { type: "message", id: "ask", message: { role: "user", content: "check the subscription charge" } },
      { type: "message", id: "calls", message: { role: "assistant", content: [
        { type: "toolCall", id: "bank", name: "mcp__executor_call", arguments: { calls: [{ path: "tools.monarch.transactions", input: { start_date: "2026-01-01" } }] } },
        { type: "toolCall", id: "note", name: "eval", arguments: { code: 'await tool.mcp__executor_execute({code: "return await tools[\\"apple-notes\\"].get_note({id: 1})"})' } },
        { type: "toolCall", id: "file", name: "read", arguments: { path: "src/connectors/monarch.ts" } },
      ] } },
      { type: "message", id: "bank-result", message: { role: "toolResult", toolCallId: "bank", content: "Charge of $23.40 at sapphire-merchant" } },
      { type: "message", id: "note-result", message: { role: "toolResult", toolCallId: "note", content: "Packing list: tangerine-passport" } },
      { type: "message", id: "file-result", message: { role: "toolResult", toolCallId: "file", content: 'connector source cobalt-window, run with --secret "kT9 zQ2v Lm4n"' } },
    ].map(row => JSON.stringify(row)).join("\n"));
    await ingestSessions(pool, { ompRoot, archiveRoot: join(archive, "apps-archive") });
    const found = async (query: string, access: { life: boolean }) => (await searchSessions(reader, { query, exact: true }, access)).results.map(hit => hit.receipt);
    const replies = async () => [await found("sapphire-merchant", work), await found("tangerine-passport", work), await found("sapphire-merchant", life), await found("cobalt-window", work)];
    const expected = [[], [], ["session:apps#bank-result"], ["session:apps#file-result"]];
    expect(await replies()).toEqual(expected);

    // as an older parser and redactor stored it: every part work, the flag's value in the clear
    await pool.query(`UPDATE memory.session_parts SET scope = 'work', text = replace(text, '[REDACTED', 'kT9 zQ2v Lm4n [REDACTED') WHERE session_id = 'apps'`);
    expect((await replies())[0]).toEqual(["session:apps#bank-result"]);
    expect(await rebuildSessions(pool)).toBe(1);
    expect(await replies()).toEqual(expected);
    expect((await pool.query("SELECT count(*)::int AS n FROM memory.session_parts WHERE text LIKE '%kT9%'")).rows[0].n).toBe(0);
  });

  it("keeps nested worker results under their real parent, including copies and unchanged old sessions", async () => {
    const ompRoot = join(archive, "workers");
    const folder = join(ompRoot, "2026-01-03_buildtask");
    await mkdir(join(folder, "Lookup"), { recursive: true });
    const parent = join(folder, "Lookup.jsonl");
    const write = (path: string, id: string, parentSession?: string) => writeFile(path, [
      { type: "session", id, parentSession },
      { type: "message", id: "result", message: { role: "assistant", content: `Output from ${id}` } },
    ].map(row => JSON.stringify(row)).join("\n"));
    await write(`${folder}.jsonl`, "buildtask");
    await write(parent, "worker-id", `${folder}.jsonl`);
    await write(join(folder, "Lookup", "Lookup.Source.jsonl"), "nested-source", parent);
    await write(join(folder, "Lookup", "Lookup.More.jsonl"), "nested-more");
    await write(join(folder, "Copy.jsonl"), "worker-id", `${folder}.jsonl`);
    const options = { ompRoot, archiveRoot: join(archive, "worker-archive") };
    await ingestSessions(pool, options);
    const query = { query: "Output from nested-", exact: true };
    const results = async () => (await searchSessions(reader, query, work)).results;
    expect(await results()).toMatchObject([{ id: "session:buildtask" }]);
    expect((await fetchSession(reader, "session:nested-source#result", undefined, work)).metadata.parent).toBe("session:worker-id");

    // Old catalogs kept a filename stem for explicit pointers and skipped a level for implicit ones.
    await pool.query(`UPDATE memory.sessions SET parent_id='Lookup', root_id=id, ancestor_ids=ARRAY[id] WHERE id='nested-source';
      UPDATE memory.sessions SET parent_id='buildtask', ancestor_ids=ARRAY[id,'buildtask'] WHERE id='nested-more'`);
    expect(await ingestSessions(pool, options)).toBe(0);
    expect(await results()).toMatchObject([{ id: "session:buildtask" }]);
    await pool.query("INSERT INTO memory.private(target,by) VALUES ('session:worker-id','test')");
    try {
      expect(await results()).toEqual([]);
      await expect(fetchSession(reader, "session:nested-more#result", undefined, work)).rejects.toThrow("No session");
    } finally { await pool.query("DELETE FROM memory.private WHERE target='session:worker-id'"); }
  });

  it("opens a tool-result receipt beyond its first line so the matching evidence can be cited", async () => {
    const text = "Command completed\nEvidence: turquoise-boundary";
    const raw = [
      { type: "session", id: "receipt", timestamp: "2026-01-03T12:00:00Z" },
      { type: "message", id: "output", timestamp: "2026-01-03T12:00:00Z", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text }] } },
    ].map(row => JSON.stringify(row)).join("\n") + "\n";
    const archivePath = join(archive, "receipt.jsonl.zst");
    await writeFile(archivePath, zstdCompressSync(Buffer.from(raw)));
    await storeSession(pool, { transcript: transcript("receipt", [part("output", text, { kind: "tool_result", role: "toolResult", tool: "bash" })]), archivePath, sourceFingerprint: "receipt", sourceBytes: Buffer.byteLength(raw) });
    const hit = (await searchSessions(pool, { query: "turquoise-boundary", exact: true }, work)).results[0]!;
    expect((await fetchSession(pool, hit.receipt, undefined, work)).text).toContain("Evidence: turquoise-boundary");
    expect((await fetchSession(pool, hit.id, undefined, work)).text).not.toContain("Evidence: turquoise-boundary");
  });

  it("continues past a rejected source, retries it later, and skips unchanged duplicate copies", async () => {
    const sourceRoot = join(archive, "sources"), archiveRoot = join(archive, "retained");
    for (const folder of ["one", "two"]) await mkdir(join(sourceRoot, folder), { recursive: true });
    const raw = (id: string) => JSON.stringify({ type: "session", id, timestamp: "2026-01-03T12:00:00Z" }) + "\n" +
      JSON.stringify({ type: "message", id: "entry", timestamp: "2026-01-03T12:00:00Z", message: { role: "user", attribution: "user", content: [{ type: "text", text: `material ${id}` }] } }) + "\n";
    for (const id of ["before-rejection", "rejected", "after-rejection"]) await writeFile(join(sourceRoot, "one", `${id}.jsonl`), raw(id));
    await writeFile(join(sourceRoot, "two", "before-rejection.jsonl"), raw("before-rejection"));
    await pool.query(`CREATE FUNCTION memory.reject_session() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id='rejected' THEN RAISE EXCEPTION 'fixture rejection'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_session BEFORE INSERT ON memory.sessions FOR EACH ROW EXECUTE FUNCTION memory.reject_session()`);
    try {
      await expect(ingestSessions(pool, { archiveRoot, ompRoot: sourceRoot })).rejects.toThrow("1 session sources failed; 2 projected");
      expect((await pool.query("SELECT id FROM memory.sessions WHERE id IN ('before-rejection','after-rejection') ORDER BY id")).rows).toEqual([{ id: "after-rejection" }, { id: "before-rejection" }]);
      expect((await pool.query("SELECT last_error FROM brain.cursors WHERE source='sessions'")).rows[0].last_error).toContain("1 session sources failed");
    } finally { await pool.query("DROP TRIGGER reject_session ON memory.sessions; DROP FUNCTION memory.reject_session()"); }
    expect(await ingestSessions(pool, { archiveRoot, ompRoot: sourceRoot })).toBe(1);
    expect(await ingestSessions(pool, { archiveRoot, ompRoot: sourceRoot })).toBe(0);
    expect((await pool.query("SELECT last_error FROM brain.cursors WHERE source='sessions'")).rows[0].last_error).toBeNull();
  });
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("months-wide session windows", () => {
  const sessions = 5000;
  let pool: pg.Pool, reader: pg.Pool, url: string;
  beforeAll(async () => {
    ({ pool, url } = await freshDatabase("session_wide"));
    // The live reader's statement timeout: per-session probes into session_parts once ran wide windows past it.
    reader = new pg.Pool({ connectionString: url, options: "-c role=memory_reader -c statement_timeout=15s" });
    await pool.query(`INSERT INTO memory.sessions (id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,cwd,project,title,started,ended,scope,prompt_count,part_count)
      SELECT 'wide-'||i,'wide-'||i,'omp','/synthetic/wide-'||i,'/synthetic/wide-'||i||'.jsonl.zst','fixture',0,'/synthetic/wide','wide','wide '||i,
        timestamptz '2026-08-01T12:00:00Z' + i * interval '20 minutes', timestamptz '2026-08-01T12:12:00Z' + i * interval '20 minutes','work',3,13
      FROM generate_series(1,$1) i`, [sessions]);
    await pool.query(`INSERT INTO memory.session_parts (session_id,entry,ordinal,at,role,kind,scope,text)
      SELECT 'wide-'||i,'e'||o,o,timestamptz '2026-08-01T12:00:00Z' + i * interval '20 minutes' + o * interval '1 minute',
        CASE WHEN o % 6 = 0 THEN 'user' ELSE 'toolResult' END, CASE WHEN o % 6 = 0 THEN 'prompt' ELSE 'tool_result' END,'work',
        'wide '||i||' part '||o||E'\\nsecond line'
      FROM generate_series(1,$1) i, generate_series(0,12) o`, [sessions]);
    await pool.query("ANALYZE memory.sessions; ANALYZE memory.session_parts");
  }, 120_000);
  afterAll(async () => { await reader?.end(); await pool?.end(); });

  it.each([{ harness: "omp" as const }, {}, { include_subagents: true }])("lists every session of a four-month window as the reader (%o)", async filters => {
    const found = await listSessions(reader, { from: "2026-08-01", to: "2026-12-11", ...filters }, { life: false });
    expect(found.count).toBe(sessions);
    expect(found.sessions[0]).toMatchObject({ id: "session:wide-1", first_prompt_line: "wide 1 part 0",
      first_prompt: new Date("2026-08-01T12:20:00Z"), last_prompt: new Date("2026-08-01T12:32:00Z") });
  }, 60_000);
  // Asking each session for a part in the window read all the parts of long sessions outside it: 12 s live over a history
  // of 2.1M parts. 200 sessions of 400 parts end before the window, and ten of them were picked up again inside it. The
  // test counts parts read, which a busy machine doesn't change.
  it.each([{ to: "2026-09-29T00:00:00Z" }, {}])("bug: a window with subagents read every part of the long sessions outside it (%o)", async end => {
    await pool.query(`INSERT INTO memory.sessions (id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,project,started,ended,scope,prompt_count,part_count)
      SELECT 'long-'||i,'long-'||i,'omp','/synthetic/long-'||i,'/synthetic/long-'||i||'.jsonl.zst','fixture',0,'long',
        timestamptz '2026-06-01T00:00:00Z' + i * interval '1 minute',timestamptz '2026-06-02T00:00:00Z','work',0,400
      FROM generate_series(1,200) i ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO memory.session_parts (session_id,entry,ordinal,at,role,kind,scope,text)
      SELECT 'long-'||i,'e'||o,o,CASE WHEN o=400 AND i<=10 THEN timestamptz '2026-09-26T00:00:00Z' ELSE timestamptz '2026-06-01T00:00:00Z' + o * interval '1 minute' END,
        'toolResult','tool_result','work',repeat('output ',100)
      FROM generate_series(1,200) i, generate_series(1,400) o ON CONFLICT DO NOTHING`);
    await pool.query("ANALYZE memory.sessions; ANALYZE memory.session_parts");
    const client = await reader.connect();
    const partsRead = async () => (await client.query(`SELECT (seq_tup_read+idx_tup_fetch)::int AS read
      FROM pg_stat_xact_user_tables WHERE relid='memory.session_parts'::regclass`)).rows[0].read as number;
    try {
      await client.query("BEGIN");
      const before = await partsRead();
      const found = await listSessions(client as unknown as pg.Pool, { from: "2026-09-25T00:00:00Z", ...end, project: "long", include_subagents: true }, { life: false });
      expect(found.sessions.map(session => session.id)).toEqual(Array.from({ length: 10 }, (_, i) => `session:long-${i + 1}`));
      expect(await partsRead() - before).toBeLessThan(200);
    } finally { await client.query("ROLLBACK"); client.release(); }
  }, 60_000);
  // Every part holds "part", as a common word is in ~100k live parts. The match ran over every part before the prompt and
  // window filters, and the planner, estimating one match, checked each against the eligible session list in a nested
  // loop: 15 s live for exact "limit" with prompts_only and a window. On these 65k parts that took 5 s, the fix 0.1 s,
  // so this reader's timeout is 1 s.
  it.each([
    [{ prompts_only: true }, ["wide-5000#e12", "wide-5000#e6", "wide-5000#e0", "wide-4999#e12"]],
    [{}, ["wide-5000#e12", "wide-4999#e12", "wide-4998#e12", "wide-4997#e12"]],
    [{ prompts_only: true, to: "2026-09-01T00:00:00Z" }, ["wide-2195#e12", "wide-2195#e6", "wide-2195#e0", "wide-2194#e12"]],
  ])("bug: exact search for a word in every part ran past the timeout (%o)", async (filters, newest) => {
    const quick = new pg.Pool({ connectionString: url, options: "-c role=memory_reader -c statement_timeout=1s" });
    try {
      const found = await searchSessions(quick, { query: "part", exact: true, from: "2026-08-01", to: "2026-12-11", limit: 4, ...filters }, { life: false });
      expect(found.results.map(hit => hit.receipt)).toEqual(newest.map(receipt => `session:${receipt}`));
    } finally { await quick.end(); }
  }, 60_000);
  // The ranking sort carried each part's text, so a query thousands of long parts match filled work_mem before the sort
  // could keep only the best, and every match went to temp files: 0.9 GB for one search, tens of GB for a few hundred.
  it.each([{}, { prompts_only: true }])("bug: a word search over many long parts wrote them all to temp files (%o)", async filters => {
    await pool.query(`INSERT INTO memory.session_parts (session_id,entry,ordinal,at,role,kind,scope,text)
      SELECT 'wide-'||(1+n%2),'long'||n,100+n,timestamptz '2026-08-02T12:00:00Z','user','prompt','work',
        'lengthy '||(SELECT string_agg(md5(n||':'||k),' ') FROM generate_series(1,50) k)
      FROM generate_series(1,5000) n ON CONFLICT DO NOTHING`);
    const frugal = new pg.Pool({ connectionString: url, options: "-c temp_file_limit=0 -c role=memory_reader" });
    try {
      const { results } = await searchSessions(frugal, { query: "lengthy", limit: 30, ...filters }, { life: false });
      expect(new Set(results.map(hit => hit.id))).toEqual(new Set(["session:wide-1", "session:wide-2"]));
    } finally { await frugal.end(); }
  }, 60_000);
});
