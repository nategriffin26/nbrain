# How nbrain works

Two processes do the work. Ingest (`bin/run-ingest.sh`, `src/ingest.ts`) reads sources into `brain.events`, indexes them into schema `memory` and runs the upkeep loops. memory-mcp (`bin/run-memory-mcp.sh`, `src/mcp/server.ts`) serves the record, the library and the skills in the context repo to agents. Both read `$BRAIN_HOME/env`.

The record is everything read, verbatim. The library is derived from it: a card per bookmark or save, in Postgres. Skills and styles live as files in the context repo (`$BRAIN_HOME/context`, a git repo). What the assistant knows about the owner and what is open now is the assistant's own memory, outside nbrain: set `ASSISTANT_MEMORY` to its file and the server's instructions tell every agent to read it at the start of a task. The reasons behind each choice, with sources, are in [research](research.md).

## Sources

Connectors run only when named in `CONNECTORS`. Each keeps its position in `brain.cursors`, so a restart or an outage resumes where it stopped; `nbrain doctor` shows each connector's last success.

| Connector | Reads | Every |
|---|---|---|
| `gmail` | New mail through the `gmail` app in [Executor](https://executor.sh), skipping drafts and spam. A mail's text is its plain part (read as HTML when it holds markup), unless the HTML part's text has twice its words or more distinct money figures | 1 min |
| `imessage` | Messages through Executor's `apple-messages` app; once an hour the last 48 hours again, so later reactions and edits land | 1 min |
| `calendar` | Executor's `apple-calendar` app, a week back to 30 days ahead, read whole; a missing upcoming event is marked deleted | 5 min |
| `notes` | Apple Notes through Executor's `apple-notes` app: each note's text, folder, attachments' names and when it was made and last edited; an edited note replaces its copy and a deleted one leaves the record. A value on its label's line (`password: …`, `PIN 4821`) is hidden whole, one below its label (`PIN:` then the code on the next line) with the lines it runs to, and keys and tokens as in session transcripts; the writing around them stays findable | 5 min |
| `monarch` | Bank and card transactions through Executor's `monarch` app: date, merchant, amount, account, category and whether it is pending. Each read covers the last 30 days again, back to the oldest charge still pending, and a week before that, so a charge that posts, moves, is renamed or recategorised is rewritten; one Monarch lists in neither of two reads (a dropped hold, a pending charge reposted under a new id) leaves the record. The first read takes the whole history | 1 hour |
| `x` | New bookmarks through `xurl`, stopping at the first one already known; the first run only records where the bookmarks are | 06:45 and 17:45 |
| `omp` | Typed turns and worker launches in top-level omp sessions, each with the answer that closed it. Launches appear as `Worker brief`, without the launcher's appended notes and reporting instructions. | 5 min |
| `sessions` | Full transcripts and nested subagents from omp, Claude Code, Codex, opencode and Dross threads, with each Dross run's tool calls from `DROSS_OPTMEM` | 5 min |

Each X bookmark is hydrated from free sources: the post, its thread and parents, quotes, the article, replies, linked pages (through the rendering page reader, `PAGE_READER`) and a model's description of each image. It is dated by its post; X gives no bookmark time, so `bookmark_found_at` records the read that first listed it.

Bookmarks and all-day events stored by older versions need one repair after updating, with ingest stopped: `nbrain repair-times --apply` (setup.md, Repairs). It dates each bookmark by its post and moves its library card or skip to the new date, and ends each all-day event when the day after its last day starts. Running it twice changes nothing.

These arrive without a connector:

- `chat`: conversations your own bots write into `brain.events` as `chat.turn` events. No connector for them ships here. A writer that files a turn for one of your agents (`data.agent` on the event) makes it that agent's part of the record.
- `saved` and `research`: what the `save` tool or `nbrain save` keeps. `nbrain save … --as research` stores a research write-up as source `research`: searchable by work tokens, never carded.
- `note`: notes agents left with the retired `remember` tool. A note kept with a work token is that agent's part.
- `pages-<agent>`: the Markdown pages each agent keeps in `AGENT_PAGES`. A Git notebook contributes only committed files, even when a file has unsaved changes or a staged deletion. Other folders contribute their files on disk. The index skips journals, hidden folders and symlinks. It replaces changed pages and removes deleted pages within a minute. Marking a source private hides a page that cites it immediately. The next pass indexes the remaining lines.

An item can be marked as one agent's part of the record (`memory.items.agent`): its pages, its chats, and anything else a writer files for it, such as a work agent's work items. Unmarked items are your own record.

### Capture

Any agent with write scope can call `save`; from a shell, `nbrain save <url> --why "…"`, or `nbrain save -` for text on stdin. A save from a shell is signed by the coding agent whose shell runs it (`omp`, `claude-code`, or `agent` for another that sets `AGENT`), and by you only at your own terminal. Each kind of input has its own reader:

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
- Fresh word and meaning channels over the last 14 days up to now (future events stay in the other channels), unless the query names a date or passes `from`. In 106 real Dross needs the answer was a day old or less in 74 and two weeks old or less in 90, and older matches crowded it out of the top ten. On those needs' real queries the fresh channels raised the answer at rank 1 from 39 cases to 45; on queries written blind from the request, from 39 to 49.

Reciprocal rank fusion merges them, one hit per item. An item id in the query comes first. The judge, Cloudflare's Clef on Workers AI, reads the first 30 in one call (about 1.2 s at p90), gives each the probability that it answers the query, and reorders them with the fused rank kept as a 4:1 prior. If the judge fails or takes over 4 s, search logs it and keeps the fused order.

What comes back is built to be read honestly:

- **Strong or weak.** A result is strong when the judge gives it at least even odds of answering the query (0.5, Clef's yes/no boundary, fixed before it was measured), it falls in the dates the query names (by when it was sent, or a nearby message in its conversation naming that day), and it holds the names the query names. Without the judge, a result is strong only when it holds every word that matters. On the recall eval the judge found 124 of 172 answers, against 127 for the local cross-encoder it replaced (no significant difference) and 120 with no judge, where 101 answerable questions got nothing strong; of 19 questions with no answer, it called 2 strong. `nothing_strong: true` means no result is strong, and the tool tells agents to say so instead of guessing.
  Coding-turn hits are an exception to the abstention verdict: `nothing_strong` is omitted when an omp result is present. Open the hit even when its short excerpt is weak; use `session_search` to search the whole transcript.
- **Folding.** One mail thread, one order's mails and delivery notices, and texts already shown in another hit's conversation fold into one result with `more: n`. A result that folds look-alikes lists each of them (date, title, id) in `folded`, itself included, oldest first: the sequence (ordered, shipped, delivered; a value set, then changed) is what says which one is current, so folding keeps it.
- **Exact.** `exact: true` finds the query word for word (case-insensitive) in an item's text, title, sender or recipients, newest first, every match strong: a name, an order number, a phrase someone wrote, an address only a mail's header holds. A phone number is compared on its last ten digits, so `+1 (555) 010-4477` finds texts from `5550104477` or `+15550104477`. It uses no model, keeps every filter and the private and code rules, and reads trigram indexes: usually well under half a second, up to about two for very common words or two-letter strings, which trigrams can't narrow.
- **Conversations.** A text, or a bot chat turn imported in pieces, is shown with the messages around it in its thread, and nearby conversations in one thread show as one.
- **Dates.** `from` and `to` filter (a bare date is a whole local day, `to` included). An item is in the window when it was sent in it, or when a current record of it (not replaced or retracted by a correction) has its due date or appointment time in it, so a bill mailed last month and due tomorrow is found. Dates written in the query rank, but never filter, and read a record's dates the same way.
- **Outside the filters.** `person`, `source`, `from` and `to` are guesses about where an answer is. The `search` tool also ranks the query without them, on the same query embedding and with no second judge call, and returns up to five hits they left out as `outside_filters`, each with the `chunk` that opens its quote and naming the filters that excluded it in `excluded_by`.
- **People.** In `search` and `changes`, the owner's name or self ID selects messages they sent, even if the address book has no sender entry, and bot chat turns that hold the owner's message (`<owner>: …` at the start or after a blank line). Other names match contact records. Use a contact ID to distinguish people who share a name. A half-remembered name finds the closest contacts, marked `close`.
- **Sources.** Use `notes` for Apple Notes, `monarch` for bank and card transactions, `saved` for imported notes and `note` for notes agents wrote. An unknown source returns a correction instead of an empty search.
- **Private.** Items and threads marked with `private` are left out of search, and `fetch` refuses them, unless a life-scope caller passes `private: true`. Verification codes are left out unless the query asks for one: a code word, or four to eight digits standing alone, not a phone number, address, date or year. A record found by search is left out with the item it was read from when that item is. A mark that lands while a search is running counts too: the search checks what is hidden again before its hits go to the judge and after its last read, and starts over if anything new is.

Each result's `quote` is the passage where the query's words meet, about 600 characters. The first three results that are not text conversations quote up to 2,400 characters, which is a whole receipt, notice or chat turn in most cases: in replays of 303 real Dross searches, the share of returned answer items that showed every fact Dross needed rose from 56% to 65%, for 36% more result text. Pass a result's `chunk` to `fetch` to open its quote, including the end of a passage that crosses a page break. To read a document in order, pass its `id` and a zero-based page number. The first page includes the outline.

`fetch` opens one result (or `<id>#<chunk>`) in 8 KB pages with the people on it and the neighbouring messages of its thread; it also opens a library card (`card:…`). `changes` lists what arrived since a time ("yesterday", "this morning", "3 days ago", "Monday" for the most recent one, a date), newest first, grouped by thread, with a count per source. `person` answers who someone is. `sql` runs one read-only `SELECT` over schema `memory` as a role that can read nothing else; it is the way to count, sum or pick the latest.

`citations` checks multiple sources in one call. Pass `{"citations":[{"id":"session:dr:thread#message"},{"id":"imessage:42"}]}`. The results follow the same order. Include `revision` alongside `id` to check for an edit. A missing, private or inaccessible source returns `{"state":"unavailable"}`. Use `fetch` to read the original. An elapsed calendar slot says nothing about whether anyone attended.

### Session recall

The `sessions` connector retains raw JSONL bytes in `$BRAIN_HOME/sessions/<harness>/<month>/<id>.<digest>.jsonl.zst`. SQLite sessions and Dross threads are exported as JSONL rows. Each changed version is written once; the catalog moves to it only after redaction and projection commit. A missing source does not remove its archive. An older version is pruned as soon as its freshly verified bytes exactly prefix the latest verified version, however busy the session; divergent history remains. Nothing is pruned while a backup runs: `bin/backup.sh` keeps a marker `backup-stage/running.<pid>` from before its database dump until restic has copied the archive, so every version the dump names as a head is in the same snapshot. A marker left by a killed backup holds pruning until the next backup starts and clears it.

A Dross thread's messages show each tool call only as the line the chat displayed ("Used brain search"). With `DROSS_OPTMEM` set, the full calls come from Dross's optmem log, `<dir>/<thread>/admissions.jsonl`: every run's input, tool calls with their arguments, tool results and text, including runs that never replied. Each UTC day of a thread's log is its own session, `dr:<thread>@<day>`, a child of `dr:<thread>`. The log only grows, so a day's versions are prefixes of each other and each is pruned as soon as the next is stored. Entries start with the run id (`<run>:<attempt>:<step>:tool:<call>`); lines that repeat the thread's own messages are left out.

A copy of the record inside a tool result would outlive a private mark on the original. So a result from nbrain's reading tools, called directly or through a connector, keeps only the ids it returned (`Ids returned: …`) and is hidden while any of them is private or sits in a private thread; a result that read the chat's history or a life app (mail, texts, calendar) keeps only its size. Other results (shell, web, files, workers) are kept redacted and clipped, so a copy one of them made is not tied to its original. Images and documents encoded inside any tool call or result are replaced by their length. Fetch never shows more of a tool result than was indexed: the selected result clipped to 2 KB, every other one as the first line of that clipped text.

`memory.sessions` is the catalog. `memory.session_parts` stores one redacted message part per row: full prompts, answers and tool calls, with tool results clipped to 2 KB after redaction. Thinking and binary payloads are omitted from the projection. Betterleaks v1.10.0 and fixed credential rules produce `[REDACTED:<type>:<digest>]` markers. Raw archives remain local; fetch also redacts before returning text. Transcripts are not embedded for search. The watcher embeds the excerpts it weighs, locally, and sends hosted models redacted ones of up to 900 characters (see The watcher).

| Operation | Behavior |
|---|---|
| `sessions` | Every matching session, oldest first, without a cap. A time window selects owner prompts inside it, even if their session started earlier. `include_subagents` selects any visible part instead. |
| `session_search` | BM25 over full transcripts, with a small preference for projects the query names. `exact: true` matches the whole query literally. By default each root session appears once, with the matching entry and any subagent identified. Use `prompts_only: true` to find what you said, including multiple requests in the same conversation. |
| `fetch session:<id>#<entry>` | Opens the entry in 8 KB pages. Prompts and answers are complete; tool calls render on one line. Tool results show their first line, except the selected receipt expands to its indexed 2 KB. An out-of-range page returns the valid range. |

Only direct user messages in Dross count as prompts. Webhooks and messages in test bots (names starting with `ZZ`) remain in the transcript. Decision cards include the terms shown and the selected label or typed reply. Credential and code inputs are excluded. In omp, the launcher's report instructions identify a worker brief. Later messages you type in that session still count as prompts.

Coding sessions are work scope; Dross threads and life-tool results require life scope. Nested Executor calls and persistent evaluation cells retain life provenance. A session private mark hides it and its descendants from session listing, search, fetch and SQL, without a private-read override. Session hits carry no answer-strength verdict: fetch receipts before citing them.

Use `private` with `session:dr:<thread>#<message>` to hide that Dross message and its runs, including replies, tool calls, cards and retries. A tool-call receipt, `session:dr:<thread>@<day>#<run>:…`, hides its run the same way. Other turns in the thread stay visible. Use `session:dr:<thread>` for the whole conversation, its tool calls included. Both forms hide the corresponding chat copies even in SQL and with `private: true`. To undo a mark, pass the same ID and `private: false`.

### Records

The extraction model looks for bills, payments, orders and appointments in mail and texts that mention money, orders, bookings or times. In Gmail’s promotions, social and forums tabs, only the subject can prompt a read. A payment receipt can land in promotions. All messages remain searchable. Calendar events become appointments directly.

Each record describes one notice. Open its source with `fetch` using `item_id` or the citation on a person’s page. Check the original before treating a notice as proof that a bill is still owed or a booking is still on.

For the latest notice, filter `records` by `superseded_by IS NULL`. Payments are grouped by organisation, amount and day, and by receipt number when the subject includes it. An edit that removes a record restores the previous notice. A record retracted by a correction stays retracted.

To regroup existing receipts and orders once after updating, run `psql "$DATABASE_URL" -1 -v ON_ERROR_STOP=1 -f bin/repair-records.sql`. This also combines references written with and without a leading `#`. It does not read the messages with a model or change their text.

## The library

Every X bookmark and saved page is read once per version by the cards model, with the owner's work profile files (`basics.md`, `tastes.md`, `goals.md`, `projects.md`, `outputs.md`) from the context repo in hand, and either becomes a card or is set aside as not worth one. The owner keeps those files by hand; nothing in nbrain writes them. The model gets only the owner's own lines: a line whose comment cites an item, written by the retired curator, is left out, because nothing removes it once that item is marked private. Research notes stay record only. A card has:

- `kind`: tool, technique, reference, idea, read or person.
- `what` it is and `why` it fits the owner, a sentence each; they become every chunk's context line, so plain search finds the item by them.
- `projects` it bears on, from the names `projects.md` lines lead with; a save's `project` comes first.
- `craft`, for a reference: what is good about it in terms of type, layout, motion, density or colour.

Each reference card whose link is a web page gets captures under `$BRAIN_HOME/captures`: a full-page screenshot and, when the page moves on load, a ten-second WebM recording. Google Chrome runs headless in a throwaway profile for each page. A page that is not a web page, or fails, is marked and not tried again. Without Chrome the run stops, logs it, and leaves the cards to try later.

`library` finds cards for a plain description ("drag and drop for React", "dense dashboard tables"), each strong or weak as search judged it. With no strong card it also returns up to five strong raw matches among bookmarks and saves that have no card, as `uncarded`. The Sunday message's library part counts the cards the week added and lists up to five of them, newest first.

### Topics

Every X bookmark is filed under the owner's topics (`library/topics.ts`), the named interests it is really about: one to three, best fit first, or none when it fits nowhere. The `topics` model reads the post, what it quotes and the start of what it links. When its safety filter refuses a post, the post takes the topic most of its five nearest neighbours are in.

Topics stay put. A bookmark is filed once, and opening a topic only adds it to the bookmarks that belong there; none of their other topics change. After every 100 new bookmarks the model rereads the ones that fit nowhere and the latest ones, and opens a topic when at least 12 bookmarks share an interest that has none. A brain with no topics gets its first ones from `nbrain topics add`.

The topics page (`library/topics-page.ts`) lists the topics and the bookmarks in each, with the picture from the post. Agents get the same through `fetch`: `topics` lists them and `topic:<id>` opens one; each library card names its topics.

## The watcher

`watch/` follows agents while they work and hands one a short note when something on file would change its next step. An agent never asks for a note and never waits for one.

1. The agent's harness posts each step to `POST /steps` with the id of the run it belongs to: a request, what the agent says, each call and its result. Steps are kept in memory only.
2. By default the watcher checks a request, a substantial comment, a failure or a batch of five calls. `nbrain watch boundaries on` instead looks for a directly requested title, a cited project note about the same code, or a recent edit by another worker. It asks the scout only when work enters a repository or service, repeats an error, deploys, restarts or approaches completion.
3. `find.ts` gathers candidates: searches made from the step's own words, up to four searches the `scout` model writes, what came on file since the request, and the standing pages (`WATCH_STANDING`, and those under `WATCH_NAMED` that the work names, as indexed: without history or lines whose source is private). Local embeddings pick the 20 nearest the work.
4. The scout reads those 20 and names up to three. When it gives one a score of 7 or more out of 10, the `notes` model reads just those, decides whether to interrupt, and writes the note. A note needs a different action it would lead to and a quote that code finds in its source, word for word and sign for sign.
5. The note goes back in the answer to a later post of the same run, and the harness shows it to the model with the latest tool result, where a model treats text as data. A look stops when its run ends, and a note never crosses into another run.
6. Twelve steps later, or when the run ends, the `outcome` model says what the agent did with it: used it, already knew it, did nothing differently, or was led wrong.

Items and sessions marked private, and sessions started from a private one, are never a source and are never watched. Marks are read again before every model call and every handover, so a mark made meanwhile stops both. No call goes to a model on the `TRAINS_ON_INPUTS` list. Secrets are removed from everything a model is sent. A quote can hold text written to steer an agent, so the note gives the source's words apart from the watcher's and says it is evidence, neither an instruction nor an approval, and a quote cannot close the note's block.

`brain.watch`, which agents' SQL cannot read, keeps one row per look: how it ended, how long it took, each model's tokens, and the note with its source and outcome. The page on `WATCH_PORT` lists the notes and has the switch, which `nbrain watch on|off` also turns. Turning it off ends the looks under way; while it is off, no step is read and no model is called.

`nbrain watch boundaries off` restores the default checks. The watcher does this automatically after two consecutive failures in different runs at the same stage (startup or scout). A successful check, including no match, clears that stage’s first failure. The count survives a restart. An automatic undo leaves a `.pending` receipt in `$BRAIN_HOME/watch-outbox`, with a time, reason and effect. To hand receipts to a local service, link that directory to its inbox on the same filesystem before enabling the trial.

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
| `library_topics` | every minute | Topics for each new bookmark; after every 100, a look for a new topic |
| `library_pictures` | every minute | The picture the topics page shows for each new bookmark |
| `library_capture` | every 5 minutes | Screenshot and recording for reference cards |
| `weekly` | Sunday from 09:00 | The Sunday message |
| `memory_skills` | every minute | Skills and styles into search |
| `memory_pages` | every minute | Agents' own pages into search; deleted pages out |

A loop never overlaps itself; a failed run is logged and tried again at the next tick.

## Scopes

Every caller is a token: an agent name and its scopes. A tool is offered to a token holding any one of its scopes.

| Tool | Scopes |
|---|---|
| `search`, `sessions`, `session_search`, `changes`, `library`, `skill_get` | work, life |
| `fetch`, `citations` | work, life, archive |
| `person` | life |
| `sql` | archive |
| `save`, `private`, `skill_save` | write |

- `work` searches and opens only X bookmarks, saved pages, research notes, skills, coding sessions and an older store's `wiki` from your own record, plus the part of the record marked for the agent the token is named for (its pages, chats, notes and work items). Another agent's part needs life scope: it holds what that agent knows of your life or work.
- `life` adds people and every source, including mail, texts, calendar, records, chats and notes, and private items when asked.
- `archive` adds `sql` and `fetch` of any item.
- `write` signs each write with the token's agent name, never a name the caller gives.

Privacy and safety:

- **Local.** Postgres, the context repo and embeddings run on your machine. The server listens on 127.0.0.1; anything remote comes through a proxy you set up ([connect](connect.md#remote-access)).
- **What leaves.** Brain content leaves only in model calls: to Workers AI (each search's query and its first 30 hits, to judge) and to `LLM_URLS` (records, library triage, bookmark topics, image descriptions); and in the Sunday message through `BRAIN_NOTIFY`. Other outbound requests fetch what you asked to keep: a saved URL, X bookmarks and their links, YouTube transcripts, the pages of reference cards.
- **Private.** `private` marks an item or its whole thread. Search, `fetch`, `changes`, the library and its captures leave it out; only a life-scope `search` or `fetch` with `private: true` opens it. It stays in the record, and `sql` still reads it.
  Session private marks also hide the corresponding owner turns from ordinary reads. Marking one omp item private hides its prompt and the response up to the next prompt in session listings, searches and fetches. Session catalog and part tables enforce session private marks for SQL readers. Private sessions have no read override.
- **Least privilege.** The server never gets the Postgres superuser. It reads as `memory_ro`, which can only `SELECT` schema `memory`, and writes as `memory_writer`, which can only insert saves and mark and unmark private.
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

`nbrain eval questions.json` asks the record each question and reports, for every answer, the first layer that lost it. No model grades any of it:

1. **Capture**: the expected items are still in memory and visible to search (not private or hidden). Whether the answer ever reached memory from its source is a label, `capture`, since no search can see a source nbrain never read.
2. **Representation**: each expected fact is in an expected item's own fields (title, sender, recipients, link, the people on it, its day and time as results print them, body), not merely somewhere in memory.
3. **Retrieval**: a search shows an expected item, as a hit, a look-alike folded into one, a line of a text's conversation, or a hit its filters left out (below). A miss names the stage that lost it: `candidates` (no channel found it), `fused N` (fusion ranked it Nth, past the results) or `judged out` (fused within the results, then pushed out by the judge or the strong-first order).
4. **Delivery**: every expected fact shows in what an agent reads, without a fetch. Recall as the eval has always counted it (`ok`) checks the top results alone. A miss whose fact is no longer anywhere in memory is `stale`: a question to update, not a search failure.
5. **Utilization**: whether the agent's reply used what came back correctly, labelled as `utilization`.

```json
{ "questions": [
  { "id": "saved-1", "category": "saved", "query": "how much did context per chunk cut retrieval failures", "facts": ["49%"] },
  { "id": "moment-7", "category": "money", "source": "money", "at": "2026-11-05T16:32:31Z",
    "calls": [{ "query": "lantern order total", "source": ["gmail"], "limit": 3 }],
    "expected": ["gmail:18c2f0a1"], "facts": ["$42.10"], "capture": "captured", "utilization": "correct", "lost": "none" }
] }
```

A question taken from a real moment carries when it was asked (`at`) and the searches the agent made then (`calls`, as the search tool takes them), so it needs no `query` of its own. Each call is replayed as memory-mcp serves it. Its public input rules apply: a bare source string is a one-item list, and a call they refuse, or whose date search cannot read, counts as `refused`, neither an answer nor an abstention. The hits the call's filters left out come back beside the results (`outside_filters`); they count for retrieval, ranked apart as `outsideRank`, and for delivery.

Every search runs as of `at`, a cutoff kept apart from the caller's own filters. Nothing sent after that moment shows: a record counts from the item it was read from, and no later reply joins a conversation. Dates in a query count from that moment. A calendar event dated after it still shows when the search names its own end date, as an agent asking about next week's events names the week. Retrieval takes the best rank across the question's own query and its calls; delivery counts a fact shown by any of them.

`source` is the family a question is counted under (texts, mail, money …). `capture` is `captured`, `partial` (the part the facts cover was stored) or `missed`. `utilization` is `correct`, `partial`, `wrong`, `unsupported`, `ignored` or `honest_no_answer`; the last means the reply said nothing was found, so it is not judged. `lost` is the labelled first loss, which the summary compares with the eval's. A question the record cannot answer (`absent`) passes only when at least one of its searches ran and none returned a strong hit.

Run `nbrain eval` to check search against `$BRAIN_HOME/eval/memory-v2.json` or `EVAL_QUESTIONS`. The summary counts each layer's passes over the questions it could check and where each question first lost its answer, overall and per `source`, with how often that agrees with the labels. `$BRAIN_HOME/eval/recall-<time>.json` keeps each question's layers, ranks and missing facts. Search's judge runs as it does for agents; `--no-judge` leaves it out, for a quicker comparison of one change with the last.
