// The library's part of the Sunday message: how many cards the week added and up to five of this week's untried cards,
// newest first. Plain markdown, short enough for a phone.
import type { Pool } from "pg";
import { visibleSql } from "../memory/search.js";

const SHOWN = 5;
const WEEK_MS = 7 * 24 * 3600_000;

export async function libraryDigest(pool: Pool, now: Date): Promise<string> {
  const weekAgo = new Date(now.getTime() - WEEK_MS);
  const notPrivate = visibleSql("i");
  const { rows: [counted] } = await pool.query<{ added: number }>(
    `SELECT count(*)::int AS added FROM memory.cards c JOIN memory.items i ON i.id = c.item_id WHERE c.at >= $1 AND c.at <= $2 AND ${notPrivate}`, [weekAgo, now]);
  const { rows: fresh } = await pool.query<{ what: string; why: string; url: string | null; project: string | null }>(
    `SELECT c.what, c.why, coalesce(c.url, i.url) AS url, c.projects[1] AS project
       FROM memory.cards c JOIN memory.items i ON i.id = c.item_id
       WHERE c.at >= $1 AND c.at <= $2 AND c.status = 'new' AND ${notPrivate} ORDER BY c.at DESC LIMIT ${SHOWN}`, [weekAgo, now]);
  const added = counted?.added ?? 0;
  const lines = [`${added} ${added === 1 ? "card" : "cards"} added this week.`];
  if (fresh.length > 0) lines.push("", ...fresh.map(row => `- ${row.project ? `**${row.project}**: ` : ""}${row.what} ${row.why}${row.url ? ` ${row.url}` : ""}`));
  return lines.join("\n");
}
