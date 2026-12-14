// Bank and card transactions through Executor's monarch app, read only. Monarch has no change feed and changes a
// transaction after it first shows (a pending charge posts under the same id with a new date or merchant name, or under
// a new id; a hold drops), so each poll reconciles a trailing window: from LOOKBACK_DAYS before the last day read, or
// from the oldest charge still stored as pending, through today. A changed transaction is rewritten in place, and one
// the window held that Monarch lists in neither of two reads is removed. The first poll reads the whole history.
import type { Pool } from "pg";
import { cursorOk, insertEvent, readCursor, removeEvents, storedIds, type NewEvent } from "../events/store.js";
import { dayBounds, localTime } from "../time.js";
import { guarded } from "./common.js";
import { executorProgram } from "./executor.js";

const SOURCE = "monarch";
/** A pending charge posts within days; a month also covers recategorising in a monthly review. */
const LOOKBACK_DAYS = 30;
/** A charge has posted a day before the day it first showed pending: the read reaches this far before the window, so a
 *  transaction whose date moved a few days earlier is found and redated there, not taken for removed. */
const DRIFT_DAYS = 7;
/** Transactions per Executor reply: about 250 bytes each, well inside its 64 KB. */
const PAGE = 100;
/** Before any account history; Monarch answers what it holds. */
const HISTORY_START = "1970-01-01";

export interface Transaction {
  id: string; date: string; amount: number; pending: boolean; merchant: string | null;
  category: string | null; group: string | null; type: string | null; account: string; account_id: string; hidden_from_reports: boolean;
}
interface Page { total: number; next: number | null; rows: Transaction[] }

const READ = (from: string, through: string, offset: number) => `
const page = await call("monarch", "transactions", { start_date: ${JSON.stringify(from)}, end_date: ${JSON.stringify(through)}, limit: ${PAGE}, offset: ${offset} });
return { total: page.total_count, next: page.next_offset, rows: page.transactions.map(t => ({ id: String(t.id), date: t.date, amount: t.amount, pending: t.pending === true,
  merchant: t.merchant?.name ?? null, category: t.category?.name ?? null, group: t.category?.group?.name ?? null, type: t.category?.group?.type ?? null,
  account: t.account.displayName, account_id: String(t.account.id), hidden_from_reports: t.hideFromReports === true || t.hiddenByAccount === true })) };`;

/** `day` (YYYY-MM-DD) moved by `days` calendar days. */
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
/** A calendar date's local start, as calendar.ts places an all-day event. */
const dayStart = (day: string) => dayBounds(Date.parse(`${day}T12:00:00Z`))[0];

/** Every transaction dated `from` through `through`, read whole: Monarch syncing mid-read fails it, to be read again. */
export async function readTransactions(from: string, through: string): Promise<Transaction[]> {
  const read = new Map<string, Transaction>();
  let total: number | undefined;
  for (let offset: number | null = 0; offset !== null;) {
    const page: Page = await executorProgram<Page>(READ(from, through, offset));
    if (total !== undefined && page.total !== total) throw new Error("Monarch changed while it was read");
    total = page.total;
    for (const row of page.rows) read.set(row.id, row);
    offset = page.next;
  }
  if (read.size !== total) throw new Error(`Monarch listed ${read.size} distinct transactions of ${total}`);
  return [...read.values()];
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** The event one transaction makes. Monarch's sign: inflows positive, outflows negative. */
export function transactionEvent({ id, ...t }: Transaction): NewEvent {
  const who = t.merchant ?? "an unnamed merchant";
  const money = dollars.format(Math.abs(t.amount));
  const what = t.type === "transfer"
    ? `Transfer of ${money} ${t.amount < 0 ? `out of ${t.account} to` : `into ${t.account} from`} ${who}`
    : t.amount < 0 ? `Charge of ${money} at ${who} on ${t.account}` : `Credit of ${money} from ${who} to ${t.account}`;
  const category = t.category ? `\nCategory: ${t.category}${t.group && t.group !== t.category ? ` (${t.group})` : ""}` : "";
  return {
    kind: "bank.transaction", source: SOURCE, external_id: id, at: dayStart(t.date),
    title: `${who} ${t.amount < 0 ? "-" : "+"}${money}`,
    body: `${what}, ${t.date}${t.pending ? ", pending" : ""}${t.hidden_from_reports ? ", hidden from reports" : ""}.${category}`,
    data: t,
  };
}

export async function pollMonarch(pool: Pool): Promise<void> {
  await guarded(pool, SOURCE, async () => {
    const today = localTime(Date.now()).slice(0, 10);
    const cursor = await readCursor(pool, SOURCE);
    if (cursor === null) {
      for (const transaction of await readTransactions(HISTORY_START, today)) await insertEvent(pool, transactionEvent(transaction), "reroute");
      await cursorOk(pool, SOURCE, today);
      return;
    }
    // a charge still pending is reconciled until it posts or drops, however long that takes
    const pending = (await pool.query<{ day: string | null }>("SELECT min(data->>'date') AS day FROM brain.events WHERE source = $1 AND data->>'pending' = 'true'", [SOURCE])).rows[0]!.day;
    const trailing = shift(cursor < today ? cursor : today, -LOOKBACK_DAYS);
    const from = pending !== null && pending < trailing ? pending : trailing;
    const read = await readTransactions(shift(from, -DRIFT_DAYS), today);
    for (const transaction of read) await insertEvent(pool, transactionEvent(transaction), "reroute");
    const listed = new Set(read.map(transaction => transaction.id));
    const missing = [...(await storedIds(pool, SOURCE, dayStart(from))).keys()].filter(id => !listed.has(id));
    if (missing.length) {
      // offset pages are no snapshot (a sync between pages can shift one out of view): removed is what a second read
      // does not list either
      const again = new Set((await readTransactions(shift(from, -DRIFT_DAYS), today)).map(transaction => transaction.id));
      await removeEvents(pool, SOURCE, missing.filter(id => !again.has(id)));
    }
    await cursorOk(pool, SOURCE, today);
  });
}
