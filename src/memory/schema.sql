-- The brain's tables. Applied by the ingest process at start (idempotent). Two schemas:
--   brain   the raw intake: one event per thing a connector or a capture read (events), each connector's position
--           (cursors) and the model chosen for each role (model_roles). Connectors write here; nothing else does.
--   memory  everything derived from it, verbatim and searchable (items, chunks, people, records, cards, sessions).
--           memory/store.ts writes, memory/search.ts reads; memory-mcp reads it as memory_ro.
-- pg_search wants pgvector's type in public.
create extension if not exists vector schema public;
create extension if not exists pg_search;
create extension if not exists pg_trgm;
create schema if not exists brain;
create schema if not exists memory;

-- One row per thing read: a mail, a text, a calendar event, a bookmark, a chat turn, a work turn, a capture.
-- kind: mail.received | mail.sent | text.received | text.sent | calendar.changed | x.bookmark | bank.transaction | apple.note | chat.turn | work.turn | capture
-- Deduped on (source, external_id); a connector that reads a changed copy rewrites title/body/url/data in place.
-- triage/route/routed_at: kept for stores that came from an engine that routed events; the brain never reads them.
create table if not exists brain.events (
	id bigserial primary key,
	kind text not null,
	source text not null,
	external_id text,
	at timestamptz not null,
	title text,
	body text,
	url text,
	data jsonb not null default '{}',
	triage jsonb,
	route text,
	routed_at timestamptz,
	received_at timestamptz not null default now(),
	unique (source, external_id)
);
create index if not exists events_by_time on brain.events (at desc);

-- A change counter, so the indexer asks for "rev above the one I reached" instead of comparing every row: rev takes a new
-- value when a row is inserted and when its title, body, url, data or time change.
create sequence if not exists brain.events_rev_seq;
alter table brain.events add column if not exists rev bigint not null default nextval('brain.events_rev_seq');
create index if not exists events_by_rev on brain.events (rev);
create or replace function brain.events_touch() returns trigger language plpgsql as $$ begin new.rev := nextval('brain.events_rev_seq'); return new; end $$;
create or replace trigger events_touch before update on brain.events for each row
	when (old.title is distinct from new.title or old.body is distinct from new.body or old.url is distinct from new.url or old.data is distinct from new.data or old.at is distinct from new.at)
	execute function brain.events_touch();

-- Where each connector and loop reached, and whether its last run failed. Freshness: now() - last_ok_at per source.
create table if not exists brain.cursors (
	source text primary key,
	cursor text,
	last_ok_at timestamptz,
	last_error text,
	updated_at timestamptz not null default now()
);

-- The model and thinking level of a role (reading, cards, extraction, topics); a role without a row uses the seed in models.ts.
create table if not exists brain.model_roles (
	role text primary key,
	model text,
	thinking text,
	updated_at timestamptz not null default now()
);

-- One row per raw thing: a text, a mail, a record, a calendar event, a bookmark, a chat turn, a note, a capture, a skill.
-- id: `<source>:<external_id>` of the brain.events row it came from (or an id from an older store the brain was loaded
-- from). One item per (source, ext_id): a later copy rewrites it in place.
-- source: imessage | gmail | x | calendar | notes (Apple Notes) | monarch (bank and card transactions) | chat | omp | saved | research | skill | record | note | wiki | pages-<agent> (an agent's own pages) (and home | dream from an older store)
-- kind: message | post | event | transaction | record | fact | note | page | doc
-- origin: event (from brain.events) | note (memory-mcp's retired remember tool) | skill (the skills index) | page (the pages index) | context (loaded from an older store; an event's copy wins over it)
create table if not exists memory.items (
	id text primary key,
	source text not null,
	kind text not null,
	ext_id text,
	thread text,
	thread_title text,
	title text not null default '',
	at timestamptz not null,
	sender text,
	sender_name text,
	recipients jsonb not null default '[]',
	from_me boolean not null default false,
	url text,
	body text not null,
	meta jsonb not null default '{}',
	hash text not null, -- sha256 of what was indexed: a changed copy rewrites the item's chunks
	origin text not null,
	event_id bigint,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);
create unique index if not exists items_by_ext on memory.items (source, ext_id);
create index if not exists items_by_conversation on memory.items (thread, source, at);
drop index if exists memory.items_by_thread; -- the same columns with source first, which a session mark does not name
create index if not exists items_by_at on memory.items (at);
create index if not exists items_by_event on memory.items (event_id);
-- search's exact mode (ILIKE on body or title): a full scan of the items took ~2 s.
create index if not exists items_exact on memory.items using gin (body gin_trgm_ops, title gin_trgm_ops);
-- and on who sent or received it (a phone number or address no text holds).
create index if not exists items_exact_handles on memory.items using gin (sender gin_trgm_ops, sender_name gin_trgm_ops, (recipients::text) gin_trgm_ops);
-- Exact search's match (search.ts exactRows): the ids of items whose text, title or sender name holds the needle, or whose
-- sender or one of whose recipients holds the handle (a phone's last ten digits, else the needle). A reader's row security
-- keeps ILIKE off the trigram indexes above (ILIKE is not leakproof), so this matches as the owner, as
-- session_parts_containing does, leaves restricted items out itself, and search applies the rest of its eligibility to
-- the ids. Recipients are matched in their JSON text (through the index) and then one by one, so the punctuation between
-- them never matches. `cut` holds a looser copy of the caller's filters, applied before matching so a common needle is
-- not matched across the whole store ("the" holds 120k items: 2.5 s matched whole, 50 ms for X posts since a date):
-- `sources`; a window `from`/`to`, which also admits the ids in `dated`; `people` (an item linked to one of them) or
-- `mine` (sent by the owner, or a chat); a token's `reach` ({sources, agent}, as reachSql in mcp/types.ts); and `top`,
-- only the newest that many, which search widens when its other filters leave too few.
drop function if exists memory.items_containing(text, text);
create or replace function memory.items_containing(needle text, handle text, cut jsonb default '{}') returns setof text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
	listed text := to_json(handle)::text;
	filters text := '';
begin
	if cut ? 'sources' then filters := filters || ' and i.source = any($4)'; end if;
	if cut ? 'from' or cut ? 'to' then
		filters := filters || ' and (' || concat_ws(' and ', case when cut ? 'from' then 'i.at >= $5' end, case when cut ? 'to' then 'i.at < $6' end)
			|| ' or i.id = any($7))';
	end if;
	if cut ? 'people' then filters := filters || ' and exists (select from memory.item_people p where p.item_id = i.id and p.person_id = any($8))'; end if;
	if (cut->>'mine')::boolean then filters := filters || ' and (i.from_me or i.source = ''chat'')'; end if;
	if cut ? 'reach' then filters := filters || ' and (i.agent = $10 or i.agent is null and i.source = any($11))'; end if;
	if cut ? 'top' then filters := filters || ' order by i.at desc, i.id limit $9'; end if;
	return query execute 'select i.id from memory.items i
		where (i.body ilike $1 or i.title ilike $1 or i.sender_name ilike $1 or i.sender ilike $2
			or (i.recipients::text ilike $3 and jsonb_typeof(i.recipients) = ''array''
				and exists (select from jsonb_array_elements_text(i.recipients) r where r ilike $2)))
		and i.id not in (select memory.restricted_items())' || filters
	using '%' || replace(replace(replace(needle, '\', '\\'), '%', '\%'), '_', '\_') || '%',
		'%' || replace(replace(replace(handle, '\', '\\'), '%', '\%'), '_', '\_') || '%',
		'%' || replace(replace(replace(substr(listed, 2, length(listed) - 2), '\', '\\'), '%', '\%'), '_', '\_') || '%',
		array(select jsonb_array_elements_text(cut->'sources')), (cut->>'from')::timestamptz, (cut->>'to')::timestamptz,
		array(select jsonb_array_elements_text(cut->'dated')), array(select jsonb_array_elements_text(cut->'people')),
		(cut->>'top')::int, cut->'reach'->>'agent', array(select jsonb_array_elements_text(cut->'reach'->'sources'));
end $$;
revoke execute on function memory.items_containing(text, text, jsonb) from public;
-- Verification codes: mail and texts holding a one-time code, which search leaves out unless the query asks for one
-- (search.ts withoutCodes). The partial index keeps their ids at hand; as a regex in each ranked search's join, the
-- test ran on every item joined, 1.35 s of a 2 s unfiltered word match. code_items reads the index (its predicate is
-- the index's, word for word) as its owner, so the page policy on items is not evaluated again.
create index if not exists items_codes on memory.items (id) where source in ('gmail', 'imessage')
	and (title || ' ' || left(body, 1000)) ~* '(verification|security|authentication|one.time|login|sign.in)[ -]*(code|pin)|code (is|for your)|[0-9]{4,8} is your';
create or replace function memory.code_items() returns setof text
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
	select id from memory.items where source in ('gmail', 'imessage')
		and (title || ' ' || left(body, 1000)) ~* '(verification|security|authentication|one.time|login|sign.in)[ -]*(code|pin)|code (is|for your)|[0-9]{4,8} is your'
$$;
revoke execute on function memory.code_items() from public;
-- The agent whose part of the record an item is (its pages, its chats, its work items); null for the owner's own record. A
-- work-scope token reads only its own agent's part beside the work sources (mcp/types.ts reachOf).
alter table memory.items add column if not exists agent text;
create index if not exists items_by_agent on memory.items (agent, updated_at) where agent is not null;

-- People and organisations; handles are folded (addresses lowercased, phones +digits). self is the owner.
-- kind: person | org | self
create table if not exists memory.people (
	id text primary key,
	kind text not null,
	name text not null,
	aliases jsonb not null default '[]',
	handles jsonb not null default '[]',
	relationship text,
	meta jsonb not null default '{}'
);
create index if not exists people_by_handle on memory.people using gin (handles);

-- Who is on each item. role: sender | recipient | mentioned | subject
create table if not exists memory.item_people (
	item_id text not null references memory.items(id) on delete cascade,
	person_id text not null references memory.people(id) on delete cascade,
	role text not null,
	primary key (item_id, person_id, role)
);
create index if not exists item_people_by_person on memory.item_people (person_id, item_id);

-- What search ranks: each item's body cut into chunks (text.ts chunkBody), with its heading (item title — section), the
-- people on it, the line of context that places it (written by a model: capture enrichment, imports) and its embedding
-- (Qwen3-Embedding-0.6B, 1024 dims). embed_hash keys the embedding input, so an unchanged chunk keeps its vector.
create table if not exists memory.chunks (
	id bigserial primary key,
	item_id text not null references memory.items(id) on delete cascade,
	part integer not null,
	start_at integer not null,
	end_at integer not null,
	heading text not null,
	people text not null,
	context text not null,
	text text not null,
	embed_hash text not null,
	embedding halfvec(1024) not null,
	unique (item_id, part)
);
-- BM25 over the words (ParadeDB), English stems, accents folded.
create index if not exists chunks_words on memory.chunks using paradedb (
	id,
	(heading::pdb.unicode_words('stemmer=english', 'ascii_folding=true')),
	(people::pdb.unicode_words('stemmer=english', 'ascii_folding=true')),
	(context::pdb.unicode_words('stemmer=english', 'ascii_folding=true')),
	(text::pdb.unicode_words('stemmer=english', 'ascii_folding=true'))
);
create index if not exists chunks_meaning on memory.chunks using hnsw (embedding halfvec_cosine_ops);

-- Typed records read out of items, so who / how many / how much / latest are answered by SQL (records.ts; the memory_query tool).
-- id: an imported `r-…` id (also the id of the `record` item that renders it) or `rec:<item_id>` for one read by the extraction role.
-- type: bill | payment | order | appointment | commitment | request | plan | family_date. item_id: the mail, text or calendar event it was read from.
-- amount in `currency` (USD unless stated); due_at: when a bill falls due; paid_at: when a payment was made or an order placed;
-- start_at / end_at: an appointment. A later record of the same thing (same_as: an order or booking by org and ref, a bill or payment by org, amount and day) supersedes the earlier.
create table if not exists memory.records (
	id text primary key,
	item_id text not null references memory.items(id) on delete cascade,
	type text not null,
	org text,
	title text not null default '',
	people jsonb not null default '[]',
	amount numeric(14, 2),
	currency text,
	due_at timestamptz,
	paid_at timestamptz,
	start_at timestamptz,
	end_at timestamptz,
	status text,
	ref text,
	at timestamptz not null, -- when its item was sent
	extractor text not null,
	fields jsonb not null default '{}',
	supersedes text,
	superseded_by text,
	same_as text
);
create index if not exists records_by_item on memory.records (item_id);
create index if not exists records_by_type on memory.records (type, at desc);
create index if not exists records_by_org on memory.records (lower(org));
create index if not exists records_by_same on memory.records (same_as) where same_as is not null;

-- Items the extraction role has read (or that cannot hold a record), by the hash of what it read: a changed item is read again.
create table if not exists memory.extracted (
	item_id text primary key references memory.items(id) on delete cascade,
	hash text not null,
	state text not null, -- read | skipped | context (imported with its records)
	at timestamptz not null default now()
);

-- Retired: notes a consolidation pass wrote over chats, sessions and texts. Audited stale and noisy, they gave way to
-- search over the record itself. Nothing in nbrain reads or writes the table, but Dross's brain screen counts its rows,
-- so a fresh install still creates it.
create table if not exists memory.notes (
	id bigserial primary key,
	kind text not null,
	subject text not null,
	text text not null,
	at timestamptz not null,
	until timestamptz,
	sources text[] not null default '{}',
	by text not null,
	replaced_by bigint references memory.notes(id),
	created_at timestamptz not null default now()
);
alter table memory.notes add column if not exists kept_from bigint references memory.notes(id);

-- What the owner marked private (the `private` tool): an item id, or a whole thread as thread:<source>:<thread>. Search,
-- the library and every derived layer leave it out; a life-scope search asking for private finds it. Deleting the row
-- undoes it.
create table if not exists memory.private (
	target text primary key,
	why text,
	by text not null,
	at timestamptz not null default now()
);

-- The library: one card per bookmark, saved page or post worth keeping (library/cards.ts). id card:<item_id>.
-- kind: tool | technique | reference | idea | read | person. what: what it is, in a sentence. why: why it fits the owner
-- (their projects, tastes, what they asked for). craft: for a reference, what is good about it in craft terms. url: the
-- thing itself (a tool's site, the page a post points at) when that is not the item's url. capture: files under
-- $BRAIN_HOME (screenshot png, recording webm). hash: the item hash the card was written from; a changed item is carded
-- again. An install from before Dec 2026 also has status columns, which library_mark set, and a corrected column, which
-- correct set; both tools are retired and nothing reads the columns.
create table if not exists memory.cards (
	id text primary key,
	item_id text not null unique references memory.items(id) on delete cascade,
	kind text not null,
	what text not null,
	why text not null,
	craft text,
	projects text[] not null default '{}',
	url text,
	capture jsonb not null default '{}',
	model text not null,
	hash text not null,
	at timestamptz not null,
	created_at timestamptz not null default now(),
	updated_at timestamptz not null default now()
);
create index if not exists cards_by_kind on memory.cards (kind);
-- Items the triage read and found nothing worth a card in, by hash: a changed item is read again.
create table if not exists memory.uncarded (
	item_id text primary key references memory.items(id) on delete cascade,
	hash text not null,
	at timestamptz not null default now()
);

-- The owner's interests, which their X bookmarks are filed under (library/topics.ts). area groups topics on the page; place
-- is the order they were opened in, so a new one goes last; about says what belongs, and the model files by it. An id
-- never changes, so a topic can be renamed.
create table if not exists memory.topics (
	id text primary key,
	place serial,
	name text not null,
	area text not null,
	about text not null,
	created_at timestamptz not null default now()
);
-- One row per bookmark read: the ids of its topics, best fit first; none when it fits nowhere. A row is only ever added to,
-- when a topic opens. looked: whether a look for new interests has counted it.
create table if not exists memory.filings (
	item_id text primary key references memory.items(id) on delete cascade,
	topics text[] not null,
	model text not null,
	looked boolean not null default false,
	at timestamptz not null default now()
);
create index if not exists filings_by_topic on memory.filings using gin (topics);
-- The picture the topics page shows beside a bookmark (library/pictures.ts): the post's first image, or a frame of its
-- video, on X's image host. url is null when the post has none or is gone.
create table if not exists memory.pictures (
	item_id text primary key references memory.items(id) on delete cascade,
	url text,
	at timestamptz not null default now()
);

-- Immutable local transcripts project into a catalog and redacted message parts. No embeddings.
create table if not exists memory.sessions (
	id text primary key,
	root_id text not null,
	ancestor_ids text[] not null default '{}',
	harness text not null,
	original_path text not null unique,
	archive_path text not null,
	source_fingerprint text not null,
	source_bytes bigint not null,
	parent_id text,
	cwd text,
	project text,
	title text,
	started timestamptz,
	ended timestamptz,
	scope text not null check (scope in ('work', 'life')),
	scratch boolean not null default false,
	prompt_count integer not null,
	part_count integer not null,
	updated_at timestamptz not null default now()
);
-- The session a top-level fork was started from. It is in ancestor_ids, which only privacy reads, and not in parent_id or root_id.
alter table memory.sessions add column if not exists forked_from text;
-- Dross message id -> every run that used it. A message can prompt another run on retry.
-- NULL denotes a pre-migration transcript whose archive has not yet been read.
alter table memory.sessions add column if not exists chat_runs jsonb;
create index if not exists sessions_by_root on memory.sessions (root_id);
create index if not exists sessions_by_project on memory.sessions (project, started);
create table if not exists memory.session_parts (
	id bigserial primary key,
	session_id text not null references memory.sessions(id) on delete cascade,
	entry text not null,
	ordinal integer not null,
	at timestamptz,
	role text not null,
	kind text not null check (kind in ('prompt', 'answer', 'brief', 'tool_call', 'tool_result')),
	tool text,
	scope text not null check (scope in ('work', 'life')),
	text text not null,
	unique (session_id, entry),
	unique (session_id, ordinal)
);
create index if not exists session_parts_by_prompt on memory.session_parts (at, session_id) where kind = 'prompt';
create index if not exists session_parts_prompts on memory.session_parts (session_id, ordinal) where kind = 'prompt';
-- Exact session search reads a common needle's newest parts in this order and stops at its cap (session_parts_containing
-- `top`): "the" is in 693k of 1.9M parts, and matching them all before sorting took 11-12 s.
create index if not exists session_parts_by_at on memory.session_parts (at desc nulls last, id);
-- A session listing asks of every session whether it has a part in the window. Found by session alone, that read all the
-- parts outside the window too, so it cost more with each long session: 6-15 s over 9,400 sessions, 0.1 s with this.
create index if not exists session_parts_by_session on memory.session_parts (session_id, at);
-- Upgrade the first transcript index so filters run inside the BM25 scan.
do $$ begin
	if to_regclass('memory.session_parts_words') is not null
		and pg_get_indexdef(to_regclass('memory.session_parts_words')) not like '%session_id%' then
		drop index memory.session_parts_words;
	end if;
end $$;
create index if not exists session_parts_words on memory.session_parts using paradedb (
	id, (text::pdb.unicode_words('stemmer=english', 'ascii_folding=true')),
	(session_id::pdb.literal), (scope::pdb.literal), at
);
create index if not exists session_parts_exact on memory.session_parts using gin (text gin_trgm_ops);
create index if not exists session_parts_by_message on memory.session_parts (split_part(entry,':',1)) where session_id like 'dr:%';
alter table memory.session_parts add column if not exists cites text[];
create index if not exists session_parts_cites on memory.session_parts using gin (cites) where cites is not null;

-- Reprojection can remove a message or reassign its run. Never drop a prior association.
create or replace function memory.merge_chat_runs(previous jsonb, incoming jsonb)
returns jsonb language sql immutable as $$
	select case when previous is null then incoming when incoming is null then previous
		else previous || incoming || coalesce((
			select jsonb_object_agg(e.key, (select jsonb_agg(distinct id)
				from jsonb_array_elements(e.value || (incoming->e.key)) a(id)))
			from jsonb_each(previous) e where not (incoming->e.key @> e.value)
		),'{}'::jsonb) end
$$;

-- The private tool can confirm a not-yet-indexed turn without access to messages.
create or replace function memory.chat_thread(run text, message text) returns text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
	thread text;
begin
	if to_regclass('public.messages') is not null then
		select m."threadId" into thread from public.messages m
		where m."runId"=run or m.id=message limit 1;
	end if;
	if thread is null and to_regclass('public.runs') is not null then
		select r."threadId" into thread from public.runs r
		where r.id=run or r."sourceMessageId"=message limit 1;
	end if;
	if thread is null then
		select substr(s.id,4) into thread from memory.sessions s where s.harness='dross' and (
			s.chat_runs ? message or exists (select from jsonb_each(s.chat_runs) e where e.value ? run))
		limit 1;
	end if;
	return thread;
end $$;
revoke execute on function memory.chat_thread(text,text) from public;

-- Keep the original marks, not copies: unmarking one must not undo another. Each row
-- suppresses a whole thread, one message or one run. Follow both sides of a retry,
-- even before a chat.turn item exists or after the source database is gone.
--
-- Every reader's statement runs these functions once per table it reads (the row policies below), so each one is one
-- pass over whole sets that starts from the marks. A test per session cost nothing until the first session was marked,
-- then 0.3 s a statement. Their row estimates are declared, and jit is off: on the default 1000 rows Postgres sorted
-- every chat part and compiled each call for 30-100 ms.
create or replace function memory.hidden_chat(session_only boolean)
returns table(thread_id text, message_id text, run_id text)
language plpgsql stable security definer rows 100 set search_path = pg_catalog, pg_temp as $$
declare
	seeds text[];
	live text := '';
begin
	select array_agg(distinct k) into seeds from (
		select case
			when target like 'thread:chat:%' then 't:' || substr(target,13)
			-- A tool-trace receipt, session:dr:<thread>@<day>#<run>:…, names its run.
			when target ~ '^session:dr:[^#@]+@[^#]+#' then 'r:' || split_part(split_part(target,'#',2),':',1)
			when target like 'session:dr:%#%' then 'm:' || split_part(split_part(target,'#',2),':',1)
			when target like 'session:dr:%' then 't:' || substr(target,12)
			when target like 'chat:turn:%' then 'r:' || substr(target,11)
			when target like 'chat:%' or target like 'card:%' then 'm:' || substr(target,6)
		end k from memory.private where not session_only or target like 'session:dr:%'
		union all
		select 'r:' || coalesce(i.meta->>'runId',substring(i.ext_id from '^turn:(.+)$'))
		from memory.private v join memory.items i on i.id=v.target and i.source='chat'
		where not session_only
		union all
		select 'm:' || coalesce(i.meta->>'messageId',i.ext_id)
		from memory.private v join memory.items i on i.id=v.target and i.source='chat'
		where not session_only
	) marks where length(k)>2;
	if seeds is null then return; end if;
	-- These tables are optional. They exist only when the chat service shares this
	-- database. Never read blocks, call inputs or other source text into this role.
	if to_regclass('public.messages') is not null then
		live := ' union all select m."threadId",m.id,m."runId" from public.messages m';
	end if;
	if to_regclass('public.runs') is not null then
		live := live || ' union all select r."threadId",r."sourceMessageId",r.id from public.runs r';
	end if;
	return query execute $query$
		with recursive links(t,m,r) as materialized (
			select substr(s.id,4), e.key, r.id from memory.sessions s
			cross join lateral jsonb_each(s.chat_runs) e
			left join lateral jsonb_array_elements_text(e.value) r(id) on true
			where s.harness='dross'
		$query$ || live || $query$
		), hides(kind,id,also,other) as (
			select 't',t,'m',m from links union all select 't',t,'r',r from links
			union all select 'm',m,'r',r from links union all select 'r',r,'m',m from links
		), hidden(kind,id) as (
			select left(k,1), substr(k,3) from unnest($1::text[]) k
			union
			select x.also, x.other from hidden h join hides x using (kind,id) where x.other is not null
		)
		select case kind when 't' then id end, case kind when 'm' then id end, case kind when 'r' then id end from hidden
	$query$ using seeds;
end $$;
revoke execute on function memory.hidden_chat(boolean) from public;

create or replace function memory.hidden_chat()
returns table(thread_id text, message_id text, run_id text)
language sql stable security definer set search_path = pg_catalog, pg_temp set jit = off as $$
	select * from memory.hidden_chat(false)
$$;
revoke execute on function memory.hidden_chat() from public;

-- One turn can have a canonical ID and a legacy item ID. A session mark is
-- absolute; ordinary item and thread marks still allow explicit life reads.
create or replace function memory.chat_aliases(session_only boolean) returns setof text
language sql stable security definer rows 100 set search_path = pg_catalog, pg_temp as $$
	with chat as materialized (select * from memory.hidden_chat(session_only))
	select 'chat:turn:'||run_id from chat where run_id is not null
	union all select 'chat:'||message_id from chat where message_id is not null
	union all select 'card:'||message_id from chat where message_id is not null
	union all select i.id from memory.items i where exists (select from chat) and i.source='chat' and (
		i.thread in (select thread_id from chat) or i.ext_id in (select 'turn:'||run_id from chat)
		or i.meta->>'runId' in (select run_id from chat) or i.ext_id in (select message_id from chat)
		or i.meta->>'messageId' in (select message_id from chat))
$$;
revoke execute on function memory.chat_aliases(boolean) from public;

-- Every item a mark names: the marked item, a chat turn under each of its ids, and all of a marked thread or session,
-- whatever source holds the session's items.
create or replace function memory.marked_items() returns setof text
language sql stable security definer rows 100 set search_path = pg_catalog, pg_temp as $$
	select target from memory.private
	union all select memory.chat_aliases(false)
	union all select i.id from (
		select case when target like 'thread:%' then split_part(target,':',2) when target like 'session:dr:%' then 'chat' end,
			substring(target from '^(?:thread:[^:]+:|session:dr:|session:)(.+)$')
		from memory.private where target like 'thread:%' or target like 'session:%'
	) v(source,thread) join memory.items i on i.thread=v.thread and (v.source is null or i.source=v.source)
$$;
revoke execute on function memory.marked_items() from public;

-- Sessions a reader may not see: each one a session or thread mark names and everything started from it, and a Dross
-- transcript whose chat links are not read yet. MCP reads and the row policies both use this set. Security definer: the
-- reader's own view of memory.sessions already leaves them out.
create or replace function memory.hidden_session_ids() returns setof text
language sql stable security definer rows 100 set search_path = pg_catalog, pg_temp set jit = off as $$
	with marked as materialized (
		select array_agg(case when target like 'thread:chat:%' then 'dr:'||substr(target,13)
			else substring(target from '^(?:thread:[^:]+:|session:)(.+)$') end) as ids
		from memory.private where target like 'session:%' or target like 'thread:%'
	)
	select id from memory.sessions where id = any((select ids from marked)::text[])
		or root_id = any((select ids from marked)::text[]) or ancestor_ids && (select ids from marked)
	union all select id from memory.sessions where harness='dross' and chat_runs is null
$$;
revoke execute on function memory.hidden_session_ids() from public;
create index if not exists sessions_by_ancestor on memory.sessions using gin (ancestor_ids);
create index if not exists sessions_unlinked on memory.sessions (id) where harness='dross' and chat_runs is null;

-- Shared by SQL, both search modes, archive fetch and citation resolution. The
-- reader's own view of session_parts cannot reconstruct the hidden prompt ranges.
-- `marked` is memory.marked_items(), which hidden_sources has already read.
create or replace function memory.hidden_session_parts(marked text[])
returns table(id bigint, session_id text, entry text)
language sql stable security definer set search_path = pg_catalog, pg_temp as $$
	with prompts as (
		select i.thread,substring(i.ext_id from length(i.thread)+2) as entry
		from memory.private v join memory.items i on i.id=v.target and i.source='omp'
		union
		select split_part(target,':',2),substring(target from '^omp:[^:]+:(.+)$')
		from memory.private where target like 'omp:%'
	), spans as materialized (
		select first.session_id,first.ordinal,(select min(n.ordinal) from memory.session_parts n
			where n.session_id=first.session_id and n.kind='prompt' and n.ordinal>first.ordinal) as next
		from prompts t join memory.session_parts first on first.session_id=t.thread and first.entry=t.entry
	)
	select p.id,p.session_id,p.entry from spans t
	join memory.session_parts p on p.session_id=t.session_id and p.ordinal>=t.ordinal and (t.next is null or p.ordinal<t.next)
	union all
	-- A thread's entries start with their message id, a tool trace's with its run id.
	select p.id,p.session_id,p.entry from (select distinct substring(id from '^chat:(?:turn:)?(.+)$') as key from unnest(marked) id) h
	join memory.session_parts p on split_part(p.entry,':',1)=h.key and p.session_id like 'dr:%'
	union all
	-- A tool result that names record items in place of copying them is hidden while any of them is.
	select p.id,p.session_id,p.entry from memory.session_parts p where p.cites is not null and p.cites && marked
$$;
revoke execute on function memory.hidden_session_parts(text[]) from public;
create or replace function memory.hidden_session_parts()
returns table(id bigint, session_id text, entry text)
language sql stable security definer set search_path = pg_catalog, pg_temp set jit = off as $$
	select * from memory.hidden_session_parts(array(select memory.marked_items()))
$$;
revoke execute on function memory.hidden_session_parts() from public;

-- All names of an excluded source, including the names a notebook line can
-- retain after its raw item has been replaced. With no marks there is no scan.
create or replace function memory.hidden_sources() returns setof text
language plpgsql stable security definer set search_path = pg_catalog, pg_temp set jit = off as $$
declare
	marked text[];
begin
	if not exists (select from memory.private) then return; end if;
	marked := array(select memory.marked_items());
	return query
	with hidden as materialized (
		select unnest(marked) as id
		union select 'session:'||memory.hidden_session_ids()
		-- the marked session's own items are in marked; these are the items of every session started from it
		union select i.id from memory.items i join memory.hidden_session_ids() s(id) on i.thread=s.id
		union select 'session:'||p.session_id||'#'||p.entry from memory.hidden_session_parts(marked) p
	)
	select id from hidden
	union select r.id from memory.records r join hidden h on h.id=r.item_id
	union select i.id from memory.items i where i.source='record' and (i.meta->>'item' in (select id from hidden)
		or (select bool_or(ref->>'item' in (select id from hidden)) from jsonb_array_elements(i.meta->'sources') ref));
end $$;
revoke execute on function memory.hidden_sources() from public;

-- A mark takes effect even before the page indexer's next pass. Older mirrors
-- without verified source metadata stay closed until read from the committed tree.
create or replace function memory.restricted_items() returns setof text
language sql stable security definer set search_path = pg_catalog, pg_temp set jit = off as $$
	with hidden(id) as materialized (select memory.hidden_sources())
	select memory.chat_aliases(true)
	union all select i.id from memory.private v join memory.items i on i.source='omp' and i.thread=substr(v.target,9) where v.target like 'session:%'
	union all select i.id from memory.items i where i.origin='page' and (i.meta->'citations' is null
		or (select bool_or(cited in (select id from hidden)) from jsonb_array_elements_text(i.meta->'citations') cited))
$$;
revoke execute on function memory.restricted_items() from public;
create index if not exists items_by_page on memory.items (id) where origin='page';
alter table memory.items enable row level security;
alter table memory.chunks enable row level security;
drop policy if exists page_visibility on memory.items;
create policy page_visibility on memory.items for select using (id not in (select memory.restricted_items()));
drop policy if exists page_chunk_visibility on memory.chunks;
create policy page_chunk_visibility on memory.chunks for select using (item_id not in (select memory.restricted_items()));
-- memory_writer no longer inserts items or chunks (remember was retired); these policies only admitted it.
drop policy if exists item_insert on memory.items;
drop policy if exists chunk_insert on memory.chunks;

-- SQL callers cannot bypass a session's private mark. Owners can still rebuild the projection.
alter table memory.sessions enable row level security;
drop policy if exists session_visibility on memory.sessions;
create policy session_visibility on memory.sessions for select using (
	current_user = 'memory_writer' OR id not in (select memory.hidden_session_ids())
);
drop function if exists memory.session_visible(text,text,text[],text);
alter table memory.session_parts enable row level security;
-- Parts are filtered by the few hidden sessions, not the thousands of visible ones: a visible-id array is re-sorted on
-- every per-session index probe and estimated at a handful of rows, which planned wide session listings past the
-- statement timeout. The uncorrelated array still runs inside BM25's Top K scan. The '' element works around
-- pg_search 0.26.2 returning no rows for `<> all` of an empty array; no session id is empty.
drop policy if exists session_part_visibility on memory.session_parts;
create policy session_part_visibility on memory.session_parts for select using (
	session_id <> all (array(select memory.hidden_session_ids()) || ''::text)
	and id <> all (array(select id from memory.hidden_session_parts()) || 0::bigint)
);

-- Visible parts whose text contains needle, case-insensitively, through the trigram index. Row security keeps a reader's
-- ILIKE off that index (ILIKE is not leakproof), so a reader's exact search would scan every part. The needle is escaped
-- here: the match also runs on hidden rows, and a caller's pattern could turn an ILIKE error into a test of their text.
-- EXECUTE plans each call for its pattern, so a needle without trigrams takes a table scan instead of the whole index.
-- `cut` holds session search's part filters, applied in the match so a common needle is not matched across every part
-- ("limit" is in ~100k parts and in 26 prompts): `prompts` (the owner's requests only), `scope`, a window `from`/`to`,
-- and `top`, only the newest that many. `sessions`, when given, are the only sessions matched. EXECUTE binds it as a
-- constant, so the test is a hash lookup whatever the plan; as the caller's `session_id IN (its session list)`, the
-- planner estimated one match and checked 54k against 9k sessions in a nested loop (15 s).
drop function if exists memory.session_parts_containing(text);
create or replace function memory.session_parts_containing(needle text, cut jsonb default '{}', sessions text[] default null)
returns table (id bigint, session_id text, at timestamptz)
language plpgsql stable security definer set search_path = pg_catalog, pg_temp as $$
declare
	filters text := '';
begin
	if sessions is not null then filters := filters || ' and p.session_id = any($2)'; end if;
	if (cut->>'prompts')::boolean then filters := filters || ' and p.kind = ''prompt'''; end if;
	if cut ? 'scope' then filters := filters || ' and p.scope = $3'; end if;
	if cut ? 'from' then filters := filters || ' and p.at >= $4'; end if;
	if cut ? 'to' then filters := filters || ' and p.at < $5'; end if;
	if cut ? 'top' then filters := filters || ' order by p.at desc nulls last, p.id limit $6'; end if;
	return query execute 'select p.id, p.session_id, p.at from memory.session_parts p
		where p.text ilike $1 and p.session_id <> all (array(select memory.hidden_session_ids()))
		and p.id not in (select h.id from memory.hidden_session_parts() h)' || filters
	using '%' || replace(replace(replace(needle, '\', '\\'), '%', '\%'), '_', '\_') || '%', sessions, cut->>'scope',
		(cut->>'from')::timestamptz, (cut->>'to')::timestamptz, (cut->>'top')::int;
end $$;
revoke execute on function memory.session_parts_containing(text, jsonb, text[]) from public;

-- What the watcher (watch/) decided at each moment it looked at, and what became of the notes it sent. `spent` is each
-- model's input, cached and output tokens. The rows quote the record, and it is in brain because agents' SQL reads all of memory.
create table if not exists brain.watch (
	id bigint generated always as identity primary key,
	session text not null,
	harness text not null,
	project text not null default '',
	title text not null default '',
	at timestamptz not null default now(),
	trigger text not null,
	ended text not null,
	ms int not null,
	spent jsonb not null default '{}',
	doing text not null default '',
	note text,
	quote text,
	different text,
	source_id text,
	source text,
	source_at timestamptz,
	source_who text,
	source_title text,
	handed_at timestamptz,
	outcome text,
	did text
);
create index if not exists watch_notes on brain.watch (at desc) where note is not null;
create index if not exists watch_by_session on brain.watch (session, at desc);

-- memory-mcp's writer role, when it exists (`nbrain init` creates it with its password; memory_reader, the read-only role
-- memory_ro logs in through, is created and granted by records.ts prepareReader): memory_writer may INSERT a capture
-- (brain.events) and mark and unmark private, so save and the other writes can never reach anything else. An install
-- that granted it inserts on memory.items/chunks for the retired remember tool, on memory.corrections for the retired
-- correct tool, or a card's status columns for the retired library_mark, has them taken back here. It is never a member
-- of memory_reader (that would let it read every table); an install that made it one has that taken back here too.
do $$ begin
	if exists (select from pg_roles where rolname = 'memory_writer') then
		grant usage on schema memory, brain to memory_writer;
		grant insert on brain.events to memory_writer;
		revoke insert on memory.items, memory.chunks from memory_writer;
		revoke usage on sequence memory.chunks_id_seq from memory_writer;
		grant usage on all sequences in schema brain to memory_writer;
		grant select, insert, delete on memory.private to memory_writer;
		grant select (id, scope, harness) on memory.sessions to memory_writer;
		grant execute on function memory.chat_thread(text,text), memory.hidden_session_ids() to memory_writer;
		if exists (select from information_schema.column_privileges where grantee = 'memory_writer' and table_schema = 'memory' and table_name = 'cards') then
			revoke select (id), update (status, status_note, status_by, status_at, updated_at) on memory.cards from memory_writer;
		end if;
		if to_regclass('memory.corrections') is not null then
			revoke insert on memory.corrections from memory_writer;
			revoke usage on sequence memory.corrections_id_seq from memory_writer;
		end if;
		if exists (select from pg_auth_members m join pg_roles r on r.oid = m.roleid join pg_roles w on w.oid = m.member
				where r.rolname = 'memory_reader' and w.rolname = 'memory_writer') then
			revoke memory_reader from memory_writer;
		end if;
	end if;
end $$;
