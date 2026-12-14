// The writes an agent makes through memory-mcp, as memory_writer (select/insert/delete on private, nothing else of the
// record; what a write needs to read, it reads through the reader): private keeps something out. Each is signed with the
// token's signer, never a name the caller gives.
import type { Pool } from "pg";
import { MCP_TOOLS } from "./contract.js";
import { type Agent, type Call, has, inReach, reachOf, ScopeError, type Tool } from "./types.js";

const clean = (text: unknown) => String(text ?? "").replaceAll("\u0000", "").trim();
const writerOf = (call: Call): Pool => { if (!call.writer) throw new Error("writes are off: MEMORY_WRITER_DATABASE_URL is not set"); return call.writer; };

/** What `private` stores for an item: the item, or its whole thread as thread:<source>:<thread>. An item this token may not
 *  open is refused exactly like one that does not exist, so a refusal says nothing about what is there. */
export function privateTarget(agent: Agent, id: string, item: { source: string; thread: string | null; agent?: string | null } | undefined, thread: boolean): string {
  if (!item || !inReach(reachOf(agent), { source: item.source, agent: item.agent ?? null })) throw new ScopeError(`Nothing ${agent.name} may open has id ${id}.`);
  if (!thread) return id;
  if (!item.thread) throw new ScopeError(`${id} is not in a thread; mark the item itself (leave thread out).`);
  return `thread:${item.source}:${item.thread}`;
}

async function targetOf(call: Call, id: string, thread: boolean): Promise<string> {
  const writer = writerOf(call);
  const personal = has(call.agent, "life") || has(call.agent, "archive");
  // A tool-trace receipt (session:dr:<thread>@<day>#<run>:…) names a run; a thread receipt names a message.
  const message = /^session:dr:([^#@]+)(@[^#]+)?#([^:]+)(?::.*)?$/.exec(id);
  if (message) {
    if (!personal) throw new ScopeError("No session is available at that pointer.");
    const [, threadId, trace, key] = message;
    const { rows: [row] } = await writer.query("SELECT memory.chat_thread($1,$2) AS thread", trace ? [key, null] : [null, key]);
    if (row.thread !== threadId) throw new ScopeError("No session is available at that pointer.");
    return thread ? `session:dr:${row.thread}` : id;
  }
  if (id.startsWith("session:")) {
    id = id.split("#", 1)[0]!;
    // The writer can read only identity/scope metadata, including for an already-private session.
    const { rows: [session] } = await writer.query<{ id: string; scope: string; harness: string }>("SELECT id,scope,harness FROM memory.sessions WHERE id=$1", [id.slice(8)]);
    if (!session || (!personal && (session.scope === "life" || !has(call.agent, "work")))) {
      throw new ScopeError("No session is available at that pointer.");
    }
    // A day of a Dross thread's tool calls (dr:<thread>@<day>) is part of that thread; its whole conversation is the thread.
    const day = session.harness === "dross" ? /^dr:([^@]+)@/.exec(session.id) : null;
    return thread && day ? `session:dr:${day[1]}` : id;
  }
  id = id.replace(/#\d+$/, "");
  const { rows: [item] } = await call.reader.query<{ source: string; thread: string | null; agent: string | null }>("SELECT source, thread, agent FROM memory.items WHERE id = $1", [id]);
  if (!item && personal && id.startsWith("chat:turn:")) {
    const { rows: [row] } = await writer.query("SELECT memory.chat_thread($1,null) AS thread", [id.slice("chat:turn:".length)]);
    if (row.thread) return thread ? `thread:chat:${row.thread}` : id;
  }
  return privateTarget(call.agent, id, item, thread);
}

async function markPrivate(call: Call, args: Record<string, unknown>) {
  const writer = writerOf(call);
  const target = await targetOf(call, clean(args.id), args.thread === true);
  if (args.private === false) {
    const { rowCount } = await writer.query("DELETE FROM memory.private WHERE target = $1", [target]);
    return { target, private: false, changed: rowCount !== 0 };
  }
  const { rowCount } = await writer.query("INSERT INTO memory.private (target, why, by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [target, clean(args.why) || null, call.agent.signer]);
  return { target, private: true, changed: rowCount !== 0, next: target.startsWith("session:")
    ? "Hidden from session listing, search, fetch and SQL."
    : "Left out of search, briefs, the profile and the library from now on; search with private: true finds it." };
}

export const WRITE_TOOLS: Record<string, Tool> = {
  private: { ...MCP_TOOLS.private, scopes: ["write"], write: true, run: markPrivate },
};
