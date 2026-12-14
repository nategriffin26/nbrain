import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { readCursor } from "../events/store.js";
import { indexEvents } from "../memory/events.js";
import { read, search } from "../memory/search.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { executorProgram } from "./executor.js";
import { pollMonarch, transactionEvent } from "./monarch.js";

vi.mock("./executor.js", () => ({ executorProgram: vi.fn() }));
afterEach(() => { restoreFetch(); vi.restoreAllMocks(); });

const integration = it.skipIf(!process.env.TEST_DATABASE_URL);
const CARD = { id: "acct-card", displayName: "Platinum Select World Elite Rewards Mastercard (...0000) with a long name" };
const CHECKING = { id: "acct-checking", displayName: "Everyday Checking" };
interface FakeTransaction { id: string; date: string; amount: number; pending?: boolean; merchant?: string; category?: string; type?: string; account?: typeof CARD }

/** Monarch's transactions tool as Executor's monarch app answers it: an inclusive date range, newest first, offset pages
 *  with total_count and next_offset. `during` runs before each page, as a bank sync can. Replies over 64 KB are refused. */
function monarchApp(transactions: FakeTransaction[], during: (offset: number) => void = () => {}) {
  const asked: { start_date: string; end_date: string; offset: number }[] = [];
  fakeModels(({ body }) => embedding(body.text!));
  const call = (_app: string, tool: string, input: { start_date: string; end_date: string; limit: number; offset: number }) => {
    expect(tool).toBe("transactions");
    during(input.offset);
    asked.push(input);
    const inRange = transactions.filter(t => t.date >= input.start_date && t.date <= input.end_date).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id));
    const next = input.offset + input.limit < inRange.length ? input.offset + input.limit : null;
    return {
      total_count: inRange.length, offset: input.offset, limit: input.limit, next_offset: next,
      transactions: inRange.slice(input.offset, input.offset + input.limit).map(t => ({
        id: t.id, date: t.date, amount: t.amount, pending: t.pending ?? false, hideFromReports: false, hiddenByAccount: false,
        category: { id: "c", name: t.category ?? "Miscellaneous", group: { id: "g", name: t.type === "transfer" ? "Transfers" : "Other", type: t.type ?? "expense" } },
        merchant: t.merchant ? { id: `m-${t.merchant}`, name: t.merchant } : null, account: t.account ?? CARD,
      })),
    };
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  vi.mocked(executorProgram).mockImplementation(async code => {
    const json = JSON.stringify(await new AsyncFunction("call", code)(call));
    if (Buffer.byteLength(json) > 64_000) throw new Error("Executor return value too large");
    return JSON.parse(json);
  });
  return asked;
}

/** Noon in the owner's zone on `day`. */
const on = (day: string) => vi.spyOn(Date, "now").mockReturnValue(Date.parse(`${day}T18:00:00Z`));
const ids = async (pool: Pool) => (await pool.query<{ id: string }>("SELECT id FROM memory.items WHERE source = 'monarch' ORDER BY id")).rows.map(row => row.id);
const history = Array.from({ length: 260 }, (_, i): FakeTransaction => ({ id: `h${i}`, date: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10), amount: -(10 + i), merchant: `Shop ${i}` }));

integration("the first poll reads the whole history, and a pending charge that posts under its id with a new date and merchant is rewritten", async () => {
  const { pool } = await freshDatabase("monarch_posts");
  try {
    const transactions = [...history, { id: "cafe", date: "2026-11-11", amount: -12.75, pending: true, merchant: "SQ *CORNER CAFE", account: CHECKING }];
    const asked = monarchApp(transactions);
    on("2026-11-11");
    await pollMonarch(pool);
    await indexEvents(pool);
    expect(asked[0]!.start_date).toBe("1970-01-01");
    expect(await ids(pool)).toHaveLength(261);
    expect((await read(pool, "monarch:cafe")).text).toBe("Charge of $12.75 at SQ *CORNER CAFE on Everyday Checking, 2026-11-11, pending.\nCategory: Miscellaneous (Other)");

    transactions[260] = { ...transactions[260]!, date: "2026-11-10", pending: false, merchant: "Corner Cafe" };
    on("2026-11-12");
    asked.length = 0;
    await pollMonarch(pool);
    await indexEvents(pool);
    expect(asked[0]!.start_date).toBe("2026-10-05");
    const posted = await read(pool, "monarch:cafe");
    expect(posted).toMatchObject({ title: "Corner Cafe -$12.75", text: "Charge of $12.75 at Corner Cafe on Everyday Checking, 2026-11-10.\nCategory: Miscellaneous (Other)" });
    expect(new Date(posted.date as Date).toISOString()).toBe("2026-11-10T06:00:00.000Z");
    expect((await search(pool, { query: "$12.75", exact: true })).results.map(hit => hit.id)).toEqual(["monarch:cafe"]);
    expect(await ids(pool)).toHaveLength(261);
  } finally { await pool.end(); }
}, 60_000);

integration("a hold Monarch drops is removed; history before the window and a charge that moved just past its start are kept", async () => {
  const { pool } = await freshDatabase("monarch_drops");
  try {
    const transactions: FakeTransaction[] = [
      { id: "old", date: "2026-09-01", amount: -21.64, merchant: "Streaming" },
      { id: "edge", date: "2026-11-09", amount: -12, merchant: "Parking", pending: true },
      { id: "charge", date: "2026-12-05", amount: -30, merchant: "Community Center" },
      { id: "hold", date: "2026-12-05", amount: -1, merchant: "Community Center", pending: true },
    ];
    monarchApp(transactions);
    on("2026-12-06");
    await pollMonarch(pool);
    transactions.splice(3, 1);
    transactions[1] = { ...transactions[1]!, date: "2026-11-04", pending: false };
    on("2026-12-07");
    await pollMonarch(pool);
    await indexEvents(pool);
    expect(await ids(pool)).toEqual(["monarch:charge", "monarch:edge", "monarch:old"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE source = 'monarch'")).rows[0].n).toBe(3);
  } finally { await pool.end(); }
});

integration("bug: charges in the window's first week, an aged pending hold and a pending charge reposted under a new id stayed; equal charges stay apart", async () => {
  const { pool } = await freshDatabase("monarch_margin");
  try {
    const transactions: FakeTransaction[] = [
      { id: "held", date: "2026-11-10", amount: -100, merchant: "Harbor Lane", pending: true },
      { id: "first", date: "2026-12-02", amount: -100, merchant: "Harbor Lane", pending: true },
      { id: "second", date: "2026-12-02", amount: -100, merchant: "Harbor Lane", pending: true },
      { id: "aged", date: "2026-10-20", amount: -45, merchant: "Gas Station", pending: true },
      { id: "steady", date: "2026-11-20", amount: -8, merchant: "Bakery" },
    ];
    let flaky = false, reads = 0;
    // offset pages are no snapshot: in the poll's first read a sync shifts `steady` out of view, and back for the second
    monarchApp(transactions, offset => {
      if (!flaky || offset !== 0) return;
      if (++reads === 1) transactions.splice(transactions.findIndex(t => t.id === "steady"), 1);
      else transactions.push({ id: "steady", date: "2026-11-20", amount: -8, merchant: "Bakery" });
    });
    on("2026-12-06");
    await pollMonarch(pool);
    // the hold posts under a new id a day earlier, and the aged hold drops
    transactions.splice(0, 1, { id: "posted", date: "2026-11-09", amount: -100, merchant: "Harbor Lane" });
    transactions.splice(transactions.findIndex(t => t.id === "aged"), 1);
    flaky = true;
    on("2026-12-12");
    await pollMonarch(pool);
    await indexEvents(pool);
    expect(await ids(pool)).toEqual(["monarch:first", "monarch:posted", "monarch:second", "monarch:steady"]);
  } finally { await pool.end(); }
});

integration("bug: an account corrected under the same name left sql reading the old one; the item's fields follow without new embeddings", async () => {
  const { pool } = await freshDatabase("monarch_account");
  try {
    const transactions: FakeTransaction[] = [{ id: "rent", date: "2026-12-01", amount: -1500, merchant: "Landlord", account: { id: "acct-a", displayName: "Everyday Checking" } }];
    monarchApp(transactions);
    on("2026-12-02");
    await pollMonarch(pool);
    await indexEvents(pool);
    transactions[0] = { ...transactions[0]!, account: { id: "acct-b", displayName: "Everyday Checking" } };
    let embedded = 0;
    fakeModels(({ body }) => { embedded += body.text!.length; return embedding(body.text!); });
    on("2026-12-03");
    await pollMonarch(pool);
    await indexEvents(pool);
    expect((await pool.query("SELECT meta->>'account_id' AS account FROM memory.items WHERE id = 'monarch:rent'")).rows).toEqual([{ account: "acct-b" }]);
    expect(embedded).toBe(0);
  } finally { await pool.end(); }
});

integration("a bank sync during a read fails the poll without writing, and the next poll reads it whole", async () => {
  const { pool } = await freshDatabase("monarch_sync");
  try {
    const transactions = [...history];
    let synced = false;
    monarchApp(transactions, offset => { if (offset === 100 && !synced) { synced = true; transactions.push({ id: "new", date: "2025-05-05", amount: -5, merchant: "Cafe" }); } });
    on("2026-11-11");
    await pollMonarch(pool);
    expect(await readCursor(pool, "monarch")).toBeNull();
    expect((await pool.query("SELECT last_error FROM brain.cursors WHERE source = 'monarch'")).rows[0].last_error).toMatch(/changed while it was read/);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE source = 'monarch'")).rows[0].n).toBe(0);
    await pollMonarch(pool);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE source = 'monarch'")).rows[0].n).toBe(261);
    expect(await readCursor(pool, "monarch")).toBe("2026-11-11");
  } finally { await pool.end(); }
});

it("says which way the money went: a charge, a refund, and a card payment seen from each side", () => {
  const base = { pending: false, category: "Credit Card Payment", group: "Transfers", type: "transfer", hidden_from_reports: false };
  expect(transactionEvent({ ...base, id: "1", date: "2026-11-09", amount: -1184.50, merchant: "Chase", account: "Everyday Checking", account_id: "a" }).body)
    .toBe("Transfer of $1,184.50 out of Everyday Checking to Chase, 2026-11-09.\nCategory: Credit Card Payment (Transfers)");
  expect(transactionEvent({ ...base, id: "2", date: "2026-11-08", amount: 1184.50, merchant: "Chase", account: "Rewards Card", account_id: "b" }).body)
    .toBe("Transfer of $1,184.50 into Rewards Card from Chase, 2026-11-08.\nCategory: Credit Card Payment (Transfers)");
  const shop = { ...base, category: "Shopping", group: "Shopping", type: "expense", account: "Card", account_id: "c", merchant: "Store" };
  expect(transactionEvent({ ...shop, id: "3", date: "2026-11-01", amount: -47.26 })).toMatchObject({ title: "Store -$47.26", body: "Charge of $47.26 at Store on Card, 2026-11-01.\nCategory: Shopping" });
  expect(transactionEvent({ ...shop, id: "4", date: "2026-11-03", amount: 47.26 })).toMatchObject({ title: "Store +$47.26", body: "Credit of $47.26 from Store to Card, 2026-11-03.\nCategory: Shopping" });
});
