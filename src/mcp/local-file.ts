// A file a local caller asks the server to read by path: save's file and skill_save's from. A token with life or archive
// scope reads any file the server can. A work token reads only inside its own agent's page root (AGENT_PAGES) and the
// folders AGENT_FOLDERS names for it, and never inside another agent's page root or BRAIN_HOME: the server can read every
// file of the owner's, and a work agent's own shell is kept out of most of them.
import { constants } from "node:fs";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { AGENT_FOLDERS, AGENT_PAGES, BRAIN_HOME } from "../config.js";
import { CallerError } from "../errors.js";
import { type Agent, ScopeError, sourcesFor } from "./types.js";

type Roots = { owner: string; root: string }[];

/** The bytes of the file at `path`, read as `agent` may. For a work token the path is resolved through symlinks and `..`,
 *  checked, opened without following a last symlink, and read from that descriptor only after it proves to be the file
 *  checked: the same file at the same resolved path, with no other hard link that could name a file outside. A path that
 *  does not resolve is refused like one outside, so a refusal says nothing about what is there. */
export async function readLocalFile(agent: Agent, path: string, { pages = AGENT_PAGES, folders = AGENT_FOLDERS, home = BRAIN_HOME }: { pages?: Roots; folders?: Roots; home?: string } = {}): Promise<Buffer> {
  if (sourcesFor(agent) === undefined) {
    return readFile(path).catch((error: NodeJS.ErrnoException) => {
      throw error.code === "ENOENT" || error.code === "EISDIR" ? new CallerError(`No readable file at ${path}.`) : error;
    });
  }
  const own = [...pages, ...folders].filter(each => each.owner === agent.name).map(each => each.root);
  const closed = [...pages.filter(each => each.owner !== agent.name).map(each => each.root), home];
  const refused = new ScopeError(`Not in ${agent.name}'s scope, or not a file: ${path}. A work token reads files only in its own pages and the folders named for it${own.length ? ` (${own.join(", ")})` : ", and none are"}.`);
  const real = await realpath(path).catch(() => { throw refused; });
  if (!(await inside(real, own)) || await inside(real, closed)) throw refused;
  const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => { throw refused; });
  try {
    const [opened, again] = await Promise.all([handle.stat(), realpath(path).catch(() => "")]);
    const there = again === real ? await stat(real).catch(() => undefined) : undefined;
    if (!opened.isFile() || opened.nlink > 1 || there?.ino !== opened.ino || there.dev !== opened.dev) throw refused;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Whether a resolved path is one of `roots` or under one, each root taken as configured and as resolved. */
async function inside(real: string, roots: readonly string[]): Promise<boolean> {
  for (const root of roots) {
    for (const top of new Set([root, await realpath(root).catch(() => root)])) {
      if (real === top || real.startsWith(`${top}/`)) return true;
    }
  }
  return false;
}
