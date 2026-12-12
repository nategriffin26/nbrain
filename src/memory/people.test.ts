import { expect, it } from "vitest";
import { freshDatabase } from "../testdb.js";
import { personPage } from "./people.js";
import { read } from "./search.js";

it.runIf(!!process.env.TEST_DATABASE_URL)("a person's record links to the original message, not an unopenable extraction id", async () => {
  const { pool } = await freshDatabase("person_receipt");
  try {
    await pool.query(`INSERT INTO memory.people (id, kind, name) VALUES ('shop', 'org', 'Bookshop');
      INSERT INTO memory.items (id, source, kind, at, body, hash, origin) VALUES
        ('gmail:1', 'gmail', 'message', now(), 'Thank you for your book order.', 'a', 'event');
      INSERT INTO memory.records (id, item_id, type, org, title, at, extractor) VALUES
        ('rec:gmail:1', 'gmail:1', 'order', 'Bookshop', 'Book order', now(), 'extraction:test')`);
    const page = await personPage(pool, "shop");
    const citation = /Book order.*\(([^)]+)\)/.exec(page!)![1]!;
    expect(await read(pool, citation)).toMatchObject({ source: "gmail", text: "Thank you for your book order." });
  } finally { await pool.end(); }
});
