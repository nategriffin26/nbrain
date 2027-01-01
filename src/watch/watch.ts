// The watcher. Agents' steps come in as they happen (server.ts); each moment worth a look is checked in the background, one
// at a time per agent; a note waits here for the agent's next post in the same run. Every look, note and outcome is a row in
// brain.watch. An agent is never made to wait, and a look that fails only leaves it without a note.
import type { Pool } from "pg";
import { z } from "zod";
import type { Usage } from "../models.js";
import { redactTexts } from "../sessions/redact.js";
import { decide, handed, outcomeOf, searchesFor, type Note, type Terms } from "./decide.js";
import { nearest, news, onFile, ownWords, standing, visible, type Item } from "./find.js";
import { startNotes } from "./start.js";
import type { BoundaryTrial } from "./trial.js";
import { clip, join, overlap, situation, stepLine, Work, type Moment } from "./work.js";

export const Post = z.object({
  session: z.string().min(1).max(200),
  /** The run this is part of: from one request, or whatever woke the agent, until it stops. A note is for one run. */
  run: z.string().min(1).max(200),
  /** The session it runs under or was started from. */
  root: z.string().max(200).optional(),
  harness: z.string().max(40),
  project: z.string().max(200).default(""),
  title: z.string().max(400).optional(),
  cwd: z.string().max(1000).optional(),
  steps: z.array(z.object({
    at: z.iso.datetime({ offset: true }), kind: z.enum(["ask", "say", "call", "result"]), by: z.enum(["owner", "agent"]).optional(),
    speaker: z.literal("dross").optional(),
    tool: z.string().max(200).optional(), text: z.string(), error: z.boolean().optional(),
  })).default([]),
  handed: z.array(z.number().int()).default([]),
  ended: z.boolean().default(false),
});
export type Post = z.infer<typeof Post>;

const NEAREST = 20;
const CHECKS_AT_ONCE = 4;
/** Two notes whose words overlap this much say the same thing. */
const SAME_NOTE = 0.6;
/** An item the editor turned down twice in a session is not shown again. */
const TURNED_DOWN = 2;
/** A note not picked up by then is about work that has moved on. */
const NOTE_WAITS_MS = 10 * 60_000;
/** Steps after a note that show what became of it. */
const STEPS_TO_JUDGE = 12;
const QUIET_MS = 10 * 60_000;
const FORGET_MS = 12 * 3600_000;

/** A note on its way to an agent, or with it. `before`, the work it was written against, is kept until it is judged. */
interface Sent { id: number; run: string; at: number; note: Note; state: "ready" | "handed" | "judged"; before: string; after: string[] }
interface Agent {
  post: Post; work: Work; seen: number; checking: boolean;
  next?: { moment: Moment; run: string; activation: string };
  /** Ends the looks of the current run. */
  stop: AbortController;
  sent: Sent[];
  turned: Map<string, number>;
}

export interface Parts { find: typeof candidates; decide: typeof decide; outcomeOf: typeof outcomeOf; trial?: BoundaryTrial }
/** Why a look ended without a decision, when nothing went wrong. */
class Stopped extends Error {}

/** Every item that could bear on a moment, once each. */
async function candidates(pool: Pool, agent: { post: Post; work: Work }, moment: Moment, terms: Terms): Promise<Item[]> {
  const watched = { session: agent.post.session, root: agent.post.root, work: agent.work }, now = moment.at;
  const [own, written, fresh, held] = await Promise.all([
    onFile(pool, ownWords(agent.work, moment), watched, now),
    searchesFor(agent.work, moment, terms).then(searches => onFile(pool, searches, watched, now)).catch(error => {
      if (error instanceof Stopped || terms.signal.aborted) throw error;
      console.error(`${new Date().toISOString()} watch: no written searches:`, (error as Error).message);
      return [];
    }),
    news(pool, watched, now),
    standing(pool, agent.work, moment),
  ]);
  return [...new Map([...own, ...written, ...fresh, ...held].map(item => [item.id, item])).values()];
}

/** Whether a private mark covers a session, one it was started from, or the run itself (a chat turn is a run). */
export async function isPrivate(pool: Pool, post: Pick<Post, "session" | "root" | "run">): Promise<boolean> {
  const ids = [post.session, post.root].filter(id => id !== undefined);
  const { rows } = await pool.query(`SELECT 1 FROM memory.hidden_session_ids() AS hidden(id) WHERE hidden.id = ANY($1)
    UNION ALL SELECT 1 FROM memory.marked_items() AS marked(id) WHERE marked.id = ANY($2) LIMIT 1`, [ids, [...ids.map(id => `session:${id}`), `chat:turn:${post.run}`]]);
  return rows.length > 0;
}

export class Watcher {
  private readonly agents = new Map<string, Agent>();
  /** Posts of one agent are taken in the order they came. */
  private readonly lines = new Map<string, Promise<unknown>>();
  private readonly waiting: (() => void)[] = [];
  private readonly parts: Parts;
  private running = 0;
  /** Ends every model call when the switch goes off. */
  private off = new AbortController();

  constructor(private readonly pool: Pool, private readonly isOn: () => boolean = () => true, parts: Partial<Parts> = {}) {
    this.parts = { find: candidates, decide, outcomeOf, ...parts };
  }

  /** Takes an agent's latest steps and answers with the notes that are ready for this run of it. */
  take(post: Post): Promise<{ id: number; text: string }[]> {
    // The assistant's endless thread is compiled anew for each run, so what is kept of it lasts one run too.
    const key = post.session.startsWith("dr:") ? `${post.session} ${post.run}` : post.session;
    const taken = (this.lines.get(key) ?? Promise.resolve()).then(() => this.read(key, post));
    const line = taken.catch(() => {}).then(() => { if (this.lines.get(key) === line) this.lines.delete(key); });
    this.lines.set(key, line);
    return taken;
  }

  /** Stops every look and model call now, and forgets what every agent was doing. */
  stop(): void {
    this.off.abort(new Stopped("the watcher is off"));
    this.off = new AbortController();
    for (const key of [...this.agents.keys()]) this.forget(key);
  }

  /** Judges notes whose agent has gone quiet, and forgets agents not heard from in half a day. */
  tidy(now = Date.now()): void {
    if (!this.isOn()) return this.stop();
    for (const [key, agent] of this.agents) {
      if (now - agent.seen > QUIET_MS) this.judge(agent, 1);
      if (now - agent.seen > FORGET_MS) this.forget(key);
    }
  }

  private forget(key: string): void {
    this.agents.get(key)?.stop.abort(new Stopped("the session is no longer watched"));
    this.agents.delete(key);
  }

  private async read(key: string, post: Post): Promise<{ id: number; text: string }[]> {
    if (!this.isOn()) { this.stop(); return []; }
    if (await isPrivate(this.pool, post)) { this.forget(key); return []; }
    if (!this.isOn()) return [];
    const now = Date.now();
    const activation = this.parts.trial?.current() ?? "";
    let agent = this.agents.get(key);
    if (!agent) this.agents.set(key, agent = { post, work: new Work(), seen: now, checking: false, stop: new AbortController(), sent: [], turned: new Map() });
    if (agent.post.run !== post.run) this.over(agent);
    agent.post = { ...agent.post, ...post, title: post.title ?? agent.post.title };
    agent.seen = now;
    agent.work.project = agent.post.project;
    agent.work.title = agent.post.title ?? "";
    for (const sent of agent.sent) if (sent.state === "ready" && sent.run === post.run && post.handed.includes(sent.id)) {
      sent.state = "handed";
      this.save("UPDATE brain.watch SET handed_at = now() WHERE id = $1", [sent.id]);
    }
    for (const step of post.steps) {
      if (step.kind !== "result" || step.error) for (const sent of agent.sent) if (sent.state === "handed") sent.after.push(stepLine(step));
      const moment = agent.work.take(step, !!activation);
      if (!moment || post.ended) continue;
      if (activation && moment.trigger === "request") {
        // Both clients post without blocking the agent. Return the startup evidence on this reply, not a later poll.
        await this.look(agent, moment, post.run, AbortSignal.any([agent.stop.signal, this.off.signal]), activation);
      } else agent.next = { moment: agent.next ? join(agent.next.moment, moment) : moment, run: post.run, activation };
    }
    this.judge(agent, STEPS_TO_JUDGE);
    if (post.ended) {
      this.over(agent);
      if (post.session.startsWith("dr:")) this.agents.delete(key);
      return [];
    }
    if (agent.next && !agent.checking) void this.check(agent);
    const ready = agent.sent.filter(sent => sent.state === "ready" && sent.run === post.run && now - sent.at < NOTE_WAITS_MS);
    const open = new Set((await visible(this.pool, ready.map(sent => sent.note.item))).map(item => item.id));
    if (ready.length && (!this.isOn() || await isPrivate(this.pool, post))) return [];
    return ready.filter(sent => open.has(sent.note.item.id) && !post.handed.includes(sent.id)).map(sent => ({ id: sent.id, text: handed(sent.note) }));
  }

  /** The agent's run is over: its looks stop, its handed notes are judged on what it did, and those it never got are dropped. */
  private over(agent: Agent): void {
    agent.stop.abort(new Stopped("the run ended first"));
    agent.stop = new AbortController();
    agent.next = undefined;
    this.judge(agent, 1);
    agent.sent = agent.sent.filter(sent => sent.state !== "ready");
    // A note whose run did nothing after it says nothing about its worth.
    for (const sent of agent.sent) if (sent.state === "handed") { sent.state = "judged"; sent.before = ""; }
  }

  private async check(agent: Agent): Promise<void> {
    agent.checking = true;
    try {
      while (agent.next) {
        const { moment, run, activation } = agent.next, { signal } = agent.stop;
        agent.next = undefined;
        await this.turn(() => this.look(agent, moment, run, AbortSignal.any([signal, this.off.signal]), activation));
      }
    } catch (error) {
      console.error(`${new Date().toISOString()} watch:`, (error as Error).message);
    } finally { agent.checking = false; }
  }

  /** Runs `job` once fewer than CHECKS_AT_ONCE others are running. */
  private async turn(job: () => Promise<void>): Promise<void> {
    if (this.running >= CHECKS_AT_ONCE) await new Promise<void>(resolve => this.waiting.push(resolve));
    this.running++;
    try { await job(); } finally { this.running--; this.waiting.shift()?.(); }
  }

  /** What every model call about `post`'s work is made under. */
  private terms(post: Post, signal: AbortSignal, used: (usage: Usage) => void): Terms {
    return {
      signal, used,
      job_id: post.root || post.run,
      origin: post.session.startsWith("dr:") ? "dross" : "worker",
      open: items => visible(this.pool, items),
      allowed: async () => {
        signal.throwIfAborted();
        if (!this.isOn()) throw new Stopped("the watcher is off");
        if (await isPrivate(this.pool, post)) throw new Stopped("marked private");
        signal.throwIfAborted();
      },
    };
  }

  private async look(agent: Agent, moment: Moment, run: string, signal: AbortSignal, activation: string): Promise<void> {
    let failed: boolean | undefined = true;
    try {
      failed = await this.checkMoment(agent, moment, run, signal, activation);
    } finally {
      if (!signal.aborted && failed !== undefined) this.parts.trial?.observe(activation, run, failed, moment.trigger === "request" ? "start" : "boundary");
    }
  }

  private async checkMoment(agent: Agent, moment: Moment, run: string, signal: AbortSignal, activation: string): Promise<boolean | undefined> {
    const started = performance.now(), { post } = agent, spent: Record<string, [number, number, number]> = {};
    const terms = this.terms(post, signal, ({ model, input, cached, output }) => { const sum = spent[model] ??= [0, 0, 0]; sum[0] += input; sum[1] += cached; sum[2] += output; });
    const before = situation(agent.work, moment);
    let ended: string, note: Note | undefined, startup: Note[] = [];
    try {
      signal.throwIfAborted();
      const had = agent.sent.filter(sent => sent.state !== "ready" || sent.run === run).map(sent => sent.note);
      if (activation && moment.trigger === "request") {
        const found = await startNotes(this.pool, { session: post.session, root: post.root, work: agent.work }, moment);
        startup = found.filter(one => !had.some(other => one.item.id === other.item.id || overlap(one.quote, other.quote) >= SAME_NOTE));
        ended = startup.length ? "note" : "no exact match or sibling change";
      } else {
        const read = agent.work.read.map(text => text.toLowerCase());
        const found = await this.parts.find(this.pool, agent, moment, terms);
        const near = (await nearest(agent.work, moment, found, NEAREST + 12)).filter(item => !had.some(one => one.item.id === item.id)
          && (agent.turned.get(item.id) ?? 0) < TURNED_DOWN && !read.some(text => text.includes(item.quote.slice(0, 160).toLowerCase()))).slice(0, NEAREST);
        const items = await terms.open(near), told = (await terms.open(had.map(one => one.item))).map(item => had.find(one => one.item.id === item.id)!.text);
        if (items.length) {
          const decision = await this.parts.decide(agent.work, moment, items, told, terms);
          ({ ended, note } = decision);
          if (note && had.some(one => overlap(note!.text, one.text) >= SAME_NOTE)) { note = undefined; ended = "said before"; }
          if (!note) for (const id of decision.looked) agent.turned.set(id, (agent.turned.get(id) ?? 0) + 1);
        } else ended = "nothing new on file";
      }
      await terms.allowed();
    } catch (error) {
      note = undefined;
      startup = [];
      const why = error instanceof Stopped ? error : signal.reason instanceof Stopped ? signal.reason : undefined;
      // Work marked private meanwhile leaves no row either.
      if (why?.message === "marked private") return;
      ended = why ? why.message : `failed: ${(error as Error).message.slice(0, 200)}`;
      if (!why) console.error(`${new Date().toISOString()} watch: look failed for ${post.session}:`, (error as Error).message);
    }
    const [doing] = note || startup.length ? await redactTexts([clip(moment.trigger === "request" ? moment.text : moment.actions.map(stepLine).slice(-3).join("\n"), 600)]) : [""];
    const trigger = moment.boundary ?? (activation ? "start" : moment.trigger);
    for (const sent of startup.length ? startup : [note]) {
      const { rows: [row] } = await this.pool.query<{ id: string }>(`INSERT INTO brain.watch
        (session, harness, project, title, at, trigger, ended, ms, spent, doing, note, quote, different, source_id, source, source_at, source_who, source_title)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
        [post.session, post.harness, post.project, clip(post.title ?? "", 200), moment.at, trigger, ended, Math.round(performance.now() - started), spent,
          doing, sent?.text, sent?.quote, sent?.different, sent?.item.id, sent?.item.source, sent?.item.date, sent && (sent.speaker ?? sent.item.who), sent && clip(sent.item.title, 200)]);
      if (sent && !signal.aborted) agent.sent.push({ id: Number(row!.id), run, at: Date.now(), note: sent, state: "ready", before, after: [] });
    }
    return ended.startsWith("failed:");
  }

  /** Asks what became of each handed note that `steps` have followed. */
  private judge(agent: Agent, steps: number): void {
    for (const sent of agent.sent) {
      if (sent.state !== "handed" || sent.after.length < steps) continue;
      const { id, before, note, after } = sent;
      sent.state = "judged";
      sent.before = "";
      sent.after = [];
      void this.parts.outcomeOf(before, note, after, this.terms(agent.post, this.off.signal, () => {})).then(
        ({ outcome, did }) => this.save("UPDATE brain.watch SET outcome = $2, did = $3 WHERE id = $1", [id, outcome, did]),
        error => { if (!(error instanceof Stopped)) console.error(`${new Date().toISOString()} watch: note ${id} not judged:`, (error as Error).message); });
    }
  }

  private save(sql: string, values: unknown[]): void {
    this.pool.query(sql, values).catch(error => console.error(`${new Date().toISOString()} watch: not saved:`, (error as Error).message));
  }
}
