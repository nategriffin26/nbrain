// Topics: the owner's bookmarks sorted into named interests they can browse (topics-page.ts) and agents can open (fetch
// topic:<id>). A topic is a row of memory.topics; a bookmark's topics are one row of memory.filings, best fit first, and
// an empty list means it was read and fits none. The model on the topics role reads the post and picks.
//
// Topics stay put. A bookmark is filed once and its row is never rewritten: opening a topic only appends it to the
// bookmarks that belong there, and nothing here renames one. New interests come from lookForTopics, which rereads the
// latest saves every LOOK_EVERY of them and opens a topic when enough of the record belongs to it.
import pg, { type Pool } from "pg";
import { OWNER } from "../config.js";
import { CallerError } from "../errors.js";
import { visibleSql } from "../memory/search.js";
import { embed } from "../memory/store.js";
import { complete, RefusalError, replyJson, roleChoice } from "../models.js";

/** What gets filed: X bookmarks. */
export const TOPIC_SOURCES = ["x"];
/** Posts in one model call, and calls side by side. */
const BATCH = 8;
const PARALLEL = 6;
/** A post, what it quotes and the start of what it links say what it is about. */
const CLIP_CHARS = 3_000;
const MAX_TOPICS = 3;
/** New saves between two looks for a new interest; how many bookmarks a look reads, those that fit nowhere first and then
 *  the latest; and how many must belong to a proposed topic for it to open. */
const LOOK_EVERY = 100;
const LOOK_AT = 400;
const MIN_POSTS = 12;
/** The bookmarks nearest a new topic's description, which are read to see whether they belong. */
const NEAREST = 200;
/** The filed bookmarks whose topic an unanswered one takes: five agreed with the model's own filing 80% of the time. */
const NEIGHBOURS = 5;

export interface Topic { id: string; name: string; area: string; about: string }
export interface Post { id: string; body: string }

const O = OWNER.name;
const FILE_PROMPT = `You file ${O}'s X bookmarks into ${OWNER.their} topics, so that opening a topic shows the posts ${OWNER.they} would expect to find there.
For each post, read what it says, quotes and links, and name the topics it is really about, best fit first: usually one, sometimes two, never more than ${MAX_TOPICS}. A second topic must be one the post would also be looked for under, not one it only mentions or uses as a tool.
Go by the subject, not the wording: a post about earning money with an app is about the app business, whatever model wrote the code.
A post that says little ("amazing", a bare link) is about the page or video it points at; use the replies only to tell what that is.
Give [] when no topic fits or nothing says what the post is about. Never stretch a topic to avoid [].
Answer with one JSON object and nothing else: each post's number to its list of topic ids, e.g. {"1": ["some-topic"], "2": []}.`;

const listed = (topics: readonly Topic[]) => topics.map(topic => `- ${topic.id}: ${topic.name}. ${topic.about}`).join("\n");

/** What the model reads of a bookmark: the post, what it quotes and links, then the replies, which are other people's words
 *  but the only clue to a post that says nothing itself. xhydrate.ts writes the linked pages after the replies. */
export function postText(body: string): string {
  const replies = body.search(/^## Replies \(/m);
  if (replies < 0) return body.slice(0, CLIP_CHARS);
  const links = body.slice(replies).search(/^## (Linked pages|Not read)$/m);
  const end = links < 0 ? body.length : replies + links;
  return `${body.slice(0, replies)}${body.slice(end)}\n\n${body.slice(replies, end)}`.slice(0, CLIP_CHARS);
}

async function ask(system: string, posts: readonly Post[]): Promise<Record<string, unknown> | undefined> {
  const user = posts.map((post, at) => `<post n="${at + 1}">\n${postText(post.body)}\n</post>`).join("\n\n");
  const answer = await complete({ role: "topics", session: "topics", maxTokens: 1000, messages: [{ role: "system", content: system }, { role: "user", content: user }] });
  try {
    const json = replyJson(answer);
    return typeof json === "object" && json !== null && !Array.isArray(json) ? json as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** `read` over a batch; when the model refuses it or leaves posts out, those posts are asked about one at a time. */
async function eachPost<T>(posts: readonly Post[], system: string, read: (answer: unknown) => T | undefined): Promise<Map<string, T>> {
  const found = new Map<string, T>();
  const round = async (batch: readonly Post[]) => {
    const reply = await ask(system, batch).catch((error: unknown) => { if (error instanceof RefusalError) return undefined; throw error; });
    batch.forEach((post, at) => { const value = reply && read(reply[String(at + 1)]); if (value !== undefined) found.set(post.id, value); });
  };
  await round(posts);
  if (posts.length > 1) for (const post of posts) if (!found.has(post.id)) await round([post]);
  return found;
}

/** Each post's topics, best first; [] fits none. A post the model will not answer about is left out. */
export function filePosts(posts: readonly Post[], topics: readonly Topic[]): Promise<Map<string, string[]>> {
  const known = new Set(topics.map(topic => topic.id));
  return eachPost(posts, `${FILE_PROMPT}\n\n# Topics\n${listed(topics)}`, answer =>
    Array.isArray(answer) ? [...new Set(answer.filter((id): id is string => typeof id === "string" && known.has(id)))].slice(0, MAX_TOPICS) : undefined);
}

export const readTopics = async (pool: Pool): Promise<Topic[]> => (await pool.query<Topic>("SELECT id, name, area, about FROM memory.topics ORDER BY place")).rows;

/** Files the bookmarks not filed yet, newest first, until `deadline` (epoch ms) or none are left, then looks for a new
 *  interest when enough have come in. Answers how many were filed. A failing model endpoint stops the run (retried next
 *  tick). */
export async function fileBookmarks(pool: Pool, deadline: number): Promise<number> {
  const topics = await readTopics(pool);
  if (topics.length === 0) return 0;
  const { model } = await roleChoice("topics");
  // only topics still there: one dropped while the model read would leave its bookmark in no list at all
  const file = (id: string, fits: readonly string[], by: string) =>
    pool.query(`INSERT INTO memory.filings (item_id, topics, model)
      SELECT $1, ARRAY(SELECT t.id FROM unnest($2::text[]) WITH ORDINALITY AS fit(id, rank) JOIN memory.topics t ON t.id = fit.id ORDER BY rank), $3
      ON CONFLICT (item_id) DO NOTHING`, [id, fits, by]);
  let filed = 0;
  // posts the model will not answer about (its safety filter refuses some security posts), filed last by their neighbours
  const unanswered: string[] = [];
  while (Date.now() < deadline) {
    const { rows } = await pool.query<Post>(`SELECT i.id, i.body FROM memory.items i
      WHERE i.source = ANY($1) AND i.id <> ALL($2) AND NOT EXISTS (SELECT FROM memory.filings f WHERE f.item_id = i.id) AND ${visibleSql("i")}
      ORDER BY i.created_at DESC, i.id LIMIT $3`, [TOPIC_SOURCES, unanswered, BATCH * PARALLEL]);
    if (rows.length === 0) break;
    await Promise.all(batches(rows).map(async batch => {
      const found = await filePosts(batch, topics);
      for (const { id } of batch) {
        const fits = found.get(id);
        if (fits === undefined) unanswered.push(id);
        else { await file(id, fits, model); filed++; }
      }
    }));
  }
  for (const id of unanswered) { await file(id, await neighboursTopic(pool, id), "neighbours"); filed++; }
  const { rows: [news] } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM memory.filings WHERE NOT looked");
  if (news!.n >= LOOK_EVERY && Date.now() < deadline) await lookForTopics(pool);
  return filed;
}

/** The topic most of a bookmark's nearest filed bookmarks are in, or none before any are filed. */
async function neighboursTopic(pool: Pool, id: string): Promise<string[]> {
  const { rows } = await pool.query<{ topic: string }>(`WITH near AS (
      SELECT f.topics[1] AS topic, row_number() OVER (ORDER BY c.embedding <=> own.embedding) AS rank
      FROM memory.filings f JOIN memory.items i ON i.id = f.item_id JOIN memory.chunks c ON c.item_id = i.id AND c.part = 0,
        (SELECT embedding FROM memory.chunks WHERE item_id = $1 AND part = 0) own
      WHERE f.topics <> '{}' AND ${visibleSql("i")})
    SELECT topic FROM near WHERE rank <= $2 GROUP BY topic ORDER BY count(*) DESC, min(rank) LIMIT 1`, [id, NEIGHBOURS]);
  return rows.map(row => row.topic);
}

const batches = <T>(rows: readonly T[]): T[][] => Array.from({ length: Math.ceil(rows.length / BATCH) }, (_, at) => rows.slice(at * BATCH, (at + 1) * BATCH));

const LOOK_PROMPT = `You keep the list of topics ${O}'s X bookmarks are filed under. Below are the topics, the bookmarks that fit none of them, and ${OWNER.their} latest bookmarks with the topics each is in.
Say whether these bookmarks show an interest that has no topic yet: a subject ${OWNER.they} keep${OWNER.they === "they" ? "" : "s"} coming back to that ${OWNER.they} would look for by its own name and would not think to look for under any topic listed. It takes at least ten or so bookmarks about the same thing. A narrower slice, a rewording or a mix of listed topics is not one; nor is a kind of post (books, videos, lists), or a product, model or news event that belongs under a listed topic. Usually there is none.
Answer with one JSON object and nothing else: {"topics": [{"name": "one to four plain words, sentence case, as a person would say it", "area": "the area it sits in, from the areas listed when one fits", "about": "one sentence: what belongs in it, and what goes elsewhere"}]}, or {"topics": []}.`;

/** Rereads the bookmarks that fit nowhere and the latest ones for an interest that has no topic, and opens each one enough
 *  bookmarks belong to. A refusal finds none: the next look reads those that fit nowhere again. */
export async function lookForTopics(pool: Pool): Promise<Topic[]> {
  const topics = await readTopics(pool);
  const { rows } = await pool.query<{ item_id: string; topics: string[]; line: string }>(`SELECT f.item_id, f.topics, left(coalesce(c.what, i.title), 200) AS line
    FROM memory.filings f JOIN memory.items i ON i.id = f.item_id LEFT JOIN memory.cards c ON c.item_id = i.id
    WHERE ${visibleSql("i")} ORDER BY f.topics = '{}' DESC, i.created_at DESC, i.id LIMIT $1`, [LOOK_AT]);
  const names = new Map(topics.map(topic => [topic.id, topic.name]));
  const lines = (none: boolean) => rows.filter(row => (row.topics.length === 0) === none)
    .map(row => `- ${row.line.replace(/\s+/g, " ")}${none ? "" : ` (${row.topics.map(id => names.get(id)).join(", ")})`}`).join("\n") || "(none)";
  const answer = await complete({ role: "topics", session: "topics", maxTokens: 4000, messages: [
    { role: "system", content: LOOK_PROMPT },
    { role: "user", content: `# Topics, by area\n${topics.map(topic => `- [${topic.area}] ${topic.name}. ${topic.about}`).join("\n") || "(none yet)"}\n\n# Bookmarks that fit none\n${lines(true)}\n\n# Latest bookmarks\n${lines(false)}` },
  ] }).catch((error: unknown) => { if (error instanceof RefusalError) return ""; throw error; });
  const opened: Topic[] = [];
  for (const proposed of parseProposals(answer, topics)) {
    const count = await openTopic(pool, proposed, MIN_POSTS);
    console.info(`${new Date().toISOString()} topics: ${count === 0 ? "did not open" : "opened"} ${proposed.name} (${count} bookmarks)`);
    if (count > 0) opened.push(proposed);
  }
  await pool.query("UPDATE memory.filings SET looked = true WHERE NOT looked");
  return opened;
}

/** Topics a look proposed: named, described, in an area, and not already listed. */
export function parseProposals(answer: string, topics: readonly Topic[]): Topic[] {
  let json: unknown;
  try { json = replyJson(answer); } catch { return []; }
  const proposed = (json as { topics?: unknown }).topics;
  const taken = new Set(topics.map(topic => topic.id));
  return (Array.isArray(proposed) ? proposed : []).flatMap((each: unknown) => {
    const { name, area, about } = (typeof each === "object" && each !== null ? each : {}) as Record<string, unknown>;
    if (![name, area, about].every(value => typeof value === "string" && value.trim() !== "")) return [];
    const topic = { id: topicId(name as string), name: (name as string).trim(), area: (area as string).trim(), about: (about as string).trim() };
    if (topic.id === "" || taken.has(topic.id)) return [];
    taken.add(topic.id);
    return [topic];
  });
}

export const topicId = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** A bookmark as the page and agents list it. text: what the library says it is, else the post's own words. */
export interface Save { id: string; url: string; author: string; at: string; text: string; topics: string[]; picture: string | null }

/** The words of a post itself, from the body xhydrate.ts writes, without links; the page it links when it has no others. */
export function postWords(body: string): string {
  const post = /^## Post\n+### [^\n]*\n+([\s\S]*?)(?=\n+## |\n+### |\n+\[(?:Image|Video|GIF)|$(?![\s\S]))/m.exec(body)?.[1] ?? body;
  const words = post.replace(/https?:\/\/\S+/g, " ").replace(/\s+/g, " ").trim();
  if (/[\p{L}\p{N}]/u.test(words)) return words.length > 300 ? `${words.slice(0, 299).trimEnd()}…` : words;
  return /^## Linked pages\n+### (.+?)(?: — https?:\/\/\S+)?$/m.exec(body)?.[1] ?? "";
}

/** Bookmarks in a topic, the latest saved first; every bookmark without one, or those that fit nowhere for `none`. */
export async function savesIn(pool: Pool, topic: { id: string } | "none" | "all", limit = 1000, offset = 0): Promise<Save[]> {
  const { rows } = await pool.query<{ id: string; url: string; sender: string | null; at: Date; what: string | null; body: string; topics: string[]; picture: string | null }>(`
    SELECT i.id, i.url, i.sender, ${SAVED_AT} AS at, c.what, i.body, f.topics, p.url AS picture
    FROM memory.filings f JOIN memory.items i ON i.id = f.item_id LEFT JOIN memory.cards c ON c.item_id = i.id LEFT JOIN memory.pictures p ON p.item_id = i.id
    WHERE ${topic === "all" ? "$1::text IS NULL" : topic === "none" ? "$1::text IS NULL AND f.topics = '{}'" : "f.topics @> ARRAY[$1::text]"} AND ${visibleSql("i")}
    ORDER BY ${SAVED_AT} DESC, i.id LIMIT $2 OFFSET $3`, [typeof topic === "string" ? null : topic.id, limit, offset]);
  return rows.map(row => {
    const author = (row.sender ?? "").replace(/^@/, "");
    return { id: row.id, url: row.url, author, at: row.at.toISOString(), text: row.what ?? (postWords(row.body) || `A post by @${author}`), topics: row.topics, picture: row.picture };
  });
}

/** When a bookmark was saved: the read that found it, or for one older than those reads, when it was posted. */
const SAVED_AT = "coalesce((i.meta->>'bookmark_found_at')::timestamptz, i.at)";

export interface TopicCount extends Topic { count: number; latest: string | null; picture: string | null }

/** Every topic with how many bookmarks are in it, when the latest was filed and the picture of the last one saved that has
 *  one; and how many bookmarks fit none. */
export async function countTopics(pool: Pool): Promise<{ topics: TopicCount[]; none: number }> {
  const { rows } = await pool.query<{ topic: string | null; n: number; latest: Date; picture: string | null }>(`WITH seen AS (
      SELECT f.topics, f.at, p.url, ${SAVED_AT} AS saved FROM memory.filings f JOIN memory.items i ON i.id = f.item_id LEFT JOIN memory.pictures p ON p.item_id = i.id WHERE ${visibleSql("i")})
    SELECT t AS topic, count(*)::int AS n, max(at) AS latest, (array_agg(url ORDER BY saved DESC) FILTER (WHERE url IS NOT NULL))[1] AS picture FROM seen LEFT JOIN LATERAL unnest(topics) t ON true GROUP BY t`);
  const counts = new Map(rows.map(row => [row.topic, row]));
  return {
    topics: (await readTopics(pool)).map(topic => ({ ...topic, count: counts.get(topic.id)?.n ?? 0, latest: counts.get(topic.id)?.latest.toISOString() ?? null, picture: counts.get(topic.id)?.picture ?? null })),
    none: counts.get(null)?.n ?? 0,
  };
}

/** Bookmarks in a page of fetch topic:<id>: about 8 KB, as an item's page is. */
const PAGE = 40;

/** fetch's topics and topic:<id>: the list of topics, or a topic's bookmarks a page at a time, latest saved first. */
export async function readTopic(pool: Pool, want: string, page = 0) {
  const { topics, none } = await countTopics(pool);
  if (want === "topics") return { id: want, title: `${O}'s topics`, text: [...topics.map(topic => `topic:${topic.id} · ${topic.name} (${topic.count}) · ${topic.about}`), `topic:none · No topic (${none})`].join("\n"), page: 0, pages: 1 };
  const id = want.slice("topic:".length);
  const topic = id === "none" ? { id, name: "No topic", about: "", count: none } : topics.find(each => each.id === id);
  if (!topic) throw new CallerError(`No topic has id ${want}. Fetch topics for the list.`);
  const pages = Math.max(1, Math.ceil(topic.count / PAGE));
  if (!Number.isInteger(page) || page < 0 || page >= pages) throw new CallerError(`${want} has ${pages} page${pages === 1 ? "" : "s"} (0-based).`);
  const saves = await savesIn(pool, id === "none" ? "none" : topic, PAGE, page * PAGE);
  return { id: want, title: `${topic.name} (${topic.count} bookmarks)`, text: saves.map(save => `${save.id} · ${save.at.slice(0, 10)} · @${save.author} · ${save.text}`).join("\n"), page, pages };
}

/** Opens a topic with the bookmarks that belong in it: those nearest its description, each read by the model. They keep the
 *  topics they had. Fewer than `atLeast` and it stays closed (0); otherwise answers how many it opened with. */
export async function openTopic(pool: Pool, topic: Topic, atLeast = 0): Promise<number> {
  const [vector] = await embed([`${topic.name}. ${topic.about}`], { query: true, urgent: false });
  // "+ 0" keeps the vector index out: it finds the nearest of the whole record, and few of those are bookmarks
  const { rows } = await pool.query<Post>(`SELECT i.id, i.body FROM memory.filings f JOIN memory.items i ON i.id = f.item_id
    JOIN memory.chunks c ON c.item_id = i.id AND c.part = 0 WHERE ${visibleSql("i")}
    ORDER BY (c.embedding <=> $1::halfvec) + 0 LIMIT $2`, [JSON.stringify(vector), NEAREST]);
  const system = `You file ${O}'s X bookmarks. A topic is being added: ${topic.name}. ${topic.about}\nFor each post, say whether it is really about this topic, so that ${O} would expect to find it there: not when it only mentions it.\nAnswer with one JSON object and nothing else: each post's number to true or false, e.g. {"1": true, "2": false}.`;
  const belong: string[] = [];
  const queue = batches(rows);
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    for (let batch = queue.shift(); batch; batch = queue.shift()) {
      for (const [id, belongs] of await eachPost(batch, system, answer => typeof answer === "boolean" ? answer : undefined)) if (belongs) belong.push(id);
    }
  }));
  if (belong.length < atLeast) return 0;
  // one statement, so a topic never shows without its bookmarks
  await pool.query(`WITH opened AS (INSERT INTO memory.topics (id, name, area, about) VALUES ($1, $2, $3, $4))
    UPDATE memory.filings SET topics = topics || $1::text WHERE item_id = ANY($5) AND NOT $1 = ANY(topics)`, [topic.id, topic.name, topic.area, topic.about, belong]);
  return belong.length;
}

/** Drops a topic: a bookmark that was only in it is filed again, and the others keep their other topics. */
export async function dropTopic(pool: Pool, id: string): Promise<void> {
  const { rowCount } = await pool.query(`WITH others AS (UPDATE memory.filings SET topics = array_remove(topics, $1::text) WHERE topics @> ARRAY[$1::text] AND cardinality(topics) > 1),
      alone AS (DELETE FROM memory.filings WHERE topics = ARRAY[$1::text])
    DELETE FROM memory.topics WHERE id = $1`, [id]);
  if (rowCount === 0) throw new Error(`no topic has id ${id}`);
}

const USAGE = `usage: topics                                          the topics and how many bookmarks are in each
       topics add "<name>" "<area>" "<what belongs>"   open one with the bookmarks that belong
       topics rename <id> "<name>"
       topics drop <id>                                bookmarks only in it are filed again`;

/** nbrain topics: list, add, rename or drop one. */
export async function topicsCommand(args: string[]): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: PARALLEL });
  try {
    const [verb, id, ...rest] = args;
    if (verb === undefined) {
      const { topics, none } = await countTopics(pool);
      for (const topic of topics) console.log(`${String(topic.count).padStart(5)}  ${topic.id}  (${topic.area}: ${topic.name})`);
      console.log(`${String(none).padStart(5)}  no topic`);
    } else if (verb === "add" && id && rest.length === 2) {
      console.log(`${await openTopic(pool, { id: topicId(id), name: id, area: rest[0]!, about: rest[1]! })} bookmarks`);
    } else if (verb === "rename" && id && rest.length === 1) {
      const { rowCount } = await pool.query("UPDATE memory.topics SET name = $2 WHERE id = $1", [id, rest[0]]);
      if (rowCount === 0) throw new Error(`no topic has id ${id}`);
    } else if (verb === "drop" && id && rest.length === 0) {
      await dropTopic(pool, id);
    } else throw new Error(USAGE);
  } finally { await pool.end(); }
}
