// What every memory-mcp tool is built from: the calling agent and its scopes, the pools it may use, and the tool shape.
// Feature modules (skills, capture) export Tools of this shape; src/mcp/server.ts registers them per connection.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type pg from "pg";
import type * as z from "zod";
import { AGENT_CLOSED } from "../config.js";

export const SCOPES = ["work", "life", "archive", "write"] as const;
export type Scope = (typeof SCOPES)[number];
/** A token's agent: its name in logs, its scopes, and the name its writes are signed with. */
export interface Agent { name: string; scopes: Scope[]; signer: string }
/** A refusal the caller should read (out of scope), not an internal failure. */
export class ScopeError extends Error {}

/** One tool call: who is calling, the read-only pool, the writer pool when writes are on, and whether the caller is on
 *  this machine (TCP loopback, with no forwarding or Tailscale headers): only a local caller may hand the server a path to read. */
export interface Call { agent: Agent; reader: pg.Pool; writer?: pg.Pool; local: boolean }

/** A tool's answer is JSON-encoded text unless it is already MCP content (an image, several parts). */
export interface Tool {
  description: string;
  input: z.ZodObject<z.ZodRawShape>;
  scopes: Scope[];
  write?: true;
  run: (call: Call, args: Record<string, unknown>) => Promise<unknown>;
}
export const isContent = (value: unknown): value is CallToolResult => typeof value === "object" && value !== null && "content" in value && Array.isArray(value.content);

export const has = (agent: Agent, scope: Scope) => agent.scopes.includes(scope);

/** What a work-scope caller may search and open from the owner's own record: X bookmarks and their articles, the research
 *  wiki and research notes, what agents saved, skills and styles, and the owner's own omp work sessions. Never texts, mail,
 *  records, calendar, bot chats or notes. */
export const WORK_SOURCES = ["x", "wiki", "saved", "research", "skill", "omp"];
/** The source of an agent's own pages (AGENT_PAGES, memory/pages.ts). */
export const pageSource = (agent: string) => `pages-${agent}`;

/** What a token reads, when not every item (life or archive scope). An item marked for an agent (memory.items.agent) is that
 *  agent's part of the record: its pages, its chats, its work items. A work-scope token reads the unmarked items of the work
 *  sources and the part marked for the agent it is named for, never another agent's part, which holds what that agent
 *  knows of the owner. Nor anything from a folder closed to its agent (AGENT_CLOSED): an item whose meta.cwd, or a session
 *  whose folder, is in one. A token with neither scope reads nothing. */
export interface Reach { sources: readonly string[]; agent: string | null; closed: readonly string[] }
export const reachOf = (agent: Agent): Reach | undefined =>
  has(agent, "life") || has(agent, "archive") ? undefined
    : has(agent, "work") ? { sources: WORK_SOURCES, agent: agent.name, closed: AGENT_CLOSED.filter(each => each.owner === agent.name).map(each => each.root) }
    : { sources: [], agent: null, closed: [] };
export const inReach = (reach: Reach | undefined, item: { source: string; agent: string | null; cwd?: string | null }) =>
  !reach || ((item.agent === null ? reach.sources.includes(item.source) : item.agent === reach.agent) && !inClosed(reach.closed, item.cwd));
/** inReach in SQL, for items aliased `alias`; `add` binds a value and returns its placeholder. */
export const reachSql = (alias: string, reach: Reach, add: (value: unknown) => string) => {
  const part = `(${alias}.agent = ${add(reach.agent)} OR (${alias}.agent IS NULL AND ${alias}.source = ANY(${add(reach.sources)})))`;
  return reach.closed.length ? `(${part} AND NOT coalesce(${alias}.meta->>'cwd', '') ILIKE ANY(${add(closedPatterns(reach.closed))}))` : part;
};

/** Whether a folder is closed (AGENT_CLOSED roots): a root is a folder and everything in it or, ending in `*`, every folder
 *  whose path starts with it (`~/Projects/career*`: career, career-notes, ...). Compared without case, as the Mac's file
 *  system does. */
export function inClosed(closed: readonly string[], folder: string | null | undefined): boolean {
  if (!folder) return false;
  const path = folder.toLowerCase();
  return closed.some(each => {
    const root = each.toLowerCase();
    return root.endsWith("*") ? path.startsWith(root.slice(0, -1)) : path === root || path.startsWith(`${root}/`);
  });
}
/** inClosed as ILIKE patterns, for `coalesce(folder, '') ILIKE ANY(patterns)`. */
export function closedPatterns(closed: readonly string[]): string[] {
  const literal = (text: string) => text.replace(/[\\%_]/g, "\\$&");
  return closed.flatMap(each => each.endsWith("*") ? [`${literal(each.slice(0, -1))}%`] : [literal(each), `${literal(each)}/%`]);
}
