// One watched agent, as the watcher sees it: what it was asked, what it has done and read, and the moments worth a look.
// Everything here is kept in memory only, while the agent works.

export interface Step {
  at: string;
  kind: "ask" | "say" | "call" | "result";
  /** Who asked, on an `ask`. */
  by?: "owner" | "agent";
  tool?: string;
  text: string;
  error?: boolean;
}

/** A point where a note could still change what comes next. `text` is what the agent just did, `recent` the steps before. */
export interface Moment { trigger: "request" | "work"; at: Date; text: string; recent: string[]; actions: Step[] }

/** Calls that make a batch of work when the agent says nothing; Hindsight's session watcher uses the same number. */
const CALLS_PER_MOMENT = 5;
/** Characters of what the agent has read that are kept, newest first, to tell what it already knows. */
const READ_KEPT = 400_000;

export const clip = (text: string, most: number): string => (text.length <= most ? text : `${text.slice(0, most)} …`);

export function stepLine(step: Step): string {
  switch (step.kind) {
    case "say": return `agent said: ${clip(step.text, 1500)}`;
    case "call": return `agent called ${clip(step.text, 600)}`;
    case "ask": return `the user asked: ${clip(step.text, 200)}`;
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

  /** Takes one step, and answers with a moment when the step completes one: a request, or a batch of work that ends when
   *  the agent says something, a call fails, or it has made five calls. */
  take(step: Step): Moment | undefined {
    this.remember(step.text);
    if (step.kind === "ask") {
      if (this.request) this.earlier = [...this.earlier, this.request.text].slice(-3);
      this.request = step;
      this.batch = [];
      const recent = this.recent;
      this.recent = [...recent, stepLine(step)].slice(-12);
      return { trigger: "request", at: new Date(step.at), text: step.text, recent: [], actions: [] };
    }
    if (step.kind === "result" && !step.error) return undefined;
    this.recent = [...this.recent, stepLine(step)].slice(-12);
    this.batch.push(step);
    const done = step.kind === "result" || (step.kind === "say" && step.text.length >= 60)
      || this.batch.filter(one => one.kind === "call").length >= CALLS_PER_MOMENT;
    // A session first seen mid-work has no request to weigh a note against, so it waits for the next one.
    if (!done || !this.request) return undefined;
    const actions = this.batch;
    this.batch = [];
    return { trigger: "work", at: new Date(step.at), text: actions.map(stepLine).join("\n").slice(-6000), recent: this.recent, actions };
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
  const lines = [`PROJECT: ${work.project} (${work.title})`, `WHAT THE AGENT WAS ASKED${work.request?.by === "owner" ? " (by the owner)" : ""}:`, clip(work.request?.text ?? "", 5000)];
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
