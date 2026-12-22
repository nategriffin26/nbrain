import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { containsTerm, currentSql, foldKey, matchesDate, read as readItem, renderResults, sameOrder, search, type SearchResult, strengthOf, visibleSql } from "./search.js";
import pg from "pg";
import { dateMention } from "./text.js";
import { changes } from "./changes.js";
import { freshDatabase } from "../testdb.js";
import { type Call, clef, embedding, fakeModels, refused, restoreFetch, serverError } from "../testai.js";

const row = { item_id: "mail:a", source: "gmail", thread: "thread-a", same_as: null, org: null, ref: null };
describe("look-alikes", () => {
  it("folds a mail thread without merging unrelated threads", () => {
    expect(foldKey(row)).toBe(foldKey({ ...row, item_id: "mail:b" }));
    expect(foldKey(row)).not.toBe(foldKey({ ...row, thread: "thread-b" }));
  });
  it("folds order updates across threads by merchant and reference, not merchant alone", () => {
    const order = { ...row, org: "Example Shop", ref: "ABC-123" };
    expect(foldKey(order)).toBe(foldKey({ ...order, thread: "other", org: "example shop", ref: "abc-123" }));
    expect(foldKey(order)).not.toBe(foldKey({ ...order, ref: "abc-124" }));
    expect(foldKey({ ...order, same_as: "order|x|1" })).toBe("record:order|x|1");
  });
  it("never folds unrelated messages merely because their chat matches", () => {
    expect(foldKey({ ...row, source: "imessage" })).not.toBe(foldKey({ ...row, source: "imessage", item_id: "text:b" }));
  });
  it("folds receipt preheaders without collapsing two known order numbers or a later purchase", () => {
    const first = { source: "gmail", title: 'Ordered: "Desk lamp..."', org: "Example.com", ref: null, at: new Date("2026-01-02") };
    expect(sameOrder(first, { ...first, title: 'Delivered: "Desk lamp..."', org: "Example", at: new Date("2026-01-06") })).toBe(true);
    expect(sameOrder({ ...first, ref: "a" }, { ...first, ref: "b" })).toBe(false);
    expect(sameOrder(first, { ...first, at: new Date("2026-02-06") })).toBe(false);
    expect(sameOrder(first, { ...first, title: 'Delivered: "Desk chair..."' })).toBe(false);
  });
});
it("bug: a hit the judge gives even odds or better stayed weak under the cross-encoder's 0.8 bar; from 0.5 it is strong", () => {
  expect(strengthOf(0.49999, true, false, true)).toBe("weak");
  expect(strengthOf(0.5, true, false, true)).toBe("strong");
  expect(strengthOf(0.50001, true, false, true)).toBe("strong");
});
it("a judged hit outside the query's dates or without a name it names is weak however sure the judge is, and holding every word does not lift a low score", () => {
  expect(strengthOf(1, false, true, true)).toBe("weak");
  expect(strengthOf(1, true, true, false)).toBe("weak");
  expect(strengthOf(0.1, true, true, true)).toBe("weak");
});
it("with no judge, a hit is strong only in range, covered and holding every word that matters", () => {
  expect(strengthOf(undefined, true, true, true)).toBe("strong");
  expect(strengthOf(undefined, true, false, true)).toBe("weak");
  expect(strengthOf(undefined, false, true, true)).toBe("weak");
  expect(strengthOf(undefined, true, true, false)).toBe("weak");
});
it("does not ground a model identifier in an unrelated substring", () => {
  expect(containsTerm("Model Y is an example", "x")).toBe(false);
  expect(containsTerm("Your Model X order", "x")).toBe(true);
  expect(containsTerm("OpenRouter.com", "openrouter")).toBe(true);
});
it("accepts a nearby message discussing the requested day, not an unrelated or distant message", () => {
  const date = dateMention("slots November 11, 2026", new Date("2026-10-22"))!;
  expect(matchesDate(date, new Date("2026-10-19"), "Wednesday November 11th, 1pm")).toBe(true);
  expect(matchesDate(date, new Date("2026-10-19"), "Wednesday November 12th, 1pm")).toBe(false);
  expect(matchesDate(date, new Date("2023-10-19"), "November 11th, 1pm")).toBe(false);
  expect(matchesDate(date, new Date("2026-11-11T18:00:00Z"), "See you there")).toBe(true);
});
it.runIf(!!process.env.TEST_DATABASE_URL)("excludes private items, threads and private record provenance", async () => {
  const { pool } = await freshDatabase("private_sources");
  try {
    await pool.query(`INSERT INTO memory.items(id,source,thread,meta,kind,at,body,hash,origin)
      SELECT id,source,thread,meta::jsonb,'message',now(),'body','fixture','event'
      FROM (VALUES ('a','gmail','one','{}'),('b','gmail','two','{}'),('c','gmail','three','{}'),('rec:a','record',null,'{"item":"a"}')) d(id,source,thread,meta);
      INSERT INTO memory.private(target,by) VALUES ('a','test'),('thread:gmail:two','test')`);
    expect((await pool.query(`SELECT i.id FROM memory.items i WHERE ${visibleSql("i")} ORDER BY i.id`)).rows).toEqual([{ id: "c" }]);
  } finally { await pool.end(); }
});

async function accessFixture() {
  const { pool } = await freshDatabase("access");
  await pool.query(`INSERT INTO memory.items(id,source,thread,kind,at,body,hash,origin)
    SELECT id,source,thread,'note','2026-01-02T12:00:00Z','fixture body','fixture','event'
    FROM (VALUES ('hidden','note',null), ('thread-item','gmail','secret'), ('old','record',null),
      ('latest','record',null), ('retracted','record',null)) d(id,source,thread);
    INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      VALUES ('hidden',0,0,12,'','','','fixture body','fixture',array_fill(1::real,ARRAY[1024])::halfvec);
    INSERT INTO memory.private(target,by) VALUES ('hidden','test'),('thread:gmail:secret','test');
    INSERT INTO memory.records(id,item_id,type,at,extractor,superseded_by)
      SELECT id,id,'order',now(),'test',successor FROM (VALUES ('old','latest'),('latest',null),('retracted','correction:7')) d(id,successor)`);
  return pool;
}

it.runIf(!!process.env.TEST_DATABASE_URL)("requires explicit private access and life scope for item, chunk and thread fetches", async () => {
  const pool = await accessFixture();
  try {
    for (const id of ["hidden", "hidden#0", "thread-item"]) {
      await expect(readItem(pool, id)).rejects.toThrow("Nothing in memory");
      await expect(readItem(pool, id, undefined, { private: true, life: false })).rejects.toThrow("Nothing in memory");
      await expect(readItem(pool, id, undefined, { life: true })).rejects.toThrow("Nothing in memory");
      expect(await readItem(pool, id, undefined, { private: true, life: true })).toMatchObject({ text: "fixture body" });
    }
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("omits replaced and correction-retracted records from search eligibility and changes, but not explicit fetch", async () => {
  const pool = await accessFixture();
  try {
    expect((await pool.query(`SELECT i.id FROM memory.items i WHERE source='record' AND ${currentSql("i")}`)).rows).toEqual([{ id: "latest" }]);
    const result = await changes(pool, { since: "2026-01-01", source: ["record"] }, new Date("2026-01-03"));
    expect(result.counts).toEqual({ record: 1 });
    expect(result.threads.map(thread => thread.latest.id)).toEqual(["latest"]);
    expect(await readItem(pool, "old")).toMatchObject({ id: "old", text: "fixture body" });
  } finally { await pool.end(); }
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("literal search and folded history", () => {
  let pool: pg.Pool;
  let url: string;
  beforeAll(async () => {
    ({ pool, url } = await freshDatabase("exact"));
    const items = [
      ["literal", "note", "2026-01-02T12:00:00Z", "", "The rate is 50%_off [a+b].\\done", null],
      ["wildcard", "note", "2026-01-03T12:00:00Z", "", "The rate is 500Xoff aaabXdone", null],
      ["title-only", "note", "2026-01-04T12:00:00Z", "50%_OFF [a+b].\\done", "Unrelated body", null],
      ["phrase-old", "note", "2026-01-01T12:00:00Z", "", "cerulean hinge", null],
      ["phrase-new", "note", "2026-01-02T12:00:00Z", "", "cerulean hinge", null],
      ["phrase-split", "note", "2026-01-03T12:00:00Z", "", "cerulean metal hinge", null],
      ["private-item", "note", "2026-01-02T14:00:00Z", "", "cerulean hinge", null],
      ["private-thread", "gmail", "2026-01-02T15:00:00Z", "", "cerulean hinge", "hidden"],
      ["wrong-source", "saved", "2026-01-02T16:00:00Z", "", "cerulean hinge", null],
      ["code", "gmail", "2026-01-02T17:00:00Z", "Verification code", "cerulean hinge 123456", null],
      ["old-record", "record", "2026-01-02T18:00:00Z", "", "cerulean hinge", null],
      ["private-record", "record", "2026-01-02T19:00:00Z", "", "cerulean hinge", null],
      ["mail-shipped", "gmail", "2026-01-02T12:00:00Z", "Shipped: copper lantern", "copper lantern shipment", "order"],
      ["mail-delivered", "gmail", "2026-01-03T12:00:00Z", "Delivered: copper lantern", "copper lantern delivered", "order"],
      ["mail-ordered", "gmail", "2026-01-01T12:00:00Z", "Ordered: copper lantern", "copper lantern ordered", "order"],
      ["text-one", "imessage", "2026-01-02T12:00:00Z", "", "cerulean hinge ready", "chat"],
      ["text-two", "imessage", "2026-01-02T12:10:00Z", "", "cerulean hinge collected", "chat"],
      ["window", "note", "2026-01-05T12:00:00Z", "", `${"prefix ".repeat(150)}FIRST cerulean hinge${" filler".repeat(400)}SECOND cerulean hinge cerulean hinge`, null],
    ];
    for (const [id, source, at, title, body, thread] of items) {
      await pool.query(`INSERT INTO memory.items (id,source,kind,at,title,body,thread,hash,origin) VALUES ($1,$2,'message',$3,$4,$5,$6,'fixture','event')`, [id, source, at, title, body, thread]);
    }
    await pool.query(`INSERT INTO memory.chunks (item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',$1::halfvec FROM memory.items`, [`[${Array(1024).fill(0.01).join(",")}]`]);
    await pool.query(`INSERT INTO memory.people(id,kind,name) VALUES ('person:casey','person','Casey Example');
      INSERT INTO memory.people(id,kind,name,aliases) VALUES ('org:forge','org','Forge','["Alex Example"]'), ('person:alex','self','Alex','["Alex Example"]');
      UPDATE memory.items SET from_me = true WHERE id IN ('text-one', 'private-item');
      INSERT INTO memory.item_people VALUES ('text-two','org:forge','sender'), ('text-two','person:alex','recipient');
      INSERT INTO memory.item_people SELECT id,'person:casey','recipient' FROM memory.items WHERE id NOT IN ('wrong-source','phrase-old');
      INSERT INTO memory.private(target,by) VALUES ('private-item','test'),('thread:gmail:hidden','test');
      INSERT INTO memory.records(id,item_id,type,at,extractor,superseded_by) VALUES ('old-record','phrase-old','order','2026-01-01','test','correction:1');
      UPDATE memory.items SET meta = '{"item":"private-item"}' WHERE id = 'private-record'`);
  }, 30_000);

  it("finds the owner's sent texts even without a sender link or when a company uses the owner's name", async () => {
    for (const person of ["Alex", "alex example", "person:alex"]) {
      const filter = { source: ["imessage"], person };
      const found = await search(pool, { ...filter, query: "cerulean", exact: true });
      expect(found.person).toEqual([{ id: "person:alex", name: "Alex" }]);
      expect(found.results.map(hit => hit.id)).toEqual(["text-one"]);
      const daily = await changes(pool, { ...filter, since: "2026-01-01" }, new Date("2026-01-04"));
      expect(daily.counts).toEqual({ imessage: 1 });
      expect(daily.threads[0]!.latest.id).toBe("text-one");
    }
    const org = await search(pool, { query: "cerulean", person: "Forge", exact: true });
    expect(org.results.map(hit => hit.id)).toEqual(["text-two"]);
  });

  it("bug: the owner's message in a bot chat turn (stored as the bot's) matched no owner person filter", async () => {
    // A chat turn is one item: the owner's message, then the bot's answer, sent as the bot.
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,sender,hash,origin) VALUES
      ('chat:asked','chat','message','2026-01-06T12:00:00Z','Bot','Alex: saffron kiln plans\n\nBot: noted','dr-1','Bot','fixture','event'),
      ('chat:again','chat','message','2026-01-06T13:00:00Z','Bot','Bot: done\n\nalex example: saffron kiln again','dr-1','Bot','fixture','event'),
      ('chat:report','chat','message','2026-01-06T14:00:00Z','Bot','Bot: saffron kiln report. Alex: asked earlier','dr-1','Bot','fixture','event')`);
    try {
      const found = await search(pool, { query: "saffron kiln", exact: true, person: "Alex", source: ["chat"] });
      expect(found.results.map(hit => hit.id)).toEqual(["chat:again", "chat:asked"]);
      const daily = await changes(pool, { since: "2026-01-06", person: "Alex", source: ["chat"] }, new Date("2026-01-07"));
      expect(daily.counts).toEqual({ chat: 2 });
    } finally {
      await pool.query("DELETE FROM memory.items WHERE source = 'chat'");
    }
  });

  it("bug: exact search missed a phone number or address that only the sender or recipients hold", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,sender,sender_name,recipients,hash,origin) VALUES
      ('text:bare','imessage','message','2026-01-06T12:00:00Z','','see you at noon','phone','5550104477',null,'["5550104477"]','fixture','event'),
      ('text:plus','imessage','message','2026-01-06T13:00:00Z','','running late','other','+15550104477',null,'["+15550104477"]','fixture','event'),
      ('mail:from','gmail','message','2026-01-06T14:00:00Z','Invoice','Your invoice is attached.',null,'Sam Example <Sam@Example.org>',null,'["owner@example.com"]','fixture','event'),
      ('mail:to','gmail','message','2026-01-06T15:00:00Z','Hello','A short note.',null,'owner@example.com',null,'["Casey <casey@example.net>"]','fixture','event'),
      ('mail:named','gmail','message','2026-01-06T16:00:00Z','Receipt','Thanks.',null,'billing@example.com','Quill Billing','[]','fixture','event')`);
    try {
      for (const query of ["5550104477", "+1 (555) 010-4477", "+15550104477", "555-010-4477"]) {
        expect((await search(pool, { query, exact: true })).results.map(hit => hit.id)).toEqual(["text:plus", "text:bare"]);
      }
      const mail = await search(pool, { query: "sam@example.org", exact: true });
      expect(mail.results.map(hit => hit.id)).toEqual(["mail:from"]);
      expect(mail.results[0]!.quote).toBe("Your invoice is attached.");
      expect((await search(pool, { query: "casey@example.net", exact: true })).results.map(hit => hit.id)).toEqual(["mail:to"]);
      expect((await search(pool, { query: "quill billing", exact: true })).results.map(hit => hit.id)).toEqual(["mail:named"]);
      expect((await search(pool, { query: "5550104477", exact: true, source: ["gmail"] })).results).toEqual([]);
    } finally {
      await pool.query("DELETE FROM memory.items WHERE id IN ('text:bare','text:plus','mail:from','mail:to','mail:named')");
    }
  });

  it("bug: a phone number's last four digits read as a request for verification codes, so a lookup by number showed them", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,sender,recipients,hash,origin) VALUES
      ('text:hello','imessage','message','2026-01-06T12:00:00Z','','see you at noon','phone','5550104477','["5550104477"]','fixture','event'),
      ('text:code','imessage','message','2026-01-06T13:00:00Z','','Your login code is 482913','codes','5550104477','["5550104477"]','fixture','event');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id IN ('text:hello','text:code')`);
    fakeModels(vectors);
    try {
      for (const query of ["555-010-4477", "+1 (555) 010-4477", "(555) 010-4477"]) {
        expect((await search(pool, { query, exact: true })).results.map(hit => hit.id)).toEqual(["text:hello"]);
        expect((await search(pool, { query, exact: true, source: ["saved"], outside: true })).outside_filters?.map(hit => hit.id)).toEqual(["text:hello"]);
        expect((await search(pool, { query, judge: false, limit: 30 })).results.map(hit => hit.id)).not.toContain("text:code");
      }
      // asking for the code still finds it
      expect((await search(pool, { query: "login code", exact: true })).results.map(hit => hit.id)).toEqual(["text:code"]);
      expect((await search(pool, { query: "482913", exact: true })).results.map(hit => hit.id)).toEqual(["text:code"]);
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id IN ('text:hello','text:code')");
    }
  });

  it("bug: a record search found brought back the item it was read from, even an item search may not show", async () => {
    // a record read from a verification text: the record is no code, but it stands for the text
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,sender,meta,hash,origin) VALUES
      ('text:login','imessage','message','2026-01-06T13:00:00Z','','Your login code is 482913','codes','5550104477','{}','fixture','event'),
      ('r-login','record','record','2026-01-06T13:00:00Z','Saffron portal login','Saffron portal login','',null,'{"item":"text:login"}','fixture','event');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id IN ('text:login','r-login')`);
    fakeModels(vectors);
    try {
      const found = await search(pool, { query: "saffron portal", judge: false, limit: 30 });
      expect(found.results.map(hit => hit.id)).not.toContain("text:login");
      expect(found.results.map(hit => hit.id)).not.toContain("r-login");
      const outside = await search(pool, { query: "saffron portal", source: ["saved"], judge: false, outside: true });
      expect(outside.outside_filters?.map(hit => hit.id) ?? []).not.toContain("text:login");
      // asked for, the code comes back by its record
      expect((await search(pool, { query: "saffron portal login code", judge: false, limit: 30 })).results.map(hit => hit.id)).toContain("text:login");
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id IN ('text:login','r-login')");
    }
  });

  it("bug: exact search matched the punctuation between recipients, and a reader's row security kept it off the handle index", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,sender,recipients,meta,hash,origin) VALUES
      ('mail:pair','gmail','message','2026-01-06T12:00:00Z','Plans','A short note.','owner@example.com','["a@example.net", "Bo \\"B\\" <b@example.net>"]','{}','fixture','event'),
      ('note:cobalt','note','note','2026-01-06T13:00:00Z','','cobalt ledger entry',null,'[]','{}','fixture','event'),
      ('page:cobalt','note','note','2026-01-06T14:00:00Z','','cobalt ledger draft',null,'[]','{}','fixture','page')`);
    // the reader role memory-mcp searches as: row security on, ILIKE kept off the trigram indexes
    const reader = new pg.Pool({ connectionString: url, options: "-c role=memory_reader" });
    try {
      for (const query of ["[]", '", "', '"]']) expect((await search(pool, { query, exact: true })).results).toEqual([]);
      for (const db of [pool, reader]) {
        expect((await search(db, { query: "b@example.net", exact: true })).results.map(hit => hit.id)).toEqual(["mail:pair"]);
        expect((await search(db, { query: 'Bo "B"', exact: true })).results.map(hit => hit.id)).toEqual(["mail:pair"]);
        // an uncited page is restricted
        expect((await search(db, { query: "cobalt ledger", exact: true })).results.map(hit => hit.id)).toEqual(["note:cobalt"]);
      }
    } finally {
      await reader.end();
      await pool.query("DELETE FROM memory.items WHERE id IN ('mail:pair','note:cobalt','page:cobalt')");
    }
  });

  it("bug: from/to read only when a mail was sent, so a bill sent earlier but due in the window was left out", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,meta,hash,origin) VALUES
      ('bill-due','gmail','message','2026-01-01T12:00:00Z','Kiln power bill','Kiln power bill, due Jan 10','{}','fixture','event'),
      ('bill-paid','gmail','message','2026-01-01T13:00:00Z','Kiln power bill','Kiln power bill, due Jan 5','{}','fixture','event'),
      ('bill-later','gmail','message','2026-01-01T14:00:00Z','Kiln power bill','Kiln power bill, due Jan 20','{}','fixture','event'),
      ('bill-retracted','gmail','message','2026-01-01T17:00:00Z','Kiln power bill','Kiln power bill','{}','fixture','event'),
      ('bill-marked','gmail','message','2026-01-01T11:00:00Z','Kiln power bill','Kiln power bill','{}','fixture','event'),
      ('kiln-notice','gmail','message','2026-01-01T15:00:00Z','Kiln power notice','Kiln power notice','{}','fixture','event'),
      ('booking-mail','gmail','message','2026-01-01T16:00:00Z','Kiln power visit','Kiln power visit booked','{}','fixture','event'),
      ('r-visit','record','record','2026-01-01T16:00:00Z','Kiln power visit','Kiln power visit, appointment','{"item":"booking-mail"}','fixture','event');
      INSERT INTO memory.records(id,item_id,type,at,due_at,start_at,extractor,superseded_by) VALUES
      ('rec:bill-due','bill-due','bill','2026-01-01T12:00:00Z','2026-01-10T06:00:00Z',null,'test',null),
      ('rec:bill-paid','bill-paid','bill','2026-01-01T13:00:00Z','2026-01-05T06:00:00Z',null,'test',null),
      ('rec:bill-later','bill-later','bill','2026-01-01T14:00:00Z','2026-01-20T06:00:00Z',null,'test',null),
      ('r-visit','booking-mail','appointment','2026-01-01T16:00:00Z',null,'2026-01-11T15:00:00Z','test',null),
      -- a due date a correction retracted, or on a record marked private, dates nothing
      ('rec:bill-retracted','bill-retracted','bill','2026-01-01T17:00:00Z','2026-01-10T06:00:00Z',null,'test','correction:9'),
      ('rec:bill-marked','bill-marked','bill','2026-01-01T11:00:00Z','2026-01-10T06:00:00Z',null,'test',null);
      INSERT INTO memory.private(target,by) VALUES ('rec:bill-marked','test');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec
      FROM memory.items WHERE id IN ('bill-due','bill-paid','bill-later','bill-retracted','bill-marked','kiln-notice','booking-mail','r-visit')`);
    fakeModels(vectors);
    try {
      const window = { from: "2026-01-09", to: "2026-01-12" };
      expect((await search(pool, { query: "kiln power", exact: true, ...window })).results.map(hit => hit.id)).toEqual(["booking-mail", "r-visit", "bill-due"]);
      const ranked = await search(pool, { query: "kiln power", judge: false, ...window });
      expect(Object.fromEntries(ranked.results.map(hit => [hit.id, hit.strength]))).toEqual({ "bill-due": "strong", "booking-mail": "strong" });
      expect((await search(pool, { query: "kiln power", exact: true, from: "2026-01-02" })).results.map(hit => hit.id)).toEqual(["booking-mail", "r-visit", "bill-later", "bill-paid", "bill-due"]);
      // a bill mailed before the window and due after it fails both bounds
      const outside = await search(pool, { query: "kiln power", exact: true, ...window, outside: true });
      expect(outside.outside_filters?.map(({ id, excluded_by }) => ({ id, excluded_by }))).toEqual([
        { id: "bill-retracted", excluded_by: ["from"] }, { id: "kiln-notice", excluded_by: ["from"] }, { id: "bill-later", excluded_by: ["from", "to"] }, { id: "bill-paid", excluded_by: ["from"] },
        { id: "bill-marked", excluded_by: ["from"] },
      ]);
      // a query naming the day ranks and judges the booking by its appointment, not by when it was mailed
      const named = await search(pool, { query: "kiln power visit January 11", judge: false }, new Date("2026-01-08T12:00:00Z"));
      expect(named.results[0]).toMatchObject({ id: "booking-mail", strength: "strong" });
      expect(named.results[0]!.why).toContain("date");
      const due = strengths(await search(pool, { query: "kiln power bill January 10", judge: false }, new Date("2026-01-08T12:00:00Z")));
      expect(due).toMatchObject({ "bill-due": "strong", "bill-retracted": "weak", "bill-marked": "weak" });
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.private WHERE target = 'rec:bill-marked'");
      await pool.query("DELETE FROM memory.items WHERE id IN ('bill-due','bill-paid','bill-later','bill-retracted','bill-marked','kiln-notice','booking-mail','r-visit')");
    }
  });

  it("bug: a bookmark dated by its post fell outside the window it was bookmarked in", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,meta,hash,origin) VALUES
      ('x:found-in','x','post','2025-12-01T12:00:00Z','Lantern glaze post','Lantern glaze post','{"bookmark_found_at":"2026-01-10T15:00:00Z"}','fixture','event'),
      ('x:found-before','x','post','2025-12-01T13:00:00Z','Lantern glaze thread','Lantern glaze thread','{"bookmark_found_at":"2026-01-02T15:00:00Z"}','fixture','event')`);
    try {
      const window = { source: ["x"], from: "2026-01-09", to: "2026-01-12" };
      const found = await search(pool, { query: "lantern glaze", exact: true, ...window, outside: true });
      expect(found.results.map(hit => hit.id)).toEqual(["x:found-in"]);
      // the outside pass agrees: a bookmark found in the window is no filter's loss, one found before it fails `from`
      expect(found.outside_filters?.map(({ id, excluded_by }) => ({ id, excluded_by }))).toEqual([{ id: "x:found-before", excluded_by: ["from"] }]);
      expect((await search(pool, { query: "lantern glaze", exact: true, source: ["x"], to: "2025-12-02" })).results.map(hit => hit.id)).toEqual(["x:found-before", "x:found-in"]);
      // a replay as of a moment sees only the bookmarks made by then
      expect((await search(pool, { query: "lantern glaze", exact: true, asOf: "2026-01-05T00:00:00Z" })).results.map(hit => hit.id)).toEqual(["x:found-before"]);
    } finally {
      await pool.query("DELETE FROM memory.items WHERE id IN ('x:found-in','x:found-before')");
    }
  });

  it("bug: exact search with a source and from filter ran the match once per item the filters left and timed out", async () => {
    // 40 posts in the window, a bookmark found in it, and one post that matches: the plan that timed out live
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,meta,hash,origin)
      SELECT 'x:post-' || n, 'x', 'post', '2026-02-01T12:00:00Z'::timestamptz + n * interval '1 hour', '', 'harbor post ' || n, '{}', 'fixture', 'event' FROM generate_series(1, 40) n
      UNION ALL VALUES ('x:monitor', 'x', 'post', '2026-01-20T12:00:00Z'::timestamptz, '', 'A terminal activity monitor', '{"bookmark_found_at":"2026-02-03T15:00:00Z"}'::jsonb, 'fixture', 'event')`);
    // One connection in one transaction, so pg_stat_xact_user_functions counts this search's calls. Live, the planner
    // estimated two items past the filters and semi-joined the match by nested loop, calling it once per item; with
    // hash joins, merge joins, hash aggregates and sorts off, this small database gets that plan too.
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL track_functions = 'pl'; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off; SET LOCAL enable_hashagg = off; SET LOCAL enable_sort = off");
      const found = await search(client as unknown as pg.Pool, { query: "activity monitor", source: ["x"], from: "2026-02-01", exact: true });
      expect(found.results.map(hit => hit.id)).toEqual(["x:monitor"]);
      const { rows } = await client.query("SELECT calls FROM pg_stat_xact_user_functions WHERE schemaname = 'memory' AND funcname = 'items_containing'");
      expect(rows).toEqual([{ calls: "1" }]);
    } finally {
      await client.query("ROLLBACK");
      await client.end();
      await pool.query("DELETE FROM memory.items WHERE source = 'x' AND (id LIKE 'x:post-%' OR id = 'x:monitor')");
    }
  });

  it("bug: a common needle was matched across the whole store before any filter, ~11 s for exact \"the\"", async () => {
    // 450 newer code mails hold the needle; search leaves codes out after matching, so the newest matches alone hold
    // nothing it can show and it must read on to the older note and text
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin)
      SELECT 'quay-code-' || n, 'gmail', 'message', '2026-03-01T00:00:00Z'::timestamptz + n * interval '1 minute', 'Verification code', 'quay 123456', 'fixture', 'event' FROM generate_series(1, 450) n
      UNION ALL VALUES ('quay-note', 'note', 'message', '2026-02-01T12:00:00Z'::timestamptz, '', 'quay ledger', 'fixture', 'event'),
        ('quay-text', 'imessage', 'message', '2026-02-02T12:00:00Z'::timestamptz, '', 'quay pier', 'fixture', 'event')`);
    try {
      expect((await search(pool, { query: "quay", exact: true })).results.map(hit => hit.id)).toEqual(["quay-text", "quay-note"]);
      expect((await search(pool, { query: "quay", exact: true, source: ["note", "gmail"], from: "2026-01-15" })).results.map(hit => hit.id)).toEqual(["quay-note"]);
      // the filters cut the items before matching, and `top` keeps only the newest
      const containing = async (cut: object) => (await pool.query<{ id: string }>("SELECT id FROM memory.items_containing('quay', 'quay', $1) id", [JSON.stringify(cut)])).rows.map(row => row.id);
      expect(await containing({ top: 2 })).toEqual(["quay-code-450", "quay-code-449"]);
      expect(await containing({ sources: ["imessage"] })).toEqual(["quay-text"]);
      expect(await containing({ reach: { sources: ["note"], agent: "omp" } })).toEqual(["quay-note"]);
      expect((await containing({ from: "2026-02-01T00:00:00Z", to: "2026-02-02T00:00:00Z", dated: ["quay-code-7"] })).sort()).toEqual(["quay-code-7", "quay-note"]);
    } finally {
      await pool.query("DELETE FROM memory.items WHERE id LIKE 'quay-%'");
    }
  });

  it("bug: a caller's filters hid the answer with no sign of it; outside_filters lists what each filter left out", async () => {
    const filters = { person: "Casey Example", source: ["note"], from: "2026-01-02", to: "2026-01-02" };
    const exact = await search(pool, { query: "cerulean hinge", exact: true, ...filters, outside: true });
    expect(exact.results.map(hit => hit.id)).toEqual(["phrase-new"]);
    expect(exact.outside_filters?.map(({ id, excluded_by }) => ({ id, excluded_by }))).toEqual([
      { id: "window", excluded_by: ["to"] },
      { id: "wrong-source", excluded_by: ["person", "source"] },
      { id: "text-two", excluded_by: ["source"] },
      { id: "phrase-old", excluded_by: ["person", "from"] },
    ]);
    expect(exact.outside_filters![0]).toMatchObject({ source: "note", title: "note", quote: expect.stringContaining("FIRST cerulean hinge") });
    expect((await search(pool, { query: "cerulean hinge", exact: true, ...filters })).outside_filters).toBeUndefined();
    expect((await search(pool, { query: "cerulean hinge", exact: true, outside: true })).outside_filters).toBeUndefined();
    const nobody = await search(pool, { query: "cerulean hinge", exact: true, person: "Nobody Here", outside: true });
    expect(nobody).toMatchObject({ results: [], nothing_strong: true });
    expect(nobody.outside_filters?.map(hit => hit.excluded_by)).toEqual([["person"], ["person"], ["person"], ["person"], ["person"]]);

    const asked: string[] = [];
    fakeModels(call => {
      if (call.model !== "@cf/cloudflare/clef") return vectors(call);
      asked.push(call.body.state!.query);
      return clef(Object.fromEntries(Object.keys(call.body.state!.results).map(n => [`r${n}`, 0.9])));
    });
    try {
      const ranked = await search(pool, { query: "cerulean hinge", source: ["note"], limit: 30, outside: true });
      expect(asked).toHaveLength(1);
      const shown = new Set(ranked.results.map(hit => hit.id));
      expect(ranked.results.every(hit => hit.source === "note")).toBe(true);
      expect(ranked.outside_filters?.map(hit => hit.id)).toContain("wrong-source");
      expect(ranked.outside_filters!.every(hit => !shown.has(hit.id) && hit.source !== "note" && hit.excluded_by.join() === "source")).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("bug: the outside pass embedded the query a second time and lost the chunk that opens its quote", async () => {
    const body = "a".repeat(8100) + " below the fold " + "x".repeat(1200) + " indigo turbine " + "b".repeat(8000);
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin) VALUES ('saved:manual','saved','doc','2026-01-04','Manual',$1,'fixture','event')`, [body]);
    await pool.query(`INSERT INTO memory.chunks (item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,n,n*1500,(n+1)*1500,'Manual','','',substr(body,n*1500+1,1500),'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec
      FROM memory.items, generate_series(0,11) n WHERE id='saved:manual'`);
    let embeds = 0;
    fakeModels(call => { embeds++; return vectors(call); });
    try {
      const result = await search(pool, { query: "indigo turbine", source: ["note"], judge: false, outside: true });
      expect(embeds).toBe(1);
      const hit = result.outside_filters!.find(each => each.id === "saved:manual")!;
      expect(hit.chunk).toMatch(/^saved:manual#\d+$/);
      expect((await readItem(pool, hit.chunk)).text).toContain(hit.quote.replace(/^…|…$/g, ""));
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id='saved:manual'");
    }
  });
  afterAll(async () => { await pool?.end(); });

  it.each(["", " ", "\t\r\n"])("does not treat blank exact query %j as strong evidence", async query => {
    const result = await search(pool, { query, exact: true });
    expect(result).toMatchObject({ results: [], nothing_strong: true });
  });

  it("matches percent, underscore, backslash and regex characters only literally in body or title", async () => {
    for (const query of ["50%_off", "[a+b].\\done", "%", "_", "\\", "[a+b]"]) {
      const result = await search(pool, { query, exact: true });
      expect(result.results.map(hit => hit.id)).toEqual(["title-only", "literal"]);
      expect(result.results.every(hit => hit.strength === "strong")).toBe(true);
      expect(result.nothing_strong).toBeUndefined();
    }
  });

  it("keeps the entire exact phrase and explicit person, source and inclusive day filters", async () => {
    const result = await search(pool, { query: "CERULEAN HINGE", exact: true, person: "Casey Example", source: ["note"], from: "2026-01-02", to: "2026-01-02" });
    expect(result.results.map(hit => hit.id)).toEqual(["phrase-new"]);
    expect(result.person).toEqual([{ id: "person:casey", name: "Casey Example" }]);
    expect((await search(pool, { query: "cerulean hinge", exact: true, person: "Casey Example", source: ["note"] })).results.map(hit => hit.id)).toEqual(["window", "phrase-new"]);
    const visible = await search(pool, { query: "cerulean hinge", exact: true, from: "2026-01-02", to: "2026-01-02" });
    expect(visible.results.map(hit => hit.id)).toEqual(["wrong-source", "text-two", "phrase-new"]);
    expect(visible.results.find(hit => hit.id === "text-two")?.folded).toBeUndefined();
    expect(visible.results.find(hit => hit.id === "text-two")?.quote).toContain("cerulean hinge ready");
    const privateResult = await search(pool, { query: "cerulean hinge", exact: true, source: ["note"], from: "2026-01-02", to: "2026-01-02", private: true });
    expect(privateResult.results.map(hit => hit.id)).toEqual(["private-item", "phrase-new"]);
    expect((await search(pool, { query: "cerulean hinge", exact: true, person: "Nobody Here" })).nothing_strong).toBe(true);
    expect((await search(pool, { query: "cerulean hinge 123456", exact: true })).results.map(hit => hit.id)).toEqual(["code"]);
  });

  it("shows folded mail history oldest first including the displayed item and renders each id", async () => {
    const result = await search(pool, { query: "copper lantern", exact: true, source: ["gmail"] });
    const hit = result.results[0]!;
    expect(result.results).toHaveLength(1);
    expect(hit.id).toBe("mail-delivered");
    expect(hit.more).toBe(2);
    expect(hit.folded).toEqual([
      { id: "mail-ordered", date: "2026-01-01T12:00:00.000Z", title: "Ordered: copper lantern" },
      { id: "mail-shipped", date: "2026-01-02T12:00:00.000Z", title: "Shipped: copper lantern" },
      { id: "mail-delivered", date: "2026-01-03T12:00:00.000Z", title: "Delivered: copper lantern" },
    ]);
    const rendered = renderResults(result.results);
    expect(rendered).toContain("Jan 1, 2026 · Ordered: copper lantern (mail-ordered)");
    expect(rendered).toContain("Jan 2, 2026 · Shipped: copper lantern (mail-shipped)");
    expect(rendered).toContain("Jan 3, 2026 · Delivered: copper lantern (mail-delivered)");
    expect(rendered.indexOf("Jan 1, 2026 · Ordered:")).toBeLessThan(rendered.indexOf("Jan 2, 2026 · Shipped:"));
  });

  it("quotes the first literal match rather than a later denser window and abstains only on no match", async () => {
    const result = await search(pool, { query: "cerulean hinge", exact: true, source: ["note"] });
    expect(result.results.map(hit => hit.id)).toEqual(["window", "phrase-new", "phrase-old"]);
    expect(result.results[0]!.quote).toContain("FIRST cerulean hinge");
    expect(result.results[0]!.quote).not.toContain("SECOND");
    expect(await search(pool, { query: "nonexistent-phrase-%_[x]", exact: true })).toMatchObject({ results: [], nothing_strong: true });
  });

  it("finds unchunked items with the models down", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin)
      VALUES ('unchunked','note','note','2026-01-06','Waiting to index','raw literal evidence','fixture','event')`);
    fakeModels(() => refused);
    try {
      const result = await search(pool, { query: "raw literal evidence", exact: true });
      expect(result.results.map(hit => hit.id)).toEqual(["unchunked"]);
      expect(result.results[0]).toMatchObject({ quote: "raw literal evidence", strength: "strong" });
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id = 'unchunked'");
    }
  });

  const strengths = (result: SearchResult) => Object.fromEntries(result.results.map(hit => [hit.id, hit.strength]));
  const vectors = (call: Call) => embedding(call.body.text!, () => Array<number>(1024).fill(0.01));

  it("opens the quoted passage across a page break without repeating the full outline on every page", async () => {
    const body = "a".repeat(8100) + " below the fold " + "x".repeat(1200) + " indigo turbine " + "b".repeat(8000);
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin)
      VALUES ('saved:article','saved','doc','2026-01-04','Manual',$1,'fixture','event')`, [body]);
    await pool.query(`INSERT INTO memory.chunks (item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,n,n*1500,(n+1)*1500,CASE WHEN n<4 THEN 'Manual — First' ELSE 'Manual — Next' END,'','',substr(body,n*1500+1,1500),'fixture',
        array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items, generate_series(0,11) n WHERE id='saved:article'`);
    fakeModels(vectors);
    try {
      const first = await readItem(pool, "saved:article");
      expect.soft(first.sections).toEqual([{ chunk: "saved:article#0", heading: "First" }, { chunk: "saved:article#4", heading: "Next" }]);
      expect.soft((await readItem(pool, "saved:article", 1)).sections).toBeUndefined();
      for (const exact of [true, false]) {
        for (const query of ["below the fold", "indigo turbine"]) {
          // Naming the item puts chunk zero first in ranked search; the quote can be elsewhere.
          const result = await search(pool, { query: exact ? query : `saved:article ${query}`, source: ["saved"], exact, judge: false });
          const hit = result.results.find(hit => hit.id === "saved:article")!;
          const opened = await readItem(pool, hit.chunk);
          expect.soft(opened.text).toContain(hit.quote.replace(/^…|…$/g, ""));
        }
      }
      const pages = await Promise.all(Array.from({ length: Number(first.pages) }, (_, page) => readItem(pool, "saved:article", page)));
      expect(pages.map(p => p.text).join("")).toBe(body);
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id='saved:article'");
    }
  });

  it("does not tell a caller to abandon session hits when the short-turn judge finds nothing strong", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin)
      VALUES ('session-turn-a','omp','message','2026-01-06','Quartz','quartz deployment','fixture','event'),
             ('session-turn-b','omp','message','2026-01-06','Quartz','quartz build','fixture','event');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec
      FROM memory.items WHERE id IN ('session-turn-a','session-turn-b')`);
    fakeModels(call => call.model === "@cf/cloudflare/clef"
      ? clef(Object.fromEntries(Object.keys(call.body.state!.results).map(n => [`r${n}`, 0.01])))
      : vectors(call));
    try {
      const result = await search(pool, { query: "quartz gearbox", source: ["omp"] });
      expect(result.results.map(hit => hit.id).sort()).toEqual(["session-turn-a", "session-turn-b"]);
      expect(result.results.every(hit => hit.strength === "weak")).toBe(true);
      expect(result.nothing_strong).toBeUndefined();
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id IN ('session-turn-a','session-turn-b')");
    }
  });

  it("bug: a failing judge (Workers AI 500) must not fail the search: it logs and falls back to holding every word", async () => {
    fakeModels(call => call.model === "@cf/cloudflare/clef" ? [500, serverError] : vectors(call));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await search(pool, { query: "cerulean metal hinge", limit: 30 });
      expect(warn.mock.calls.map(call => String(call[0])).join("\n")).toMatch(/judge: @cf\/cloudflare\/clef 500/);
      expect(strengths(result)).toMatchObject({ "phrase-split": "strong", "phrase-new": "weak", window: "weak" });
    } finally {
      warn.mockRestore();
      restoreFetch();
    }
  });

  it("bug: a failed query embedding (Ollama down) failed the whole search; it logs and searches without the meaning channel", async () => {
    fakeModels(call => call.model === "@cf/cloudflare/clef" ? clef(Object.fromEntries(Object.keys(call.body.state!.results).map(n => [`r${n}`, 0.9]))) : refused);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const result = await search(pool, { query: "cerulean metal hinge", limit: 30 });
      expect(warn.mock.calls.map(call => String(call[0])).join("\n")).toMatch(/embed: fetch failed/);
      expect(result.channels.meaning).toBe(0);
      expect(strengths(result)).toMatchObject({ "phrase-split": "strong" });
    } finally {
      warn.mockRestore();
      restoreFetch();
    }
  });

  it("each hit the judge saw is strong by its own answer, from 0.5, whatever words it holds", async () => {
    const asked: string[] = [];
    fakeModels(call => {
      if (call.model !== "@cf/cloudflare/clef") return vectors(call);
      asked.push(call.body.state!.query);
      return clef(Object.fromEntries(Object.entries(call.body.state!.results).map(([n, text]) => [`r${n}`, text.includes("cerulean metal hinge") ? 0.5 : 0.49])));
    });
    try {
      const result = await search(pool, { query: "cerulean hinge", limit: 30 });
      expect(asked).toEqual(["cerulean hinge"]);
      expect(result.results[0]).toMatchObject({ id: "phrase-split", strength: "strong" });
      expect(strengths(result)).toMatchObject({ "phrase-new": "weak", "phrase-old": "weak", window: "weak" });
      expect(Object.values(strengths(result)).filter(strength => strength === "strong")).toHaveLength(1);
    } finally {
      restoreFetch();
    }
  });

  it("leaves a verification code out of ranked search unless the query asks for one", async () => {
    fakeModels(vectors);
    try {
      const ids = async (query: string) => (await search(pool, { query, judge: false, limit: 30 })).results.map(hit => hit.id);
      expect(await ids("cerulean hinge")).not.toContain("code");
      expect(await ids("cerulean hinge code")).toContain("code");
      expect(await ids("cerulean hinge 123456")).toContain("code");
    } finally {
      restoreFetch();
    }
  });

  it("keeps private items, private threads and restricted pages out of ranked, exact and outside hits and their conversations, for owner and reader", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,sender,meta,hash,origin) VALUES
      ('amber:a','imessage','message','2026-01-07T12:00:00Z','','amber relay check','amber','5550109999','{}','fixture','event'),
      ('amber:b','imessage','message','2026-01-07T12:05:00Z','','amber relay secret line','amber','5550109999','{}','fixture','event'),
      ('amber:c','imessage','message','2026-01-07T12:10:00Z','','amber relay done','amber','5550109999','{}','fixture','event'),
      ('mail:amber','gmail','message','2026-01-07T13:00:00Z','Amber','amber relay secret mail','amber-hidden',null,'{}','fixture','event'),
      ('page:amber','note','note','2026-01-07T14:00:00Z','','amber relay secret page',null,null,'{}','fixture','page');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id LIKE '%amber%';
      INSERT INTO memory.private(target,by) VALUES ('amber:b','test'),('thread:gmail:amber-hidden','test')`);
    const reader = new pg.Pool({ connectionString: url, options: "-c role=memory_reader" });
    fakeModels(vectors);
    const secret = (result: SearchResult) => [...result.results, ...result.outside_filters ?? []].filter(hit => /secret/.test(hit.quote) || ["amber:b", "mail:amber", "page:amber"].includes(hit.id));
    try {
      for (const db of [pool, reader]) {
        const ranked = await search(db, { query: "amber relay", judge: false, limit: 30 });
        expect(ranked.results.map(hit => hit.id)).toContain("amber:a");
        expect(secret(ranked)).toEqual([]);
        expect(secret(await search(db, { query: "amber relay", source: ["saved"], judge: false, outside: true }))).toEqual([]);
        expect(secret(await search(db, { query: "amber relay", exact: true }))).toEqual([]);
        expect(secret(await search(db, { query: "amber relay", exact: true, source: ["saved"], outside: true }))).toEqual([]);
        // private: true lets in what the owner marked private, never a restricted page
        const marked = await search(db, { query: "amber relay", judge: false, limit: 30, private: true });
        expect(marked.results.map(hit => hit.quote).join(" ")).toContain("secret line");
        expect(marked.results.map(hit => hit.id)).toContain("mail:amber");
        expect(marked.results.map(hit => hit.id)).not.toContain("page:amber");
      }
    } finally {
      restoreFetch();
      await reader.end();
      await pool.query("DELETE FROM memory.private WHERE target IN ('amber:b','thread:gmail:amber-hidden'); DELETE FROM memory.items WHERE id LIKE '%amber%'");
    }
  });

  it("bug: an item marked private while a search was running came back in that search's results", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,hash,origin) VALUES
      ('teal:a','note','note','2026-01-07T12:00:00Z','','teal lantern spare','fixture','event'), ('teal:b','note','note','2026-01-08T12:00:00Z','','teal lantern secret','fixture','event')`);
    await pool.query(`INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id LIKE 'teal:%'`);
    try {
      for (const exact of [false, true]) {
        // the mark lands once the search has ranked its hits: on the first statement that reads their text
        let marked = false;
        const racing = { connect: () => pool.connect(), query: async (text: string, params: unknown[]) => {
          const result = await pool.query(text, params);
          if (!marked && result.rows.some(row => String(row.text ?? "").includes("teal lantern secret"))) {
            marked = true;
            await pool.query("INSERT INTO memory.private(target,by) VALUES ('teal:b','test')");
          }
          return result;
        } } as unknown as pg.Pool;
        const { results } = await search(racing, { query: "teal lantern", exact, judge: false });
        expect(marked).toBe(true);
        expect(results.map(hit => hit.id)).toContain("teal:a");
        expect(results.map(hit => hit.id)).not.toContain("teal:b");
        await pool.query("DELETE FROM memory.private WHERE target='teal:b'");
      }
    } finally {
      await pool.query("DELETE FROM memory.private WHERE target='teal:b'; DELETE FROM memory.items WHERE id LIKE 'teal:%'");
    }
  });

  it("bug: a mail thread marked private after a search began still went to the judge, before the search started over", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,hash,origin) VALUES
      ('indigo:a','gmail','message','2026-01-07T12:00:00Z','','indigo kettle spare','open','fixture','event'), ('indigo:b','gmail','message','2026-01-08T12:00:00Z','','indigo kettle order','open-too','fixture','event'),
      ('indigo:c','gmail','message','2026-01-09T12:00:00Z','','indigo kettle secret','sealed','fixture','event')`);
    await pool.query(`INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id LIKE 'indigo:%'`);
    const judged: string[] = [];
    fakeModels(call => {
      if (call.model !== "@cf/cloudflare/clef") return vectors(call);
      judged.push(...Object.values(call.body.state!.results));
      return clef(Object.fromEntries(Object.keys(call.body.state!.results).map(n => [`r${n}`, 0.9])));
    });
    try {
      // the mark lands right after the search read what is hidden, or after it read the text it is about to send
      for (const moment of ["AS restricted", "SELECT id, body FROM"]) {
        let marked = false;
        const racing = { connect: () => pool.connect(), query: async (text: string, params: unknown[]) => {
          const result = await pool.query(text, params);
          if (!marked && text.includes(moment)) {
            marked = true;
            await pool.query("INSERT INTO memory.private(target,by) VALUES ('thread:gmail:sealed','test')");
          }
          return result;
        } } as unknown as pg.Pool;
        judged.length = 0;
        const { results } = await search(racing, { query: "indigo kettle" });
        expect(judged.join("\n"), moment).toContain("indigo kettle spare");
        expect(judged.join("\n"), moment).not.toContain("indigo kettle secret");
        expect(results.map(hit => hit.id), moment).not.toContain("indigo:c");
        await pool.query("DELETE FROM memory.private WHERE target='thread:gmail:sealed'");
      }
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.private WHERE target='thread:gmail:sealed'; DELETE FROM memory.items WHERE id LIKE 'indigo:%'");
    }
  });

  it("the eval's asOf keeps what came later out of results, their conversations and the outside pass", async () => {
    await pool.query(`INSERT INTO memory.items(id,source,kind,at,title,body,thread,hash,origin) VALUES
      ('slate:before','imessage','message','2026-03-01T12:00:00Z','','slate kiln early','slate','fixture','event'),
      ('slate:after','imessage','message','2026-03-01T12:10:00Z','','slate kiln later reply','slate','fixture','event'),
      ('mail:slate-before','gmail','message','2026-02-28T12:00:00Z','Slate','slate kiln mail early',null,'fixture','event'),
      ('mail:slate-after','gmail','message','2026-03-02T12:00:00Z','Slate','slate kiln mail later',null,'fixture','event');
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      SELECT id,0,0,length(body),title,'','',body,'fixture',array_fill(0.01::real,ARRAY[1024])::halfvec FROM memory.items WHERE id LIKE '%slate%'`);
    fakeModels(vectors);
    const later = (result: SearchResult) => [...result.results, ...result.outside_filters ?? []].filter(hit => /later/.test(hit.quote) || hit.id.endsWith("after"));
    try {
      for (const exact of [true, false]) {
        const found = await search(pool, { query: "slate kiln", exact, judge: false, source: ["imessage"], asOf: "2026-03-01T12:05:00Z", outside: true }, new Date("2026-03-01T12:05:00Z"));
        expect(found.results.map(hit => hit.id)).toContain("slate:before");
        expect(found.outside_filters?.map(hit => hit.id)).toContain("mail:slate-before");
        expect(later(found)).toEqual([]);
      }
    } finally {
      restoreFetch();
      await pool.query("DELETE FROM memory.items WHERE id LIKE '%slate%'");
    }
  });
});

describe.runIf(!!process.env.TEST_DATABASE_URL)("fresh channels", () => {
  it("rank the last two weeks up to now, never a future event", async () => {
    const { pool } = await freshDatabase("fresh");
    try {
      for (const [id, at] of [["recent", "2026-03-01T12:00:00Z"], ["future", "2026-05-15T12:00:00Z"], ["old", "2025-11-01T12:00:00Z"]]) {
        await pool.query(`INSERT INTO memory.items (id,source,kind,at,title,body,hash,origin) VALUES ($1,'calendar','event',$2,'Cobalt lantern','cobalt lantern fitting','fixture','event')`, [id, at]);
      }
      await pool.query(`INSERT INTO memory.chunks (item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
        SELECT id,0,0,length(body),title,'','',body,'fixture',$1::halfvec FROM memory.items`, [`[${Array(1024).fill(0.01).join(",")}]`]);
      fakeModels(call => embedding(call.body.text!, () => Array<number>(1024).fill(0.01)));
      const found = await search(pool, { query: "cobalt lantern", judge: false, trace: true }, new Date("2026-03-03T12:00:00Z"));
      expect(found.trace!.channels.fresh).toEqual(["recent"]);
      expect(found.trace!.channels["fresh meaning"]).toEqual(["recent"]);
      expect(found.results.map(hit => hit.id)).toContain("future");
    } finally {
      restoreFetch();
      await pool.end();
    }
  });
});
