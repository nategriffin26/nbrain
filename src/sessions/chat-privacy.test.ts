import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveCitations } from "../memory/citations.js";
import { read, search } from "../memory/search.js";
import { freshDatabase, schemaSql } from "../testdb.js";
import { fetchSession, listSessions, searchSessions } from "./search.js";
import { parseSession } from "./sources.js";
import { ingestSessions, storeSession } from "./store.js";

const life = { life: true };
const agent = { name: "helper", signer: "helper", scopes: ["life" as const] };
const receipts = ["owner", "another", "reply", "reply:1:call:0", "reply:1:result:0", "card:0:answer", "retry"];
const pointer = (entry: string) => `session:dr:thread#${entry}`;
const stamp = "2026-12-01T13:20:41.002";
function archive(runId: string) {
  const message = (id: string, run: string, role: string, blocks: unknown[]) => ({ type: "message", row: {
    id, runId: run, role, trigger: "user", createdAt: stamp, blocks,
  } });
  const text = (text: string) => ({ kind: "text", text });
  return Buffer.from([
    { type: "thread", row: { id: "thread" } },
    message("owner", runId, "user", [text("winterberry one")]),
    message("other", "public", "user", [text("carnation correction")]),
    message("another", runId, "user", [text("winterberry two")]),
    message("reply", runId, "bot", [text("winterberry three"), { kind: "steps", calls: [{ tool: "read", input: "winterberry four", note: "winterberry five" }] }]),
    message("card", runId, "bot", [{ kind: "ask", text: "winterberry six", actions: [], answer: "winterberry seven" }]),
    message("retry", "retry", "bot", [text("winterberry retry")]),
    message("silent", runId, "user", []),
  ].map(row => JSON.stringify(row)).join("\n"));
}
/** One day of tool traces, keyed by run as optmem keys them. */
function trace(admissions: { key: string; kind: string; text: string }[], day = "2026-12-01") {
  return Buffer.from([
    { type: "trace", row: { thread: "thread", day } },
    ...admissions.map(row => ({ type: "admission", row: { ...row, date: `${stamp}Z` } })),
  ].map(row => JSON.stringify(row)).join("\n"));
}
/** A shell call and its result per run. */
const shells = (runs: Record<string, string>) => Object.entries(runs).flatMap(([runId, words]) => [
  { key: `run:${runId}:a:1:tool:t1`, kind: "tool", text: `shell {"command":"${words} call"}` },
  { key: `run:${runId}:a:2:t1`, kind: "echo", text: `${words} result` },
]);

describe.runIf(!!process.env.TEST_DATABASE_URL)("chat privacy", () => {
  let pool: pg.Pool, reader: pg.Pool, dir: string;
  async function save(run: string) {
    const raw = archive(run);
    const archivePath = join(dir, `${run}.jsonl.zst`);
    await writeFile(archivePath, zstdCompressSync(raw));
    await storeSession(pool, { transcript: parseSession(raw, "dross", "rakazo:threads/thread")!, archivePath, sourceBytes: raw.length, sourceFingerprint: run });
  }
  async function saveTrace(admissions: { key: string; kind: string; text: string }[], day = "2026-12-01") {
    const raw = trace(admissions, day);
    const archivePath = join(dir, `trace-${day}-${admissions.length}.jsonl.zst`);
    await writeFile(archivePath, zstdCompressSync(raw));
    await storeSession(pool, { transcript: parseSession(raw, "dross", `/optmem/thread/admissions.jsonl#${day}`)!, archivePath, sourceBytes: raw.length, sourceFingerprint: archivePath });
  }
  beforeEach(async () => {
    const db = await freshDatabase("private_chat");
    pool = db.pool;
    reader = new pg.Pool({ connectionString: db.url, options: "-c role=memory_reader" });
    dir = await mkdtemp(join(tmpdir(), "chat-privacy-"));
    await pool.query(`CREATE TABLE public.messages (id text, "threadId" text, "runId" text);
      CREATE TABLE public.runs (id text, "threadId" text, "sourceMessageId" text);
      INSERT INTO public.messages VALUES ('owner','thread','original'), ('future','thread','original');
      INSERT INTO public.runs VALUES ('retry','thread','owner');
      INSERT INTO memory.private(target,by) VALUES ('chat:turn:original','test')`);
    await save("original");
    await saveTrace(shells({ original: "winterberry trace" }));
  });
  afterEach(async () => { await reader?.end(); await pool?.end(); if (dir) await rm(dir, { recursive: true, force: true }); });

  it("bug: the first session mark had every reader's statement read the marks once per session (0.3 s each, live)", async () => {
    await pool.query(`INSERT INTO memory.sessions(id,root_id,ancestor_ids,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count)
      SELECT 's'||n,'s'||(n-n%3),ARRAY['s'||(n-n%3),'s'||n],'omp','p'||n,'','',0,'work',0,0 FROM generate_series(3,302) n`);
    await pool.query(`INSERT INTO memory.items(id,source,ext_id,kind,at,body,hash,origin,meta) VALUES
        ('page','pages-helper','page','page','2026-12-01','lily','hash','page','{"citations":["gmail:lily"]}');
      INSERT INTO memory.private(target,by) VALUES ('session:s3','test')`);
    const client = await pool.connect();
    const scans = async () => new Map((await client.query("SELECT relname, seq_scan + coalesce(idx_scan, 0) AS n FROM pg_stat_xact_user_tables WHERE relname IN ('private','messages')")).rows.map(row => [row.relname, Number(row.n)]));
    try {
      for (const read of ["memory.items", "memory.sessions", "memory.session_parts"]) {
        await client.query("BEGIN; SET LOCAL ROLE memory_reader");
        const before = await scans();
        await client.query(`SELECT count(*) FROM ${read}`);
        const after = await scans();
        await client.query("ROLLBACK");
        // a fixed number of passes over the marks, and one over the chats, however many sessions there are
        expect(after.get("private")! - (before.get("private") ?? 0), read).toBeLessThan(100);
        expect((after.get("messages") ?? 0) - (before.get("messages") ?? 0), read).toBeLessThan(2);
      }
    } finally { client.release(); }
    expect((await reader.query("SELECT id FROM memory.sessions WHERE harness='omp' AND id IN ('s3','s4','s5','s6') ORDER BY id")).rows).toEqual([{ id: "s6" }]);
  });

  it("protects every prompt, answer, card and subentry of an early-marked run, not the intervening correction", async () => {
    for (const db of [pool, reader]) {
      for (const exact of [true, false]) expect((await searchSessions(db, { query: "winterberry", exact }, life)).results).toEqual([]);
      expect((await listSessions(db, { from: "2026-11-30" }, life)).sessions).toMatchObject([{ first_prompt_line: "carnation correction", prompt_count: 1 }]);
      await expect(fetchSession(db, pointer("reply"), undefined, life)).rejects.toThrow("No entry");
      const page = await fetchSession(db, pointer("other"), undefined, life);
      expect(page.text).toContain("carnation correction");
      expect(page.text).not.toContain("winterberry");
      const states = await resolveCitations(db, agent, [...receipts, "other"].map(entry => ({ id: pointer(entry) })));
      expect(states.map(row => row.state)).toEqual([...receipts.map(() => "unavailable"), "evidence"]);
    }
    expect((await reader.query("SELECT entry FROM memory.session_parts")).rows).toEqual([{ entry: "other" }]);
    expect((await reader.query("SELECT * FROM memory.session_parts_containing('winterberry')")).rows).toEqual([]);
    expect((await pool.query("SELECT message_id FROM memory.hidden_chat() WHERE message_id='future'")).rows).toHaveLength(1);
  });

  it("bug: a run's tool calls stayed searchable after the run was marked private; every mark that reaches the run hides them, and only them", async () => {
    await saveTrace(shells({ original: "winterberry trace", public: "carnation trace" }));
    const visible = async () => (await reader.query("SELECT entry FROM memory.session_parts WHERE session_id LIKE 'dr:thread@%' ORDER BY entry")).rows.map(row => row.entry);
    expect(await visible()).toEqual(["public:a:1:tool:t1", "public:a:2:t1"]);
    expect((await searchSessions(reader, { query: "carnation trace result", exact: true }, life)).results).toHaveLength(1);
    await pool.query("DELETE FROM memory.private");
    expect(await visible()).toEqual(["original:a:1:tool:t1", "original:a:2:t1", "public:a:1:tool:t1", "public:a:2:t1"]);
    for (const target of ["session:dr:thread#reply", "session:dr:thread@2026-12-01#original:a:1:tool:t1", "chat:turn:original"]) {
      await pool.query("INSERT INTO memory.private(target,by) VALUES ($1,'test')", [target]);
      expect(await visible()).toEqual(["public:a:1:tool:t1", "public:a:2:t1"]);
      expect((await searchSessions(reader, { query: "winterberry trace", exact: true }, life)).results).toEqual([]);
      // A mark on the trace receipt reaches the run's messages too.
      await expect(fetchSession(reader, pointer("reply"), undefined, life)).rejects.toThrow("No entry");
      await pool.query("DELETE FROM memory.private WHERE target=$1", [target]);
    }
    await pool.query("INSERT INTO memory.private(target,by) VALUES ('session:dr:thread','test')");
    expect(await visible()).toEqual([]);
  });

  it("bug: a private text copied into another run's tool result stayed readable; a result keeps only the ids it named and hides while any is private", async () => {
    await pool.query("DELETE FROM memory.private");
    await pool.query("INSERT INTO memory.items(id,source,ext_id,kind,thread,at,body,hash,origin) VALUES ('imessage:42','imessage','42','message','chat7',now(),'sorrel words','v','event')");
    const named = JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ results: [{ id: "imessage:42", chunk: "imessage:42#0", quote: "sorrel words" }, { id: "gmail:9" }] }) }] });
    await saveTrace([
      { key: "run:public:a:1:tool:t1", kind: "tool", text: 'brain_search {"query":"plants"}' },
      { key: "run:public:a:2:t1", kind: "echo", text: named },
      { key: "run:public:a:3:tool:t2", kind: "tool", text: 'connectors_execute_tool {"tool":"apple-messages.get_history"}' },
      { key: "run:public:a:4:t2", kind: "echo", text: "sorrel words" },
    ], "2026-12-02");
    const result = "session:dr:thread@2026-12-02#public:a:2:t1";
    expect((await reader.query("SELECT count(*)::int AS n FROM memory.session_parts WHERE text LIKE '%sorrel%'")).rows[0].n).toBe(0);
    expect((await searchSessions(reader, { query: "imessage:42", exact: true }, life)).results.map(hit => hit.receipt)).toEqual([result]);
    // Marks added after the result was stored, on the item or on its thread.
    for (const target of ["imessage:42", "thread:imessage:chat7"]) {
      await pool.query("INSERT INTO memory.private(target,by) VALUES ($1,'test')", [target]);
      for (const db of [pool, reader]) {
        expect((await searchSessions(db, { query: "gmail:9", exact: true }, life)).results).toEqual([]);
        await expect(fetchSession(db, result, undefined, life)).rejects.toThrow("No entry");
      }
      expect((await reader.query("SELECT entry FROM memory.session_parts WHERE session_id='dr:thread@2026-12-02' ORDER BY entry")).rows.map(row => row.entry))
        .toEqual(["public:a:1:tool:t1", "public:a:3:tool:t2", "public:a:4:t2"]);
      await pool.query("DELETE FROM memory.private WHERE target=$1", [target]);
    }
    expect((await fetchSession(reader, result, undefined, life)).text).toContain("Ids returned: imessage:42 gmail:9");
  });

  it("never opens a session-marked raw chat copy or chunk in SQL or an explicit life search, but keeps ordinary item access", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,ext_id,kind,thread,at,body,hash,origin,meta)
      VALUES ('chat:turn:original','chat','turn:original','message','thread',now(),'forsythia raw','v','event','{}'),
             ('legacy','chat','legacy','message','thread',now(),'forsythia alias','v','context','{"runId":"original"}'),
             ('chat:turn:ok','chat','turn:ok','message','thread',now()+interval '1 hour','juniper','v','event','{}');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
        SELECT id,0,0,length(body),'','','',body,'fixture',array_fill(1::real,ARRAY[1024])::halfvec FROM memory.items`);
    const access = { life: true, private: true };
    try {
      expect((await read(reader, "chat:turn:original", undefined, access)).text).toBe("forsythia raw");
      for (const target of [pointer("owner"), "session:dr:thread"]) {
        await pool.query("INSERT INTO memory.private(target,by) VALUES ($1,'test')", [target]);
        try {
          for (const db of [pool, reader]) {
            for (const id of ["chat:turn:original", "legacy#0"]) await expect(read(db, id, undefined, access)).rejects.toThrow("Nothing in memory");
            expect((await search(db, { query: "forsythia", exact: true, private: true })).results).toEqual([]);
          }
          expect((await reader.query("SELECT body FROM memory.items WHERE body LIKE 'forsythia%'")).rows).toEqual([]);
          expect((await reader.query("SELECT text FROM memory.chunks WHERE text ||| 'forsythia'")).rows).toEqual([]);
          if (target.includes("#")) expect(JSON.stringify(await read(reader, "chat:turn:ok", undefined, access))).not.toContain("forsythia");
        } finally { await pool.query("DELETE FROM memory.private WHERE target=$1", [target]); }
      }
      expect((await read(reader, "legacy#0", undefined, access)).text).toBe("forsythia alias");
    } finally { await pool.query("DELETE FROM memory.items"); }
  });

  it("recovers unchanged historical archives, retains links after a reassignment, and respects each original mark independently", async () => {
    await pool.query("UPDATE memory.sessions SET chat_runs=NULL");
    expect((await searchSessions(reader, { query: "winterberry", exact: true }, life)).results).toEqual([]);
    await pool.query(await schemaSql());
    await ingestSessions(pool, { archiveRoot: dir, drossPool: pool });
    await pool.query("DROP TABLE public.messages, public.runs");
    await save("reassigned");
    await save("reassigned");
    const { rows: [links] } = await pool.query("SELECT chat_runs FROM memory.sessions WHERE id='dr:thread'");
    expect(links.chat_runs.owner.sort()).toEqual(["original", "reassigned", "retry"]);
    expect(links.chat_runs.silent.sort()).toEqual(["original", "reassigned"]);
    expect((await searchSessions(reader, { query: "winterberry" }, life)).results).toEqual([]);
    await pool.query(`INSERT INTO memory.items(id,source,ext_id,kind,thread,at,body,hash,origin) VALUES
      ('chat:turn:reassigned','chat','turn:reassigned','message','thread',now(),'winterberry','v','event'),
      ('chat:turn:public','chat','turn:public','message','thread',now()+interval '1 day','carnation','v','event')`);
    await expect(read(reader, "chat:turn:reassigned")).rejects.toThrow("Nothing in memory");
    expect(JSON.stringify(await read(reader, "chat:turn:public"))).not.toContain("winterberry");
    for (const target of ["session:dr:thread#owner", "card:card", "chat:reply", "session:dr:thread", "thread:chat:thread"]) {
      await pool.query("INSERT INTO memory.private(target,by) VALUES ($1,'test')", [target]);
      await pool.query("DELETE FROM memory.private WHERE target='chat:turn:original'");
      expect((await search(reader, { query: "winterberry", exact: true })).results).toEqual([]);
      expect((await searchSessions(reader, { query: "winterberry", exact: true }, life)).results).toEqual([]);
      expect(await resolveCitations(reader, agent, [{ id: "chat:turn:reassigned" }, { id: pointer("reply") }])).toEqual([{ state: "unavailable" }, { state: "unavailable" }]);
      await pool.query("DELETE FROM memory.private WHERE target=$1", [target]);
      expect((await searchSessions(reader, { query: "winterberry", exact: true }, life)).results).toHaveLength(1);
      expect((await read(reader, "chat:turn:reassigned")).text).toBe("winterberry");
    }
  });
});
