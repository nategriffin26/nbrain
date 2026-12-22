// The topics page: the owner's bookmarks by topic, on 127.0.0.1:$TOPICS_PAGE_PORT, for a private network's proxy to serve
// (docs/setup.md). It is its own process because memory-mcp's port may be public. It only reads: every query runs in a
// read-only session, and leaves private items out. The page is one file, topics-page.html.
import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { countTopics, savesIn } from "./topics.js";

/** The bookmarks the page opens on: about the last three weeks at ten a day. */
const LATEST = 200;

export function topicsPage(pool: pg.Pool, html: () => Promise<string>): Hono {
  const app = new Hono();
  app.use(async (c, next) => { await next(); c.header("cache-control", "no-cache"); });
  app.get("/", async c => {
    const data = JSON.stringify(await countTopics(pool)).replaceAll("<", "\\u003c");
    return c.html((await html()).replace("__TOPICS__", () => data));
  });
  app.get("/saves/latest", async c => c.json(await savesIn(pool, "all", LATEST)));
  app.get("/saves/none", async c => c.json(await savesIn(pool, "none")));
  app.get("/saves/topic/:id", async c => c.json(await savesIn(pool, { id: c.req.param("id") })));
  app.onError((error, c) => { console.error(`${new Date().toISOString()} topics page:`, error.message); return c.text("The brain did not answer.", 500); });
  return app;
}

if (import.meta.main) {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, options: "-c default_transaction_read_only=on" });
  pool.on("error", error => console.error("pool:", error.message));
  const file = new URL("./topics-page.html", import.meta.url);
  const port = Number(process.env.TOPICS_PAGE_PORT ?? 8831);
  serve({ fetch: topicsPage(pool, () => readFile(file, "utf8")).fetch, hostname: "127.0.0.1", port }, () => console.info(`${new Date().toISOString()} topics page: http://127.0.0.1:${port}`));
}
