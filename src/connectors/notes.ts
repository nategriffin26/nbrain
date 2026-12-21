// Apple Notes through Executor's apple-notes app, read only. Each poll lists every note (ids and modification times,
// no bodies) and reads in full only the notes whose time differs from the stored copy, so the first poll reads them all
// and an edit replaces the note in place. A stored note the list no longer has is looked up once more and removed when
// Notes holds it nowhere but Recently Deleted. Credentials never reach the record: a value written on its label's line
// ("Wi-Fi password: …") is hidden whole, one below its label with the lines it runs to, and keys and tokens of a shape
// the transcript redactor knows are redacted as they are in transcripts. The writing around them stays findable.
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

/** One note whole, or null when Notes no longer has it or it was edited between two pieces of a long note (the next
 *  poll reads the edited note whole). */
export async function readNote(id: string): Promise<Note | null> {
  let note = await executorProgram<Note | null>(READ(id, 0));
  while (note?.more) {
    const next = await executorProgram<Note | null>(READ(id, note.text.length));
    if (next?.id !== note.id || next.modified !== note.modified) return null;
    note = { ...next, text: note.text + next.text };
  }
  return note;
}

// A secret word: the label a password, code or key is written under ("Wi-Fi password", "gym pass", "Door code"), not
// one inside a link or identifier (OAuth's "?code=true"), with up to two words after it ("PIN code").
const WORD = String.raw`(?<![=&?/._])\b(?:pass(?:words?|code|phrase)?|passwd|pwd|pw|pin|code|combo|combination|log-?in|sign-?in|username|user name|secret|(?:api|secret|private|access) key|client[ _-]secret|token|recovery (?:key|code)s?|backup codes?)\b`;
const LABEL = String.raw`${WORD}(?:[ \t]+[\w'’-]+){0,2}?`;
/** A value on its label's line, after a separator ("Passcode: 1357 2468", "gym pass = blue heron") or right after the
 *  label when it holds a digit ("old phone password 908172"), to the end of the line: quotes, spaces and every word of
 *  a passphrase. A price ("Season Pass: $120") or a bare word ("change the router password") is none. */
const INLINE = new RegExp(String.raw`(${LABEL}(?:[ \t]*[:=][ \t]*(?=[^\s$].{3})|[ \t]+(?=[^\s$]*\d)(?=[^\s$]{4})))(.+)$`, "gim");
const HOLDS_WORD = new RegExp(WORD, "i");
const ENDS_IN_LABEL = new RegExp(String.raw`${LABEL}[ \t]*:?[ \t]*$`, "i");
/** A label that names a thing to write about ("Login page:", "Code review:"): what follows is a value only by its look. */
const NAMES_A_THING = /\b(?:code|log-?in|sign-?in)[ \t]+(?:page|screen|flow|form|button|view|tab|menu|modal|section|route|review|snippet|sample|base)s?[ \t]*[:=]?[ \t]*$/i;
/** Starts with a word of four characters or more holding a digit, not a price, or with a link that carries something. */
const LOOKS_SECRET = /^\s*(?:[-*•]\s*)?(?:(?=[^\s$]*\d)[^\s$]{4}|https?:\S*[#?=])/;
const ONE_CODE = /^\s*(?:[-*•]\s*)?(?=\S*\d)\S{4,}\s*$/;
const FILLED = /[^\s\ufffc]/; // not blank, nor only pictures (U+FFFC)
const HIDDEN = "[hidden: password or code]"; // no digest: a four-digit code could be worked out from one

/** The lines of a note, its title first, without the values below labels ("Garage PIN:\n4821", "Door code\n\n80642").
 *  One such value makes the note one that holds credentials, and there any line ending in a label counts: the lines
 *  under it go, to the next blank one. How far a list of codes runs past that cannot be told, so from there on only
 *  writing stays (a line of five words or more with no digit, tab or secret word), and a code alone on a line never. */
function withoutBelow(lines: readonly string[]): readonly string[] {
  const holds = lines.some((line, at) => {
    if (!ENDS_IN_LABEL.test(line)) return false;
    let next = at + 1;
    while (next < lines.length && !FILLED.test(lines[next]!)) next++;
    const below = lines[next] ?? "";
    // a picture under "Pin:" is the map it names
    const named = NAMES_A_THING.test(line) || /\bpin\b/i.test(line) && lines.slice(at + 1, next).some(each => each.includes("\ufffc"));
    return named ? LOOKS_SECRET.test(below) && !/^\s*(?:19|20)\d\d\b/.test(below) : below !== "" && /:\s*$/.test(line) || LOOKS_SECRET.test(below);
  });
  if (!holds) return lines;
  const kept: string[] = [];
  let under = false, value: "next" | "here" | undefined;
  for (const line of lines) {
    if (!FILLED.test(line)) {
      if (value === "here") value = undefined;
      kept.push(line);
      continue;
    }
    const writing = !/[\d\t]/.test(line) && !HOLDS_WORD.test(line) && line.trim().split(/\s+/).length >= 5;
    if (!value && !ONE_CODE.test(line) && (!under || writing)) kept.push(line);
    else if (kept.at(-1) !== HIDDEN) kept.push(HIDDEN);
    if (value === "next") value = "here";
    if (ENDS_IN_LABEL.test(line)) { under = true; value = "next"; }
  }
  return kept;
}

/** The events notes make, as stored. Each note is read for credentials before anything is substituted: values below
 *  their labels go first, then values on their labels' lines, and then the transcript redactor's shapes in one scanner
 *  run. A note's time is when it was last edited; when it was made is in its text and data. NULs (Postgres text refuses
 *  them; a note pasted from a terminal had them between its words) become spaces. */
export async function noteEvents(notes: readonly Note[]): Promise<NewEvent[]> {
  const day = (iso: string) => localTime(Date.parse(iso)).slice(0, 10);
  const inline = (text: string) => text.replace(INLINE, (all, label: string, value: string) => NAMES_A_THING.test(label) && !LOOKS_SECRET.test(value) ? all : label + HIDDEN);
  return redactValue(notes.map(note => {
    const title = (note.title || "(untitled note)").replace(/\u0000/g, " ");
    const lines = note.text.replace(/[\u0000\u00a0]/g, " ").trim().split(/\r\n?|\n/);
    return {
      kind: "apple.note" as const, source: SOURCE, external_id: note.id, at: note.modified, title: inline(title),
      body: `Apple Note in ${note.folder}, created ${day(note.created)}, last edited ${day(note.modified)}${note.shared ? ", shared" : ""}\n\n${
        note.locked ? "(Locked: its text stays in Notes.)" : inline(withoutBelow([title, ...lines]).slice(1).join("\n"))}${note.attachments.length ? `\n\nAttachments: ${note.attachments.join(", ")}` : ""}`,
      data: { folder: note.folder, created: note.created, modified: note.modified, locked: note.locked, shared: note.shared, attachments: note.attachments },
    };
  }));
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
        if (note) notes.push(note); // else deleted since the list (the next poll removes it) or edited (it reads it again)
      }
      for (const event of await noteEvents(notes)) await insertEvent(pool, event, "reroute");
    }
    const missing = [...stored.keys()].filter(id => !listed.has(id));
    for (let start = 0; start < missing.length; start += GONE_BATCH) {
      await removeEvents(pool, SOURCE, await executorProgram<string[]>(GONE(missing.slice(start, start + GONE_BATCH))));
    }
    await cursorOk(pool, SOURCE);
  });
}
