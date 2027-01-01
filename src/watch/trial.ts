import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRAIN_HOME } from "../config.js";

type Stage = "start" | "boundary";
interface Trial {
  activation: string;
  since: string;
  misses: Partial<Record<Stage, string>>;
  undo?: { name: "watch"; at: string; reason: string; effect: string };
}

/** One watcher checks both harnesses. A new activation has its own id so a late result cannot switch it back off. */
export class BoundaryTrial {
  private readonly file: string;
  private readonly outbox: string;

  constructor(home = BRAIN_HOME) {
    this.file = join(home, "watch-boundaries.json");
    this.outbox = join(home, "watch-outbox");
  }

  private save(trial: Trial): void {
    const tmp = `${this.file}.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(trial), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  private read(): Trial | undefined {
    let trial: Trial;
    try { trial = JSON.parse(readFileSync(this.file, "utf8")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    if (!trial.undo) return trial;
    // Recover a crash between recording the undo and moving the receipt. The receiver deduplicates by name and time.
    mkdirSync(this.outbox, { recursive: true, mode: 0o700 });
    renameSync(this.file, join(this.outbox, `watch-boundaries.json.${trial.undo.at}.pending`));
    console.error(`${trial.undo.at} watch: ${trial.undo.reason}; ${trial.undo.effect}`);
  }

  current(): string { return this.read()?.activation ?? ""; }

  set(on: boolean): void {
    this.read();
    if (on) this.save({ activation: randomUUID(), since: new Date().toISOString(), misses: {} });
    else rmSync(this.file, { force: true });
  }

  observe(activation: string, run: string, failed: boolean, stage: Stage = "boundary"): void {
    if (!activation) return;
    const trial = this.read();
    if (!trial || trial.activation !== activation) return;
    // A healthy local lookup must not hide a broken scout, or vice versa.
    const last = trial.misses[stage];
    if (!failed) {
      if (!last) return;
      delete trial.misses[stage];
    } else {
      const id = createHash("sha256").update(run).digest("hex");
      if (last === id) return;
      if (!last) trial.misses[stage] = id;
      else {
        trial.misses = {};
        trial.undo = { name: "watch", at: new Date().toISOString(), reason: `two consecutive ${stage} checks failed in different runs`, effect: "restored request and five-call checks" };
      }
    }
    this.save(trial);
    if (trial.undo) this.read();
  }
}
