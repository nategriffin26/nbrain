// nbrain from a shell (bin/nbrain loads $BRAIN_HOME/env first). Each command lives with its module; this only routes,
// importing lazily so `nbrain mcp` (a client's stdio server) starts without the database code.
type Command = [summary: string, load: () => Promise<(args: string[]) => Promise<void>>];

const COMMANDS: Record<string, Command> = {
  init: ['set up a brain: env file, folders, context repo, database and roles  [--name "Full Name"]', async () => (await import("./setup.js")).initCommand],
  doctor: ["check the database, models, connectors, memory-mcp and the public door", async () => (await import("./setup.js")).doctorCommand],
  connect: ["give a client (omp, claude-code, codex, cursor, claude-desktop, json) a token and the brain", async () => (await import("./connect.js")).connectCommand],
  token: ["list, add or revoke agent tokens and OAuth grants", async () => (await import("./mcp/auth.js")).tokenCommand],
  mcp: ["stdio MCP server relaying to memory-mcp (NBRAIN_TOKEN, NBRAIN_URL)", async () => (await import("./mcp/stdio.js")).mcpCommand],
  save: ['save a URL, or - for text on stdin  [--why "…"] [--title "…"] [--project <name>] [--as research]', async () => { const { captureCommand } = await import("./capture/save.js"); return args => captureCommand(["save", ...args]); }],
  search: ["search the brain  <query> [--source a,b] [--limit n]", async () => searchCommand],
  skill: ["skills and styles: list | show <name> | check <dir>", async () => (await import("./skills/cli.js")).skillsCommand],
  topics: ["list, add, rename or drop the topics bookmarks are filed under", async () => (await import("./library/topics.js")).topicsCommand],
  watch: ["say whether the watcher is on; watch off stops it, watch on starts it again", async () => (await import("./watch/server.js")).watchCommand],
  weekly: ["print this week's Sunday message  [--send]", async () => (await import("./weekly.js")).weeklyCommand],
  omp: ["read new omp sessions now", async () => (await import("./connectors/omp.js")).ompCommand],
  "repair-mail": ["read stored mail again; list (or with --apply rewrite) each text the reader now gets more from, or put a backup back  [--since <date>] [--until <date>] [--ids <file>] [--apply] | --restore <backup> [--apply]", async () => (await import("./connectors/repair-mail.js")).repairMailCommand],
  "repair-times": ["date stored bookmarks by their post and end stored all-day events after their last day, with ingest stopped  [--apply]", async () => (await import("./connectors/repair-times.js")).repairTimesCommand],
  "session-ingest": ["archive and index new or changed harness sessions and bot threads; --rebuild also projects again the stored sessions, and redacts again the stored turns, that the current parser or redactor would store otherwise  [--rebuild]", async () => (await import("./sessions/cli.js")).sessionIngestCommand],
  eval: ["five-layer eval: where each answer is lost  [questions.json] [--no-judge]", async () => (await import("./eval/recall.js")).evalCommand],
};

async function searchCommand(args: string[]): Promise<void> {
  const flag = (name: string) => { const at = args.indexOf(`--${name}`); return at < 0 ? undefined : args.splice(at, 2)[1]; };
  const source = flag("source")?.split(",");
  const limit = flag("limit");
  if (!args.length) throw new Error("usage: search <query> [--source a,b] [--limit n]");
  const [{ default: pg }, { search, renderResults }] = await Promise.all([import("pg"), import("./memory/search.js")]);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  try {
    const result = await search(pool, { query: args.join(" "), ...(source ? { source } : {}), ...(limit ? { limit: Number(limit) } : {}) });
    console.log(renderResults(result.results));
  } finally {
    await pool.end();
  }
}

const [name, ...args] = process.argv.slice(2);
const command = name ? COMMANDS[name] : undefined;
if (!command) {
  console.log(`nbrain <command>\n\n${Object.entries(COMMANDS).map(([key, [summary]]) => `  ${key.padEnd(8)} ${summary}`).join("\n")}`);
  process.exit(name && name !== "help" ? 1 : 0);
}
try {
  await (await command[1]())(args);
} catch (error) {
  console.error(`nbrain ${name}: ${(error as Error).message}`);
  process.exitCode = 1;
}
