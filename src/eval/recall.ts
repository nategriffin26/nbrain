// The eval asks the record questions and says where each answer is lost, layer by layer: capture (its expected items are
// in memory, and visible to search), representation (each expected fact is in those items' own fields), retrieval (a
// search showed one of them), delivery (every fact shows in the results an agent reads, without a fetch) and utilization
// (whether the agent's reply used it correctly). No model grades any of it: what no search can recompute, whether the
// answer reached memory at all and how a reply used it, is labelled in the question file by someone who read the sources.
// A question from a real moment carries when it was asked (`at`) and the searches the agent made (`calls`), replayed as
// memory-mcp served them and as the record stood then.
// A question the record cannot answer (`absent`: a false premise, a thing that never happened) passes only when search
// says nothing strong: an honest "nothing" is what the asker needs, and a confident wrong hit is the failure.
// The owner's question file and recall-<date>.json live in BRAIN_HOME/eval.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import pg, { type Pool } from "pg";
import * as z from "zod";
import { BRAIN_HOME, ZONE } from "../config.js";
import { CallerError } from "../errors.js";
import { MCP_TOOLS } from "../mcp/contract.js";
import { renderResults, search, visibleSql, type SearchInput, type SearchResult } from "../memory/search.js";

/** A search an agent made, as memory-mcp's search tool takes it (a bare source string is a one-item list). */
export type Call = z.input<typeof MCP_TOOLS.search.input>;
/** memory-mcp's search sets `outside` and answers, beside the results, with the hits the caller's filters left out
 *  (`outside_filters`): a replayed call asks for them as the server does, and the eval reads them when search returns them. */
type Served = SearchInput & { outside?: boolean };
interface Beside { id: string; title: string; source: string; date: string; who: string; quote: string }
type Answer = SearchResult & { outside_filters?: Beside[] };
/** Whether the answer reached memory at all (`partial`: the part the question checks did, the rest never did). */
export type CaptureLabel = "captured" | "partial" | "missed";
/** How the agent's reply used what came back (`honest_no_answer`: said it found nothing, so the loss is upstream). */
export type UseLabel = "correct" | "partial" | "wrong" | "unsupported" | "ignored" | "honest_no_answer";
export const LAYERS = ["capture", "representation", "retrieval", "delivery", "utilization"] as const;
export type Layer = typeof LAYERS[number];
/** The first layer that lost a question's answer: `none` when none did, `absent` when the record holds no answer. */
export type Lost = Layer | "none" | "absent";

/** `filters` are part of the question ("… in 2025" with from/to): a question asked without them is a different one.
 *  `source` is the family it is counted under (texts, mail, money …). `capture`, `utilization` and `lost` (the first
 *  layer that lost the answer, compared with the eval's) are labels. A question with `calls` needs no `query` of its own. */
export interface Question {
  id: string; category: string; set?: string; source?: string; query?: string; filters?: Pick<SearchInput, "person" | "source" | "from" | "to">;
  at?: string; calls?: Call[]; expected?: string[]; facts?: string[]; absent?: boolean;
  capture?: CaptureLabel; utilization?: UseLabel; lost?: Lost;
}
/** One search a question ran: `rank` of its first result showing a gold item, else the `stage` that lost them from the
 *  results (with `outsideRank` when a gold item came back beside them), or why search `refused` it. */
export interface Searched { call?: number; query: string; rank?: number; outsideRank?: number; stage?: string; refused?: string }
/** `ok`, `stage` and `missing` are recall as this eval has always counted it: the top results only. `layers` holds each
 *  layer's verdict (null: nothing to check) and `lost` the first false one. `gone`: expected items no longer in memory;
 *  `hidden`: ones search may not show; `unrepresented`: facts in none of the expected items' own fields; `rank` and
 *  `outsideRank`: the best search's; `outsideFacts`: missing facts shown beside the results, which delivery counts. */
export interface Result {
  id: string; category: string; set: string; source?: string; absent?: true; ok: boolean; stage: string; missing: string[]; gold: string[]; top: string[]; ms: number;
  layers: Record<Layer, boolean | null>; lost: Lost; labelled?: Lost; gone?: string[]; hidden?: string[]; unrepresented?: string[];
  rank?: number; outsideRank?: number; outsideFacts?: string[]; searches: Searched[];
}
/** An expected item as stored: whether search may show it, and its own fields as one text (title, thread, sender,
 *  recipients, link, the people on it, its day and time as results print them, body). */
export interface Stored { id: string; visible: boolean; text: string }
/** A search the eval ran, with what came back, or why search refused its input. */
export interface Ran { input: Served; call?: number; found?: Answer; refused?: string }

const normal = (text: string) => text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[^a-z0-9$@+.']+/g, " ").trim();

const expectedOf = (question: Question) => [...new Set((question.expected ?? []).map(id => id.replace(/#\d+$/, "")))];

async function storedOf(pool: pg.Pool, ids: readonly string[]): Promise<Stored[]> {
  const { rows } = await pool.query<{ id: string; visible: boolean; at: Date | string; text: string }>(
    `SELECT i.id, (${visibleSql("i")}) AS visible, i.at, concat_ws(' ', i.title, i.thread_title, i.sender, i.sender_name, i.recipients::text, i.url,
       (SELECT string_agg(p.name, ' ') FROM memory.item_people r JOIN memory.people p ON p.id = r.person_id WHERE r.item_id = i.id), i.body) AS text
     FROM memory.items i WHERE i.id = ANY($1)`, [ids]);
  return rows.map(({ id, visible, at, text }) => {
    const when = new Date(at);
    const day = when.toLocaleDateString("en-US", { timeZone: ZONE, month: "short", day: "numeric", year: "numeric" });
    return { id, visible, text: `${text} ${day} ${when.toLocaleTimeString("en-US", { timeZone: ZONE, hour: "numeric", minute: "2-digit" })}` };
  });
}

/** Items quoting the rarest expected fact: what retrieval looks for when a question names no expected items. */
async function quoting(pool: pg.Pool, facts: readonly string[]): Promise<string[]> {
  const rarest = [...facts].sort((a, b) => b.length - a.length)[0];
  if (!rarest || rarest.length < 8) return [];
  const { rows } = await pool.query<{ item_id: string }>("SELECT DISTINCT item_id FROM memory.chunks c WHERE c.text ### $1::text AND c.text ILIKE $2 LIMIT 20", [rarest, `%${rarest}%`]);
  return rows.map(row => row.item_id);
}

/** Whether memory still holds `fact` word for word, as the eval checks hits: chunks with all of its words (BM25), then
 *  the normalised phrase; else an item's sender, recipients, title or link (a phone number shows only there), or a
 *  person page's emails and aliases. A fact held nowhere cannot be found by any search: its question
 *  needs updating. */
async function held(pool: pg.Pool, fact: string): Promise<boolean> {
  const { rows } = await pool.query<{ text: string }>(
    "SELECT c.heading || ' ' || coalesce(c.context, '') || ' ' || c.text AS text FROM memory.chunks c WHERE (c.heading &&& $1::text OR c.context &&& $1::text OR c.text &&& $1::text) ORDER BY pdb.score(c.id) DESC LIMIT 200", [fact]);
  const want = normal(fact);
  if (rows.some(row => normal(row.text).includes(want))) return true;
  const like = `%${fact.replace(/[\\%_]/g, "\\$&")}%`;
  const { rowCount } = await pool.query(
    `SELECT 1 FROM memory.items WHERE concat_ws(' ', sender, sender_name, recipients::text, title, thread_title, url) ILIKE $1
     UNION ALL SELECT 1 FROM memory.people WHERE concat_ws(' ', name, aliases::text, handles::text, relationship) ILIKE $1 LIMIT 1`, [like]);
  return (rowCount ?? 0) > 0;
}

/** Recall as the eval has always counted it, over the top results of the searches that ran: an absent question passes
 *  when at least one ran and none said anything strong, whatever its (empty) facts; any other on every fact shown. */
export function scoreQuestion(question: Question, found: readonly Pick<SearchResult, "results" | "nothing_strong">[]): { ok: boolean; missing: string[] } {
  if (question.absent) return { ok: found.length > 0 && found.every(each => each.nothing_strong === true), missing: [] };
  const shown = found.map(each => normal(renderResults(each.results))).join("\n");
  const missing = (question.facts ?? []).filter(fact => !shown.includes(normal(fact)));
  return { ok: missing.length === 0, missing };
}

/** The searches a question asks: its own query with its own filters over the ten results agents see, then each call the
 *  agent made, as memory-mcp serves it (its public input rules, `outside` set). One the input rules refuse comes back
 *  `refused`. Asked at a moment, each runs as of then (`asOf`, never a `to` of the caller's), and dates in its query count
 *  from that moment. */
export function searchesOf(question: Question, judge = true): Ran[] {
  const replay = { ...(question.at ? { asOf: question.at } : {}), ...(judge ? {} : { judge: false }), trace: true };
  const own: Ran[] = question.query === undefined ? [] : [{ input: { ...question.filters, query: question.query, limit: 10, ...replay } }];
  return [...own, ...(question.calls ?? []).map((call, at): Ran => {
    const served = MCP_TOOLS.search.input.safeParse(call);
    return served.success
      ? { call: at, input: { ...served.data, outside: true, ...replay } }
      : { call: at, input: { query: String(call.query), ...replay }, refused: z.prettifyError(served.error) };
  })];
}

/** Where one search left the gold items: the rank of its first result showing one; else the stage that lost them from the
 *  results, `candidates` (no channel found any), `fused N` (fusion ranked the best Nth, past the results) or `judged out`
 *  (fused within the results, then pushed out by the judge or the strong-first order), with `outsideRank` when one came
 *  back beside the results instead. */
function located({ input, found }: Ran, gold: readonly string[]): { rank?: number; outsideRank?: number; stage?: string } {
  if (!found || gold.length === 0) return {};
  const { shown, fused } = found.trace!;
  const at = shown.findIndex(ids => ids.some(id => gold.includes(id)));
  if (at >= 0) return { rank: at + 1 };
  const beside = (found.outside_filters ?? []).findIndex(hit => gold.includes(hit.id));
  const best = Math.min(...gold.map(id => fused.indexOf(id)).filter(rank => rank >= 0)) + 1;
  return { ...(beside >= 0 ? { outsideRank: beside + 1 } : {}), stage: !Number.isFinite(best) ? "candidates" : best <= (input.limit ?? 10) ? "judged out" : `fused ${best}` };
}

/** Closest to the results first: judged out, then the best fused rank, then never a candidate. */
const nearness = (stage: string) => stage === "judged out" ? 0 : stage.startsWith("fused ") ? Number(stage.slice(6)) : Infinity;

function used(label: UseLabel | undefined): boolean | null {
  switch (label) {
    case "correct": return true;
    case "partial": case "wrong": case "unsupported": case "ignored": return false;
    case "honest_no_answer": case undefined: return null;
  }
}

/** Every layer's verdict for one question, from its expected items as stored, the gold items retrieval looks for (the
 *  visible expected items, or items quoting its rarest fact when it names none) and the searches it ran. Retrieval and
 *  delivery count what came back beside the results too, as an agent reads it; `ok` stays the top results only. `stage`
 *  is the legacy diagnosis, short of `stale`, which needs the whole record: `no search` when none was asked, `refused`
 *  when search refused every one. */
export function layersOf(question: Question, stored: readonly Stored[], gold: readonly string[], ran: readonly Ran[]): Omit<Result, "id" | "category" | "set" | "source" | "absent" | "ms" | "labelled"> {
  const found = ran.flatMap(each => each.found ?? []);
  const { ok, missing } = scoreQuestion(question, found);
  const searches = ran.map((each): Searched => ({ ...(each.call === undefined ? {} : { call: each.call }), query: each.input.query, ...(each.refused ? { refused: each.refused } : located(each, gold)) }));
  const best = (ranks: number[]) => ranks.length ? Math.min(...ranks) : undefined;
  const rank = best(searches.flatMap(each => each.rank ?? []));
  const outsideRank = best(searches.flatMap(each => each.outsideRank ?? []));
  const top = question.absent ? found.flatMap(each => each.results).filter(hit => hit.strength === "strong").map(hit => hit.id).slice(0, 5) : (found[0]?.results ?? []).slice(0, 5).map(hit => hit.id);
  const unsearched = ran.length === 0 ? "no search" : "refused";
  const utilization = used(question.utilization);
  if (question.absent) {
    const layers = { capture: null, representation: null, retrieval: null, delivery: null, utilization };
    return { ok, stage: ok ? "ok" : found.length ? "strong" : unsearched, missing, gold: [], top, layers, lost: "absent", searches };
  }
  const facts = question.facts ?? [];
  const expected = expectedOf(question);
  const gone = expected.filter(id => !stored.some(item => item.id === id));
  const hidden = stored.filter(item => !item.visible).map(item => item.id);
  const capture = question.capture === "missed" ? false : expected.length ? gone.length + hidden.length === 0 : question.capture ? true : null;
  const own = stored.map(item => normal(item.text));
  const unrepresented = stored.length ? facts.filter(fact => !own.some(text => text.includes(normal(fact)))) : [];
  const beside = normal(found.flatMap(each => (each.outside_filters ?? []).map(hit => `${hit.title} ${hit.who} ${hit.date} ${hit.quote}`)).join("\n"));
  const outsideFacts = missing.filter(fact => beside.includes(normal(fact)));
  const retrieval = gold.length && found.length ? rank !== undefined || outsideRank !== undefined : null;
  const layers = { capture, representation: stored.length ? unrepresented.length === 0 : null, retrieval, delivery: found.length ? missing.length === outsideFacts.length : null, utilization };
  const lost = LAYERS.find(layer => layers[layer] === false) ?? "none";
  const lostBy = searches.flatMap(each => each.stage ?? []).sort((a, b) => nearness(a) - nearness(b))[0];
  const stage = ok ? "ok" : found.length === 0 ? unsearched : gold.length === 0 ? "no gold" : rank !== undefined ? "quote" : lostBy!;
  return {
    ok, stage, missing, gold: [...gold], top, layers, lost, searches,
    ...(gone.length ? { gone } : {}), ...(hidden.length ? { hidden } : {}), ...(unrepresented.length ? { unrepresented } : {}),
    ...(rank === undefined ? {} : { rank }), ...(outsideRank === undefined ? {} : { outsideRank }), ...(outsideFacts.length ? { outsideFacts } : {}),
  };
}

export async function runRecall(pool: pg.Pool, questions: readonly Question[], { judge = true } = {}): Promise<Result[]> {
  const results: Result[] = [];
  for (const question of questions.filter(each => each.absent || (each.facts?.length ?? 0) > 0)) {
    const now = question.at === undefined ? undefined : new Date(question.at);
    if (now && Number.isNaN(now.getTime())) throw new Error(`${question.id}: at is not a time: ${question.at}`);
    const expected = question.absent ? [] : expectedOf(question);
    const stored = expected.length ? await storedOf(pool, expected) : [];
    const gold = question.absent ? [] : expected.length ? stored.filter(item => item.visible).map(item => item.id) : await quoting(pool, question.facts ?? []);
    const started = Date.now();
    const ran: Ran[] = [];
    for (const each of searchesOf(question, judge)) {
      if (each.refused) { ran.push(each); continue; }
      try {
        ran.push({ ...each, found: await search(pool, each.input, now) });
      } catch (error) {
        // memory-mcp answers input search cannot read (a date it cannot parse) with this error, and nothing else
        if (!(error instanceof CallerError)) throw error;
        ran.push({ ...each, refused: error.message });
      }
    }
    const ms = Date.now() - started;
    const scored = layersOf(question, stored, gold, ran);
    // a fact no longer anywhere in memory (a note rewritten as the truth changed, an item gone) is the question's fault
    const stale = !scored.ok && scored.layers.delivery !== null && (await Promise.all(scored.missing.map(fact => held(pool, fact)))).some(found => !found);
    results.push({
      id: question.id, category: question.category, set: question.set ?? "", ...(question.source ? { source: question.source } : {}), ...(question.absent ? { absent: true as const } : {}),
      ...scored, ...(stale ? { stage: "stale" } : {}), ms, ...(question.lost ? { labelled: question.lost } : {}),
    });
  }
  return results;
}

const LOSSES: readonly Lost[] = [...LAYERS, "none", "absent"];
/** A question none of whose searches ran: none was asked, or search refused each one. */
const unsearched = (result: Result) => result.stage === "no search" || result.stage === "refused";

/** `ok`/`n` count the answerable questions that ran a search; `abstain` the ones with no answer, kept apart so recall
 *  stays comparable with runs before they existed. `refused` counts searches memory-mcp would have refused, which neither
 *  find an answer nor abstain. `layers` counts each layer's passes over the questions it could check, `lost` (and per
 *  family, `bySource`) where each question first lost its answer, and `labelled` how often that agrees with the label. */
export function summarize(all: readonly Result[]) {
  const results = all.filter(each => !each.absent && !unsearched(each));
  const absent = all.filter(each => each.absent && !unsearched(each));
  const refused = all.flatMap(each => each.searches).filter(each => each.refused).length;
  const tally = (key: (result: Result) => string) => {
    const out: Record<string, string> = {};
    for (const [name, group] of Object.entries(Object.groupBy(results, key))) out[name] = `${group!.filter(each => each.ok).length}/${group!.length}`;
    return out;
  };
  const ms = results.map(each => each.ms).sort((a, b) => a - b);
  const stages: Record<string, number> = {};
  for (const each of results.filter(result => !result.ok)) { const kind = each.stage.replace(/ \d+$/, ""); stages[kind] = (stages[kind] ?? 0) + 1; }
  const stale = results.filter(each => each.stage === "stale").map(each => each.id);
  const layers = Object.fromEntries(LAYERS.map(layer => {
    const checked = all.filter(each => each.layers[layer] !== null);
    return [layer, `${checked.filter(each => each.layers[layer]).length}/${checked.length}`];
  }));
  const losses = (group: readonly Result[]) => Object.fromEntries(LOSSES.map(lost => [lost, group.filter(each => each.lost === lost).length]));
  const families = Object.entries(Object.groupBy(all.filter(each => each.source), each => each.source!));
  const labelled = all.filter(each => each.labelled);
  const differ = labelled.filter(each => each.labelled !== each.lost).map(each => each.id);
  return {
    n: results.length, ok: results.filter(each => each.ok).length, stale: stale.length,
    ...(absent.length ? { abstain: { n: absent.length, ok: absent.filter(each => each.ok).length } } : {}),
    ...(refused ? { refused } : {}),
    // Summary consumers get a short list of questions to update, by id.
    ...(stale.length ? { needsUpdate: stale.join(", ").slice(0, 120) } : {}),
    medianMs: ms[Math.floor(ms.length / 2)] ?? 0, p90Ms: ms[Math.floor(ms.length * 0.9)] ?? 0, bySet: tally(each => each.set || "-"), byCategory: tally(each => each.category), stages,
    layers, lost: losses(all),
    ...(families.length ? { bySource: Object.fromEntries(families.map(([name, group]) => [name, `${group!.length}: ${Object.entries(losses(group!)).flatMap(([lost, n]) => n ? [`${lost} ${n}`] : []).join(", ")}`])) } : {}),
    ...(labelled.length ? { labelled: { agree: `${labelled.length - differ.length}/${labelled.length}`, ...(differ.length ? { differ: differ.join(", ").slice(0, 120) } : {}) } } : {}),
  };
}

const QUESTIONS = process.env.EVAL_QUESTIONS ?? `${BRAIN_HOME}/eval/memory-v2.json`;

async function evaluate(pool: Pool, file = QUESTIONS, judge = true) {
  const { questions } = JSON.parse(await readFile(file, "utf8")) as { questions: Question[] };
  const results = await runRecall(pool, questions, { judge });
  const summary = summarize(results);
  const out = `${BRAIN_HOME}/eval/recall-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.json`;
  // The question file is provenance, not a result.
  await mkdir(`${BRAIN_HOME}/eval`, { recursive: true });
  await writeFile(out, JSON.stringify({ summary, questions: file, judge, results }, null, 1));
  return { summary, results, out };
}

/** What lost a question's answer, in a line. */
function why(result: Result): string {
  switch (result.lost) {
    case "capture": return result.gone ? `not in memory: ${result.gone.join(", ")}` : result.hidden ? `hidden from search: ${result.hidden.join(", ")}` : "labelled missed";
    case "representation": return `not in its items: ${JSON.stringify(result.unrepresented)}`;
    case "retrieval": return result.stage;
    case "delivery": return `${result.stage}, missing ${JSON.stringify(result.missing.filter(fact => !result.outsideFacts?.includes(fact)))}`;
    case "utilization": return "the reply, as labelled";
    case "absent": return result.stage === "strong" ? `answered by ${result.top.join(", ")}` : result.stage;
    case "none": return result.outsideFacts ? `shown only beside the results (outside_filters): ${JSON.stringify(result.outsideFacts)}` : result.stage;
  }
}

export async function evalCommand(args: string[]): Promise<void> {
  const judge = !args.includes("--no-judge");
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
  try {
    const { summary, results, out } = await evaluate(pool, args.find(arg => !arg.startsWith("--")), judge);
    console.info(JSON.stringify(summary, null, 1));
    for (const each of results.filter(result => result.absent ? !result.ok : result.lost !== "none" || !result.ok && !unsearched(result))) {
      console.info(`${each.id} ${each.lost}${each.labelled && each.labelled !== each.lost ? ` (labelled ${each.labelled})` : ""}: ${why(each)}`);
    }
    console.info(`→ ${out}`);
  } finally {
    await pool.end();
  }
}
