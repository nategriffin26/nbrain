// memory_pages: the Markdown pages agents keep about themselves and the owner (AGENT_PAGES), one memory item per page as
// source pages-<agent>, so search, fetch and changes read them beside the record. Each run reads every page: a changed page
// is rewritten, and a deleted page, or every page of a root no longer listed, is dropped, so the newest page always wins.
// A page is a .md file under its root, outside hidden folders and journal/: a journal is the agent's dated log of turns
// the record already holds, and what lasts from it is folded into the pages, so indexing it would put stale state beside
// the current page.
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { Pool } from "pg";
import { AGENT_PAGES, BRAIN_HOME } from "../config.js";
import { type Agent, pageSource, ScopeError, sourcesFor } from "../mcp/types.js";
import { type ItemInput, writeItems } from "./store.js";

/** A path a caller asked the brain to read on this machine (save's file, skill_save's from), resolved through symlinks and
 *  `..` as the read will see it. Without life or archive scope it is refused inside another agent's page root (those pages
 *  are kept out of its search) and inside BRAIN_HOME (the env file, tokens, captures and backups). A path that does not
 *  resolve (nothing there yet) is checked as written, against each root as configured and as resolved. */
export async function readablePath(agent: Agent, path: string, roots = AGENT_PAGES, home = BRAIN_HOME): Promise<string> {
  if (sourcesFor(agent) === undefined) return path;
  const real = await realpath(path).catch(() => resolve(path));
  const closed = [...roots.filter(each => each.owner !== agent.name).map(each => ({ root: each.root, what: `${each.owner}'s pages` })), { root: home, what: "the brain's own files" }];
  for (const { root, what } of closed) {
    for (const top of new Set([root, await realpath(root).catch(() => root)])) {
      if (real === top || real.startsWith(`${top}/`)) throw new ScopeError(`Not in ${agent.name}'s scope: ${path} is in ${what}, which need life scope.`);
    }
  }
  return real;
}

async function pageFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory() && entry.name !== "journal") files.push(...await pageFiles(path));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(path);
  }
  return files;
}

/** Index every page under `roots` and drop the items of pages that are gone; answers how many items were written. A root
 *  that cannot be read fails the run, so its pages are never dropped for it. */
export async function indexPages(pool: Pool, roots = AGENT_PAGES): Promise<number> {
  const items: ItemInput[] = [];
  for (const { owner, root } of roots) {
    const source = pageSource(owner);
    for (const file of await pageFiles(root)) {
      const path = relative(root, file);
      const [body, { mtime }] = await Promise.all([readFile(file, "utf8"), stat(file)]);
      items.push({ id: `${source}:${path}`, source, kind: "page", ext_id: path, title: path.replace(/\.md$/, ""), at: mtime, sender: owner, body, origin: "page", meta: { owner, path } });
    }
  }
  const written = await writeItems(pool, items);
  await pool.query("DELETE FROM memory.items WHERE origin = 'page' AND NOT (id = ANY($1))", [items.map(item => item.id)]);
  return written;
}
