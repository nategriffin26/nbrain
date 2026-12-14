import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import type { Result as Hit, SearchResult } from "../memory/search.js";
import { freshDatabase } from "../testdb.js";
import { type Question, type Ran, type Result, type Stored, layersOf, runRecall, scoreQuestion, searchesOf, summarize } from "./recall.js";

const hit = (strength: Hit["strength"], quote: string, id = "gmail:1"): Hit => ({ id, chunk: id, title: "Order", date: "2026-10-01T12:00:00Z", who: "Shop", source: "gmail", kind: "email", quote, strength, why: "words" });

it("bug: a question with no answer passed vacuously (no facts, none missing) even when search answered it strongly", () => {
  const trip = { id: "fp-1", category: "false-premise", query: "Which airline did I book for the Iceland trip?", absent: true };
  expect(scoreQuestion(trip, [{ results: [hit("strong", "Your flight to Reykjavik is booked")] }]).ok).toBe(false);
  expect(scoreQuestion(trip, [{ results: [hit("weak", "Iceland photos")], nothing_strong: true }]).ok).toBe(true);
  expect(scoreQuestion(trip, [{ results: [], nothing_strong: true }]).ok).toBe(true);
});

it("an answerable question still needs every fact shown, strong or weak", () => {
  const order = { id: "q-1", category: "money", query: "What did the order cost?", facts: ["$42.10", "AB12"] };
  expect(scoreQuestion(order, [{ results: [hit("weak", "Total $42.10, order AB12")], nothing_strong: true }])).toEqual({ ok: true, missing: [] });
  expect(scoreQuestion(order, [{ results: [hit("strong", "Total $42.10")] }])).toEqual({ ok: false, missing: ["AB12"] });
  // the agent's two searches each showed one fact: together they delivered both
  expect(scoreQuestion(order, [{ results: [hit("weak", "Total $42.10")] }, { results: [hit("weak", "order AB12")] }])).toEqual({ ok: true, missing: [] });
});

const layered = (id: string, lost: Result["lost"], extra: Partial<Result> = {}): Result => ({
  id, category: "money", set: "regression", ok: lost === "none", stage: lost === "none" ? "ok" : "candidates", missing: [], gold: [], top: [], ms: 100,
  layers: { capture: lost !== "capture", representation: null, retrieval: lost === "retrieval" ? false : true, delivery: lost === "none", utilization: null }, lost, searches: [], ...extra,
});

it("bug: questions with no answer would change recall's denominator; they are counted apart", () => {
  const result = (id: string, ok: boolean, absent = false): Result => ({ ...layered(id, absent ? "absent" : ok ? "none" : "delivery"), ...(absent ? { category: "false-premise", set: "abstention", absent: true as const } : {}), ok, stage: ok ? "ok" : absent ? "strong" : "candidates" });
  const summary = summarize([result("a", true), result("b", false), result("n1", true, true), result("n2", true, true), result("n3", false, true)]);
  expect(summary).toMatchObject({ n: 2, ok: 1, abstain: { n: 3, ok: 2 }, bySet: { regression: "1/2" }, stages: { candidates: 1 } });
  expect(summary.bySet).not.toHaveProperty("abstention");
  expect(summarize([result("a", true)])).not.toHaveProperty("abstain");
});

it("bug: the runner dropped a question's own filters, so \"what did Sam say in 2025\" was searched across every year", () => {
  const year = { id: "q-2", category: "search-robustness", query: "What did Sam say about coffee in 2025?", absent: true, filters: { from: "2025-01-01", to: "2025-12-31" } };
  expect(searchesOf(year)).toEqual([{ input: { query: year.query, from: "2025-01-01", to: "2025-12-31", limit: 10, trace: true } }]);
  const person = { id: "q-3", category: "conversations", query: "the diagram", facts: ["proposal"], filters: { person: "person:sam", source: ["imessage"] } };
  expect(searchesOf(person)[0]!.input).toMatchObject({ person: "person:sam", source: ["imessage"], query: "the diagram" });
  expect(searchesOf({ id: "q-4", category: "money", query: "rent", facts: ["$900"] })).toEqual([{ input: { query: "rent", limit: 10, trace: true } }]);
});

it("replays the agent's own searches as of the moment it asked: an open-ended one ends then, one naming its dates keeps them", () => {
  const moment: Question = {
    id: "m-1", category: "money", at: "2026-03-03T15:00:00Z", facts: ["$42.10"],
    calls: [{ query: "lantern receipt", source: ["imessage"], limit: 3 }, { query: "lantern pickup", from: "2026-03-01", to: "2026-03-09", exact: true }],
  };
  expect(searchesOf(moment, false)).toEqual([
    { call: 0, input: { query: "lantern receipt", source: ["imessage"], limit: 3, to: "2026-03-03T15:00:00Z", judge: false, trace: true } },
    { call: 1, input: { query: "lantern pickup", from: "2026-03-01", to: "2026-03-09", exact: true, judge: false, trace: true } },
  ]);
  expect(searchesOf({ ...moment, query: "what did the lantern cost" }).map(each => [each.call, each.input.query, each.input.limit])).toEqual([[undefined, "what did the lantern cost", 10], [0, "lantern receipt", 3], [1, "lantern pickup", undefined]]);
});

describe("layers", () => {
  const ask: Question = { id: "m-2", category: "money", source: "money", query: "what did the lantern cost", facts: ["$42.10", "AB12"], expected: ["gmail:7", "gmail:8#2"] };
  const receipt: Stored = { id: "gmail:7", visible: true, text: "Order AB12 Shop Total $42.10 Mar 2, 2026 9:00 AM" };
  const later: Stored = { id: "gmail:8", visible: true, text: "Shipped AB12" };
  const searched = (results: Hit[], shown: string[][], fused: string[] = [], limit = 10): Ran => ({
    input: { query: "what did the lantern cost", limit, trace: true },
    found: { results, ms: 1, channels: {}, trace: { channels: {}, fused, shown } },
  });
  const answered = searched([hit("weak", "Total $42.10, order AB12", "gmail:7")], [["gmail:7"]], ["gmail:7"]);

  it("passes every layer when the answer is stored, shown and used", () => {
    const out = layersOf({ ...ask, utilization: "correct" }, [receipt, later], ["gmail:7", "gmail:8"], [answered]);
    expect(out).toMatchObject({ ok: true, stage: "ok", lost: "none", rank: 1, layers: { capture: true, representation: true, retrieval: true, delivery: true, utilization: true } });
  });

  it("bug: an expected item gone from memory or hidden from search was blamed on retrieval; capture lost it", () => {
    expect(layersOf(ask, [receipt], ["gmail:7"], [answered])).toMatchObject({ lost: "capture", gone: ["gmail:8"] });
    expect(layersOf(ask, [receipt, { ...later, visible: false }], ["gmail:7"], [answered])).toMatchObject({ lost: "capture", hidden: ["gmail:8"] });
    // what never reached memory is a label: no search can see the source it stayed in
    expect(layersOf({ ...ask, capture: "missed", expected: [] }, [], [], [answered])).toMatchObject({ lost: "capture", layers: { capture: false } });
    expect(layersOf({ ...ask, capture: "partial" }, [receipt, later], ["gmail:7", "gmail:8"], [answered]).layers.capture).toBe(true);
  });

  it("bug: a fact shown by some other item hid that the expected item's own copy had lost it", () => {
    const garbled: Stored = { ...receipt, text: "Order AB12 Shop Total Mar 2, 2026 9:00 AM" };
    const out = layersOf(ask, [garbled, later], ["gmail:7", "gmail:8"], [answered]);
    expect(out).toMatchObject({ ok: true, lost: "representation", unrepresented: ["$42.10"], layers: { delivery: true } });
    // its day and time count as its own: results print them
    expect(layersOf({ ...ask, facts: ["Mar 2", "9:00 AM"] }, [receipt, later], ["gmail:7"], [answered]).layers.representation).toBe(true);
  });

  it("bug: an expected text shown only inside another hit's conversation counted as not returned", () => {
    const talk = searched([hit("weak", "9:00 AM Sam: Total $42.10, order AB12", "imessage:1")], [["imessage:1", "gmail:7"]], ["imessage:1"]);
    expect(layersOf(ask, [receipt, later], ["gmail:7", "gmail:8"], [talk])).toMatchObject({ lost: "none", rank: 1, searches: [{ query: ask.query, rank: 1 }] });
  });

  it("takes the best rank over the question's query and the agent's calls, and names where a search lost the gold", () => {
    const missed = searched([hit("weak", "unrelated", "gmail:1")], [["gmail:1"]], ["gmail:1"]);
    const fused = searched([hit("weak", "unrelated", "gmail:1")], [["gmail:1"]], ["gmail:1", "gmail:2", "gmail:7"], 2);
    const judgedOut = searched([hit("weak", "unrelated", "gmail:1")], [["gmail:1"]], ["gmail:7", "gmail:1"]);
    const second = searched([hit("weak", "unrelated", "gmail:1"), hit("weak", "Total $42.10, order AB12", "gmail:7")], [["gmail:1"], ["gmail:7"]], ["gmail:1", "gmail:7"]);
    const out = layersOf(ask, [receipt, later], ["gmail:7", "gmail:8"], [missed, { ...fused, call: 0 }, { ...second, call: 1 }]);
    expect(out).toMatchObject({ lost: "none", rank: 2, searches: [{ stage: "candidates" }, { call: 0, stage: "fused 3" }, { call: 1, rank: 2 }] });
    expect(layersOf(ask, [receipt, later], ["gmail:7", "gmail:8"], [missed, fused, judgedOut])).toMatchObject({ ok: false, lost: "retrieval", stage: "judged out", layers: { retrieval: false, delivery: false } });
    expect(layersOf(ask, [receipt, later], ["gmail:7", "gmail:8"], [missed, fused])).toMatchObject({ stage: "fused 3" });
  });

  it("a gold item shown with a fact cut off is lost at delivery; a reply that misused a delivered answer at utilization", () => {
    const cut = searched([hit("weak", "Total $42.10…", "gmail:7")], [["gmail:7"]], ["gmail:7"]);
    expect(layersOf(ask, [receipt, later], ["gmail:7", "gmail:8"], [cut])).toMatchObject({ lost: "delivery", stage: "quote", missing: ["AB12"] });
    expect(layersOf({ ...ask, utilization: "wrong" }, [receipt, later], ["gmail:7", "gmail:8"], [answered])).toMatchObject({ lost: "utilization" });
    // a reply that honestly found nothing is not judged on an answer it never had
    expect(layersOf({ ...ask, utilization: "honest_no_answer" }, [receipt, later], ["gmail:7", "gmail:8"], [cut]).layers.utilization).toBeNull();
  });

  it("an item the agent already held (no search) is checked for capture and representation only, and leaves recall's count", () => {
    const out = layersOf({ ...ask, query: undefined }, [receipt, later], ["gmail:7", "gmail:8"], []);
    expect(out).toMatchObject({ stage: "no search", lost: "none", layers: { capture: true, representation: true, retrieval: null, delivery: null } });
    const summary = summarize([{ ...layered("q", "none"), ...out }]);
    expect(summary).toMatchObject({ n: 0, layers: { capture: "1/1", retrieval: "0/0" } });
  });

  it("summarizes each layer, the first loss per question and family, and agreement with the labels", () => {
    const summary = summarize([
      layered("a", "none", { source: "texts", labelled: "none" }),
      layered("b", "capture", { source: "texts", labelled: "retrieval" }),
      layered("c", "retrieval", { source: "mail", labelled: "retrieval" }),
    ]);
    expect(summary).toMatchObject({
      layers: { capture: "2/3", retrieval: "2/3", delivery: "1/3", representation: "0/0" },
      lost: { capture: 1, representation: 0, retrieval: 1, delivery: 0, utilization: 0, none: 1, absent: 0 },
      bySource: { texts: "2: capture 1, none 1", mail: "1: retrieval 1" },
      labelled: { agree: "2/3", differ: "b" },
    });
  });
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("layers on a database", () => {
  let pool: pg.Pool;
  beforeAll(async () => {
    ({ pool } = await freshDatabase("recall"));
    const items = [
      ["text-1", "imessage", "2026-03-02T15:00:00Z", "", "are we still on for the cerulean lantern swap", "chat"],
      ["text-2", "imessage", "2026-03-02T15:05:00Z", "", "yes, bring the receipt, it was $42.10", "chat"],
      ["text-later", "imessage", "2026-03-05T15:00:00Z", "", "cerulean lantern swap moved to Friday", "chat"],
      ["note-private", "note", "2026-03-01T12:00:00Z", "", "cerulean lantern stash under the stairs", null],
    ];
    for (const [id, source, at, title, body, thread] of items) {
      await pool.query(`INSERT INTO memory.items (id,source,kind,at,title,body,thread,hash,origin) VALUES ($1,$2,'message',$3,$4,$5,$6,'fixture','event')`, [id, source, at, title, body, thread]);
    }
    await pool.query(`INSERT INTO memory.chunks (item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',$1::halfvec FROM memory.items`, [`[${Array(1024).fill(0.01).join(",")}]`]);
    await pool.query(`INSERT INTO memory.people(id,kind,name) VALUES ('person:casey','person','Casey Example');
      INSERT INTO memory.item_people VALUES ('text-1','person:casey','sender'), ('text-2','person:casey','sender');
      INSERT INTO memory.private(target,by) VALUES ('note-private','test');
      UPDATE memory.items SET sender = '+15550100' WHERE id IN ('text-1', 'text-2')`);
  }, 30_000);
  afterAll(async () => { await pool?.end(); });

  it("finds each layer's loss on stored items, a conversation's lines and the moment asked", async () => {
    const at = "2026-03-03T12:00:00Z";
    const questions: Question[] = [
      // the answer is a reply that shares no word with the query: it shows in the matching text's conversation
      { id: "talk", category: "money", query: "cerulean lantern swap", at, expected: ["text-2"], facts: ["$42.10"] },
      // the matching text names who sent it and when, but the amount is only in the reply
      { id: "own", category: "money", query: "cerulean lantern swap", at, expected: ["text-1"], facts: ["Casey Example", "9:00 AM", "$42.10"] },
      // asked before the move was texted: as of then no search can see it
      { id: "later", category: "texts", query: "cerulean lantern swap moved", at, expected: ["text-later"], facts: ["Friday"] },
      { id: "hidden", category: "notes", query: "cerulean lantern stash", expected: ["note-private"], facts: ["stairs"] },
      { id: "gone", category: "notes", query: "cerulean lantern", expected: ["note-deleted"], facts: ["stairs"] },
      // the agent opened a link it was sent, so nothing was searched: a fact held nowhere is still not a recall miss
      { id: "unsearched", category: "texts", at, expected: ["text-1"], facts: ["written nowhere at all"] },
    ];
    const results = Object.fromEntries((await runRecall(pool, questions, { judge: false })).map(result => [result.id, result]));
    expect(results.talk).toMatchObject({ lost: "none", rank: 1, ok: true });
    expect(results.own).toMatchObject({ lost: "representation", unrepresented: ["$42.10"], ok: true });
    expect(results.later).toMatchObject({ lost: "retrieval", stage: "candidates", layers: { capture: true, representation: true } });
    expect(results.hidden).toMatchObject({ lost: "capture", hidden: ["note-private"] });
    expect(results.gone).toMatchObject({ lost: "capture", gone: ["note-deleted"] });
    expect(results.unsearched).toMatchObject({ stage: "no search", lost: "representation", layers: { retrieval: null, delivery: null } });
    expect(summarize(Object.values(results)).n).toBe(5);
  });
});
