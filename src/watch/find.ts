// What on file could bear on a moment: hybrid search over every item and word search over full transcripts, from the step's
// own words and from searches a small model writes; what came on file while the agent worked; and the standing pages, read
// whole because a rule rarely shares words with the step that breaks it. Private items and sessions never enter.
import type { Pool } from "pg";
import { ASSISTANT, OWNER } from "../config.js";
import { search } from "../memory/search.js";
import { embed } from "../memory/store.js";
import { quoteOf } from "../memory/text.js";
import { sessionTerms, sessionVisible } from "../sessions/search.js";
import { clip, Work, type Moment, type Step } from "./work.js";

export interface Item { id: string; source: string; date: string; title: string; who: string; quote: string }
export interface Watched { session: string; root?: string; work: Work }

const PER_SEARCH = 15;
/** A coding turn takes about two minutes to land on file; anything newer may be half of one. */
const LANDING_MS = 120_000;
const NEWS_MS = 3 * 3600_000;
const DAY_MS = 86_400_000;

const field = (text: string, names: string): string | undefined =>
  new RegExp(`"(?:${names})"\\s*:\\s*"((?:[^"\\\\]|\\\\.){3,400})`).exec(text)?.[1]?.replace(/\\[nt"]/g, " ");
const target = (step: Step): string => field(step.text, "command|path|query|pattern|url|message|task|prompt|q") ?? step.text.slice(0, 200);

/** Searches made from the moment's own words. */
export function ownWords(work: Work, moment: Moment): string[] {
  if (moment.trigger === "request") {
    // A long brief asks about many things: each of its fuller paragraphs is a search of its own.
    const paragraphs = moment.text.split(/\n{2,}|\n(?=[-*#\d])/).map(text => text.trim()).filter(text => text.length > 60);
    const fullest = paragraphs.length <= 6 ? paragraphs : [...paragraphs].sort((a, b) => b.length - a.length).slice(0, 6);
    return [...new Set([`${work.project}: ${moment.text.slice(0, 400)}`, ...fullest.map(text => text.slice(0, 500))])].slice(0, 6);
  }
  const of = (kind: Step["kind"]) => moment.actions.filter(step => step.kind === kind);
  const calls = of("call");
  return [
    of("say").at(-1)?.text.slice(0, 500),
    `${work.project} ${calls.map(step => field(step.text, "i") ?? target(step)).slice(-5).join(". ")}`.slice(0, 500),
    calls.map(target).slice(-2).join(" ").slice(0, 400),
    of("result").at(-1)?.text.slice(-300),
  ].filter((text): text is string => !!text && text.length > 12);
}

/** What the agent has in front of it already: a coding session's own turns, and the last day of the assistant's one endless
 *  conversation, whose turns are the chat items. */
const ownItem = (watched: Watched, item: Pick<Item, "id" | "source" | "date">, now: Date): boolean => {
  const named = [watched.session, watched.root].some(own => own && item.id.includes(own));
  if (!watched.session.startsWith("dr:")) return named;
  return (named || item.source === "chat") && now.getTime() - new Date(item.date).getTime() < DAY_MS;
};

/** Words in full transcripts. Ids and scores are ranked first and the text joins after the cut (sessions/search.ts). */
async function said(pool: Pool, query: string, watched: Watched, now: Date): Promise<Item[]> {
  const terms = sessionTerms(query).slice(0, 40);
  if (!terms.length) return [];
  const { rows } = await pool.query<{ session_id: string; entry: string; at: Date; kind: string; text: string; title: string | null; project: string | null; harness: string }>(`
    WITH hidden AS MATERIALIZED (SELECT id FROM memory.hidden_session_parts()),
      ranked AS MATERIALIZED (SELECT p.id, pdb.score(p.id) AS score FROM memory.session_parts p
        WHERE p.text ||| $1::text AND p.id @@@ paradedb.const_score(0, paradedb.boolean(must => paradedb.all(),
          must_not => paradedb.term_set('id', ARRAY(SELECT id FROM hidden))))
        ORDER BY pdb.score(p.id) DESC, p.id LIMIT 600)
    SELECT p.session_id, p.entry, p.at, p.kind, left(p.text, 20000) AS text, s.title, s.project, s.harness
    FROM ranked r JOIN memory.session_parts p ON p.id = r.id JOIN memory.sessions s ON s.id = p.session_id
    WHERE p.kind IN ('prompt', 'answer', 'brief') AND NOT s.scratch AND ${sessionVisible("s")} AND s.root_id <> ALL($2)
    ORDER BY r.score DESC LIMIT 60`,
    [terms.join(" "), watched.session.startsWith("dr:") ? [] : [watched.session, watched.root ?? watched.session]]);
  const days = new Set<string>(), items: Item[] = [];
  for (const row of rows) {
    const day = `${row.session_id} ${row.at.toISOString().slice(0, 10)}`;
    const id = `session:${row.session_id}#${row.entry}`;
    if (days.has(day) || ownItem(watched, { id, source: "session", date: row.at.toISOString() }, now)) continue;
    days.add(day);
    const who = row.kind === "prompt" ? OWNER.name : row.kind === "brief" ? "a brief or agent message"
      : row.harness === "dross" ? ASSISTANT : `the agent on ${row.project ?? "a session"}`;
    items.push({ id, source: "session", date: row.at.toISOString(), title: row.title ?? row.project ?? "", who, quote: quoteOf(row.text, terms, 900) });
    if (items.length === 10) break;
  }
  return items;
}

/** What the brain holds for each query. A search that fails leaves the others' results standing. */
export async function onFile(pool: Pool, queries: readonly string[], watched: Watched, now: Date): Promise<Item[]> {
  const found = await Promise.allSettled(queries.flatMap(query => [
    search(pool, { query: query.slice(0, 600), judge: false, limit: PER_SEARCH }).then(({ results }) => results
      .map(({ id, source, date, title, who, quote }) => ({ id, source, date: new Date(date).toISOString(), title, who, quote: quote.slice(0, 1000) }))
      .filter(item => !ownItem(watched, item, now))),
    said(pool, query, watched, now),
  ]));
  for (const result of found) if (result.status === "rejected") console.error(`${now.toISOString()} watch: a search failed:`, (result.reason as Error).message);
  if (found.length && found.every(result => result.status === "rejected")) throw new Error("every search failed");
  return found.flatMap(result => (result.status === "fulfilled" ? result.value : []));
}

/** What came on file since the agent was asked, or in the last three hours when that is longer: what the owner and the
 *  assistant said, what other sessions reported, research. Another session's work is what an agent can least see itself. */
export async function news(pool: Pool, watched: Watched, now: Date): Promise<Item[]> {
  const asked = new Date(watched.work.request?.at ?? now).getTime();
  const own = watched.session.startsWith("dr:");
  const { rows } = await pool.query<{ id: string; source: string; at: Date; title: string | null; sender_name: string | null; body: string }>(`
    SELECT i.id, i.source, i.at, i.title, i.sender_name, left(i.body, 1400) AS body FROM memory.items i
    WHERE i.source = ANY($1) AND i.at > $2 AND i.at < $3 AND i.id NOT IN (SELECT memory.restricted_items()) AND i.id NOT IN (SELECT memory.hidden_sources())
    ORDER BY i.at DESC LIMIT 80`,
    [own ? ["omp", "research", "gmail", "imessage"] : ["chat", "omp", "research"], new Date(Math.min(asked, now.getTime() - NEWS_MS)), new Date(now.getTime() - LANDING_MS)]);
  return rows.map(row => ({ id: row.id, source: row.source, date: row.at.toISOString(), title: row.title ?? "", who: row.sender_name ?? (row.source === "chat" ? `${OWNER.name} and ${ASSISTANT}` : ""), quote: row.body }))
    .filter(item => !ownItem(watched, item, now));
}

const names = (value: string | undefined): string[] => (value ?? "").split(",").map(name => name.trim()).filter(Boolean);

/** The lines that hold whatever the agent is doing: every page WATCH_STANDING names, and those WATCH_NAMED names that the work
 *  mentions. Both are comma lists of page items (`pages-<agent>:<path>`), a trailing slash for a whole folder; unset, none.
 *  They are read as indexed (memory/pages.ts), which leaves out history and every line citing a private or missing source. */
export async function standing(pool: Pool, work: Work, moment: Moment): Promise<Item[]> {
  const always = names(process.env.WATCH_STANDING), named = names(process.env.WATCH_NAMED);
  if (!always.length && !named.length) return [];
  const about = `${work.project} ${work.title} ${work.request?.text.slice(0, 6000) ?? ""} ${moment.text}`.toLowerCase();
  const { rows } = await pool.query<{ id: string; title: string; at: Date; body: string; stands: boolean }>(`
    SELECT i.id, i.title, i.at, i.body, ${under("$1")} AS stands FROM memory.items i
    WHERE i.origin = 'page' AND (${under("$1")} OR ${under("$2")}) AND i.id NOT IN (SELECT memory.restricted_items()) AND i.id NOT IN (SELECT memory.hidden_sources())`,
    [always, named]);
  return rows.flatMap(page => {
    const name = page.title.split("/").at(-1)!.toLowerCase();
    if (!page.stands && !about.includes(name) && !about.includes(name.replaceAll("-", " "))) return [];
    let heading = "";
    return page.body.split("\n").flatMap((raw, at) => {
      const line = raw.trim();
      if (line.startsWith("#")) { heading = line.replace(/^#+\s*/, ""); return []; }
      if (line.length < 30) return [];
      const quote = `${heading ? `${heading}: ` : ""}${line.replace(/\s*\[source:[^\]]*\]/g, "")}`.slice(0, 700);
      return [{ id: `${page.id}#${at + 1}`, source: "notebook", date: page.at.toISOString(), title: page.title, who: `${ASSISTANT}'s notebook`, quote }];
    });
  });
}
const under = (list: string): string => `EXISTS (SELECT 1 FROM unnest(${list}::text[]) AS name WHERE i.id = name OR (right(name, 1) = '/' AND starts_with(i.id, name)))`;

/** Those of `items` that no private mark covers now. A line or transcript entry is judged with the page or session holding it. */
export async function visible<T extends { id: string }>(pool: Pool, items: readonly T[]): Promise<T[]> {
  if (!items.length) return [];
  const { rows } = await pool.query<{ id: string }>(`WITH hidden AS MATERIALIZED (SELECT memory.restricted_items() AS id UNION SELECT memory.hidden_sources())
    SELECT id FROM unnest($1::text[]) AS id WHERE id NOT IN (SELECT id FROM hidden WHERE id IS NOT NULL) AND split_part(id, '#', 1) NOT IN (SELECT id FROM hidden WHERE id IS NOT NULL)`, [items.map(item => item.id)]);
  const open = new Set(rows.map(row => row.id));
  return items.filter(item => open.has(item.id));
}

const embedded = (item: Item): string => clip(`${item.title}: ${item.quote}`, 900);
const TASK = `Instruct: Given what an AI agent working for ${OWNER.name} is doing right now, find the decision, rule, earlier work, state or fact on file that would change its next step\nQuery: `;
/** Vectors by text, oldest dropped first: a session's candidates and the standing pages come back check after check. */
const vectors = new Map<string, Float32Array>();
const VECTORS_KEPT = 8000;

async function vectorsOf(texts: readonly string[]): Promise<Float32Array[]> {
  const missing = [...new Set(texts.filter(text => !vectors.has(text)))];
  if (missing.length) (await embed(missing)).forEach((vector, at) => vectors.set(missing[at]!, Float32Array.from(vector)));
  const out = texts.map(text => { const vector = vectors.get(text)!; vectors.delete(text); vectors.set(text, vector); return vector; });
  for (const text of vectors.keys()) { if (vectors.size <= VECTORS_KEPT) break; vectors.delete(text); }
  return out;
}
const dot = (a: Float32Array, b: Float32Array): number => { let sum = 0; for (let at = 0; at < a.length; at++) sum += a[at]! * b[at]!; return sum; };

/** Reads the standing pages in ahead of the first check, which otherwise spends half a minute on them. */
export async function warm(pool: Pool): Promise<void> {
  const nothing = { trigger: "request", at: new Date(), text: "", recent: [], actions: [] } satisfies Moment;
  await vectorsOf((await standing(pool, new Work(), nothing)).map(embedded));
}

/** The items nearest the work, by the step with its project and request and by the step alone, taking turns. */
export async function nearest(work: Work, moment: Moment, items: readonly Item[], most: number): Promise<Item[]> {
  const step = moment.trigger === "request" ? moment.text.slice(0, 1500) : moment.text.slice(-1200);
  const whole = `${work.project}. ${work.request?.text.slice(0, 900) ?? ""}\n${moment.trigger === "work" ? moment.text.slice(-900) : ""}`;
  const [byStep, byWork, ...rest] = await vectorsOf([TASK + step, TASK + whole, ...items.map(embedded)]);
  const ranked = (query: Float32Array) => rest.map((vector, at) => [dot(query, vector), at] as const).sort((a, b) => b[0] - a[0]).map(([, at]) => at);
  const wholeOrder = ranked(byWork!), stepOrder = ranked(byStep!), picked = new Set<number>();
  for (let at = 0; at < items.length && picked.size < most; at++) {
    picked.add(wholeOrder[at]!);
    if (picked.size < most && at < most * 0.4) picked.add(stepOrder[at]!);
  }
  return [...picked].map(at => items[at]!);
}
