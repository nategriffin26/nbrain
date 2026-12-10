// Whose brain this is and where it lives, from the environment ($BRAIN_HOME/env, loaded by bin/run-*.sh and the CLI).
// Every prompt, tool description and rendered line that names the owner, the assistant or a time zone reads it here, so
// nothing personal lives in the code.
import { homedir } from "node:os";

export const BRAIN_HOME = process.env.BRAIN_HOME ?? `${homedir()}/.brain`;
export const LOGS = process.env.BRAIN_LOGS ?? `${BRAIN_HOME}/logs`;
/** The curated layer: the profile files, now.md, skills/ and styles/ (a git repo). */
export const CONTEXT = process.env.BRAIN_CONTEXT ?? `${BRAIN_HOME}/context`;
/** The owner's wall-clock zone: days, "this morning" and every rendered time are in it. */
export const ZONE = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Session recall stays local; an empty source path disables that harness. */
export const SESSION_ARCHIVE = {
  archiveRoot: `${BRAIN_HOME}/sessions`,
  ompRoot: process.env.OMP_SESSIONS ?? `${homedir()}/.omp/agent/sessions`,
  claudeRoot: process.env.CLAUDE_SESSIONS ?? `${homedir()}/.claude/projects`,
  codexRoot: process.env.CODEX_SESSIONS ?? `${homedir()}/.codex/sessions`,
  opencodePath: process.env.OPENCODE_DATABASE ?? `${homedir()}/.local/share/opencode/opencode.db`,
  opencodeStorageRoot: process.env.OPENCODE_STORAGE ?? `${homedir()}/.local/share/opencode/storage`,
};
export const BETTERLEAKS_BIN = process.env.BETTERLEAKS_BIN ?? "betterleaks";

const [they = "they", them = "them", their = "their"] = (process.env.OWNER_PRONOUNS ?? "they/them/their").split("/").map(word => word.trim());

/** The person the brain is about: `name` in prompts and descriptions ("Alex"), `fullName` where a stranger reads it. */
export const OWNER = {
  name: process.env.OWNER_NAME ?? "the owner",
  fullName: process.env.OWNER_FULL_NAME ?? process.env.OWNER_NAME ?? "the owner",
  they, them, their,
};
/** What the owner calls their assistant ("Juno"): the bots and agents reading the brain. */
export const ASSISTANT = process.env.ASSISTANT_NAME ?? "the assistant";
/** The brain's name where an agent sees it: the MCP server name and the head of its instructions. */
export const BRAND = process.env.BRAIN_NAME ?? "nbrain";

/**
 * Whether the profile layer runs (BRAIN_PROFILE, on unless set): the brief, corrections, the curator's nightly pass and
 * now.md. Off, the brain is records only (ingest, search, fetch, sessions, changes, sql, person, library, saves, notes,
 * private marks) and the assistant keeps its own memory at ASSISTANT_MEMORY; the profile files stay in the context repo,
 * unread and unwritten, for switching back. The Sunday message runs either way, without its Profile changes part.
 */
export const PROFILE_ON = (() => {
  const value = process.env.BRAIN_PROFILE ?? "on";
  if (value !== "on" && value !== "off") throw new Error(`BRAIN_PROFILE must be on or off, not ${value}`);
  return value === "on";
})();
/** The assistant's own memory file that agents read at the start of a task when the profile layer is off. */
export const ASSISTANT_MEMORY = process.env.ASSISTANT_MEMORY ?? "";
if (!PROFILE_ON && !ASSISTANT_MEMORY) throw new Error("BRAIN_PROFILE=off needs ASSISTANT_MEMORY, the assistant's own memory file");

/**
 * Agents' own pages (AGENT_PAGES, a comma list of agent=/absolute/root): the Markdown pages each agent keeps about itself
 * and the owner, searchable as source pages-<agent> (memory/pages.ts) and marked as that agent's part. A work-scope token
 * sees only the pages of the agent it is named for (mcp/types.ts reachOf). Unset, there are none.
 */
export const AGENT_PAGES = pageRoots(process.env.AGENT_PAGES ?? "");
export function pageRoots(value: string): { owner: string; root: string }[] {
  const roots = agentPaths("AGENT_PAGES", value);
  const twice = roots.find((each, at) => roots.findIndex(other => other.owner === each.owner) !== at);
  if (twice) throw new Error(`AGENT_PAGES names ${twice.owner} twice; one root per agent`);
  return roots;
}

/**
 * The folders a work agent may hand the server a path in (AGENT_FOLDERS, a comma list of agent=/absolute/folder; an agent
 * may be named more than once). save's file and skill_save's from read only a work token's own pages and the folders named
 * here for it (mcp/local-file.ts); a token with life or archive scope reads any path. Unset, work tokens read only their
 * own pages.
 */
export const AGENT_FOLDERS = agentPaths("AGENT_FOLDERS", process.env.AGENT_FOLDERS ?? "");
/**
 * Folders closed to a work agent (AGENT_CLOSED, a comma list of agent=/absolute/folder; an agent may be named more than
 * once): its token never reads an item made there (meta.cwd, as on the omp coding sessions) or a session run there, though
 * the source is one it reads (mcp/types.ts reachOf). A folder ending in `*` closes every folder whose path starts with
 * it: `kestrel=/Users/me/Projects/career*` closes career, career-notes and anything in them. Unset, none are closed.
 */
export const AGENT_CLOSED = agentPaths("AGENT_CLOSED", process.env.AGENT_CLOSED ?? "");
function agentPaths(setting: string, value: string): { owner: string; root: string }[] {
  return value.split(",").map(each => each.trim()).filter(Boolean).map(entry => {
    const [, owner, root] = /^([a-z0-9][a-z0-9._-]*)=(\/.*)$/i.exec(entry) ?? [];
    if (!owner || !root) throw new Error(`${setting}: ${entry} is not agent=/absolute/path`);
    return { owner, root: root.replace(/(.)\/+$/, "$1") };
  });
}

/**
 * memory-mcp's Postgres pool sizes, and each login role's CONNECTION LIMIT (`nbrain init`, checked by `nbrain
 * doctor`): the pool plus headroom for the standby copy that overlaps the live one during a restart. A limit below the
 * pool makes calls fail with "too many connections for role" once enough run at once.
 */
export const MEMORY_POOL = { memory_ro: 12, memory_writer: 1 } as const;
export const connectionLimit = (role: keyof typeof MEMORY_POOL) => MEMORY_POOL[role] + 4;

/**
 * Bots whose conversations this brain never records (SKIP_BOTS, a comma list of bot names: case ignored, a trailing * matches
 * a prefix). Their Rakazo threads never become sessions and their chat turns never become items, so another agent that
 * reads this brain cannot search them. Unset, every bot is recorded.
 */
const SKIPPED_BOTS = (process.env.SKIP_BOTS ?? "").split(",").map(name => name.trim().toLowerCase()).filter(Boolean);
export const botSkipped = (name: string | null | undefined): boolean => {
  const lower = name?.toLowerCase();
  return !!lower && SKIPPED_BOTS.some(rule => rule.endsWith("*") ? lower.startsWith(rule.slice(0, -1)) : lower === rule);
};

/** The zone's short name now ("CT", "GMT+1"), for "11:05 PM CT". */
export const zoneLabel = (at = new Date()) => {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: ZONE, timeZoneName: "short" }).formatToParts(at).find(part => part.type === "timeZoneName")?.value ?? ZONE;
  return /^[CEMP][SD]T$/.test(name) ? `${name[0]}T` : name;
};
