// One watched agent, as the watcher sees it: what it was asked, what it has done and read, and the moments worth a look.
// Everything here is kept in memory only, while the agent works.

export interface Step {
  at: string;
  kind: "ask" | "say" | "call" | "result";
  /** Who asked, on an `ask`. */
  by?: "owner" | "agent";
  speaker?: "dross";
  tool?: string;
  text: string;
  error?: boolean;
}

/** A point where a note could still change what comes next. `text` is what the agent just did, `recent` the steps before. */
type Boundary = "repository" | "service" | "deploy" | "repeated error" | "pre-finish";
export interface Moment { trigger: "request" | "work"; boundary?: Boundary; at: Date; text: string; recent: string[]; actions: Step[] }

/** Calls that make a batch of work when the agent says nothing; Hindsight's session watcher uses the same number. */
const CALLS_PER_MOMENT = 5;
/** Characters of what the agent has read that are kept, newest first, to tell what it already knows. */
const READ_KEPT = 400_000;

export const clip = (text: string, most: number): string => (text.length <= most ? text : `${text.slice(0, most)} …`);

function askedBy(step?: Step): string {
  switch (step?.speaker ?? step?.by) {
    case "owner": return "the owner";
    case "dross": return "Dross (worker brief, not the owner's words)";
    case "agent": return "an agent or automation";
    case undefined: return "an unknown speaker";
  }
}

export function stepLine(step: Step): string {
  switch (step.kind) {
    case "say": return `agent said: ${clip(step.text, 1500)}`;
    case "call": return `agent called ${clip(step.text, 600)}`;
    case "ask": return `${askedBy(step)} asked: ${clip(step.text, 200)}`;
    case "result": return `${step.tool ?? "a tool"} failed: ${step.text.slice(-300)}`;
  }
}

export class Work {
  project = "";
  title = "";
  request?: Step;
  /** Requests before the current one, oldest first. */
  earlier: string[] = [];
  /** Everything the agent has had in front of it, oldest first. */
  read: string[] = [];
  private kept = 0;
  private recent: string[] = [];
  private batch: Step[] = [];
  private readonly crossed = new Set<string>();

  private boundary(step: Step): Boundary | undefined {
    const tool = step.tool ?? "";
    if (step.kind === "result" && step.error) {
      const key = `failure:${tool} ${step.text.trim().slice(0, 300).replace(/\b\d+\b/g, "#")}`;
      if (!this.crossed.has(key)) { this.crossed.add(key); return; }
      if (this.crossed.has(`repeat:${key}`)) return;
      this.crossed.add(`repeat:${key}`);
      return "repeated error";
    }
    if (step.kind !== "call") return;
    // Clients send `tool JSON`. A clipped call may lack its closing brace. Do not treat the description
    // or a search for a command as an action.
    const field = (name: string) => new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(step.text)?.[1] ?? "";
    const path = field("path"), command = /^(bash|shell|exec)$/.test(tool) ? field("command").replaceAll("\\n", "\n") : "";
    if (/(?:^|_)(?:deploy|restart)$/.test(tool)
      || /(?:^|[;&|\n])\s*(?:sudo\s+)?(?:launchctl kickstart|(?:kubectl rollout|systemctl|docker(?: compose)?) restart|(?:(?:npm|pnpm|bun|make|bash|sh) (?:run )?)?(?:[\w./-]+\/)?(?:deploy|restart)(?:[.-]\w+)*)(?=\s|[;|&]|$)/.test(command)) return "deploy";
    if (/^(?:job_finish|finish_job|worker_land|message_user|bridge_send|commit)$/.test(tool)
      || /^(?:write|edit)$/.test(tool) && /(?:^|\/)DONE\.txt$/.test(path)
      || /(?:^|[;&|\n])\s*(?:git (?:-C \S+ )?(?:commit|push)|bridge_send)\b/.test(command)) return "pre-finish";
    const repo = /(?:^|\/)(?:Projects|projects|work|repos)\/([\w.-]+)(?:\/|$|\s)/.exec(path || command)?.[1]
      ?? /^(?:\.\.\/)+([\w.-]+)\//.exec(path)?.[1] ?? /(?:^|[;&|\n])\s*(?:cd|git -C)\s+(?:\.\.\/|\/[^\s;&]+\/)([\w.-]+)/.exec(command)?.[1];
    if (repo && repo !== this.project && !this.crossed.has(`repo:${repo}`)) {
      this.crossed.add(`repo:${repo}`);
      return "repository";
    }
    const service = /^mcp__([a-z0-9_-]+?)__/.exec(tool)?.[1] || field("service") ||
      /https?:\/\/([^/\s"']+)/.exec(field("url") || path || (/\b(?:curl|wget)\b/.test(command) ? command : ""))?.[1];
    if (service && !this.crossed.has(`service:${service}`)) {
      this.crossed.add(`service:${service}`);
      return "service";
    }
  }

  /** In boundary mode quiet steps still inform later checks and outcome judgments. */
  take(step: Step, boundaries = false): Moment | undefined {
    this.remember(step.text);
    if (step.kind === "ask") {
      if (this.request) this.earlier = [...this.earlier, stepLine(this.request)].slice(-3);
      this.crossed.clear();
      this.request = step;
      this.batch = [];
      const recent = this.recent;
      this.recent = [...recent, stepLine(step)].slice(-12);
      return { trigger: "request", at: new Date(step.at), text: step.text, recent: [], actions: [] };
    }
    if (step.kind === "result" && !step.error) return undefined;
    this.recent = [...this.recent, stepLine(step)].slice(-12);
    this.batch.push(step);
    if (boundaries && this.batch.length > 12) this.batch.shift();
    const boundary = boundaries ? this.boundary(step) : undefined;
    const done = boundaries ? !!boundary : step.kind === "result" || (step.kind === "say" && step.text.length >= 60)
      || this.batch.filter(one => one.kind === "call").length >= CALLS_PER_MOMENT;
    // A session first seen mid-work has no request to weigh a note against, so it waits for the next one.
    if (!done || !this.request) return undefined;
    const actions = this.batch;
    this.batch = [];
    return { trigger: "work", boundary, at: new Date(step.at), text: actions.map(stepLine).join("\n").slice(-6000), recent: this.recent, actions };
  }

  private remember(text: string): void {
    this.read.push(text);
    this.kept += text.length;
    while (this.kept > READ_KEPT && this.read.length > 1) this.kept -= this.read.shift()!.length;
  }
}

/** Two moments that wait behind the same check become one: the newer, with the work of both. */
export function join(older: Moment, newer: Moment): Moment {
  if (newer.trigger === "request" || older.trigger === "request") return newer;
  return { ...newer, text: `${older.text}\n${newer.text}`.slice(-6000), actions: [...older.actions, ...newer.actions] };
}

/** The work as a reader sees it. */
export function situation(work: Work, moment: Moment): string {
  const lines = [`PROJECT: ${work.project} (${work.title})`, `WHAT THE AGENT WAS ASKED (by ${askedBy(work.request)}):`, clip(work.request?.text ?? "", 5000)];
  if (work.earlier.length) lines.push("", "ASKED EARLIER IN THE SAME SESSION:", ...work.earlier.slice(-2).map(text => clip(text, 500)));
  if (moment.trigger === "request") return [...lines, "", "IT HAS JUST BEEN ASKED AND HAS NOT STARTED."].join("\n");
  if (moment.recent.length) lines.push("", "ITS STEPS, OLDEST FIRST:", moment.recent.join("\n").slice(-4000));
  return [...lines, "", "WHAT IT JUST DID:", moment.text.slice(-3000)].join("\n");
}

const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(/[a-z_][a-z0-9_]{2,}|\d+(?:\.\d+)?/g) ?? []);

/** How much of `text`'s wording `other` holds, 0 to 1. */
export function overlap(text: string, other: string): number {
  const words = wordsOf(text), held = wordsOf(other);
  return words.size ? [...words].filter(word => held.has(word)).length / words.size : 0;
}

/** The passage of what the agent has read that comes closest to `quote`, and how much of the quote it holds. */
export function closest(quote: string, read: readonly string[]): { share: number; text: string } {
  const words = [...wordsOf(quote)].filter(word => word.length > 3 || /\d/.test(word));
  let best = { share: 0, text: "" };
  if (words.length < 3) return best;
  for (const text of read) {
    const low = text.toLowerCase();
    if (words.filter(word => low.includes(word)).length / words.length <= best.share) continue;
    for (let at = 0; at < text.length; at += 400) {
      const passage = text.slice(at, at + 800), held = wordsOf(passage);
      const share = words.filter(word => held.has(word)).length / words.length;
      if (share > best.share) best = { share, text: passage };
    }
  }
  return best;
}
