// The watcher's service on 127.0.0.1:$WATCH_PORT: agents on this machine post their steps and take their notes; the page shows
// every note, its source and what the agent did with it. A private network's proxy may serve the page at an address named in
// WATCH_HOSTS (docs/setup.md); there is no sign-in, so it gets an origin of its own and answers no other host.
// $BRAIN_HOME/watch-off is the off switch: while that file exists, no step is read and no model is called.
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { BRAIN_HOME, ZONE } from "../config.js";
import { warm } from "./find.js";
import { BoundaryTrial } from "./trial.js";
import { Post, Watcher } from "./watch.js";

const OFF = `${BRAIN_HOME}/watch-off`;
export const isOn = (): boolean => !existsSync(OFF);
export const turn = (on: boolean): void => { if (on) rmSync(OFF, { force: true }); else writeFileSync(OFF, ""); };

/** `nbrain watch [on|off]`. */
export async function watchCommand(args: string[]): Promise<void> {
  if (args[0] === "boundaries") {
    if (args.length > 2 || args[1] !== undefined && args[1] !== "on" && args[1] !== "off") throw new Error("usage: watch boundaries [on|off]");
    const trial = new BoundaryTrial();
    if (args[1]) trial.set(args[1] === "on");
    console.log(trial.current() ? "on" : "off");
    return;
  }
  if (args.length > 1 || (args[0] !== undefined && args[0] !== "on" && args[0] !== "off")) throw new Error("usage: watch [on|off]");
  if (args[0]) turn(args[0] === "on");
  console.log(isOn() ? "on" : "off");
}

/** Notes newest first, without any whose source or session has since been marked private. */
export async function notes(pool: pg.Pool, before = Number.MAX_SAFE_INTEGER, most = 60) {
  const { rows } = await pool.query(`SELECT w.id::int, w.session, w.harness, w.project, w.title, w.at, w.doing, w.note, w.quote, w.different, w.source, w.source_id, w.source_at, w.source_who, w.source_title,
      w.handed_at, w.outcome, w.did FROM brain.watch w
    WHERE w.note IS NOT NULL AND w.id < $1 AND w.session NOT IN (SELECT memory.hidden_session_ids())
      AND w.source_id NOT IN (SELECT memory.restricted_items()) AND w.source_id NOT IN (SELECT memory.hidden_sources())
      AND split_part(replace(w.source_id, 'session:', ''), '#', 1) NOT IN (SELECT memory.hidden_session_ids())
    ORDER BY w.id DESC LIMIT $2`, [before, most]);
  return rows;
}

/** The last seven days by day: moments looked at, notes sent, handed over, and what became of them. */
export async function days(pool: pg.Pool) {
  const { rows } = await pool.query(`SELECT to_char(at AT TIME ZONE $1, 'YYYY-MM-DD') AS day, count(*)::int AS looks, count(note)::int AS notes, count(handed_at)::int AS handed,
      count(*) FILTER (WHERE outcome = 'used')::int AS used, count(outcome)::int AS judged, count(*) FILTER (WHERE ended LIKE 'failed%')::int AS failed
    FROM brain.watch WHERE at > now() - interval '7 days' GROUP BY 1 ORDER BY 1 DESC`, [ZONE]);
  return rows;
}

export function app(pool: pg.Pool, watcher: Watcher, html: () => Promise<string>): Hono {
  const app = new Hono();
  const here = /^(?:127\.0\.0\.1|localhost)(?::\d+)?$/, served = (process.env.WATCH_HOSTS ?? "").split(",").map(host => host.trim()).filter(Boolean);
  app.use(async (c, next) => {
    const host = c.req.header("host") ?? "", origin = c.req.header("origin");
    // Another host name is a page that pointed its own name at this machine; another origin is a page on some other site.
    if (!here.test(host) && !served.includes(host)) return c.text("Not served here.", 421);
    if (origin !== undefined && URL.parse(origin)?.host !== host) return c.text("Not from there.", 403);
    if (c.req.path === "/steps" && !here.test(host)) return c.text("Only from this machine.", 403);
    if (c.req.method === "POST" && c.req.header("content-type")?.split(";")[0]?.trim() !== "application/json") return c.json({ error: "send application/json" }, 415);
    await next();
    c.header("cache-control", "no-store");
    c.header("content-security-policy", "frame-ancestors 'none'");
  });
  app.post("/steps", async c => {
    const post = Post.safeParse(await c.req.json().catch(() => undefined));
    if (!post.success) return c.json({ error: post.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ") }, 400);
    return c.json({ notes: await watcher.take(post.data) });
  });
  app.post("/switch", async c => {
    const { on } = await c.req.json<{ on?: unknown }>().catch(() => ({ on: undefined }));
    if (typeof on !== "boolean") return c.json({ error: "on: true or false" }, 400);
    turn(on);
    if (!on) watcher.stop();
    return c.json({ on: isOn() });
  });
  app.get("/notes", async c => c.json({ on: isOn(), boundaries: !!new BoundaryTrial().current(), days: await days(pool), notes: await notes(pool, Number(c.req.query("before")) || undefined) }));
  app.get("/", async c => c.html(await html()));
  app.onError((error, c) => { console.error(`${new Date().toISOString()} watch:`, error.message); return c.text("The brain did not answer.", 500); });
  return app;
}

if (import.meta.main) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 8, statement_timeout: 20_000 });
  pool.on("error", error => console.error("pool:", error.message));
  const watcher = new Watcher(pool, isOn, { trial: new BoundaryTrial() }), page = new URL("./page.html", import.meta.url), port = Number(process.env.WATCH_PORT ?? 8832);
  if (isOn()) warm(pool).catch(error => console.error(`${new Date().toISOString()} watch: standing pages not read ahead:`, (error as Error).message));
  setInterval(() => watcher.tidy(), 60_000).unref();
  // `nbrain watch off` only writes the file; calls already under way end within this.
  setInterval(() => { if (!isOn()) watcher.stop(); }, 1000).unref();
  serve({ fetch: app(pool, watcher, () => readFile(page, "utf8")).fetch, hostname: "127.0.0.1", port }, () => console.info(`${new Date().toISOString()} watch: http://127.0.0.1:${port}`));
}
