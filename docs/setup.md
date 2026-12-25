# Setup

The [quickstart](../README.md#quickstart) gets a brain running in two shells. This page keeps it running and covers every setting.

## Where things live

`BRAIN_HOME` (default `~/.brain`) holds everything personal; the repository holds none of it. Set `BRAIN_HOME` in your shell, not in the env file, to keep a brain elsewhere.

| Path | Holds |
|---|---|
| `env` | Every setting, from [`env.example`](../env.example); `bin/nbrain` and every `bin/run-*.sh` load it |
| `context/` | The context repo, in git: the work profile files library triage reads, skills and styles |
| `captures/` | Snapshots of saved pages and PDFs; screenshots and recordings of library references |
| `memory-mcp/` | `tokens.json` (hashes only) and the `DISABLED` kill switch |
| `logs/` | Each job's log, `memory-mcp.log` and `memory-mcp-writes.log` |
| `eval/` | Your eval questions and results |
| `sessions/` | Append-only compressed transcript versions by harness and month; raw bytes stay local |

`nbrain init` is safe to run again: it never overwrites a file or resets a role that exists. The two roles are created with a connection limit above memory-mcp's pool (`MEMORY_POOL` in `src/config.ts`); `nbrain doctor` flags a role whose limit is below it. The first run writes `env` and stops. The second creates the folders, starts the context repo from `templates/context`, applies the schema and creates the server's two database roles, `memory_ro` and `memory_writer`. Their passwords go into `env`, or into the login Keychain when `KEYCHAIN_PREFIX` is set.

If port 5433 is taken, run `PG_PORT=5444 docker compose up -d` and change `DATABASE_URL` to match.

## Keep it running on macOS

`bin/install-launchd.sh` renders the jobs in `launchd/` into `$BRAIN_HOME/launchd` and links them into `~/Library/LaunchAgents`. Leave out the ones you don't run with `SKIP`. It never loads a job; load each one yourself:

```sh
SKIP="backup" bin/install-launchd.sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.brain.memory-mcp.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.brain.ingest.plist
```

| Job | Runs | Log |
|---|---|---|
| `dev.brain.memory-mcp` | The MCP server, kept alive | `memory-mcp.out.log` |
| `dev.brain.ingest` | Connectors and upkeep loops, kept alive | `brain-ingest.log` |
| `dev.brain.topics-page` | The topics page on `127.0.0.1:$TOPICS_PAGE_PORT`, kept alive | `topics-page.log` |
| `dev.brain.watch` | The watcher and its page on `127.0.0.1:$WATCH_PORT`, kept alive | `watch.log` |
| `dev.brain.backup` | `bin/backup.sh` every 6 hours | `backup.log` |

`bin/restart-memory-mcp.sh` restarts the launchd server without dropping a request.

After an update that adds tables, restart ingest first: it creates them and lets the server's role read them.

The topics page and the watcher's page have no sign-in, so serve them only on a private network, for example `tailscale serve --bg --set-path /bookmarks http://127.0.0.1:8831`. Never publish them with Funnel. Give the watcher's page a port of its own, so that no other page shares its origin: `tailscale serve --bg --https=8832 http://127.0.0.1:8832`, with that host and port in `WATCH_HOSTS`.

## Models

Embeddings come from Ollama on this machine (`ollama pull qwen3-embedding:0.6b`, at `OLLAMA_URL`). The search judge, `@cf/cloudflare/clef`, runs on [Workers AI](https://developers.cloudflare.com/workers-ai/): set `CLOUDFLARE_ACCOUNT_ID` and an API token with Workers AI access, as `CLOUDFLARE_API_TOKEN` in the env file or, with `KEYCHAIN_PREFIX` set, in the login Keychain item `<prefix>-cf-ai`. Without Ollama nothing new is indexed, and a search whose embedding fails or takes over 6 s goes on without its meaning channel. Without the judge, search keeps the fused order and calls a hit strong only when it holds every word that matters. Each logs it, and `nbrain doctor` and the Sunday checkup say which model is down.

## Connectors

Name the ones you want in `CONNECTORS` (for example `CONNECTORS=gmail,imessage,calendar,x,omp`) and restart ingest.

- **Mail, texts, calendar, notes, transactions.** Run an [Executor](https://executor.sh) with the `gmail`, `apple-messages`, `apple-calendar`, `apple-notes` and `monarch` apps connected. Ingest calls its MCP server at `EXECUTOR_MCP_URL` with the CLI key from `~/.executor/v2/cli/keys.json`. `notes` redacts credentials with [Betterleaks v1.10.0](https://github.com/betterleaks/betterleaks/releases/tag/v1.10.0), as `sessions` does. The first `notes` read takes every note, about 0.4 s each; the first `monarch` read takes the whole history.
- **X bookmarks.** Install [xurl](https://github.com/xdevplatform/xurl) and sign it in to your account. Each post read costs money on X's API, so only new bookmarks are read, twice a day.
- **Coding sessions.** `omp` keeps owner turns as searchable items. `sessions` additionally archives omp, Claude Code, Codex, opencode (including legacy storage), subagents, and Dross threads when `public.messages`/`public.threads` exist in the configured database. It polls every five minutes. Set source paths below; an empty path disables that source. Install [Betterleaks v1.10.0](https://github.com/betterleaks/betterleaks/releases/tag/v1.10.0), set `BETTERLEAKS_BIN` if it is not on PATH, add `sessions` to `CONNECTORS`, then run `nbrain session-ingest` for the first pass. Scanner failure stops projection; raw archives remain intact. No session embeddings or hosted transcript judge are used.
- **Readers.** `yt-dlp` reads YouTube. For pages that render in JavaScript and for the pages X posts link to, set `PAGE_READER` to a command that answers `read <urls> --json --lane <name> --max-wait <s> --max-chars 0`; without it, thin pages are kept as read and linked pages are skipped.
- **Library captures.** `npm install` brings `playwright-core`, which drives an installed Google Chrome, headless. Without Chrome, captures wait: the run stops, logs it, and leaves the cards for when Chrome is there.

## The Sunday message

The Sunday message goes out through `BRAIN_NOTIFY`: a command that reads the text on stdin, split into words like a shell line but never run through a shell, such as `mail -s "Your brain this week" you@example.com`. Without it, ingest logs the message instead of sending it. `nbrain weekly` prints it.

## Backups

`bin/backup.sh` requires GNU gzip with `--rsyncable` (on macOS, `brew install gzip`). It streams `pg_dumpall` from `PG_CONTAINER` through rsyncable gzip into `$BRAIN_HOME/backup-stage/postgres.sql.gz.tmp`, then renames it only when the pipeline succeeds. Rsyncable compression lets restic deduplicate changed dumps. It backs up `$BRAIN_HOME` (without raw Postgres data) and the repository to `RESTIC_REPOSITORY`. Add harness source folders with `BACKUP_PATHS` and excludes with `$BRAIN_HOME/backup-excludes`; `BACKUP_PATHS` is whitespace-separated and cannot represent paths containing spaces. An append-only restic REST server prevents this machine from deleting or changing snapshots.

After restoring a snapshot, check the dump with `gzip -t postgres.sql.gz`; restore to the intended Postgres cluster with `gzip -dc postgres.sql.gz | psql -U <superuser>`. Older snapshots may contain uncompressed `postgres.sql`, restored with `psql -U <superuser> -f postgres.sql`. The session archive is included under `$BRAIN_HOME/sessions`; retain it with the database so catalog pointers remain readable.

## Linux

The launchd templates, `KEYCHAIN_PREFIX`, `bin/restart-memory-mcp.sh` and the Claude Desktop config path are macOS-only. Run `bin/run-memory-mcp.sh` and `bin/run-ingest.sh` under systemd or a shell.

## Settings

All in `$BRAIN_HOME/env`; [`env.example`](../env.example) has each one with a comment.

| Setting | Default | Meaning |
|---|---|---|
| `OWNER_NAME`, `OWNER_FULL_NAME`, `OWNER_PRONOUNS` | `the owner`, `they/them/their` | Who the brain is about, in prompts and tool descriptions |
| `ASSISTANT_NAME` | `the assistant` | What you call your assistant |
| `TZ` | the system zone | Your time zone: days, "this morning" and every rendered time |
| `BRAIN_NAME` | `nbrain` | The server's name in clients and the head of its instructions |
| `DATABASE_URL` | | Postgres superuser URL, for ingest and the CLI only |
| `MEMORY_RO_DATABASE_URL`, `MEMORY_WRITER_DATABASE_URL` | | The server's roles; `nbrain init` writes them. Without a writer URL, `save`, `private` and `skill_save` are off |
| `KEYCHAIN_PREFIX` | | Keep the role passwords and the Workers AI token in the macOS login Keychain instead |
| `MEMORY_MCP_PORT` | `8830` | The server's port on 127.0.0.1 |
| `PUBLIC_URL` | | HTTPS origin for remote clients and OAuth ([connect](connect.md#remote-access)) |
| `OWNER_TAILSCALE_LOGIN` | | The Tailscale login allowed to approve OAuth grants |
| `OLLAMA_URL` | `http://127.0.0.1:11434` | Embeddings |
| `EMBED_URL`, `EMBED_MODEL`, `EMBED_API_KEY`, `EMBED_API_KEY_FILE` | | Embeddings from an OpenAI-compatible `/v1/embeddings` endpoint instead of Ollama (1024 dimensions requested; the key falls back to `LLM_API_KEY`). Set before the first item is indexed: a database holds the vectors of one model |
| `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` | | Workers AI, for the search judge |
| `LLM_URLS` | `http://127.0.0.1:4000` | OpenAI-compatible endpoints, tried in order |
| `LLM_API_KEY`, `LLM_API_KEY_FILE` | | The key, or a file holding it |
| `MODEL_READING`, `MODEL_CARDS`, `MODEL_EXTRACTION`, `MODEL_TOPICS`, `MODEL_SCOUT`, `MODEL_NOTES`, `MODEL_OUTCOME` | `src/models.ts` | Per-role model, `model` or `model@thinking`: reading (image descriptions), cards (library cards, enrichment), extraction (records), topics (bookmark topics), scout, notes and outcome (the watcher) |
| `CONNECTORS` | none | `gmail`, `imessage`, `calendar`, `notes`, `monarch`, `x`, `omp`, `sessions` |
| `EXECUTOR_MCP_URL` | `http://127.0.0.1:4312/mcp` | Executor's MCP server |
| `OMP_SESSIONS` | `~/.omp/agent/sessions` | omp session files |
| `CLAUDE_SESSIONS`, `CODEX_SESSIONS` | `~/.claude/projects`, `~/.codex/sessions` | Transcript source roots |
| `OPENCODE_DATABASE`, `OPENCODE_STORAGE` | `~/.local/share/opencode/opencode.db`, `~/.local/share/opencode/storage` | Current database and source-only legacy sessions |
| `BETTERLEAKS_BIN` | `betterleaks` | Pinned v1.10.0 executable; required for transcript and omp/chat redaction |
| `DROSS_OPTMEM` | | Dross's optmem directory (`<dir>/<thread>/admissions.jsonl`): each run's tool calls with arguments and results, archived as `dr:<thread>@<day>` sessions |
| `SKIP_BOTS` | | Bot names whose Rakazo threads and chat turns this brain never records (comma list, case ignored, a trailing `*` matches a prefix). Already-recorded rows stay |
| `AGENT_PAGES` | | Agents' own Markdown pages to search, as `agent=/absolute/root` pairs (comma list; write `$HOME`, not `~`). Each root is source `pages-<agent>`; a work-scope token sees only its own agent's |
| `AGENT_FOLDERS` | | Folders a work-scope token may name in `save`'s `file` and `skill_save`'s `from`, as `agent=/absolute/folder` pairs (comma list; an agent may appear more than once). Beside its own pages it reads nothing else on the machine |
| `BRAIN_NOTIFY` | | The command that sends the Sunday message |
| `ASSISTANT_MEMORY` | | The assistant's own memory file; the server's instructions tell agents to read it at the start of a task |
| `YTDLP_BIN`, `XURL_BIN` | `yt-dlp`, `xurl` | Reader binaries |
| `PAGE_READER` | | The rendering page reader |
| `TOPICS_PAGE_PORT` | `8831` | The topics page |
| `WATCH_PORT` | `8832` | The watcher and its page |
| `WATCH_HOSTS` | | Hosts besides this machine that the watcher's page answers to (comma list, port included) |
| `WATCH_STANDING`, `WATCH_NAMED` | | Indexed pages the watcher reads whole (comma lists of `pages-<agent>:<path>`, a trailing slash for a folder): those that always hold, and those that hold when the work names them |
| `TRAINS_ON_INPUTS` | | JSON file, `{"models": ["provider/id"]}`, of models no call may go to because they train on what they are sent |
| `EVAL_QUESTIONS` | `$BRAIN_HOME/eval/memory-v2.json` | Default question file for `nbrain eval` |
| `RESTIC_REPOSITORY`, `RESTIC_PASSWORD_FILE` | `$BRAIN_HOME/restic-password` | Backups |
| `BACKUP_PATHS`, `BACKUP_HOST` | | More paths to back up; the snapshot's host name |
| `PG_CONTAINER` | `nbrain-postgres-1` in `env.example` | The Postgres container `bin/backup.sh` dumps |
| `BACKUP_SKIP_DATABASES` | | Databases left out of the dump, as a `pg_dumpall --exclude-database` pattern (`*_test_*`). Set it when tests create and drop databases in the same cluster: one dropped while the dump runs fails the backup |
| `BRAIN_CONTEXT`, `BRAIN_LOGS`, `MEMORY_MCP_HOME` | `$BRAIN_HOME/context`, `/logs`, `/memory-mcp` | Move the context repo, logs or token store |

`PG_PORT` goes in the shell that runs `docker compose`.

## Commands

Put `bin/` on your `PATH` to type `nbrain`. `nbrain help` lists them:

| Command | Does |
|---|---|
| `init [--name "Full Name"]` | Env file, folders, context repo, database and roles |
| `doctor` | Checks the database, embeddings and search judge, chat models, connectors, the server and the public door |
| `connect <client>` | Gives a client a token and writes the brain into its config |
| `token list \| add \| revoke` | Agent tokens and OAuth grants |
| `mcp` | The stdio relay for clients that only start local commands |
| `save <url \| ->` | Saves a URL, or text from stdin, with `--why`, `--title`, `--project`; `--as research` keeps a research write-up |
| `search <query>` | Searches, with `--source` and `--limit` |
| `skill list \| show \| check` | Skills and styles |
| `topics [add \| rename \| drop]` | Lists the topics bookmarks are filed under, or changes one |
| `weekly [--send]` | Prints this week's Sunday message, or sends it |
| `omp` | Reads new omp sessions now |
| `session-ingest [--rebuild]` | Archives and indexes new or changed sessions. Run once on upgrade to correct older worker launches. The event indexer refreshes those turns without changing their dates or the archive. `--rebuild` also projects again, from their archives, the stored sessions with a work part naming Apple Notes or Monarch or text holding a bot token or a secret command flag, so they take the current scope and redaction rules, and redacts again every stored turn (the event indexer then rewrites its item); run it once on upgrade. |
| `repair-times [--apply]` | Dates stored X bookmarks by their post and ends stored all-day events when the day after their last starts. See Repairs. |
| `repair-mail [--since <date>] [--until <date>] [--ids <file>] [--apply]` | Reads stored mail again by id and lists each item whose text the reader now gets more from. See Repairs. |
| `repair-mail --restore <backup> [--apply]` | Shows what changed since a `repair-mail --apply` saved its backup, and puts the saved rows back |
| `eval [questions.json] [--no-judge]` | The five-layer eval: where each answer is lost, from capture to the agent's use of it |

## Repairs

Bookmarks, all-day events and mail stored by older versions need one repair each after updating. Without `--apply` each command only reports.

`repair-times` writes bookmark and calendar items itself, so ingest must be stopped while it runs; with `--apply` it refuses while ingest holds its lock.

1. `launchctl bootout gui/$(id -u)/dev.brain.ingest`
2. `nbrain repair-times`, then `nbrain repair-times --apply`. Each bookmark takes its post's time and keeps the read that found it as `bookmark_found_at`. Its library card or skip moves to the new date, so the library does not read an unchanged post again. Each all-day event ends when the day after its last day starts, and its appointment follows. The run ends by checking that every bookmark item carries its event's date, every all-day appointment its event's end, and that no bookmark went back to the library's queue; it stops with an error otherwise. A run cut short is finished by running it again.
3. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/dev.brain.ingest.plist`

`repair-mail` runs beside ingest: it writes through each mail's event, and the indexer and records loop take it from there. Mail stored without an event (an import or an old backfill) is rewritten in place, keeping its sender name and other fields.

- The dry run lists each item as `rewrite` (the text read again says more and loses nothing) or `review` (it loses a money figure or a link, or the item has an imported record the records loop will not read again), with its records. For what it would write, it counts the records loop's model calls, its skips (and the records those drop), and the items left to imported records. Headers are left out of the comparison. Private mail is left as stored.
- `--apply` writes the rewrites. To write reviewed items too, list them, one id per line, in a file for `--ids`; the dry run's lines work as they are. `--since` and `--until` split a long pass into windows that do not overlap.
- Before writing an item, `--apply` saves its event, item, records and records-loop mark to `$BRAIN_HOME/repairs/repair-mail-<time>.jsonl`. Once the records loop has read the rewrites, `repair-mail --restore <that file>` lists what changed (text, record amounts, chain links, records added or removed); with `--apply` it puts the saved rows back.
