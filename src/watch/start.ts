// Startup bypasses the scout. A mention in someone else's correspondence or notebook isn't evidence of identity.
import type { Pool } from "pg";
import { ASSISTANT, OWNER } from "../config.js";
import { visibleSql } from "../memory/search.js";
import { redactTexts } from "../sessions/redact.js";
import { sessionVisible } from "../sessions/search.js";
import type { Note } from "./decide.js";
import type { Item, Watched } from "./find.js";
import type { Moment } from "./work.js";

/** Match a whole document title, or a cited line on the right project page naming the same technical identifier.
 * The launcher, its appended standing instructions and a bridge envelope are never subjects of a lookup. */
async function exact(pool: Pool, task: string, home: string, projects: string[], now: Date): Promise<Item | undefined> {
  // A title match is meaningful for a direct question about a name. It isn't meaningful just because a
  // brief happened to quote a label or mention a product.
  const question = task.replace(/^(?:check|find|look up|who is|what is|tell me about)\s+/i, "");
  const subject = /^[`“"]?([\p{L}\d][\p{L}\d._ -]{2,79})[`”"]?[?!]?$/u.exec(question)?.[1];
  const name = subject && (question !== task || !subject.includes(" ")) && /[A-Z_.-]/.test(subject)
    && ![OWNER.name, ASSISTANT, ...projects].some(label => label.toLowerCase() === subject.toLowerCase()) ? subject.toLowerCase() : undefined;
  const identifiers = new Set(task.match(/\b(?:[A-Za-z]\w*_[A-Za-z]\w*|[a-z]\w*[a-z][A-Z]\w*|[\w-]+\.(?:ts|tsx|js|swift|py|rs|go|sql|sh))\b/g));
  const pages = identifiers.size ? projects.map(project => `pages/projects/${project.toLowerCase()}`) : [];
  if (!name && !pages.length) return;
  const { rows } = await pool.query<{ id: string; source: string; at: Date; title: string; body: string; page: boolean }>(`
    SELECT i.id, i.source, i.at, i.title, i.body, i.origin='page' AS page
    FROM memory.items i WHERE i.at < $1 AND ${visibleSql("i")} AND (
      (i.origin='page' AND lower(i.title)=ANY($2)) OR
      (i.source IN ('research','wiki','note','notes') AND lower(i.title)=$3))
    ORDER BY i.at DESC, i.id`, [now, pages, name]);
  for (const row of rows) {
    let quote = row.body.slice(0, 420);
    if (row.page) {
      const line = row.body.split("\n").find(raw => {
        const cite = raw.indexOf("[source:");
        if (cite < 0) return false;
        const body = raw.slice(0, cite), words = body.match(/[\w.-]+/g) ?? [];
        const shared = new Set(words.map(word => word.replace(/\.$/, "")).filter(word => identifiers.has(word)));
        // Reading lists often name the same files as unrelated decisions. At least one shared symbol
        // must say what part of the code this is about, not just which file to open.
        const id = [...shared].find(word => !word.includes("."));
        if (!id) return false;
        // A path in a brief may point at background reading. Require independent corroboration if this
        // isn't the repository the worker is in: another identifier or a phrase about that identifier.
        if (row.title.toLowerCase() === `pages/projects/${home.toLowerCase()}` || shared.size > 1) return true;
        const phrases = [...body.matchAll(/\b([a-z]{4,}) (?=([a-z]{4,})\b)/gi)].map(m => `${m[1]} ${m[2]}`.toLowerCase());
        return task.split(/[\n;]|[.!?]\s/).some(sentence => sentence.includes(id) && phrases.some(pair => sentence.toLowerCase().includes(pair)));
      });
      if (!line) continue;
      quote = line.split("[source:")[0]!.trim();
      if (quote.length > 900) continue;
    }
    if (quote) return { id: row.id, source: row.source, date: row.at.toISOString(), title: row.title, who: "", quote };
  }
}

/** Read redacted edit calls, not arbitrary local files. Never claim the requested patch actually landed. */
async function sibling(pool: Pool, watched: Watched, now: Date, projects: string[]): Promise<Item | undefined> {
  if (!projects.length) return;
  const { rows } = await pool.query<{ session_id: string; entry: string; at: Date; project: string; text: string }>(`
    SELECT p.session_id, p.entry, p.at, s.project, left(p.text, 600) AS text
    FROM memory.session_parts p JOIN memory.sessions s ON s.id = p.session_id
    WHERE p.at >= $1::timestamptz - interval '3 hours' AND p.at < $1 AND p.kind='tool_call' AND p.tool IN ('edit','write')
      AND s.harness='omp' AND NOT s.scratch AND s.id <> ALL($2) AND ${sessionVisible("s")}
      AND p.id NOT IN (SELECT id FROM memory.hidden_session_parts())
      AND (s.project = ANY($3) OR EXISTS (SELECT 1 FROM unnest($3::text[]) AS repo(name) WHERE strpos(left(p.text,600), '/' || repo.name || '/') > 0))
    ORDER BY p.at DESC NULLS LAST, p.id LIMIT 1`, [now, [watched.session, watched.root ?? watched.session], projects]);
  const row = rows[0];
  if (row) return { id: `session:${row.session_id}#${row.entry}`, source: "session", date: row.at.toISOString(), title: row.project ?? "", who: "another worker", quote: row.text };
}

export async function startNotes(pool: Pool, watched: Watched, moment: Moment): Promise<Note[]> {
  const task = moment.text.split(/^## (?:How .+ works \(from |Decisions and notes that apply to this work|Report to the originating )/m, 1)[0]!.trim();
  if (!task || task.startsWith("[agent-bridge]") || /^Run routine\b/.test(task)) return [];
  // The assistant's thread is not a repository. Its project field should not opt every chat into sibling edits.
  const projects = new Set<string>();
  const home = watched.session.startsWith("dr:") ? "" : watched.work.project;
  if (home) projects.add(home);
  for (const match of task.matchAll(/\/(?:Projects|repos|work)\/([\w.-]+)/g)) projects.add(match[1]!);
  const repos = [...projects];
  const items = await Promise.all([exact(pool, task, home, repos, moment.at), sibling(pool, watched, moment.at, repos)]);
  const fresh = items.filter((item): item is Item => !!item?.quote && !watched.work.read.some(text => text.includes(item.quote)));
  if (!fresh.length) return [];
  const clean = await redactTexts(fresh.flatMap(item => [item.quote, item.title]));
  return fresh.map((item, i) => {
    const quote = clean[i * 2]!;
    const text = item === items[1] ? "A sibling worker requested this change. Check the current diff before editing; the call does not prove it landed."
      : "An exact name matches. Check that this record refers to the same thing.";
    return { text, quote, different: text, item: { ...item, quote, title: clean[i * 2 + 1]! } };
  });
}
