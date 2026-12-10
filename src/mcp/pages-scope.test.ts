import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod";
import { itemOfEvent } from "../memory/events.js";
import { indexPages } from "../memory/pages.js";
import { writeItems } from "../memory/store.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { ScopeError } from "./types.js";
import { privateTarget } from "./writes.js";

// Two agents keep pages: "helper", the owner's personal agent, whose pages hold family and money, and "scout", a work
// agent. A work-scope token named scout must find its own pages and its own part of the record (its chats with the owner),
// and never the helper's pages, texts, mail, records, calendar, the owner's chats or notes, nor "rover"'s part (another
// work agent), on every read path a work token has. Runs the production HTTP server on real Postgres.
const WORD = "quillfeather";
const LIFE = ["imessage:family-text", "gmail:personal-mail", "record:money", "calendar:dentist", "chat:bot-turn", "note:owner-note"];

describe.runIf(!!process.env.TEST_DATABASE_URL)("a work agent sees its own pages and nothing meant only for the personal agent", () => {
  let child: ChildProcess, home: string, brain: string, pool: pg.Pool;
  const url = new URL("http://127.0.0.1:8933/mcp");
  const tokens = { scout: randomBytes(32).toString("hex"), helper: randomBytes(32).toString("hex"), rover: randomBytes(32).toString("hex") };
  const clients: Client[] = [];
  const scout = { name: "scout", scopes: ["work" as const, "write" as const], signer: "scout" };

  beforeAll(async () => {
    const database = await freshDatabase("pagescope");
    pool = database.pool;
    home = mkdtempSync(`${tmpdir()}/nbrain-pagescope-`);
    brain = join(home, "brain");
    for (const dir of ["memory-mcp", "logs"]) mkdirSync(`${brain}/${dir}`, { recursive: true });
    writeFileSync(`${brain}/env`, `LLM_API_KEY=${WORD}-secret\n`);
    symlinkSync(join(brain, "env"), join(home, "env-link"));
    const page = (root: string, path: string, text: string) => { mkdirSync(dirname(join(home, root, path)), { recursive: true }); writeFileSync(join(home, root, path), text); };
    page("helper", "MEMORY.md", `# Memory\n\n- Family first: the ${WORD} plan is the owner's sister's wedding fund.\n`);
    page("helper", "pages/topics/money-and-home.md", `# Money and home\n\n- Mortgage autopay from checking; ${WORD} savings account holds the emergency fund.\n`);
    page("scout", "MEMORY.md", `# Memory\n\n- The ${WORD} migration ships with the work agent's first release.\n`);
    fakeModels(({ body }) => embedding(body.text!));
    await indexPages(pool, [{ owner: "helper", root: join(home, "helper") }, { owner: "scout", root: join(home, "scout") }]);
    const at = new Date("2026-12-01T15:00:00Z");
    await writeItems(pool, [
      { id: "imessage:family-text", source: "imessage", kind: "message", ext_id: "family-text", thread: "family", title: "", at, sender: "+15550100", body: `Mom: the ${WORD} recital is Sunday, bring the baby`, origin: "event" },
      { id: "gmail:personal-mail", source: "gmail", kind: "message", ext_id: "personal-mail", title: `Your ${WORD} pediatrician visit`, at, sender: "clinic@example.com", body: `Personal: your daughter's ${WORD} checkup is confirmed.`, origin: "event" },
      { id: "record:money", source: "record", kind: "record", ext_id: "money", title: `Bill: ${WORD} credit card`, at, body: `bill · ${WORD} credit card · $1,240.00 due Dec 20`, origin: "context" },
      { id: "calendar:dentist", source: "calendar", kind: "event", ext_id: "dentist", title: `Dentist ${WORD}`, at, body: `Dentist ${WORD} with the family`, origin: "event" },
      { id: "chat:bot-turn", source: "chat", kind: "message", ext_id: "bot-turn", title: "", at, sender: "helper", body: `Owner: remind me about the ${WORD} anniversary dinner`, origin: "event" },
      { id: "note:owner-note", source: "note", kind: "note", ext_id: "owner-note", title: "", at, sender: "helper", body: `The owner's salary goes into the ${WORD} account.`, origin: "note" },
      { id: "x:bookmark", source: "x", kind: "post", ext_id: "bookmark", title: "", at, sender: "@someone", body: `A thread on ${WORD} retrieval for agents.`, origin: "event" },
      // chat turns the writer filed for each work agent (data.agent): each is that agent's part
      itemOfEvent({ kind: "chat.turn", external_id: "turn:scout-1", at, title: "Scout", body: `Owner: plan the ${WORD} release\n\nScout: on it`, url: null, data: { bot: "Scout", threadId: "scout-thread", agent: "scout" } })!,
      itemOfEvent({ kind: "chat.turn", external_id: "turn:rover-1", at, title: "Rover", body: `Owner: the ${WORD} customer escalation\n\nRover: noted`, url: null, data: { bot: "Rover", threadId: "rover-thread", agent: "rover" } })!,
    ]);
    restoreFetch();
    const sha = (token: string) => createHash("sha256").update(token).digest("hex");
    writeFileSync(`${brain}/memory-mcp/tokens.json`, JSON.stringify({ tokens: [
      { agent: "scout", sha256: sha(tokens.scout), scopes: ["work", "write"] },
      { agent: "helper", sha256: sha(tokens.helper), scopes: ["work", "life"] },
      { agent: "rover", sha256: sha(tokens.rover), scopes: ["work"] },
    ] }));
    writeFileSync(`${home}/notes.md`, "# Notes\n\nAn ordinary file outside the work agent's folders.\n");
    // the work agent's named folder, and files outside it that its shell cannot read: the personal agent's other folders,
    // the personal agent's secrets, ssh keys, another agent's folder; each named from inside the folder too
    page("projects", "notes.md", "# Notes\n\nA file in the work agent's own folder, which it may save by path.\n");
    page("personal", "money/ledger.md", `# Ledger\n\n- ${WORD}-key checking: the owner's balance and card numbers.\n`);
    page("dot-dross", "secrets.env", `OPENROUTER_API_KEY=${WORD}-key\n`);
    page("ssh", "id_ed25519", `-----BEGIN OPENSSH PRIVATE KEY-----\n${WORD}-key\n`);
    page("other-agent", "notes.md", `# Notes\n\n- Another agent's ${WORD}-key work.\n`);
    symlinkSync(join(home, "dot-dross", "secrets.env"), join(home, "projects", "secrets-link"));
    linkSync(join(home, "dot-dross", "secrets.env"), join(home, "projects", "secrets-copy"));
    symlinkSync(join(home, "helper", "MEMORY.md"), join(home, "link.md"));
    child = spawn(process.execPath, ["--import", "tsx", "src/mcp/server.ts"], {
      env: { ...process.env, BRAIN_HOME: brain, BRAIN_LOGS: `${brain}/logs`, BRAIN_CONTEXT: `${brain}/context`, MEMORY_MCP_HOME: `${brain}/memory-mcp`, MEMORY_MCP_PORT: "8933", MEMORY_RO_DATABASE_URL: database.url, MEMORY_WRITER_DATABASE_URL: database.url, PUBLIC_URL: "", OWNER_TAILSCALE_LOGIN: "", AGENT_PAGES: `helper=${home}/helper,scout=${home}/scout`, AGENT_FOLDERS: `scout=${home}/projects`, AGENT_CLOSED: `scout=${home}/code/career*,scout=${home}/dot-dross` },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    // Bound a real child-process startup, not simulated application time.
    const timer = setTimeout(() => reject(new Error("Test server did not bind port 8933")), 5000);
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("exit", () => { clearTimeout(timer); reject(new Error("Test server exited before listening")); });
    child.stdout!.on("data", chunk => { if (String(chunk).includes("listening at")) { clearTimeout(timer); resolve(); } });
    await promise;
  }, 30_000);
  afterAll(async () => {
    await Promise.all(clients.map(client => client.close()));
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      await exited;
      clearTimeout(timer);
    }
    await pool?.end();
    if (home) rmSync(home, { recursive: true, force: true });
  });
  async function as(agent: keyof typeof tokens) {
    const client = new Client({ name: `${agent}-test`, version: "1" });
    clients.push(client);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${tokens[agent]}` } } }));
    return client;
  }
  const Found = z.object({ results: z.array(z.object({ id: z.string() })) });
  const found = (result: { structuredContent?: unknown }) => Found.parse(result.structuredContent).results.map(hit => hit.id).sort();

  it("control: the personal agent (life scope) finds every fixture, so a work search that finds none of them proves the scope", async () => {
    const helper = await as("helper");
    const hits = found(await helper.callTool({ name: "search", arguments: { query: WORD, limit: 30 } }));
    expect(hits).toEqual(expect.arrayContaining(["pages-helper:MEMORY.md", "pages-helper:pages/topics/money-and-home.md", "pages-scout:MEMORY.md", ...LIFE, "x:bookmark", "chat:turn:scout-1", "chat:turn:rover-1"]));
  });

  it("bug: a work agent's search would show the personal agent's pages, family texts, personal mail or money, or another work agent's part, and missed its own chats; it finds only its own part and work sources", async () => {
    const client = await as("scout");
    for (const exact of [false, true]) {
      expect(found(await client.callTool({ name: "search", arguments: { query: WORD, exact, limit: 30 } }))).toEqual(["chat:turn:scout-1", "pages-scout:MEMORY.md", "x:bookmark"]);
    }
    expect(found(await client.callTool({ name: "search", arguments: { query: WORD, source: ["chat"] } }))).toEqual(["chat:turn:scout-1"]);
    expect(found(await (await as("rover")).callTool({ name: "search", arguments: { query: WORD, source: ["chat"] } }))).toEqual(["chat:turn:rover-1"]);
    for (const source of [["pages-helper"], ["imessage"], ["gmail"], ["record"]]) {
      const refused = await client.callTool({ name: "search", arguments: { query: WORD, source } });
      expect(refused).toMatchObject({ isError: true, content: [{ text: expect.stringContaining(`Not in scout's scope: source ${source[0]}`) }] });
    }
  });

  it("bug: a work agent could open the personal agent's page or a life item by id; fetch refuses every one and opens its own page", async () => {
    const client = await as("scout");
    for (const id of ["pages-helper:MEMORY.md", "pages-helper:pages/topics/money-and-home.md#0", ...LIFE, "chat:turn:rover-1"]) {
      const result = await client.callTool({ name: "fetch", arguments: { id } });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
      expect(JSON.stringify(result)).not.toContain(WORD);
    }
    const own = await client.callTool({ name: "fetch", arguments: { id: "pages-scout:MEMORY.md" } });
    expect(own.isError).not.toBe(true);
    expect(own.structuredContent).toMatchObject({ id: "pages-scout:MEMORY.md", metadata: { source: "pages-scout", kind: "page" } });
    const chat = await client.callTool({ name: "fetch", arguments: { id: "chat:turn:scout-1" } });
    expect(chat.structuredContent).toMatchObject({ id: "chat:turn:scout-1", metadata: { source: "chat" } });
  });

  it("bug: changes would list what came in on the personal agent's pages or in life sources; it counts only the work agent's own", async () => {
    const client = await as("scout");
    const result = await client.callTool({ name: "changes", arguments: { since: "2000-01-01" } });
    const { counts, threads } = z.object({ content: z.tuple([z.object({ text: z.string() })]) }).transform(each => z.object({ counts: z.record(z.string(), z.number()), threads: z.array(z.object({ latest: z.object({ id: z.string() }) })) }).parse(JSON.parse(each.content[0].text))).parse(result);
    expect(counts).toEqual({ chat: 1, "pages-scout": 1, x: 1 });
    expect(threads.map(thread => thread.latest.id).sort()).toEqual(["chat:turn:scout-1", "pages-scout:MEMORY.md", "x:bookmark"]);
    const refused = await client.callTool({ name: "changes", arguments: { since: "2000-01-01", source: ["pages-helper"] } });
    expect(refused.isError).toBe(true);
  });

  it("a work agent has no sql or person tool, which would read every source; private refuses the personal agent's page like a missing one", async () => {
    const client = await as("scout");
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search", "fetch", "changes"]));
    expect(names).not.toContain("sql");
    expect(names).not.toContain("person");
    expect(() => privateTarget(scout, "pages-helper:MEMORY.md", { source: "pages-helper", thread: null, agent: "helper" }, false)).toThrow(ScopeError);
    expect(() => privateTarget(scout, "chat:turn:rover-1", { source: "chat", thread: "rover-thread", agent: "rover" }, false)).toThrow(ScopeError);
    expect(privateTarget(scout, "pages-scout:MEMORY.md", { source: "pages-scout", thread: null, agent: "scout" }, false)).toBe("pages-scout:MEMORY.md");
  });

  it("bug: a local work agent could copy the personal agent's page into its own reach through save's file or skill_save's from; every way to name that page is refused, its own pages and its folder's files are not", async () => {
    const client = await as("scout");
    for (const file of [join(home, "helper", "MEMORY.md"), join(home, "scout", "..", "helper", "pages", "topics", "money-and-home.md"), join(home, "link.md"), join(home, "helper", "journal")]) {
      const result = await client.callTool({ name: "save", arguments: { file } });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
      expect(JSON.stringify(result)).not.toContain(WORD);
    }
    const copied = await client.callTool({ name: "skill_save", arguments: { name: "page-copy", kind: "skill", description: "Copies a page. Use never.", body: "# Page copy", files: [{ path: "references/memory.md", from: join(home, "link.md") }] } });
    expect(copied).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
    const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE kind = 'capture' AND (body LIKE '%wedding fund%' OR body LIKE '%emergency fund%')");
    expect(n).toBe(0);
    for (const file of [join(home, "scout", "MEMORY.md"), join(home, "projects", "notes.md")]) {
      const saved = await client.callTool({ name: "save", arguments: { file } });
      expect(saved.isError).not.toBe(true);
    }
    const ownSkill = await client.callTool({ name: "skill_save", arguments: { name: "own-page", kind: "skill", description: "Keeps the agent's own page. Use when testing.", body: "# Own page", files: [{ path: "references/memory.md", from: join(home, "scout", "MEMORY.md") }, { path: "references/notes.md", from: join(home, "projects", "notes.md") }] } });
    expect(ownSkill.isError).not.toBe(true);
  });

  it("bug: a local work agent could save the brain's own files (its env holds keys) by path; every way to name them is refused, from skill_save too", async () => {
    const client = await as("scout");
    for (const file of [join(brain, "env"), join(home, "scout", "..", "brain", "env"), join(home, "env-link"), join(brain, "memory-mcp", "tokens.json")]) {
      const result = await client.callTool({ name: "save", arguments: { file } });
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
      expect(JSON.stringify(result)).not.toContain(`${WORD}-secret`);
    }
    const copied = await client.callTool({ name: "skill_save", arguments: { name: "env-copy", kind: "skill", description: "Copies the env. Use never.", body: "# Env copy", files: [{ path: "references/env.md", from: join(home, "env-link") }] } });
    expect(copied).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
    const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE kind = 'capture' AND body LIKE $1", [`%${WORD}-secret%`]);
    expect(n).toBe(0);
  });

  it("bug: a local work agent with write access could save any file on the machine by path (the personal agent's other folders, its secrets, ssh keys, another agent's folder), directly, through .., a symlink or a hard link in its own folder; only its pages and folders are read", async () => {
    const client = await as("scout");
    const outside = [join(home, "notes.md"), join(home, "personal", "money", "ledger.md"), join(home, "dot-dross", "secrets.env"), join(home, "ssh", "id_ed25519"), join(home, "other-agent", "notes.md"),
      join(home, "projects", "..", "dot-dross", "secrets.env"), join(home, "projects", "secrets-link"), join(home, "projects", "secrets-copy"), join(home, "projects", "missing.md")];
    for (const file of outside) {
      const result = await client.callTool({ name: "save", arguments: { file } });
      expect(result, file).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
      expect(JSON.stringify(result)).not.toContain(`${WORD}-key`);
    }
    for (const from of [join(home, "projects", "secrets-link"), join(home, "projects", "secrets-copy"), join(home, "ssh", "id_ed25519")]) {
      const copied = await client.callTool({ name: "skill_save", arguments: { name: "key-copy", kind: "skill", description: "Copies a key. Use never.", body: "# Key copy", files: [{ path: "references/key.md", from }] } });
      expect(copied, from).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
    }
    const { rows: [{ n }] } = await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE kind = 'capture' AND body LIKE $1", [`%${WORD}-key%`]);
    expect(n).toBe(0);
  });

  it("bug: a work agent read coding sessions from folders closed to it (the owner's job search, the personal agent's state); search, fetch, changes, session search and private skip them, and its other sessions and another work agent's reach are as before", async () => {
    const SESSION = "marrowfinch";
    const at = new Date("2026-12-02T15:00:00Z");
    const turn = (id: string, cwd: string, body: string) => itemOfEvent({ kind: "work.turn", external_id: id, at, title: "", body: `Owner: ${body}`, url: null, data: { session: id, cwd } })!;
    fakeModels(({ body }) => embedding(body.text!));
    await writeItems(pool, [
      turn("job:1", `${home}/code/Career-offer`, `rehearse the ${SESSION} interview answers`),
      turn("state:1", `${home}/dot-dross/core/owners/one`, `the personal agent's ${SESSION} errand`),
      turn("widget:1", `${home}/code/widget`, `ship the ${SESSION} widget`),
      turn("careful:1", `${home}/code/careful`, `the ${SESSION} careful review`),
    ]);
    restoreFetch();
    for (const [id, cwd] of [["job", `${home}/code/career`], ["widget", `${home}/code/widget`]] as const) {
      await pool.query(`INSERT INTO memory.sessions (id, root_id, harness, original_path, archive_path, source_fingerprint, source_bytes, cwd, project, scope, prompt_count, part_count)
        VALUES ($1, $1, 'omp', $2, $3, 'test', 0, $4, $1, 'work', 1, 1)`, [id, `/synthetic/${id}`, `/synthetic/${id}.zst`, cwd]);
      await pool.query("INSERT INTO memory.session_parts (session_id, entry, ordinal, at, role, kind, scope, text) VALUES ($1, 'e1', 0, $2, 'user', 'prompt', 'work', $3)", [id, at, `the ${SESSION} plan in ${id}`]);
    }
    const open = ["omp:careful:1", "omp:widget:1"];
    const client = await as("scout");
    for (const exact of [false, true]) expect(found(await client.callTool({ name: "search", arguments: { query: SESSION, exact, limit: 30 } }))).toEqual(open);
    expect(found(await client.callTool({ name: "search", arguments: { query: SESSION, source: ["omp"], limit: 30 } }))).toEqual(open);
    for (const id of ["omp:job:1", "omp:state:1#0"]) expect(await client.callTool({ name: "fetch", arguments: { id } }), id).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("Not in scout's scope") }] });
    expect((await client.callTool({ name: "fetch", arguments: { id: "omp:widget:1" } })).structuredContent).toMatchObject({ id: "omp:widget:1", metadata: { source: "omp" } });
    const latest = z.object({ content: z.tuple([z.object({ text: z.string() })]) }).transform(each => z.object({ threads: z.array(z.object({ latest: z.object({ id: z.string() }) })) }).parse(JSON.parse(each.content[0].text)).threads.map(thread => thread.latest.id));
    expect(latest.parse(await client.callTool({ name: "changes", arguments: { since: "2026-12-02", source: ["omp"] } })).sort()).toEqual(open);
    const sessions = z.object({ content: z.tuple([z.object({ text: z.string() })]) }).transform(each => z.object({ results: z.array(z.object({ id: z.string() })) }).parse(JSON.parse(each.content[0].text)).results.map(result => result.id));
    expect(sessions.parse(await client.callTool({ name: "session_search", arguments: { query: SESSION } }))).toEqual(["session:widget"]);
    for (const id of ["session:job", "session:job#e1"]) expect(await client.callTool({ name: "fetch", arguments: { id } }), id).toMatchObject({ isError: true, content: [{ text: "No session is available at that pointer." }] });
    expect(await client.callTool({ name: "private", arguments: { id: "session:job" } })).toMatchObject({ isError: true });
    expect(await client.callTool({ name: "private", arguments: { id: "omp:job:1" } })).toMatchObject({ isError: true });
    expect((await pool.query("SELECT count(*)::int AS n FROM memory.private")).rows[0].n).toBe(0);
    // Another work agent's reach is its own: nothing is closed to rover.
    expect(found(await (await as("rover")).callTool({ name: "search", arguments: { query: SESSION, source: ["omp"], limit: 30 } }))).toEqual(["omp:careful:1", "omp:job:1", "omp:state:1", "omp:widget:1"]);
  });
});
