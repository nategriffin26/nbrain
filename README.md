# nbrain

One memory shared by every AI agent you use. nbrain keeps three things on your machine:

- **The record.** Your mail, texts, calendar, X bookmarks, coding sessions, saved pages and research notes, verbatim in Postgres, with a search that says when nothing it found is a good answer.
- **The library.** A card for each bookmark or saved page worth keeping: what it is, why it fits you, which projects it bears on, and whether you tried it. Design references also get a screenshot.
- **Skills and styles.** How you want a kind of work done and how your things should look, distilled from work you approved.

Every agent reaches nbrain through one MCP server with its own token and scopes, so a coding agent in your terminal and a chat app on your phone search the same record. What your assistant knows about you and what is open now stays in its own memory file (`ASSISTANT_MEMORY`); the server tells every agent to read it at the start of a task.

It runs on your machine. Brain content leaves it only in model calls and in the weekly message it sends you.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/img/system-dark.svg">
    <img src="docs/img/system-light.svg" width="480" alt="Mail, texts and calendar, X bookmarks, coding sessions, bot chats, saves and research notes flow into the record, kept verbatim in Postgres with hybrid search. From it nbrain keeps the library, a card per bookmark or save. One MCP server gives each client, with its own scopes, search, fetch, changes and sql over the record.">
  </picture>
</p>

## Tools

| Tool | Scope | Does |
|---|---|---|
| **The record** | | |
| `search` | work, life | Hybrid search over the record; coding-turn hits require opening regardless of their strength |
| `sessions` | work, life | Complete, unranked session list for a time window, project or harness |
| `session_search` | work, life | Local BM25 or exact search over full transcripts, with matching-entry receipts |
| `fetch` | work, life, archive | An item, session or exact session entry in 8 KB pages; also a library card |
| `citations` | work, life, archive | Check a batch of source IDs and optional revisions in order, without returning their text |
| `changes` | work, life | What came in since a time, grouped by thread, with a count per source |
| `sql` | archive | One read-only `SELECT` over schema `memory`, up to 100 rows |
| `person` | life | Who someone is: relationship, other names, handles, records, last threads |
| **The library** | | |
| `library` | work, life | Cards for a plain description, with kind, project and status filters |
| `library_mark` | write | Record that a card was tried, adopted or dropped, and why |
| **Writes** | | |
| `save` | write | Keep a URL, text or local file; searchable in about a minute, carded within minutes |
| `remember` | write | Leave a note, signed with the agent's name |
| `private` | write | Hide an item, thread or session; private sessions stay out of listing, search, fetch and SQL |
| **Skills and styles** | | |
| `skill_get` | work, life | The catalog, or one skill or style with its files; a design system also with its DESIGN.md, components and blocks |
| `skill_save` | write | Add or update a skill or style; an update names the digest of the version it read |

A token sees only the tools its scopes allow. `search` and `fetch` also answer in the shape ChatGPT deep research reads. The server also offers every skill file as a `skill://` resource, and the MCP Skills extension. Tool names and inputs are a stable contract.

| Scope | Grants |
|---|---|
| `work` | The record limited to X bookmarks, saved pages, research notes, skills, coding sessions and its own agent's part (its pages, chats, notes and work items) |
| `life` | People, and every source, including mail, texts, calendar, records and chats |
| `archive` | `sql`, and `fetch` of any item |
| `write` | `save`, `remember`, `private`, `library_mark`, `skill_save` |

## Requirements

| Needs | For |
|---|---|
| macOS | launchd jobs and the Keychain; on Linux, run the same scripts under systemd ([setup](docs/setup.md#linux)) |
| [Docker](https://www.docker.com) | Postgres 17 with [pgvector](https://github.com/pgvector/pgvector) and [ParadeDB pg_search](https://github.com/paradedb/paradedb), from `compose.yml` |
| Node 26 | The server, ingest and CLI |
| [Ollama](https://ollama.com) | Local embeddings, `qwen3-embedding:0.6b` |
| A [Cloudflare](https://developers.cloudflare.com/workers-ai/) account with Workers AI | The search judge, `@cf/cloudflare/clef`, which says which hits answer |
| An OpenAI-compatible chat endpoint | Records, library cards and image descriptions |

Optional: Google Chrome for library captures, [Executor](https://executor.sh) for mail, texts and calendar, [xurl](https://github.com/xdevplatform/xurl) for X bookmarks, [yt-dlp](https://github.com/yt-dlp/yt-dlp) for YouTube, and [restic](https://restic.net) for backups. Coding-session and bot-chat ingestion requires [Betterleaks v1.10.0](https://github.com/betterleaks/betterleaks/releases/tag/v1.10.0) for local redaction.

## Quickstart

From a clone of this repository:

```sh
npm install
docker compose up -d                 # Postgres on 127.0.0.1:5433
ollama pull qwen3-embedding:0.6b
bin/nbrain init --name "Alex Rivera" # writes ~/.brain/env, stops
```

Edit `~/.brain/env`: check `OWNER_*`, `TZ` and `DATABASE_URL`, set `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (a token with Workers AI access), and set `LLM_URLS` and `LLM_API_KEY` (or `LLM_API_KEY_FILE`). Then:

```sh
bin/nbrain init                      # context repo, schema, roles
bin/run-memory-mcp.sh                # own shell: server on :8830
bin/run-ingest.sh                    # own shell: ingest loops
bin/nbrain doctor                    # every line should read ok
bin/nbrain connect claude-code
```

`connect` also takes `omp`, `codex`, `cursor`, `claude-desktop` and `json`. It mints a token for the client, writes the server into its config and says where:

```text
claude-code: nbrain at http://127.0.0.1:8830/mcp as agent "claude-code" (work, write) → claude mcp (user scope)
```

Restart the client and ask it what it knows about you. On an empty brain, save something first:

```sh
bin/nbrain save https://www.anthropic.com/engineering/contextual-retrieval \
  --why "chunk context for retrieval"
bin/nbrain search "contextual retrieval"
```

## Docs

- [How it works](docs/how-it-works.md): sources, search, the library, the Sunday message, the upkeep loops and scopes.
- [Connecting clients](docs/connect.md): omp, Claude Code, Codex, Cursor, Claude Desktop, ChatGPT and claude.ai, remote access, plain HTTP.
- [Setup](docs/setup.md): running it under launchd, connectors, readers, backups, Linux, every setting and every command.
- [Research](docs/research.md): the evidence behind each design decision.

## Development

```sh
npm install
npm run check   # tsc --noEmit
npm test        # vitest run
```

Redaction tests require Betterleaks v1.10.0 on PATH, or an explicit `BETTERLEAKS_BIN`.

Tests run as a made-up owner in a fixed time zone. Point them at a throwaway `BRAIN_HOME` and database, never a live brain. Tool names, inputs and scopes are a public contract: add tools freely, but renaming one or changing its inputs breaks connected clients.

## License

MIT. See [LICENSE](LICENSE).
