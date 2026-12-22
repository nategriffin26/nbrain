// The picture beside a bookmark on the topics page: the post's own first image or a frame of its video, else that of the
// post it quotes or of its article. FxTwitter says which (free, as for hydration); the page loads it from X's image host.
import type { Pool } from "pg";
import { fx } from "../connectors/xhydrate.js";
import { visibleSql } from "../memory/search.js";
import { TOPIC_SOURCES } from "./topics.js";

/** Posts asked about side by side, and runs that may fail on one before it is let go. */
const PARALLEL = 6;
const TRIES = 5;

interface FxMedia { all?: { type?: string; url?: string; thumbnail_url?: string }[] }
interface FxPost { possibly_sensitive?: boolean; media?: FxMedia; quote?: FxPost; article?: { cover_media?: { media_info?: { original_img_url?: string } } } }

/** The address of a post's picture on X's image host, or null: a sensitive post's is left off, since the page puts it
 *  beside a topic's name. */
export function pictureOf(post: FxPost | undefined): string | null {
  if (!post || post.possibly_sensitive) return null;
  const own = [...(post.media?.all ?? []).map(each => each.type === "photo" ? each.url : each.thumbnail_url), post.article?.cover_media?.media_info?.original_img_url]
    .find(url => url?.startsWith("https://pbs.twimg.com/"));
  return own?.split("?")[0] ?? pictureOf(post.quote);
}

const failures = new Map<string, number>();

/** Finds the picture of each bookmark not looked up yet, newest first, until `deadline` (epoch ms) or none are left. When
 *  FxTwitter does not answer, the run ends and the next one asks again; a post it fails on TRIES times has no picture. */
export async function findPictures(pool: Pool, deadline: number): Promise<number> {
  let found = 0;
  for (let answering = true; answering && Date.now() < deadline;) {
    const { rows } = await pool.query<{ id: string; url: string }>(`SELECT i.id, i.url FROM memory.items i
      WHERE i.source = ANY($1) AND i.url ~ '/status/[0-9]+' AND NOT EXISTS (SELECT FROM memory.pictures p WHERE p.item_id = i.id) AND ${visibleSql("i")}
      ORDER BY i.created_at DESC, i.id LIMIT $2`, [TOPIC_SOURCES, PARALLEL]);
    if (rows.length === 0) break;
    await Promise.all(rows.map(async row => {
      const answer = await fx({ fetch }, `i/status/${/\/status\/(\d+)/.exec(row.url)![1]}`);
      if ("error" in answer) {
        answering = false;
        const count = (failures.get(row.id) ?? 0) + 1;
        failures.set(row.id, count);
        if (count < TRIES) return;
      }
      failures.delete(row.id);
      await pool.query("INSERT INTO memory.pictures (item_id, url) VALUES ($1, $2) ON CONFLICT (item_id) DO NOTHING", [row.id, "json" in answer ? pictureOf(answer.json.tweet as FxPost) : null]);
      found++;
    }));
  }
  return found;
}
