// The notebook owns these pages. Index its committed tree, never a draft, a
// journal, a symlink or a line whose evidence the reader may no longer see.
import { execFile } from "node:child_process";
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Pool } from "pg";
import { AGENT_PAGES } from "../config.js";
import { ITEM_SOURCES } from "../mcp/contract.js";
import { pageSource } from "../mcp/types.js";
import { resolveCitations, type Citation } from "./citations.js";
import { type ItemInput, writeItems } from "./store.js";

interface Page { path: string; body: string; at: Date }
const run = promisify(execFile);

async function* plainPages(root: string, dir = ""): AsyncGenerator<Page> {
  for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name === "journal") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* plainPages(root, path);
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      const file = join(root, path);
      yield { path, body: await readFile(file, "utf8"), at: (await stat(file)).mtime };
    }
  }
}

async function* pages(root: string): AsyncGenerator<Page> {
  const git = async (...args: string[]) => (await run("git", ["--literal-pathspecs", ...args], {
    cwd: root, maxBuffer: Infinity, env: { ...process.env, LC_ALL: "C" },
  })).stdout;
  let head: string;
  try { head = (await git("rev-parse", "--verify", "HEAD")).trim(); }
  catch (error) {
    // Non-Git page folders are also supported. A broken or unborn HEAD in a
    // repository must never silently switch the indexer to its working tree.
    if (!(error instanceof Error && error.message.includes("not a git repository"))) throw error;
    yield* plainPages(root);
    return;
  }
  for (const entry of (await git("ls-tree", "-rz", head, "--", ".")).split("\0")) {
    const match = /^100[0-7]{3} blob ([0-9a-f]+)\t(.*)$/s.exec(entry);
    if (!match || !match[2]!.endsWith(".md") || match[2]!.split("/").some(part => part.startsWith(".") || part === "journal")) continue;
    const path = match[2]!;
    const body = await git("cat-file", "blob", match[1]!);
    const at = new Date((await git("log", "-1", "--format=%cI", head, "--", path)).trim());
    yield { path, body, at };
  }
}

// A tag applies to its line. Files and other local references do not pretend to
// be nbrain receipts: an nbrain receipt names an item source, a session or a record
// (rec:), and one that cannot be opened fails closed.
const receipt = new RegExp(`^(?:${["session", "rec", ...ITEM_SOURCES].join("|")}):`);
function activeSources(line: string, now: Date): Citation[] | undefined {
  const refs: Citation[] = [];
  const fields = new Map<string, string>();
  for (const tag of line.matchAll(/\[source:\s*([^;\]]+)([^\]]*)\]/gi)) {
    for (const id of tag[1]!.split(",").map(s => s.trim())) if (id) refs.push({ id });
    for (const field of tag[2]!.split(";")) {
      const colon = field.indexOf(":");
      if (colon > 0) fields.set(field.slice(0, colon).trim(), field.slice(colon + 1).trim());
    }
  }
  if (fields.get("history") === "true" || fields.get("kind") === "end") return;
  if (fields.get("kind") === "event" && !(Date.parse(fields.get("end") ?? "") > now.getTime())) return;
  // A due date does not prove completion. A revision pins only the primary
  // receipt; secondary receipts still have to be accessible in their own right.
  if (fields.has("revision")) {
    const primary = refs.find(ref => receipt.test(ref.id));
    if (!primary) return;
    primary.revision = fields.get("revision");
  }
  return refs;
}

/** Resolve a whole sweep together. Keep the surviving source IDs on the mirror so
 * a mark can close it immediately, without waiting for the next scheduled pass. */
export async function indexPages(pool: Pool, roots = AGENT_PAGES): Promise<number> {
  const items: ItemInput[] = [];
  const now = new Date();
  const refs: Citation[] = [];
  const books = [];
  for (const { owner, root } of roots) {
    for await (const page of pages(root)) {
      const lines = [];
      for (const text of page.body.split("\n")) {
        const ids = activeSources(text, now);
        if (!ids) continue;
        const start = refs.length;
        for (const ref of ids) if (receipt.test(ref.id)) refs.push(ref);
        lines.push({ text, ids, start, end: refs.length });
      }
      books.push({ owner, path: page.path, at: page.at, lines });
    }
  }
  const resolved = await resolveCitations(pool, { name: "pages", signer: "pages", scopes: ["life"] }, refs, now);
  const hidden = new Set((await pool.query<{ id: string }>("SELECT memory.hidden_sources() AS id")).rows.map(r => r.id));
  for (const { owner, path, at, lines } of books) {
    const source = pageSource(owner);
    const citations = new Set<string>();
    const body = lines.filter(({ ids, start, end }) => {
      if (ids.some(({ id }) => hidden.has(id))) return false;
      for (let i = start; i < end; i++) {
        const result = resolved[i]!;
        if (result.state !== "evidence" && result.state !== "scheduled" && result.state !== "elapsed") return false;
      }
      for (const { id } of ids) {
        citations.add(id);
        if (id.includes("#")) citations.add(id.split("#", 1)[0]!);
        const message = /^session:dr:[^#]+#([^:]+)/.exec(id);
        if (message) citations.add(`chat:${message[1]}`);
      }
      for (let i = start; i < end; i++) {
        const result = resolved[i]!;
        if (result.state !== "unavailable") citations.add(result.cited.id.replace(/#\d+$/, ""));
      }
      return true;
    }).map(line => line.text).join("\n");
    items.push({ id: `${source}:${path}`, source, kind: "page", ext_id: path, title: path.replace(/\.md$/, ""), at, sender: owner,
      body, origin: "page", meta: { owner, path, citations: [...citations] }, agent: owner });
  }
  const written = await writeItems(pool, items);
  await pool.query("DELETE FROM memory.items WHERE origin = 'page' AND NOT (id = ANY($1))", [items.map(item => item.id)]);
  return written;
}
