# How nbrain works

Two processes do the work. Ingest (`bin/run-ingest.sh`, `src/ingest.ts`) reads sources into `brain.events`, indexes them into schema `memory` and runs the upkeep loops. memory-mcp (`bin/run-memory-mcp.sh`, `src/mcp/server.ts`) serves the record, the library and the skills in the context repo to agents. Both read `$BRAIN_HOME/env`.

The record is everything read, verbatim. The library is derived from it: a card per bookmark or save, in Postgres. Skills and styles live as files in the context repo (`$BRAIN_HOME/context`, a git repo). What the assistant knows about the owner and what is open now is the assistant's own memory, outside nbrain: set `ASSISTANT_MEMORY` to its file and the server's instructions tell every agent to read it at the start of a task. The reasons behind each choice, with sources, are in [research](research.md).

## Sources

Connectors run only when named in `CONNECTORS`. Each keeps its position in `brain.cursors`, so a restart or an outage resumes where it stopped; `nbrain doctor` shows each connector's last success.

| Connector | Reads | Every |
|---|---|---|
| `gmail` | New mail through the `gmail` app in [Executor](https://executor.sh), skipping drafts and spam | 1 min |
| `imessage` | Messages through Executor's `apple-messages` app; once an hour the last 48 hours again, so later reactions and edits land | 1 min |
| `calendar` | Executor's `apple-calendar` app, a week back to 30 days ahead, read whole; a missing upcoming event is marked deleted | 5 min |
| `x` | New bookmarks through `xurl`, stopping at the first one already known; the first run only records where the bookmarks are | 06:45 and 17:45 |
| `omp` | Typed turns and worker launches in top-level omp sessions, each with the answer that closed it. Launches appear as `Worker brief`, without the launcher's appended notes and reporting instructions. | 5 min |
| `sessions` | Full transcripts and nested subagents from omp, Claude Code, Codex, opencode and Dross threads | 5 min |

Each X bookmark is hydrated from free sources: the post, its thread and parents, quotes, the article, replies, linked pages (through the rendering page reader, `PAGE_READER`) and a model's description of each image.

These arrive without a connector:

- `chat`: conversations your own bots write into `brain.events` as `chat.turn` events. No connector for them ships here. A writer that files a turn for one of your agents (`data.agent` on the event) makes it that agent's part of the record.
- `saved` and `research`: what the `save` tool or `nbrain save` keeps. `nbrain save … --as research` stores a research write-up as source `research`: searchable by work tokens, never carded.
- `note`: what agents leave with `remember`, searchable at once. A note kept with a work token is that agent's part.
- `pages-<agent>`: the Markdown pages each agent keeps in `AGENT_PAGES`. A Git notebook contributes only committed files, even when a file has unsaved changes or a staged deletion. Other folders contribute their files on disk. The index skips journals, hidden folders and symlinks. It replaces changed pages and removes deleted pages within a minute. Marking a source private hides a page that cites it immediately. The next pass indexes the remaining lines.

An item can be marked as one agent's part of the record (`memory.items.agent`): its pages, its chats, and anything else a writer files for it, such as a work agent's work items. Unmarked items are your own record.

### Capture

Any agent with write scope can call `save`; from a shell, `nbrain save <url> --why "…"`, or `nbrain save -` for text on stdin. Each kind of input has its own reader:

- X posts are hydrated like bookmarks.
- YouTube goes through `yt-dlp`: title, channel, description and the caption transcript.
- PDFs go through unpdf; a scan with no text layer is refused.
- Pages go through Defuddle. A page that yields fewer than 200 words, or refuses a plain fetch, is read again through `PAGE_READER` when it is set.
- Local files (PDF, HTML or text) are read only for local callers. A caller with life or archive scope reads any path. A work-scope caller reads only files in its own agent's `AGENT_PAGES` root and the folders `AGENT_FOLDERS` names for it, never inside `$BRAIN_HOME` or another agent's root, here or through `skill_save`'s `from`. The path is resolved through symlinks and `..` before the check, the file read is proven to be the one checked, and a file with a second hard link is refused, so no name inside those folders reaches a file outside them.

URLs are canonicalised (tracking parameters removed, `twitter.com` read as `x.com`), so saving the same thing twice answers `already`. The fetched page or PDF, up to 25 MB, is kept under `$BRAIN_HOME/captures`, because pages disappear. The reason given with `why` becomes each chunk's context line at once, so the item is found by why it was kept. Within minutes the library triage adds a summary, up to five tags and a context sentence for every chunk, indexed with the chunk ([contextual retrieval](research.md#capture-and-retrieval-of-saved-things)).

## Search

`search` runs its channels side by side over the chunks:

- Words: BM25 through ParadeDB, with headings and people boosted.
- Meaning: Qwen3-Embedding-0.6B vectors through Ollama, in pgvector. If the query's embedding fails or takes over 6 s (Ollama reloading an idle model took 4.2 s), search runs without this channel.
- Date, person and source channels when the query names one ("last week", "Mom", "texts"), and, when it names two or more, a channel for the items that meet them all.
- A newest-first channel when the query asks for the latest of something, and one for codes it names (order numbers, bookings, phones).

Reciprocal rank fusion merges them, one hit per item. An item id in the query comes first. The judge, Cloudflare's Clef on Workers AI, reads the first 30 in one call (about 1.2 s at p90), gives each the probability that it answers the query, and reorders them with the fused rank kept as a 4:1 prior. If the judge fails or takes over 4 s, search logs it and keeps the fused order.

What comes back is built to be read honestly:

- **Strong or weak.** A result is strong when the judge gives it at least even odds of answering the query (0.5, Clef's yes/no boundary, fixed before it was measured), it falls in the dates the query names (by when it was sent, or a nearby message in its conversation naming that day), and it holds the names the query names. Without the judge, a result is strong only when it holds every word that matters. On the recall eval the judge found 124 of 172 answers, against 127 for the local cross-encoder it replaced (no significant difference) and 120 with no judge, where 101 answerable questions got nothing strong; of 19 questions with no answer, it called 2 strong. `nothing_strong: true` means no result is strong, and the tool tells agents to say so instead of guessing.
  Coding-turn hits are an exception to the abstention verdict: `nothing_strong` is omitted when an omp result is present. Open the hit even when its short excerpt is weak; use `session_search` to search the whole transcript.
- **Folding.** One mail thread, one order's mails and delivery notices, and texts already shown in another hit's conversation fold into one result with `more: n`. A result that folds look-alikes lists each of them (date, title, id) in `folded`, itself included, oldest first: the sequence (ordered, shipped, delivered; a value set, then changed) is what says which one is current, so folding keeps it.
- **Exact.** `exact: true` finds the query word for word (case-insensitive) in an item's text or title, newest first, every match strong: a name, an order number, a phrase someone wrote. It uses no model, keeps every filter and the private and code rules, and reads a trigram index: usually well under half a second, up to about two for very common words or two-letter strings, which trigrams can't narrow.
- **Conversations.** A text, or a bot chat turn imported in pieces, is shown with the messages around it in its thread, and nearby conversations in one thread show as one.
- **Dates.** `from` and `to` filter (a bare date is a whole local day, `to` included). Dates written in the query rank, but never filter.
- **People.** In `search` and `changes`, the owner's name or self ID selects messages they sent, even if the address book has no sender entry. Other names match contact records. Use a contact ID to distinguish people who share a name. A half-remembered name finds the closest contacts, marked `close`.
- **Sources.** Use `saved` for imported notes and `note` for notes agents wrote. An unknown source returns a correction instead of an empty search.
- **Private.** Items and threads marked with `private` are left out of search, and `fetch` refuses them, unless a life-scope caller passes `private: true`. Verification codes are left out unless the query asks for a code.

Pass a result's `chunk` to `fetch` to open its quote, including the end of a passage that crosses a page break. To read a document in order, pass its `id` and a zero-based page number. The first page includes the outline.

`fetch` opens one result (or `<id>#<chunk>`) in 8 KB pages with the people on it and the neighbouring messages of its thread; it also opens a library card (`card:…`). `changes` lists what arrived since a time ("yesterday", "this morning", "3 days ago", "Monday" for the most recent one, a date), newest first, grouped by thread, with a count per source. `person` answers who someone is. `sql` runs one read-only `SELECT` over schema `memory` as a role that can read nothing else; it is the way to count, sum or pick the latest.

`citations` checks multiple sources in one call. Pass `{"citations":[{"id":"session:dr:thread#message"},{"id":"imessage:42"}]}`. The results follow the same order. Include `revision` alongside `id` to check for an edit. A missing, private or inaccessible source returns `{"state":"unavailable"}`. Use `fetch` to read the original. An elapsed calendar slot says nothing about whether anyone attended.

### Session recall

The `sessions` connector retains raw JSONL bytes in `$BRAIN_HOME/sessions/<harness>/<month>/<id>.<digest>.jsonl.zst`. SQLite sessions and Dross threads are exported as JSONL rows. Each changed version is written once; the catalog moves to it only after redaction and projection commit. A missing source does not remove its archive. After 24 hours idle, an older version may be pruned only when its freshly verified bytes exactly prefix the latest verified version; divergent history remains.

`memory.sessions` is the catalog. `memory.session_parts` stores one redacted message part per row: full prompts, answers and tool calls, with tool results clipped to 2 KB after redaction. Thinking and binary payloads are omitted from the projection. Betterleaks v1.10.0 and fixed credential rules produce `[REDACTED:<type>:<digest>]` markers. Raw archives remain local; fetch also redacts before returning text. There are no transcript embeddings or hosted judge calls.

| Operation | Behavior |
|---|---|
| `sessions` | Every matching session, oldest first, without a cap. A time window selects owner prompts inside it, even if their session started earlier. `include_subagents` selects any visible part instead. |
| `session_search` | BM25 over full transcripts, with a small preference for projects the query names. `exact: true` matches the whole query literally. By default each root session appears once, with the matching entry and any subagent identified. Use `prompts_only: true` to find what you said, including multiple requests in the same conversation. |
| `fetch session:<id>#<entry>` | Opens the entry in 8 KB pages. Prompts and answers are complete; tool calls render on one line. Tool results show their first line, except the selected receipt expands to its indexed 2 KB. An out-of-range page returns the valid range. |

Only direct user messages in Dross count as prompts. Webhooks and messages in test bots (names starting with `ZZ`) remain in the transcript. Decision cards include the terms shown and the selected label or typed reply. Credential and code inputs are excluded. In omp, the launcher's report instructions identify a worker brief. Later messages you type in that session still count as prompts.

Coding sessions are work scope; Dross threads and life-tool results require life scope. Nested Executor calls and persistent evaluation cells retain life provenance. A session private mark hides it and its descendants from session listing, search, fetch and SQL, without a private-read override. Session hits carry no answer-strength verdict: fetch receipts before citing them.

Use `private` with `session:dr:<thread>#<message>` to hide that Dross message and its runs, including replies, tool calls, cards and retries. Other turns in the thread stay visible. Use `session:dr:<thread>` for the whole conversation. Both forms hide the corresponding chat copies even in SQL and with `private: true`. To undo a mark, pass the same ID and `private: false`.

### Records

The extraction model looks for bills, payments, orders and appointments in mail and texts that mention money, orders, bookings or times. In Gmail’s promotions, social and forums tabs, only the subject can prompt a read. A payment receipt can land in promotions. All messages remain searchable. Calendar events become appointments directly.

Each record describes one notice. Open its source with `fetch` using `item_id` or the citation on a person’s page. Check the original before treating a notice as proof that a bill is still owed or a booking is still on.

For the latest notice, filter `records` by `superseded_by IS NULL`. Payments are grouped by organisation, amount and day, and by receipt number when the subject includes it. An edit that removes a record restores the previous notice. A record retracted by a correction stays retracted.

To regroup existing receipts and orders once after updating, run `psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f bin/repair-records.sql`. This also combines references written with and without a leading `#`. It does not read the messages with a model or change their text.

## The library

Every X bookmark and saved page is read once per version by the reading model, with the owner's work profile files (`basics.md`, `tastes.md`, `goals.md`, `projects.md`, `outputs.md`) and `now.md` from the context repo in hand, and either becomes a card or is set aside as not worth one. The owner keeps those files by hand; nothing in nbrain writes them. Research notes stay record only. A card has:

- `kind`: tool, technique, reference, idea, read or person.
- `what` it is and `why` it fits the owner, a sentence each; they become every chunk's context line, so plain search finds the item by them.
- `projects` it bears on, from `now.md`'s blocks and the names `projects.md` lines lead with; a save's `project` comes first.
- `craft`, for a reference: what is good about it in terms of type, layout, motion, density or colour.
- `status`: new, tried, adopted or dropped.

Each reference card whose link is a web page gets captures under `$BRAIN_HOME/captures`: a full-page screenshot, an MHTML archive and, when the page moves on load, a ten-second WebM recording. Google Chrome runs headless in a throwaway profile for each page. A page that is not a web page, or fails, is marked and not tried again. Without Chrome the run stops, logs it, and leaves the cards to try later.

`library` finds cards for a plain description ("drag and drop for React", "dense dashboard tables"), each strong or weak as search judged it. With no strong card it also returns up to five strong raw matches among bookmarks and saves that have no card, as `uncarded`. `library_mark` records what came of trying one, in a line. The Sunday message's library part counts the cards the week added and lists up to five of this week's untried cards, newest first.

## The Sunday message

Once a week, at the first tick from 09:00 on Sunday, ingest sends a message through `BRAIN_NOTIFY`, a command that gets the text on stdin (a mail command, a push service's CLI, or the assistant's own channel, which is asked to pass it on word for word). Without `BRAIN_NOTIFY`, the message goes to ingest's log instead and the week counts as done. It has two parts:

- **Library.** The digest above.
- **Checkup.** Which connectors failed or fell behind, whether the search judge and embeddings answered, and how many bookmarks and saves still need cards.

`nbrain weekly` prints this week's message; `nbrain weekly --send` sends it now.

## Upkeep

| Loop | Runs | What it does |
|---|---|---|
| `memory_events` | every minute | Events to items and chunks, with embeddings |
| `memory_records` | every minute | Records out of new mail and texts; calendar events as appointments |
| `library_triage` | every minute | A card or a skip for each new bookmark and save; summary, tags and chunk context for saves |
| `library_capture` | every 5 minutes | Screenshot, archive and recording for reference cards |
| `weekly` | Sunday from 09:00 | The Sunday message |
| `memory_skills` | every minute | Skills and styles into search |
| `memory_pages` | every minute | Agents' own pages into search; deleted pages out |

A loop never overlaps itself; a failed run is logged and tried again at the next tick.

## Scopes

Every caller is a token: an agent name and its scopes. A tool is offered to a token holding any one of its scopes.

| Tool | Scopes |
|---|---|
| `search`, `sessions`, `session_search`, `changes`, `library`, `skill_get` | work, life |
| `fetch` | work, life, archive |
| `person` | life |
| `sql` | archive |
| `save`, `remember`, `private`, `library_mark`, `skill_save` | write |

- `work` searches and opens only X bookmarks, saved pages, research notes, skills, coding sessions and an older store's `wiki` from your own record, plus the part of the record marked for the agent the token is named for (its pages, chats, notes and work items). Another agent's part needs life scope: it holds what that agent knows of your life or work.
- `life` adds people and every source, including mail, texts, calendar, records, chats and notes, and private items when asked.
- `archive` adds `sql` and `fetch` of any item.
- `write` signs each write with the token's agent name, never a name the caller gives.

Privacy and safety:

- **Local.** Postgres, the context repo and embeddings run on your machine. The server listens on 127.0.0.1; anything remote comes through a proxy you set up ([connect](connect.md#remote-access)).
- **What leaves.** Brain content leaves only in model calls: to Workers AI (each search's query and its first 30 hits, to judge) and to `LLM_URLS` (records, library triage, image descriptions); and in the Sunday message through `BRAIN_NOTIFY`. Other outbound requests fetch what you asked to keep: a saved URL, X bookmarks and their links, YouTube transcripts, the pages of reference cards.
- **Private.** `private` marks an item or its whole thread. Search, `fetch`, `changes`, the library and its captures leave it out; only a life-scope `search` or `fetch` with `private: true` opens it. It stays in the record, and `sql` still reads it.
  Session private marks also hide the corresponding owner turns from ordinary reads. Marking one omp item private hides its prompt and the response up to the next prompt in session listings, searches and fetches. Session catalog and part tables enforce session private marks for SQL readers. Private sessions have no read override.
- **Least privilege.** The server never gets the Postgres superuser. It reads as `memory_ro`, which can only `SELECT` schema `memory`, and writes as `memory_writer`, which can only insert notes and saves, mark and unmark private, and set a card's status.
- **Hashed tokens.** `$BRAIN_HOME/memory-mcp/tokens.json` stores only the SHA-256 of each token.
- **Logs and a kill switch.** Each call is logged with its arguments clipped and never its result; writes log metadata only. Caller-fixable input errors log numeric `400` and return their corrective message; scope refusals log `"refused"`. Internal failures log `"error"` and return a generic message. Health readers must exclude caller errors and refusals. `touch $BRAIN_HOME/memory-mcp/DISABLED` makes `/mcp` answer 503.

## Skills and styles

A skill says how you want a kind of work done; a style says how your things should look. Both are [Agent Skills](https://agentskills.io/specification) directories (`SKILL.md` plus `examples/`, `references/`, `assets/`) in the context repo, under `skills/<name>/` and `styles/<name>/`.

A visual style is a design system an agent can build from: `DESIGN.md` in [Google's open format](https://github.com/google-labs-code/design.md) (exact tokens, the reason for each, and the rules), `components/` (a doc and a screenshot per state for each component), `blocks/` (real sections built from the components) and `screens/` (a real screen rebuilt from DESIGN.md alone, beside the original). `skill_get` returns its DESIGN.md with an index of its components and blocks; `skill_save` runs Google's linter on DESIGN.md and refuses errors. A style without DESIGN.md is a prose style: how writing reads.

- **Authored** after you approve finished work. The agent loads the built-in guide (`nbrain/write-skill` or `nbrain/write-style`), distills from that session (your corrections quoted, each rule with its reason and value) and calls `skill_save`. Each save is a git commit signed with the agent's name. An update must pass the digest of the `SKILL.md` it read, so writers merge instead of rewriting from memory.
- **Found** without being asked for: each skill is indexed for search within a minute, and the server instructions carry the catalog.
- **Loaded** 1-3 per task. In SkillsBench, one skill added 18.0 points and two or three added 19.0, but four or more added only 10.1. Compact skills beat comprehensive ones, and skills an agent wrote for itself before the task scored below none ([research](research.md#skills-and-styles)).

A style becomes the default only when you say so. From a shell: `nbrain skill list`, `nbrain skill show <name>`, `nbrain skill check <dir>`.

## The eval

`nbrain eval questions.json` runs each question through the same search agents get (all sources, judged, 10 results). A question passes only if every expected fact appears in the results, so no model grades it. Each miss names the stage that lost it. A miss whose fact is no longer anywhere in memory is `stale`: a question to update, not a search failure.

```json
{ "questions": [{ "id": "saved-1", "category": "saved", "query": "how much did context per chunk cut retrieval failures", "facts": ["49%"] }] }
```

Run `nbrain eval` to check search against `$BRAIN_HOME/eval/memory-v2.json` or `EVAL_QUESTIONS`. Results go to `$BRAIN_HOME/eval/recall-<time>.json`.
