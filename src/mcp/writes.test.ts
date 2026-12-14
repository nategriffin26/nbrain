import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, schemaSql } from "../testdb.js";
import { type Agent, type Call, ScopeError } from "./types.js";
import { privateTarget, WRITE_TOOLS } from "./writes.js";

const work: Agent = { name: "omp", scopes: ["work", "write"], signer: "omp" };
const life: Agent = { name: "bot", scopes: ["life", "write"], signer: "bot" };
const text = { source: "imessage", thread: "chat42" };

describe("privateTarget", () => {
  it("refuses an item outside the token's scope exactly as one that does not exist, so a refusal reveals nothing", () => {
    const refusal = (item: typeof text | undefined) => { try { privateTarget(work, "imessage:1", item, false); } catch (error) { return error; } };
    const outOfScope = refusal(text), missing = refusal(undefined);
    expect(outOfScope).toBeInstanceOf(ScopeError);
    expect((outOfScope as Error).message).toBe((missing as Error).message);
  });

  it("refuses a token that may read nothing", () => {
    expect(() => privateTarget({ name: "w", scopes: ["write"], signer: "w" }, "x:1", { source: "x", thread: null }, false)).toThrow(ScopeError);
  });

  it("marks the item itself when the token may open it", () => {
    expect(privateTarget(life, "imessage:1", text, false)).toBe("imessage:1");
    expect(privateTarget(work, "x:9", { source: "x", thread: null }, false)).toBe("x:9");
  });

  it("marks the whole thread as thread:<source>:<thread>", () => {
    expect(privateTarget(life, "imessage:1", text, true)).toBe("thread:imessage:chat42");
  });

  it("refuses thread: true for an item with no thread instead of storing a target that matches nothing", () => {
    expect(() => privateTarget(life, "gmail:7", { source: "gmail", thread: null }, true)).toThrow(ScopeError);
  });
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("memory_writer's grants", () => {
  let admin: pg.Pool, writer: pg.Pool, reader: pg.Pool;
  beforeAll(async () => {
    const db = await freshDatabase("writes");
    admin = db.pool;
    // as the live install had it: memory_writer made a member of memory_reader
    await admin.query("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'memory_writer') THEN CREATE ROLE memory_writer NOLOGIN; END IF; END $$");
    await admin.query("GRANT memory_reader TO memory_writer");
    // and the grants the retired remember, correct and library_mark tools needed, with the corrections table and card
    // status columns an install from before them has
    await admin.query("GRANT INSERT ON memory.items, memory.chunks TO memory_writer");
    await admin.query("CREATE TABLE memory.corrections (id bigserial primary key, target text, text text not null, by text not null, at timestamptz not null default now())");
    await admin.query("GRANT INSERT ON memory.corrections TO memory_writer; GRANT USAGE ON SEQUENCE memory.corrections_id_seq TO memory_writer");
    await admin.query("ALTER TABLE memory.cards ADD COLUMN status text, ADD COLUMN status_note text, ADD COLUMN status_by text, ADD COLUMN status_at timestamptz");
    await admin.query("GRANT SELECT (id), UPDATE (status, status_note, status_by, status_at, updated_at) ON memory.cards TO memory_writer");
    await admin.query(await schemaSql());
    writer = new pg.Pool({ connectionString: db.url, options: "-c role=memory_writer" });
    reader = new pg.Pool({ connectionString: db.url, options: "-c role=memory_reader" });
  }, 60_000);
  afterAll(async () => { await Promise.all([writer?.end(), reader?.end(), admin?.end()]); });

  it("bug: memory_writer inherited memory_reader and could read every item, and kept the grants remember, correct and library_mark needed; it has none of them, and every write works on its own grants", async () => {
    expect((await admin.query("SELECT pg_has_role('memory_writer', 'memory_reader', 'MEMBER') AS member, has_table_privilege('memory_writer', 'memory.items', 'SELECT') AS reads, has_table_privilege('memory_writer', 'memory.items', 'INSERT') AS inserts, has_any_column_privilege('memory_writer', 'memory.cards', 'SELECT, UPDATE') AS cards, has_table_privilege('memory_writer', 'memory.corrections', 'INSERT') AS corrects, has_sequence_privilege('memory_writer', 'memory.corrections_id_seq', 'USAGE') AS numbers")).rows[0]).toEqual({ member: false, reads: false, inserts: false, cards: false, corrects: false, numbers: false });
    await expect(writer.query("SELECT count(*) FROM memory.items")).rejects.toThrow(/permission denied/);
    await expect(writer.query("INSERT INTO memory.items (id, source, kind, body, hash, at, origin) VALUES ('note:w', 'note', 'note', 'x', 'h', now(), 'note')")).rejects.toThrow(/permission denied/);
    await expect(writer.query("INSERT INTO memory.corrections (text, by) VALUES ('x', 'omp')")).rejects.toThrow(/permission denied/);

    const call: Call = { agent: { name: "omp", scopes: ["work", "life", "write"], signer: "omp" }, reader, writer, local: true };
    await admin.query("INSERT INTO memory.items (id, source, kind, body, hash, at, origin) VALUES ('saved:kept', 'saved', 'note', 'Prefers short replies.', 'h', now(), 'event')");
    expect(await WRITE_TOOLS.private!.run(call, { id: "saved:kept" })).toMatchObject({ target: "saved:kept", private: true, changed: true });
    expect(await WRITE_TOOLS.private!.run(call, { id: "saved:kept", private: false })).toMatchObject({ target: "saved:kept", private: false, changed: true });
    expect((await admin.query("SELECT count(*)::int AS private FROM memory.private")).rows[0]).toEqual({ private: 0 });
  }, 60_000);
  it("can unmark a private session without granting the writer access to transcript content", async () => {
    await admin.query(`INSERT INTO memory.sessions(id,root_id,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count)
      VALUES ('scope-work','scope-work','omp','/synthetic/work','/synthetic/work.zst','test',0,'work',0,0),
             ('scope-life','scope-life','dross','/synthetic/life','/synthetic/life.zst','test',0,'life',0,0)`);
    const call: Call = { agent: work, reader, writer, local: true };
    await expect(WRITE_TOOLS.private!.run(call, { id: "session:scope-life" })).rejects.toThrow(ScopeError);
    expect(await WRITE_TOOLS.private!.run(call, { id: "session:scope-work#entry" })).toMatchObject({ private: true, changed: true });
    expect((await reader.query("SELECT id FROM memory.sessions WHERE id='scope-work'")).rows).toEqual([]);
    await expect(writer.query("SELECT archive_path FROM memory.sessions")).rejects.toThrow(/permission denied/);
    await expect(writer.query("SELECT text FROM memory.session_parts")).rejects.toThrow(/permission denied/);
    expect(await WRITE_TOOLS.private!.run(call, { id: "session:scope-work", private: false })).toMatchObject({ private: false, changed: true });
    expect((await reader.query("SELECT id FROM memory.sessions WHERE id='scope-work'")).rows).toEqual([{ id: "scope-work" }]);
  });
  it("bug: thread: true on a day of Dross tool calls hid only that day; it hides the whole conversation, and the day alone without the flag", async () => {
    await admin.query(`INSERT INTO memory.sessions(id,root_id,parent_id,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count)
      VALUES ('dr:th@2026-12-01','dr:th@2026-12-01','dr:th','dross','/synthetic/day','/synthetic/day.zst','test',0,'life',0,0)`);
    const call: Call = { agent: life, reader, writer, local: true };
    try {
      expect(await WRITE_TOOLS.private!.run(call, { id: "session:dr:th@2026-12-01", thread: true })).toMatchObject({ target: "session:dr:th", private: true });
      expect(await WRITE_TOOLS.private!.run(call, { id: "session:dr:th@2026-12-01" })).toMatchObject({ target: "session:dr:th@2026-12-01", private: true });
    } finally { await admin.query("DELETE FROM memory.private; DELETE FROM memory.sessions WHERE id='dr:th@2026-12-01'"); }
  });
  it("keeps a private run or message marked before indexing without granting direct access to chat tables", async () => {
    await admin.query(`CREATE TABLE public.messages (id text, "threadId" text,"runId" text);
      INSERT INTO public.messages VALUES ('ask','th','r'), ('response','th','r'), ('neighbor','th','ok')`);
    const call: Call = { agent: life, reader, writer, local: true };
    const mark = (id: string, enabled = true) => WRITE_TOOLS.private!.run(call, { id, private: enabled });
    try {
      await expect(writer.query("SELECT * FROM public.messages")).rejects.toThrow(/permission denied/);
      await expect(WRITE_TOOLS.private!.run({ ...call, agent: work }, { id: "chat:turn:r" })).rejects.toThrow(ScopeError);
      await expect(mark("session:dr:wrong#ask")).rejects.toThrow(ScopeError);
      await expect(mark("chat:turn:missing")).rejects.toThrow(ScopeError);
      const receipt = "session:dr:th@2026-12-01#r:a:1:tool:t1";
      await expect(mark("session:dr:wrong@2026-12-01#r:a:1:tool:t1")).rejects.toThrow(ScopeError);
      await expect(mark("session:dr:th@2026-12-01#missing:a:1")).rejects.toThrow(ScopeError);
      expect(await mark(receipt)).toMatchObject({ target: receipt, private: true });
      expect((await reader.query("SELECT message_id,run_id FROM memory.hidden_chat() WHERE thread_id IS NULL ORDER BY 1,2")).rows)
        .toEqual([{ message_id: "ask", run_id: null }, { message_id: "response", run_id: null }, { message_id: null, run_id: "r" }]);
      expect(await mark(receipt, false)).toMatchObject({ private: false, changed: true });
      expect(await mark("session:dr:th#ask")).toMatchObject({ target: "session:dr:th#ask", private: true });
      expect(await mark("chat:turn:r")).toMatchObject({ target: "chat:turn:r", private: true });
      expect(await mark("chat:turn:r", false)).toMatchObject({ private: false, changed: true });
      const { rows } = await reader.query("SELECT message_id FROM memory.hidden_chat() WHERE message_id IS NOT NULL ORDER BY 1");
      expect(rows).toEqual([{ message_id: "ask" }, { message_id: "response" }]);
      expect(await mark("session:dr:th#ask", false)).toMatchObject({ private: false, changed: true });
      expect((await reader.query("SELECT * FROM memory.hidden_chat()")).rows).toEqual([]);
    } finally { await admin.query("DROP TABLE public.messages"); }
  });

  it("bug: a work token could not read back its own notes (note is a life source); a note it kept is its own part, out of another work token's reach", async () => {
    // as the retired remember tool stored it
    await admin.query("INSERT INTO memory.items (id, source, kind, body, hash, at, origin, agent) VALUES ('note:kept', 'note', 'note', 'Keeps release notes short.', 'h', now(), 'note', 'omp')");
    const { rows: [item] } = await admin.query<{ source: string; agent: string | null }>("SELECT source, agent FROM memory.items WHERE id = 'note:kept'");
    expect(privateTarget(work, "note:kept", { ...item!, thread: null }, false)).toBe("note:kept");
    expect(() => privateTarget({ name: "scout", scopes: ["work"], signer: "scout" }, "note:kept", { ...item!, thread: null }, false)).toThrow(ScopeError);
  });

  it("a fresh install still has memory.notes, which Dross's brain screen counts", async () => {
    expect((await admin.query("SELECT count(*)::int AS notes FROM memory.notes")).rows[0]).toEqual({ notes: 0 });
  });
});
