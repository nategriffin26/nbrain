import type pg from "pg";
import { expect, it, vi } from "vitest";
import type * as Models from "../models.js";
import { freshDatabase } from "../testdb.js";
import { indexEvents } from "./events.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { messageEvent } from "../connectors/messages.js";
import { extractRecords, messageText, parseExtracted } from "./records.js";

const answers = vi.hoisted(() => new Map<string, string>());
vi.mock("../models.js", async original => ({
  ...(await original<typeof Models>()),
  roleChoice: async () => ({ model: "test-model", thinking: "off" }),
  complete: async (input: { messages: { content: string }[] }) => answers.get(input.messages.at(-1)!.content.split("\n").at(-1)!) ?? '{"kind":"none"}',
}));

it("reads the model's JSON, with or without a fence, into a record", () => {
  const json = '{"kind":"due","org":"Ascent","amount":176.77,"due_date":"2026-06-05","paid_date":null,"starts_at":null,"ref":null}';
  const expected = { kind: "due", org: "Ascent", amount: 176.77, due_date: "2026-06-05", paid_date: null, starts_at: null, ref: null };
  expect(parseExtracted(json)).toEqual(expected);
  expect(parseExtracted(`\`\`\`json\n${json}\n\`\`\``)).toEqual(expected);
});

it("keeps only what is shaped like a value", () => {
  expect(parseExtracted('{"kind":"paid","org":" ","amount":"$1,456.00","due_date":"soon","paid_date":"2026-02-03","starts_at":"2026-02-05T12:00:00","ref":""}'))
    .toEqual({ kind: "paid", org: null, amount: 1456, due_date: null, paid_date: "2026-02-03", starts_at: "2026-02-05T12:00", ref: null });
});

it("reads none as no record, and tells prose or a broken object from it", () => {
  expect(parseExtracted('{"kind":"none","org":null,"amount":null,"due_date":null,"paid_date":null,"starts_at":null,"ref":null}')).toBeNull();
  expect(parseExtracted("I can't help with that.")).toBeUndefined();
  expect(parseExtracted("{not json}")).toBeUndefined();
  expect(parseExtracted('{"kind":"maybe"}')).toBeUndefined();
});

it("shows the model a mail or text with its local receipt time, sender and capped body", () => {
  const text = messageText({ source: "gmail", at: new Date("2026-02-03T17:17:00Z"), sender: "a@b.com", sender_name: "Acme Bank", title: "Due soon", body: "x".repeat(9000) });
  expect(text.startsWith("Email received 2026-02-03 11:17 (America/Chicago) from Acme Bank.\nSubject: Due soon\n\n")).toBe(true);
  expect(text.length).toBe("Email received 2026-02-03 11:17 (America/Chicago) from Acme Bank.\nSubject: Due soon\n\n".length + 8000);
  expect(messageText({ source: "imessage", at: new Date("2025-11-03T14:45:00Z"), sender: "+15555550123", title: "", body: "hi" }))
    .toBe("Text message received 2025-11-03 08:45 (America/Chicago) from +15555550123.\nSubject: \n\nhi");
});

it.runIf(!!process.env.TEST_DATABASE_URL)("a removed calendar slot stops counting as scheduled and can come back at the same time", async () => {
  const { pool } = await freshDatabase("calendar_changes");
  fakeModels(call => embedding(call.body.text!));
  try {
    await pool.query(`INSERT INTO brain.events (kind, source, external_id, at, title, body, data)
      VALUES ('calendar.changed','calendar','visit@1',now(),'Office visit','Thursday at 3','{"start":"2026-12-03T21:00:00Z"}')`);
    const appointments = async () => {
      await indexEvents(pool);
      await extractRecords(pool, 0);
      return (await pool.query(`SELECT r.status, i.title FROM memory.records r JOIN memory.items i ON i.id = r.item_id`)).rows;
    };
    const booked = [{ status: "scheduled", title: "Office visit" }];
    expect(await appointments()).toEqual(booked);
    await pool.query(`UPDATE brain.events SET data = data || '{"deleted":true}'::jsonb`);
    expect(await appointments()).toEqual([{ status: "cancelled", title: "Removed from calendar: Office visit" }]);
    await pool.query(`UPDATE brain.events SET data = data - 'deleted'`);
    expect(await appointments()).toEqual(booked);
  } finally {
    restoreFetch();
    await pool.end();
  }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: re-reading an item as no record left the record before it superseded by nothing, so it dropped out of every current view", async () => {
  const { pool } = await freshDatabase("records");
  try {
    const bodies = { a: "Acme invoice $10 due Oct 5, first notice", b: "Acme invoice $10 due Oct 5, second notice" };
    for (const [id, at] of [["a", "2026-10-01"], ["b", "2026-10-02"]] as const) {
      await pool.query("INSERT INTO memory.items (id, source, kind, ext_id, title, at, body, hash, origin) VALUES ($1, 'gmail', 'message', $1, '', $2, $3, $1, 'event')", [id, at, bodies[id]]);
      answers.set(bodies[id], '{"kind":"due","org":"Acme","amount":10,"due_date":"2026-10-05"}');
    }
    await extractRecords(pool, Date.now() + 60_000);
    const chained = () => pool.query("SELECT id, supersedes, superseded_by FROM memory.records ORDER BY id").then(result => result.rows);
    expect(await chained()).toEqual([{ id: "rec:a", supersedes: null, superseded_by: "rec:b" }, { id: "rec:b", supersedes: "rec:a", superseded_by: null }]);

    answers.set(bodies.b, '{"kind":"none"}');
    await pool.query("DELETE FROM memory.extracted WHERE item_id = 'b'");
    await extractRecords(pool, Date.now() + 60_000);
    expect(await chained()).toEqual([{ id: "rec:a", supersedes: null, superseded_by: null }]);
  } finally {
    await pool.end();
  }
}, 60_000);

const DUE = '{"kind":"due","org":"Acme","amount":10,"due_date":"2026-10-05"}';
const NONE = '{"kind":"none"}';
const BODIES = { a: "Acme invoice $10 due Oct 5, notice one", b: "Acme invoice $10 due Oct 5, notice two", c: "Acme invoice $10 due Oct 5, notice three" };
const later = () => Date.now() + 60_000;
/** Three notices of one bill, read: a superseded by b superseded by c. */
async function threeNotices(name: string): Promise<pg.Pool> {
  const { pool } = await freshDatabase(name);
  for (const [id, at] of [["a", "2026-10-01"], ["b", "2026-10-02"], ["c", "2026-10-03"]] as const) {
    await pool.query("INSERT INTO memory.items (id, source, kind, ext_id, title, at, body, hash, origin) VALUES ($1, 'gmail', 'message', $1, '', $2, $3, $1, 'event')", [id, at, BODIES[id]]);
    answers.set(BODIES[id], DUE);
  }
  await extractRecords(pool, later());
  return pool;
}
const rows = (pool: pg.Pool) => pool.query("SELECT id, supersedes, superseded_by, amount::float FROM memory.records ORDER BY id").then(result => result.rows);
const reread = (pool: pg.Pool, id: string) => pool.query("DELETE FROM memory.extracted WHERE item_id = $1", [id]);

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: a re-read deleted or rewrote a record a correction had retracted; it stays as the correction left it", async () => {
  const pool = await threeNotices("records_corrected");
  try {
    await pool.query("UPDATE memory.records SET superseded_by = 'correction:7' WHERE id = 'rec:b'");
    for (const answer of [NONE, '{"kind":"due","org":"Acme","amount":99,"due_date":"2026-10-09"}']) {
      answers.set(BODIES.b, answer);
      await reread(pool, "b");
      await extractRecords(pool, later());
      expect((await rows(pool)).find(row => row.id === "rec:b")).toMatchObject({ superseded_by: "correction:7", amount: 10 });
    }
    expect((await pool.query("SELECT state FROM memory.extracted WHERE item_id = 'b'")).rows).toEqual([{ state: "read" }]);
  } finally { await pool.end(); }
}, 60_000);

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: a write that failed after deleting a record lost it and left its chain unlinked; the item's write is all or nothing", async () => {
  const pool = await threeNotices("records_atomic");
  try {
    await pool.query(`CREATE FUNCTION refuse_mark() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state = 'read' THEN RAISE EXCEPTION 'mark refused'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_mark BEFORE INSERT OR UPDATE ON memory.extracted FOR EACH ROW WHEN (NEW.item_id = 'b') EXECUTE FUNCTION refuse_mark()`);
    answers.set(BODIES.b, NONE);
    await reread(pool, "b");
    await extractRecords(pool, later());
    expect(await rows(pool)).toEqual([
      { id: "rec:a", supersedes: null, superseded_by: "rec:b", amount: 10 },
      { id: "rec:b", supersedes: "rec:a", superseded_by: "rec:c", amount: 10 },
      { id: "rec:c", supersedes: "rec:b", superseded_by: null, amount: 10 },
    ]);
    expect((await pool.query("SELECT state FROM memory.extracted WHERE item_id = 'b'")).rows).toEqual([{ state: "failed" }]);
  } finally { await pool.end(); }
}, 60_000);

it.runIf(!!process.env.TEST_DATABASE_URL)("a changed record with no grouping key no longer hides behind the following notice", async () => {
  const pool = await threeNotices("records_no_key");
  try {
    answers.set(BODIES.b, '{"kind":"due","org":"Acme","amount":20}');
    await reread(pool, "b");
    await extractRecords(pool, later());
    expect(await rows(pool)).toEqual([
      { id: "rec:a", supersedes: null, superseded_by: "rec:c", amount: 10 },
      { id: "rec:b", supersedes: null, superseded_by: null, amount: 20 },
      { id: "rec:c", supersedes: "rec:a", superseded_by: null, amount: 10 },
    ]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("distinct numbered receipts count separately at the same price on the same day, but a resend counts once", async () => {
  const { pool } = await freshDatabase("records_receipts");
  try {
    for (const [id, ref] of [["a", "AB-100"], ["b", "AB-200"], ["c", "#AB-100"]] as const) {
      const body = `Payment confirmation ${ref}`;
      await pool.query(`INSERT INTO memory.items (id, source, kind, title, at, body, hash, origin)
        VALUES ($1, 'gmail', 'message', $2, '2026-10-01', $3, $1, 'event')`, [id, `Receipt ${ref}`, body]);
      answers.set(body, JSON.stringify({ kind: "paid", org: "Shop", amount: 4, paid_date: "2026-10-01", ref }));
    }
    await extractRecords(pool, later());
    expect((await pool.query("SELECT item_id, amount::float FROM memory.records WHERE superseded_by IS NULL ORDER BY item_id")).rows).toEqual([
      { item_id: "b", amount: 4 }, { item_id: "c", amount: 4 },
    ]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: workers re-reading one chain at once interleaved their relinks; a write waits for the chain's lock, then relinks", async () => {
  const pool = await threeNotices("records_lock");
  const holder = await pool.connect();
  try {
    const key = "bill|acme|10|2026-10-05";
    await holder.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
    answers.set(BODIES.b, NONE);
    await reread(pool, "b");
    let finished = false;
    const run = extractRecords(pool, later()).then(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 500));
    expect({ finished, records: (await rows(pool)).length }).toEqual({ finished: false, records: 3 });
    await holder.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
    await run;
    expect(await rows(pool)).toEqual([
      { id: "rec:a", supersedes: null, superseded_by: "rec:c", amount: 10 },
      { id: "rec:c", supersedes: "rec:a", superseded_by: null, amount: 10 },
    ]);
  } finally { holder.release(); await pool.end(); }
}, 60_000);

it.runIf(!!process.env.TEST_DATABASE_URL)("mail arriving during extraction follows the same rules as mail already in the inbox", async () => {
  const { pool } = await freshDatabase("records_arrival");
  try {
    await pool.query(`
      INSERT INTO memory.items (id, source, kind, title, at, body, hash, origin)
        VALUES ('first', 'gmail', 'message', 'Invoice', now(), 'First bill due Monday', 'first', 'event');
      CREATE FUNCTION deliver() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO memory.items (id, source, kind, title, at, body, hash, origin, meta) VALUES
          ('ad', 'gmail', 'message', 'New styles', now(), 'Free shipping all week', 'ad', 'event', '{"labels":["CATEGORY_PROMOTIONS"]}'),
          ('text', 'imessage', 'message', '', now(), 'See you soon', 'text', 'event', '{}'),
          ('bill', 'gmail', 'message', 'Your bill is due', now(), 'Please pay on Monday', 'bill', 'event', '{}');
        RETURN NEW;
      END $$;
      CREATE TRIGGER arrival AFTER INSERT ON memory.extracted FOR EACH ROW WHEN (NEW.item_id = 'first') EXECUTE FUNCTION deliver()`);
    answers.set("Please pay on Monday", DUE);
    expect(await extractRecords(pool, later())).toBe(2);
    expect((await pool.query("SELECT item_id, state FROM memory.extracted ORDER BY item_id")).rows).toEqual([
      { item_id: "ad", state: "skipped" }, { item_id: "bill", state: "read" },
      { item_id: "first", state: "read" }, { item_id: "text", state: "skipped" },
    ]);
    expect(await rows(pool)).toEqual([{ id: "rec:bill", supersedes: null, superseded_by: null, amount: 10 }]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("a payment subject survives a promotions label and a short text can still be a bill", async () => {
  const { pool } = await freshDatabase("records_subject");
  try {
    await pool.query(`INSERT INTO memory.items (id, source, kind, title, at, body, hash, origin, meta) VALUES
      ('mail', 'gmail', 'message', 'Payment received', now(), 'Thank you for your membership', 'm', 'event', '{"labels":["CATEGORY_PROMOTIONS"]}'),
      ('sms', 'imessage', 'message', '', now(), '$10 due', 's', 'event', '{}')`);
    answers.set("Thank you for your membership", '{"kind":"paid","amount":8}');
    answers.set("$10 due", DUE);
    await extractRecords(pool, later());
    expect((await pool.query("SELECT item_id, type, amount::float FROM memory.records ORDER BY item_id")).rows).toEqual([
      { item_id: "mail", type: "payment", amount: 8 }, { item_id: "sms", type: "bill", amount: 10 },
    ]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("editing away the last bill notice restores the preceding one, even if the edit no longer needs a model", async () => {
  const pool = await threeNotices("records_edit");
  try {
    await pool.query("UPDATE memory.items SET body = 'Never mind', hash = 'edited' WHERE id = 'c'");
    expect(await extractRecords(pool, later())).toBe(0);
    expect(await rows(pool)).toEqual([
      { id: "rec:a", supersedes: null, superseded_by: "rec:b", amount: 10 },
      { id: "rec:b", supersedes: "rec:a", superseded_by: null, amount: 10 },
    ]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("a time without AM or PM still identifies a possible appointment", async () => {
  const { pool } = await freshDatabase("records_time");
  try {
    const body = "I will be there at 15:30";
    await pool.query(`INSERT INTO memory.items (id, source, kind, at, body, hash, origin)
      VALUES ('sms', 'imessage', 'message', '2026-10-01', $1, 'sms', 'event')`, [body]);
    answers.set(body, '{"kind":"appt","starts_at":"2026-10-01T15:30"}');
    await extractRecords(pool, later());
    expect((await pool.query("SELECT start_at FROM memory.records")).rows).toEqual([{ start_at: new Date("2026-10-01T20:30Z") }]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: a reaction's timestamp made every reacted text look like an appointment worth a model read", async () => {
  const { pool } = await freshDatabase("records_reaction");
  try {
    const chat = { id: 1, name: "", is_group: false, participants: ["friend"], identifier: "friend" };
    const { body } = messageEvent(chat, { id: 1, created_at: "2026-10-01T15:00:00Z", text: "Thanks!", is_from_me: false, sender: "friend",
      reactions: [{ type: "love", sender: "owner", is_from_me: true, created_at: "2026-10-01T15:04:05.123Z" }] })!;
    await pool.query(`INSERT INTO memory.items (id, source, kind, at, body, hash, origin)
      VALUES ('sms', 'imessage', 'message', '2026-10-01', $1, 'sms', 'event')`, [body]);
    expect(await extractRecords(pool, later())).toBe(0);
    expect((await pool.query("SELECT state FROM memory.extracted")).rows).toEqual([{ state: "skipped" }]);
  } finally { await pool.end(); }
});

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: an answer that was neither a record nor none deleted the record a re-read item had; it stays, and the read is tried again", async () => {
  const pool = await threeNotices("records_unusable");
  try {
    answers.set(BODIES.b, "Sorry, I could not read that message.");
    await reread(pool, "b");
    await extractRecords(pool, later());
    expect(await rows(pool)).toEqual([
      { id: "rec:a", supersedes: null, superseded_by: "rec:b", amount: 10 },
      { id: "rec:b", supersedes: "rec:a", superseded_by: "rec:c", amount: 10 },
      { id: "rec:c", supersedes: "rec:b", superseded_by: null, amount: 10 },
    ]);
    expect((await pool.query("SELECT state FROM memory.extracted WHERE item_id = 'b'")).rows).toEqual([{ state: "failed" }]);
  } finally { await pool.end(); }
}, 60_000);

it.runIf(!!process.env.TEST_DATABASE_URL)("bug: a rewritten mail in a marketing tab lost the record the model had read from it without a read; it is read again", async () => {
  const { pool } = await freshDatabase("records_tab");
  try {
    const before = "Acme invoice $10 due Oct 5", after = "Acme invoice $10 due Oct 5, with the line items";
    await pool.query("INSERT INTO memory.items (id, source, kind, title, at, body, hash, origin, meta) VALUES ('a', 'gmail', 'message', 'Thanks from Acme', '2026-10-01', $1, 'v1', 'event', '{\"labels\":[\"CATEGORY_PROMOTIONS\"]}')", [before]);
    await pool.query("INSERT INTO memory.records (id, item_id, type, org, amount, at, extractor, same_as) VALUES ('rec:a', 'a', 'bill', 'Acme', 10, '2026-10-01', 'extraction:test-model', 'bill|acme|10|2026-10-05')");
    await pool.query("INSERT INTO memory.extracted (item_id, hash, state) VALUES ('a', 'v1', 'read')");
    await pool.query("UPDATE memory.items SET body = $1, hash = 'v2' WHERE id = 'a'", [after]);
    answers.set(after, '{"kind":"due","org":"Acme","amount":12,"due_date":"2026-10-05"}');
    expect(await extractRecords(pool, later())).toBe(1);
    expect((await rows(pool)).map(row => [row.id, row.amount])).toEqual([["rec:a", 12]]);
  } finally { await pool.end(); }
});
