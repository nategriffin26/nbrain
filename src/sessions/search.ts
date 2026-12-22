import type { Pool } from "pg";
import { CallerError } from "../errors.js";
import { quoteOf } from "../memory/text.js";
import { containsTerm } from "../memory/search.js";
import { readArchivedSession } from "./archive.js";
import { redactTexts } from "./redact.js";
import type { SessionHarness, SessionPart, SessionTranscript } from "./types.js";
import { clipToolResult } from "./store.js";

export interface SessionAccess { life: boolean }
export interface SessionWindow {
  from?: string; to?: string; project?: string; directory?: string; harness?: SessionHarness; include_subagents?: boolean;
}
export interface SessionSearchInput extends SessionWindow {
  query: string; limit?: number; exact?: boolean; prompts_only?: boolean;
  /** Evaluation excludes the asking session and sessions begun after the question. */
  startedBefore?: string; exclude?: string;
}

export class SessionPageError extends CallerError {
  constructor(readonly pages: number) {
    super(`Session has ${pages} pages. Use page 0 through ${pages - 1}.`);
    this.name = "SessionPageError";
  }
}

const STOP = new Set(`a an and are as at be been but by can could did do does doing done for from had has have how i if in into is it its just let lets me my of on or our so that the their them then there these this those to up was we were what when where which who why will with would you your yeah ok okay also like really want need get go make sure think know see find look remember recall session sessions earlier last time while ago before again back please can't dont don't im i'm about any all some one thing things something way it's that's we've i've you've`.split(/\s+/));
export function sessionTerms(query: string): string[] {
  return [...new Set((query.toLowerCase().match(/[a-z0-9][a-z0-9_]*/g) ?? []).filter(term => term.length >= 2 && !STOP.has(term)))];
}

class Parameters {
  values: unknown[] = [];
  add(value: unknown): string { this.values.push(value); return `$${this.values.length}`; }
}
function dateBound(value: string, end: boolean): Date {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const date = new Date(day ? `${value}T00:00:00` : value);
  if (!Number.isFinite(date.getTime())) throw new CallerError("Session window requires a valid date or ISO timestamp.");
  if (day && end) date.setDate(date.getDate() + 1);
  return date;
}
export function sessionVisible(alias: string): string {
  return `${alias}.id NOT IN (SELECT memory.hidden_session_ids())`;
}
function sessionFilters(sql: Parameters, input: SessionWindow, access: SessionAccess, alias = "s"): string[] {
  const where = [`NOT ${alias}.scratch`, sessionVisible(alias)];
  if (!access.life) where.push(`${alias}.scope='work'`);
  if (input.project) where.push(`${alias}.project=${sql.add(input.project)}`);
  if (input.directory) where.push(`${alias}.cwd=${sql.add(input.directory)}`);
  if (input.harness) where.push(`${alias}.harness=${sql.add(input.harness)}`);
  return where;
}

const hiddenTurns = `hidden AS MATERIALIZED (SELECT * FROM memory.hidden_session_parts())`;
const visiblePart = "p.id NOT IN (SELECT id FROM hidden)";

/** Complete, unranked listing. Window membership means a prompt in that window, not a session's start date. */
export async function listSessions(pool: Pool, input: SessionWindow, access: SessionAccess) {
  const sql = new Parameters();
  const where = sessionFilters(sql, input, access);
  if (!input.include_subagents) where.push("s.parent_id IS NULL");
  const prompts = ["p.session_id=s.id", visiblePart, ...(access.life ? [] : ["p.scope='work'"])];
  if (!input.include_subagents) prompts.push("p.kind='prompt'");
  if (input.from) prompts.push(`p.at>=${sql.add(dateBound(input.from, false))}`);
  if (input.to) prompts.push(`p.at<${sql.add(dateBound(input.to, true))}`);
  if (input.from || input.to) where.push(`EXISTS (SELECT 1 FROM memory.session_parts p WHERE ${prompts.join(" AND ")})`);
  const { rows } = await pool.query(`WITH ${hiddenTurns} SELECT 'session:' || s.id AS id,s.harness,s.project,s.title,s.cwd AS directory,
    s.parent_id,s.started,s.ended,pr.prompt_count,s.part_count,pr.first_prompt,pr.last_prompt,pr.first_prompt_line
    FROM memory.sessions s LEFT JOIN LATERAL (
      SELECT count(*)::int AS prompt_count,min(p.at) AS first_prompt,max(p.at) AS last_prompt,(array_agg(left(split_part(p.text,E'\\n',1),200) ORDER BY p.ordinal))[1] AS first_prompt_line
      FROM memory.session_parts p WHERE p.session_id=s.id AND p.kind='prompt' AND ${visiblePart} ${access.life ? "" : "AND p.scope='work'"}
    ) pr ON true
    WHERE ${where.join(" AND ")} ORDER BY s.started NULLS LAST,s.id`, sql.values);
  return { sessions: rows, count: rows.length, complete: true };
}

/** BM25's best part represents a root session, with the actual matching subagent entry as its receipt. */
export async function searchSessions(pool: Pool, input: SessionSearchInput, access: SessionAccess) {
  const started = performance.now();
  const terms = sessionTerms(input.query);
  if (!input.query.trim() || (!input.exact && !terms.length)) return { results: [], ms: performance.now() - started };
  const sql = new Parameters();
  const q = sql.add(input.exact ? input.query : terms.join(" "));
  const where = [...sessionFilters(sql, input, access, "r"), sessionVisible("s")];
  if (!access.life) where.push("s.scope='work'");
  const from = input.from ? dateBound(input.from, false) : undefined;
  const to = input.to ? dateBound(input.to, true) : undefined;
  if (input.startedBefore) where.push(`r.started<${sql.add(input.startedBefore)}`);
  if (input.exclude) where.push(`r.id<>${sql.add(input.exclude.replace(/^session:/, ""))}`);
  // `ranked` holds ids and scores only; the text joins after the cut. A row that carries text fills work_mem before the
  // sort has the 4,000 rows it needs to start keeping only the best, so every match went to temp files: 0.9 GB for a
  // query 627k parts match.
  let ranked: string;
  if (input.exact) {
    // A reader's row security keeps ILIKE off the trigram index; session_parts_containing matches through it, with every
    // part filter and the eligible sessions applied inside the match.
    const cut = { prompts: input.prompts_only, scope: access.life ? undefined : "work", from, to, top: 2000 };
    ranked = `SELECT id,0::real AS score FROM memory.session_parts_containing(${q},${sql.add(JSON.stringify(cut))},ARRAY(SELECT id FROM eligible))`;
  } else {
    // Hidden turns are left out inside the index, so its Top K scan reads only the best parts from the table instead of
    // every match. const_score(0) keeps the filter out of the score: `id <> ALL(...)` would add 1 per hidden turn.
    const partWhere = [`p.text ||| ${q}::text`, `p.id @@@ paradedb.const_score(0, paradedb.boolean(
      must => paradedb.all(), must_not => paradedb.term_set('id', ARRAY(SELECT id FROM hidden))))`];
    if (input.prompts_only) partWhere.push("p.kind='prompt'");
    if (!access.life) partWhere.push("p.scope='work'");
    if (from) partWhere.push(`p.at>=${sql.add(from)}`);
    if (to) partWhere.push(`p.at<${sql.add(to)}`);
    ranked = `SELECT p.id,pdb.score(p.id) AS score FROM memory.session_parts p
       WHERE ${partWhere.join(" AND ")} AND p.session_id = ANY(ARRAY(SELECT id FROM eligible))
       ORDER BY pdb.score(p.id) DESC,p.id LIMIT 2000`;
  }
  const { rows } = await pool.query<{ root_id: string; session_id: string; entry: string; at: Date | null; kind: string; text: string; score: number; harness: string; project: string | null; title: string | null }>(
    `WITH ${hiddenTurns}, eligible AS MATERIALIZED (
       SELECT s.id,s.root_id,r.harness,r.project,r.title FROM memory.sessions s JOIN memory.sessions r ON r.id=s.root_id WHERE ${where.join(" AND ")}
     ), ranked AS MATERIALIZED (${ranked})
     SELECT e.root_id,p.session_id,p.entry,p.at,p.kind,p.text,k.score,e.harness,e.project,e.title
     FROM ranked k JOIN memory.session_parts p ON p.id=k.id JOIN eligible e ON e.id=p.session_id
     ORDER BY ${input.exact ? "p.at DESC NULLS LAST,p.id" : "k.score DESC,p.id"}`, sql.values);
  if (!input.exact) {
    // A project's own sessions receive a modest prior when the query names it explicitly.
    const namedProjects = new Map<string, boolean>();
    for (const row of rows) {
      if (!row.project) continue;
      let named = namedProjects.get(row.project);
      if (named === undefined) { named = containsTerm(input.query, row.project); namedProjects.set(row.project, named); }
      if (named) row.score *= 1.2;
    }
    rows.sort((a, b) => b.score - a.score);
  }
  const seen = new Set<string>();
  const limit = Math.max(1, Math.min(30, Math.trunc(input.limit ?? 10)));
  const results = [];
  for (const row of rows) {
    if (!input.prompts_only) {
      if (seen.has(row.root_id)) continue;
      seen.add(row.root_id);
    }
    results.push({ id: `session:${row.root_id}`, receipt: `session:${row.session_id}#${row.entry}`,
      via: row.session_id === row.root_id ? null : `session:${row.session_id}`, entry: row.entry,
      at: row.at, kind: row.kind, harness: row.harness, project: row.project, title: row.title,
      snippet: quoteOf(row.text, terms, 200), matched: terms.filter(term => row.text.toLowerCase().includes(term)) });
    if (results.length === limit) break;
  }
  return { results, ms: performance.now() - started };
}

const PAGE_BYTES = 8192;
/** Pages split by UTF-8 bytes, preserving full prompt/answer text and exact entry anchors. */
export function sessionPages(parts: readonly SessionPart[], expandedEntry?: string): { text: string; entries: string[] }[] {
  const pages: { text: string; entries: string[] }[] = [];
  let text = "", entries: string[] = [], room = PAGE_BYTES;
  function finishPage() {
    pages.push({ text, entries });
    text = "";
    entries = [];
    room = PAGE_BYTES;
  }
  for (const part of parts) {
    // A result shows no more than was indexed: the clipped text when selected, else that text's first line.
    const clipped = part.kind === "tool_result" ? clipToolResult(part.text) : "";
    const body = part.kind === "tool_call" ? part.text.replace(/\s+/g, " ") : part.kind === "tool_result"
      ? part.entry === expandedEntry ? clipped : clipped.split(/\r?\n/, 1)[0]! : part.text;
    const line = Buffer.from(`[${part.entry} · ${part.at ?? "undated"} · ${part.kind}${part.tool ? ` · ${part.tool}` : ""}]\n${body}\n\n`);
    // Fetch opens the first page containing this entry. Don't strand its header on the previous page.
    if (part.entry === expandedEntry && text && line.length > room) finishPage();
    for (let start = 0; start < line.length;) {
      let end = Math.min(start + room, line.length);
      while (end < line.length && (line[end]! & 0xc0) === 0x80) end--;
      if (end > start) {
        text += line.toString("utf8", start, end);
        entries.push(part.entry);
        room -= end - start;
        start = end;
      }
      if (!room || start < line.length) finishPage();
    }
  }
  if (text || !pages.length) finishPage();
  return pages;
}

export async function fetchSession(pool: Pool, pointer: string, page: number | undefined, access: SessionAccess) {
  const match = /^session:([^#]+)(?:#(.+))?$/.exec(pointer);
  if (!match) throw new CallerError("Expected session:<id>#<entry>.");
  const id = match[1]!, entry = match[2];
  const select = async () => (await pool.query(`WITH ${hiddenTurns}
    SELECT s.archive_path,s.harness,s.original_path,s.title,s.project,s.started,s.ended,s.parent_id,
      ARRAY(SELECT entry FROM hidden WHERE session_id=$1) AS hidden,
      CASE WHEN s.harness='dross' THEN ARRAY(SELECT entry FROM memory.session_parts WHERE session_id=$1) END AS indexed
      FROM memory.sessions s
    WHERE s.id=$1 AND ${sessionVisible("s")} ${access.life ? "" : "AND s.scope='work'"}`, [id])).rows[0];
  let session = await select();
  if (!session) throw new CallerError("No session is available at that pointer.");
  let transcript: SessionTranscript;
  try {
    transcript = await readArchivedSession(session.archive_path, session.harness, session.original_path);
  } catch (error) {
    // Ingest prunes a version once a newer head holds all of its bytes, possibly between the query and this read.
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    const current = await select();
    if (!current) throw new CallerError("No session is available at that pointer.");
    if (current.archive_path === session.archive_path) throw error;
    session = current;
    transcript = await readArchivedSession(session.archive_path, session.harness, session.original_path);
  }
  const indexed = session.indexed && new Set<string>(session.indexed);
  const hidden = new Set<string>(session.hidden);
  const parts = transcript.parts.filter(part => (access.life || part.scope === "work") && !hidden.has(part.entry) && (!indexed || indexed.has(part.entry)));
  if (entry && !parts.some(part => part.entry === entry)) throw new CallerError("No entry is available at that pointer.");
  // Redact before pagination: a secret split at a page boundary must not escape detection.
  const redacted = await redactTexts(parts.map(part => part.text));
  const pages = sessionPages(parts.map((part, index) => ({ ...part, text: redacted[index]! })), entry);
  const at = page ?? (entry ? pages.findIndex(each => each.entries.includes(entry)) : 0);
  if (!Number.isInteger(at) || at < 0 || at >= pages.length) throw new SessionPageError(pages.length);
  return { id: `session:${id}`, title: session.title ?? session.project ?? session.harness, text: pages[at]!.text,
    page: at, pages: pages.length, entries: pages[at]!.entries.map(each => `session:${id}#${each}`),
    metadata: { harness: session.harness, project: session.project, started: session.started, ended: session.ended, parent: session.parent_id ? `session:${session.parent_id}` : null } };
}
