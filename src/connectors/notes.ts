// Apple Notes through Executor's apple-notes app, read only. Each poll lists every note (ids and modification times,
// no bodies) and reads in full only the notes whose time differs from the stored copy, so the first poll reads them all
// and an edit replaces the note in place. A stored note the list no longer has is looked up once more and removed when
// Notes holds it nowhere but Recently Deleted. Credentials of a shape the transcript redactor knows (API keys, tokens,
// `password: …` lines) are redacted as they are in transcripts, so the note stays findable; a note that still holds a
// password or code after that is marked private before it can be indexed: kept and searchable on request only.
import type { Pool } from "pg";
import { cursorOk, insertEvent, removeEvents, storedIds, type NewEvent } from "../events/store.js";
import { redactValue } from "../sessions/redact.js";
import { localTime } from "../time.js";
import { guarded } from "./common.js";
import { executorProgram } from "./executor.js";

const SOURCE = "notes";
// Executor returns at most 64 KB: the list comes in pages of ids and times, a long note's text in pieces of UTF-16 units
// (at most 3 bytes each in UTF-8, so a piece stays under 45 KB).
const LIST_PAGE = 200;
const TEXT_PAGE = 15_000;
/** Notes looked up per Executor program when the list misses them. */
const GONE_BATCH = 50;
/** Notes read per redaction run: the scanner starts once per run, about 30 ms. */
const READ_BATCH = 50;

interface Listed { id: string; modified: string }
export interface Note {
  id: string; title: string; folder: string; created: string; modified: string;
  locked: boolean; shared: boolean; attachments: string[]; text: string; more: boolean;
}

const LIST = (offset: number) => `
const page = await call("apple-notes", "list_notes", { limit: ${LIST_PAGE}, offset: ${offset} });
return { total: page.total, more: page.has_more === true, notes: page.notes.map(n => ({ id: String(n.id), modified: String(n.modified) })) };`;

const READ = (id: string, offset: number) => `
let n;
try { n = await call("apple-notes", "get_note", { id: ${JSON.stringify(id)}, format: "text" }); }
catch (error) { if (/No note with id/.test(String(error?.message ?? error))) return null; throw error; }
const text = typeof n.text === "string" ? n.text : "";
return { id: String(n.id), title: String(n.name ?? ""), folder: String(n.folder ?? ""), created: String(n.created), modified: String(n.modified),
  locked: n.password_protected === true, shared: n.shared === true, attachments: (n.attachments ?? []).map(a => typeof a === "string" ? a : String(a?.name ?? "")).filter(Boolean),
  text: text.slice(${offset}, ${offset + TEXT_PAGE}), more: text.length > ${offset + TEXT_PAGE} };`;

/** Of `ids`, those Notes no longer has or holds only in Recently Deleted. */
const GONE = (ids: string[]) => `
const binned = new Set((await call("apple-notes", "list_folders", {})).folders.filter(f => f.recently_deleted === true).map(f => String(f.id)));
const gone = [];
for (const id of ${JSON.stringify(ids)}) {
  try { if (binned.has(String((await call("apple-notes", "get_note", { id, format: "text" })).folder_id))) gone.push(id); }
  catch (error) { if (/No note with id/.test(String(error?.message ?? error))) gone.push(id); else throw error; }
}
return gone;`;

/** Every note outside Recently Deleted, by id, with its modification time. */
export async function listNotes(): Promise<Map<string, string>> {
  const notes = new Map<string, string>();
  let total = 0;
  for (let more = true, offset = 0; more; offset += LIST_PAGE) {
    const page = await executorProgram<{ total: number; more: boolean; notes: Listed[] }>(LIST(offset));
    for (const note of page.notes) notes.set(note.id, note.modified);
    total = page.total;
    more = page.more && page.notes.length > 0;
  }
  // a note edited while the list was paged moves to the front and can be missed: it is read at the next poll, and is
  // never taken for deleted, since that needs Notes to say so (GONE)
  if (notes.size > total) throw new Error(`Notes listed ${notes.size} notes of ${total}`);
  return notes;
}

/** One note whole, or null when Notes no longer has it. */
export async function readNote(id: string): Promise<Note | null> {
  let note = await executorProgram<Note | null>(READ(id, 0));
  while (note?.more) {
    const next = await executorProgram<Note | null>(READ(id, note.text.length));
    if (!next) return null; // deleted during the read
    note = { ...next, text: note.text + next.text };
  }
  return note;
}

// A secret word with its value on the same line ("Passcode: 1357/2468", "gym pass: abc1234") or a token holding a digit
// right after it ("phone password 908172", "Door code\n\n2580"). A word alone ("change the router password", "the STEP pin",
// "the code now prefers ssh:host"), one inside a link or identifier (OAuth's "?code=true") or a value already redacted
// is not a secret.
const WORD = String.raw`(?<![=&?/._])\b(?:pass(?:word|code|phrase)?|passwd|pwd|pw|pin|code|combo|combination|log-?in|sign-?in|username|user name|(?:api|secret|private|access) key|client[ _-]secret|token|recovery (?:key|code)s?|backup codes?)\b`;
const CODE = new RegExp(String.raw`${WORD}(?:(?:[ \t]+[\w'’-]+){0,2}?[ \t]*[:=][ \t]*(?!\$|\S*\[REDACTED)\S{4,}|\s+(?!\S*\[REDACTED)(?=\S*\d)[^\s$]{4,})`, "i");

/** The events notes make, as stored: redacted in one scanner run, and `secret` when a password or code is left (a
 *  redaction marker names its rule, "[REDACTED:telegram-bot-token:…]", which is not a secret word). A note's time is when
 *  it was last edited; when it was made is in its text and data. NULs (Postgres text refuses them; a note pasted from a
 *  terminal had them between its words) become spaces. */
export async function noteEvents(notes: readonly Note[]): Promise<NewEvent[]> {
  const day = (iso: string) => localTime(Date.parse(iso)).slice(0, 10);
  const events = await redactValue(notes.map(note => ({
    kind: "apple.note" as const, source: SOURCE, external_id: note.id, at: note.modified, title: (note.title || "(untitled note)").replace(/\u0000/g, " "),
    body: `Apple Note in ${note.folder}, created ${day(note.created)}, last edited ${day(note.modified)}${note.shared ? ", shared" : ""}\n\n${
      note.locked ? "(Locked: its text stays in Notes.)" : note.text.replace(/[\u0000\u00a0]/g, " ").trim()}${note.attachments.length ? `\n\nAttachments: ${note.attachments.join(", ")}` : ""}`,
    data: { folder: note.folder, created: note.created, modified: note.modified, locked: note.locked, shared: note.shared, attachments: note.attachments },
  })));
  return events.map(event => ({ ...event, data: { ...event.data, secret: CODE.test(`${event.title}\n${event.body}`.replace(/\[REDACTED:[^\]\s]+\]/g, "[REDACTED]")) } }));
}

export async function pollNotes(pool: Pool): Promise<void> {
  await guarded(pool, SOURCE, async () => {
    const listed = await listNotes();
    const stored = await storedIds(pool, SOURCE);
    const changed = [...listed].filter(([id, modified]) => stored.get(id)?.modified !== modified).map(([id]) => id);
    for (let start = 0; start < changed.length; start += READ_BATCH) {
      const notes: Note[] = [];
      for (const id of changed.slice(start, start + READ_BATCH)) {
        const note = await readNote(id);
        if (note) notes.push(note); // else deleted since the list: the next poll removes it
      }
      for (const event of await noteEvents(notes)) {
        // marked before it is written, so no index of it is ever unmarked; a mark the owner later lifts stays lifted
        // until the note stops looking secret and starts again
        if (event.data!.secret && stored.get(event.external_id)?.secret !== true) {
          await pool.query("INSERT INTO memory.private (target, why, by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [`notes:${event.external_id}`, "looks like it holds a password or code", SOURCE]);
        }
        await insertEvent(pool, event, "reroute");
      }
    }
    const missing = [...stored.keys()].filter(id => !listed.has(id));
    for (let start = 0; start < missing.length; start += GONE_BATCH) {
      await removeEvents(pool, SOURCE, await executorProgram<string[]>(GONE(missing.slice(start, start + GONE_BATCH))));
    }
    await cursorOk(pool, SOURCE);
  });
}
