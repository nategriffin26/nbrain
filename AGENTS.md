# nbrain: agent notes

- This repo is public: no personal names, data, paths or secrets in code, tests, docs or commit messages. Anything
  personal goes in `$BRAIN_HOME`; a change only one owner wants becomes a setting there, not code here.
- Read README.md and docs/ first. A running brain's own notes (services, doors, secrets' names) are in
  `$BRAIN_HOME/OPERATIONS.md` (default `~/.brain`); read them before touching a live install.
- Tool names and inputs (`src/mcp/contract.ts`) and each tool's scopes (where it is registered: `src/mcp/server.ts`,
  `writes.ts`, `src/library/mcp.ts`, `src/capture/save.ts`, `src/skills/mcp.ts`) are a public contract: connected bots,
  and ChatGPT deep research through `search` and `fetch`, call them by name. Add tools freely; renaming one, retiring one
  or changing its inputs breaks them. To retire a tool or input, remove the client instructions that name it in the
  same change, refuse the old input rather than drop it silently, and restart memory-mcp before ingest revokes its grants.
- Never print secrets: tokens.json stores sha256 only; role passwords live in the env file or the Keychain.
- Never kill processes by pattern: `pkill -f "tsx src/mcp/server.ts"` also matches the live server. Stop a test server
  by its PID or `lsof -tiTCP:<port> -sTCP:LISTEN`.
- Never point tests at the owner's brain. `bin/test-db.sh [test files]` runs them against a throwaway Postgres (roles are
  cluster-wide, and schema.sql grants and revokes them) and a throwaway `BRAIN_HOME`, and removes both the container and
  its data. Start one by hand only when a script needs it to stay, with `docker run --rm`, and remove it with
  `docker rm -f -v`. Without `TEST_DATABASE_URL` the database tests skip.
- Checks: `npx tsc --noEmit -p tsconfig.json`, `bin/test-db.sh`. After the tests it runs each program in
  `$BRAIN_HOME/checks`: the owner's other projects that query this schema. Run it before a schema change goes live (ingest
  applies schema.sql when it starts), and fix what a check finds there first.
- Session archives are append-only: never overwrite a version. Only a superseded version whose verified raw bytes exactly prefix the latest verified version may be pruned, and never while a backup's marker (`backup-stage/running.<pid>`) exists, since the backup's dump may name it as a head; reread and hash both immediately before removal. Preserve latest and divergent history.
- Full transcripts: Betterleaks v1.10.0 redacts before indexing or fetch, and the raw archives stay local. The watcher (`src/watch`) may send hosted models excerpts of up to 900 characters, redacted again on the way out, from models that do not train on their input and never from a session marked private or one started from it. The owner decided this; his words are in `$BRAIN_HOME/OPERATIONS.md`. Run session tests with `BETTERLEAKS_BIN` pointing to that binary and the throwaway Postgres cluster.
- Backups stage `backup-stage/postgres.sql.gz`; check with `gzip -t`, restore with `gzip -dc postgres.sql.gz | psql -U <superuser>` against the intended restore cluster. Older snapshots may hold uncompressed `postgres.sql`.

## Decisions

- Conversation history is the source of record and search reads it directly. Don't build an extracted-fact, summary or graph memory layer on the retrieval path: a derived layer over the raw records degrades results, and "add a memory layer" keeps coming back as a proposal.
- Notes store the real time they were written, never a defaulted placeholder. A default destroys same-day ordering and with it any recency-based supersession.
- Notes record who actually said what and to whom. A fact from a conversation where the owner is not the subject is never attributed to the owner, and people with similar names stay separate records.
- Facts tagged private stay out of the life profile and out of every result surfaced into a bot's start-of-task context.
- Newest wins at every read-out: notes, the life profile and the start-of-task summary show the most recently recorded state. A note can supersede or retract an earlier one, and superseded notes drop out of every derived surface. A correction that only sits beside the false note is rejected, because profiles keep showing the stale fact until rebuilt.
- A full pass over the whole message history must finish within two hours; correct but slower is not done. Choose the optimization from measured cost.
- A visual style is Google's DESIGN.md as published (linted with `@google/design.md` on save), with `components/`, `blocks/` and `screens/` beside it. Don't invent a token format or fork the spec; values the spec has no token for go in its prose.
- Defects that can feed false or private content into a bot's start-of-task context (attribution, correction and retraction, privacy tagging) outrank search relevance, deduplication and encoding polish.
