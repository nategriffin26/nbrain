import type pg from "pg";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../testdb.js";
import { pictureOf } from "./pictures.js";
import { dropTopic, fileBookmarks, lookForTopics, openTopic, parseProposals, postText, postWords, readTopic } from "./topics.js";
import { topicsPage } from "./topics-page.js";

const body = (words: string, rest = "") => `# @ada — ${words}\n\nBookmarked X post by @ada: https://x.com/ada/status/1\n\n## Post\n\n### @ada · 2026-01-01 · https://x.com/ada/status/1\n\n${words}${rest}`;

it("bug: dropping the replies also dropped the linked pages, which come after them, so a bare link was filed under nothing", () => {
  const text = postText(body("amazing https://t.co/x", `\n\n## Replies (2 of 9, by engagement)\n\n- @bo: ${"wow ".repeat(900)}\n\n## Linked pages\n\n### Whistle: speech to text — https://example.com/whistle\n\nAn open speech model.`));
  expect(text).toContain("An open speech model.");
  expect(text.indexOf("An open speech model.")).toBeLessThan(text.indexOf("@bo: wow"));
});

it("shows a post's own words without its links or media, and the linked page's title when it has no words", () => {
  expect(postWords(body("Two lines\n\nof it https://t.co/x", "\n\n[Image] A red door.\n\n## Quoted post\n\n### @bo · 2026\n\nquoted"))).toBe("Two lines of it");
  expect(postWords(body("https://t.co/x", "\n\n## Linked pages\n\n### Whistle: speech to text — https://example.com/whistle\n\nBody."))).toBe("Whistle: speech to text");
  expect(postWords(body("👏👏"))).toBe("");
});

it("takes only new, complete proposals", () => {
  const topics = [{ id: "robots", name: "Robots", area: "Hardware", about: "Robot arms." }];
  const answer = JSON.stringify({ topics: [{ name: "Robots", area: "Hardware", about: "x" }, { name: "Trains", area: "Life", about: "Railways." }, { name: "trains!", area: "Life", about: "again" }, { name: "Boats" }, null, { name: "!!", area: "a", about: "b" }] });
  expect(parseProposals(answer, topics)).toEqual([{ id: "trains", name: "Trains", area: "Life", about: "Railways." }]);
  for (const bad of ["none", "{}", '{"topics": "Trains"}']) expect(parseProposals(bad, topics)).toEqual([]);
});

it("shows a post's own picture, else its quote's, and none for a sensitive post", () => {
  const photo = { media: { all: [{ type: "photo", url: "https://pbs.twimg.com/media/a.jpg?name=orig" }] } };
  expect(pictureOf(photo)).toBe("https://pbs.twimg.com/media/a.jpg");
  expect(pictureOf({ media: { all: [{ type: "video", url: "https://video.twimg.com/v.mp4", thumbnail_url: "https://pbs.twimg.com/thumb.jpg" }] } })).toBe("https://pbs.twimg.com/thumb.jpg");
  expect(pictureOf({ quote: photo })).toBe("https://pbs.twimg.com/media/a.jpg");
  expect(pictureOf({ quote: { ...photo, possibly_sensitive: true } })).toBeNull();
  expect(pictureOf({ media: { all: [{ type: "photo", url: "https://elsewhere.example/a.jpg" }] } })).toBeNull();
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("on a database", () => {
  let pool: pg.Pool;
  /** What the model says about each post it is shown, by a word in the post. */
  let says: (post: string) => unknown;
  let asked: string[] = [];
  const refusal = () => new Response('{"error":{"message":"Refusal (cyber): flagged."}}', { status: 502 });
  const unit = (at: number) => JSON.stringify(Array.from({ length: 1024 }, (_, n) => (n === at ? 1 : 0)));

  beforeAll(async () => {
    ({ pool } = await freshDatabase("topics"));
    await pool.query("INSERT INTO memory.topics (id, name, area, about) VALUES ('robots', 'Robots', 'Hardware', 'Robot arms.'), ('cooking', 'Cooking', 'Life', 'Food.')");
  }, 60_000);
  afterEach(() => { vi.unstubAllGlobals(); asked = []; });

  const bookmark = async (id: string, words: string, near: number) => {
    await pool.query("INSERT INTO memory.items (id, source, kind, title, at, sender, url, body, hash, origin) VALUES ($1, 'x', 'post', $2, now(), '@ada', 'https://x.com/ada/status/1', $3, 'h', 'event')", [id, words, body(words)]);
    await pool.query("INSERT INTO memory.chunks (item_id, part, start_at, end_at, heading, people, context, text, embed_hash, embedding) VALUES ($1, 0, 0, 1, '', '', '', $2, 'e', $3::halfvec)", [id, words, unit(near)]);
  };
  const model = () => vi.stubGlobal("fetch", async (url: string, init: { body: string }) => {
    if (String(url).includes("/api/embed")) return Response.json({ embeddings: [JSON.parse(unit(3))] });
    const posts = String(JSON.parse(init.body).messages[1].content).split("</post>").slice(0, -1);
    asked.push(...posts);
    const answers = posts.map(says);
    if (answers.includes("refuse")) return refusal();
    if (answers.includes("down")) return new Response("{}", { status: 503 });
    return Response.json({ choices: [{ message: { content: JSON.stringify(Object.fromEntries(answers.map((answer, at) => [at + 1, answer]))) } }] });
  });
  const filings = async () => Object.fromEntries((await pool.query<{ item_id: string; topics: string[] }>("SELECT item_id, topics FROM memory.filings ORDER BY item_id")).rows.map(row => [row.item_id, row.topics]));
  const run = () => fileBookmarks(pool, Date.now() + 10_000);

  it("files each bookmark once, never a private one, and takes a refused post's topic from its neighbours", async () => {
    await bookmark("x:arm", "a robot arm", 1);
    await bookmark("x:soup", "a soup", 2);
    await bookmark("x:joke", "a joke", 5);
    await bookmark("x:sealed", "a sealed robot", 1);
    await bookmark("x:hidden", "a private robot", 1);
    await pool.query("INSERT INTO memory.private (target, by) VALUES ('x:hidden', 'owner')");
    model();

    says = () => "down";
    await expect(run()).rejects.toThrow("503");
    expect(await filings()).toEqual({});

    says = post => post.includes("sealed") ? "refuse" : post.includes("arm") ? ["robots", "made-up"] : post.includes("soup") ? ["cooking"] : [];
    await run();
    expect(await filings()).toEqual({ "x:arm": ["robots"], "x:joke": [], "x:sealed": ["robots"], "x:soup": ["cooking"] });
    expect(asked.join()).not.toContain("private robot");

    asked = [];
    await run();
    expect(asked).toEqual([]);
  });

  it("opens a topic without touching the topics its bookmarks had, and not at all when too few belong", async () => {
    model();
    says = post => post.includes("soup") || post.includes("joke");
    const topic = { id: "winter", name: "Winter", area: "Life", about: "Cold days." };
    expect(await openTopic(pool, topic, 3)).toBe(0);
    expect((await pool.query("SELECT FROM memory.topics WHERE id = 'winter'")).rowCount).toBe(0);
    expect(await openTopic(pool, topic, 2)).toBe(2);
    expect(await filings()).toEqual({ "x:arm": ["robots"], "x:joke": ["winter"], "x:sealed": ["robots"], "x:soup": ["cooking", "winter"] });
  });

  it("bug: a refused look for new topics was asked again every minute; it waits for more bookmarks", async () => {
    vi.stubGlobal("fetch", async () => refusal());
    expect(await lookForTopics(pool)).toEqual([]);
    expect((await pool.query("SELECT FROM memory.filings WHERE NOT looked")).rowCount).toBe(0);
  });

  it("bug: a topic dropped while the model was reading left its bookmark in no list; it is filed under what is still there", async () => {
    await bookmark("x:late", "a late frost", 4);
    model();
    says = post => post.includes("late") ? ["winter", "robots"] : [];
    const answer = fetch;
    let dropped: Promise<void> | undefined;
    vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => { await (dropped ??= dropTopic(pool, "winter")); return answer(...args); });
    await run();
    // x:joke was only in the dropped topic, so it was read again
    expect(await filings()).toEqual({ "x:arm": ["robots"], "x:joke": [], "x:late": ["robots"], "x:sealed": ["robots"], "x:soup": ["cooking"] });
    await pool.query("DELETE FROM memory.items WHERE id = 'x:late'");
  });

  it("leaves out of the page and of fetch a bookmark marked private after it was filed, and keeps markup in a name from ending the page's data", async () => {
    await pool.query("INSERT INTO memory.private (target, by) VALUES ('x:sealed', 'owner')");
    await pool.query("UPDATE memory.topics SET name = '</script><script>alert(1)</script>' WHERE id = 'cooking'");
    const page = topicsPage(pool, async () => '<script type="application/json">__TOPICS__</script>');
    const html = await (await page.request("/")).text();
    expect(html.match(/<\/script>/g)).toHaveLength(1);
    expect(JSON.parse(html.slice(html.indexOf(">") + 1, html.lastIndexOf("<"))).topics.map((topic: { id: string; count: number }) => [topic.id, topic.count])).toEqual([["robots", 1], ["cooking", 1]]);
    const ids = async (path: string) => (await (await page.request(path)).json() as { id: string }[]).map(save => save.id).sort();
    expect(await ids("/saves/topic/robots")).toEqual(["x:arm"]);
    expect(await ids("/saves/latest")).toEqual(["x:arm", "x:joke", "x:soup"]);
    expect(await ids("/saves/none")).toEqual(["x:joke"]);
    expect((await readTopic(pool, "topic:robots")).text).not.toContain("x:sealed");
    await expect(readTopic(pool, "topic:robots", 1)).rejects.toThrow("1 page");
    await expect(readTopic(pool, "topic:nope")).rejects.toThrow("No topic");
  });
});
