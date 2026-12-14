import type { Pool } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { indexEvents } from "../memory/events.js";
import { read, search } from "../memory/search.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { executorProgram } from "./executor.js";
import { noteEvents, pollNotes } from "./notes.js";

vi.mock("./executor.js", () => ({ executorProgram: vi.fn() }));
afterEach(() => { restoreFetch(); vi.restoreAllMocks(); });

const integration = it.skipIf(!process.env.TEST_DATABASE_URL);
const NOTES = "folder:notes", BIN = "folder:bin";
// Made-up credentials, joined at runtime so no whole token or key sits in the repo for secret scanners to flag.
const botToken = (last: string) => ["7012345678", "AAH3kz9_0aZqLm2" + "pQx7RtYvWb8NcDeFgHi" + last].join(":");
const projectKey = ["sk", "proj", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z" + "Ab3dEf6hIj9k"].join("-");
interface FakeNote { id: string; name: string; text: string; created: string; modified: string; folder_id?: string; password_protected?: boolean; attachments?: string[]; unlisted?: boolean }

/** A Notes app as Executor's apple-notes answers: newest modified first, `total` and `has_more` on each page, a missing
 *  id refused, Recently Deleted left out of the list. Runs the connector's programs, refusing replies over 64 KB. */
function notesApp(notes: FakeNote[], onRead?: (id: string) => void) {
  const reads: string[] = [];
  fakeModels(({ body }) => embedding(body.text!));
  const call = (_app: string, tool: string, input: { id?: string; limit?: number; offset?: number }) => {
    const live = notes.filter(note => note.folder_id !== BIN && !note.unlisted).sort((a, b) => b.modified.localeCompare(a.modified));
    if (tool === "list_folders") return { folders: [{ id: NOTES, name: "Notes", recently_deleted: false }, { id: BIN, name: "Recently Deleted", recently_deleted: true }] };
    if (tool === "list_notes") {
      const page = live.slice(input.offset!, input.offset! + input.limit!);
      return { total: live.length, has_more: input.offset! + page.length < live.length, notes: page.map(note => ({ id: note.id, name: note.name, folder_id: note.folder_id ?? NOTES, created: note.created, modified: note.modified })) };
    }
    expect(tool).toBe("get_note");
    const note = notes.find(each => each.id === input.id);
    if (!note) throw new Error(`{"content":[{"type":"text","text":"No note with id ${input.id} (-2700)"}],"isError":true}`);
    reads.push(note.id);
    onRead?.(note.id);
    const folder_id = note.folder_id ?? NOTES;
    return { id: note.id, name: note.name, folder: folder_id === BIN ? "Recently Deleted" : "Notes", folder_id, created: note.created, modified: note.modified,
      password_protected: note.password_protected === true, shared: false, attachments: note.attachments ?? [], ...(note.password_protected ? {} : { text: note.text }) };
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  vi.mocked(executorProgram).mockImplementation(async code => {
    const json = JSON.stringify(await new AsyncFunction("call", code)(call));
    if (Buffer.byteLength(json) > 64_000) throw new Error("Executor return value too large");
    return JSON.parse(json);
  });
  return reads;
}

const note = (n: number, text: string, extra: Partial<FakeNote> = {}): FakeNote =>
  ({ id: `x-coredata://store/ICNote/p${n}`, name: text.split("\n")[0]!, text, created: "2024-03-01T15:00:00.000Z", modified: new Date(Date.UTC(2025, 0, 1) + n * 60_000).toISOString(), ...extra });
const items = async (pool: Pool) => (await pool.query<{ id: string }>("SELECT id FROM memory.items WHERE source = 'notes' ORDER BY id")).rows.map(row => row.id);

integration("an edited note replaces its item, and a deleted one leaves the record while Notes still lists the rest", async () => {
  const { pool } = await freshDatabase("notes_edit");
  try {
    const notes = [note(1, "Packing list\npassport, charger"), note(2, "Gate code ideas for the shed"), note(3, "Vault", { password_protected: true }),
      ...Array.from({ length: 230 }, (_, i) => note(10 + i, `Idea ${i}\nsomething to try`))];
    const reads = notesApp(notes);
    await pollNotes(pool);
    await indexEvents(pool);
    expect(await items(pool)).toHaveLength(233);
    const packing = await read(pool, "notes:x-coredata://store/ICNote/p1");
    expect(packing.text).toContain("passport, charger");
    expect(packing.text).toContain("created 2024-03-01");
    expect(new Date(packing.date as Date).toISOString()).toBe(notes[0]!.modified);
    expect(packing.from).toBe("Alex");
    expect((await read(pool, "notes:x-coredata://store/ICNote/p3")).text).toContain("Locked");

    reads.length = 0;
    notes[0] = { ...notes[0]!, text: "Packing list\npassport, charger, adapter", modified: "2026-06-01T12:00:00.000Z" };
    await pollNotes(pool);
    await indexEvents(pool);
    expect(reads).toEqual(["x-coredata://store/ICNote/p1"]);
    expect((await search(pool, { query: "adapter", exact: true })).results.map(hit => hit.id)).toEqual(["notes:x-coredata://store/ICNote/p1"]);
    expect((await pool.query("SELECT count(*)::int AS n, max(at) AS at FROM memory.items WHERE id = 'notes:x-coredata://store/ICNote/p1'")).rows[0]).toEqual({ n: 1, at: new Date("2026-06-01T12:00:00.000Z") });

    notes[0] = { ...notes[0]!, folder_id: BIN };
    notes.splice(1, 1);
    await pollNotes(pool);
    await indexEvents(pool);
    expect((await search(pool, { query: "adapter", exact: true })).results).toEqual([]);
    expect(await items(pool)).toHaveLength(231);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE source = 'notes'")).rows[0].n).toBe(231);
  } finally { await pool.end(); }
}, 60_000);

integration("a note the list misses while Notes still holds it stays in the record", async () => {
  const { pool } = await freshDatabase("notes_unlisted");
  try {
    const notes = [note(1, "Birthday gift list\nbooks"), note(2, "Trip budget\nflights")];
    notesApp(notes);
    await pollNotes(pool);
    notes[0]!.unlisted = true;
    await pollNotes(pool);
    await indexEvents(pool);
    expect(await items(pool)).toEqual(["notes:x-coredata://store/ICNote/p1", "notes:x-coredata://store/ICNote/p2"]);
  } finally { await pool.end(); }
});

integration("bug: credential variants were searchable; values go whole, a value below its label keeps the note to its title, and nothing is marked private", async () => {
  const { pool } = await freshDatabase("notes_secret");
  try {
    notesApp([note(1, "Router\nWi-Fi password: correct horse battery staple"), note(2, "Groceries\nmilk, eggs"), note(3, "Garage\nside door PIN:\n4821"),
      note(4, 'Deploy\nrun it with --secret "kT9 zQ2v Lm4n" today'), note(5, `Bot\n${botToken("-")}\nkeep it safe`),
      note(6, "Door code\n\n80642")]);
    await pollNotes(pool);
    await indexEvents(pool);
    for (const value of ["battery staple", "staple", "4821", "kT9 zQ2v", "Lm4n", "AAH3kz9", "80642"]) {
      for (const privately of [false, true]) expect([value, privately, (await search(pool, { query: value, exact: true, private: privately })).results]).toEqual([value, privately, []]);
      expect([value, (await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE strpos(title || body, $1) > 0", [value])).rows[0].n]).toEqual([value, 0]);
    }
    const found = async (query: string) => (await search(pool, { query, exact: true })).results.map(hit => hit.id);
    expect(await found("Wi-Fi password")).toEqual(["notes:x-coredata://store/ICNote/p1"]);
    expect(await found("Garage")).toEqual(["notes:x-coredata://store/ICNote/p3"]);
    expect(await found("side door")).toEqual([]);
    expect(await found("keep it safe")).toEqual(["notes:x-coredata://store/ICNote/p5"]);
    expect(await found("milk")).toEqual(["notes:x-coredata://store/ICNote/p2"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM memory.private")).rows[0].n).toBe(0);
  } finally { await pool.end(); }
});

integration("bug: a long note edited between two pieces was kept with the old start under the new time; it is read whole at the next poll", async () => {
  const { pool } = await freshDatabase("notes_torn");
  try {
    const text = (word: string) => `Journal\n${Array.from({ length: 2000 }, (_, i) => `Day ${i}: ${word}`).join("\n")}`;
    const notes = [note(1, text("before"))];
    let pieces = 0;
    notesApp(notes, () => { if (++pieces === 1) notes[0] = { ...notes[0]!, text: text("after"), modified: "2026-06-01T12:00:00.000Z" }; });
    await pollNotes(pool);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events")).rows[0].n).toBe(0);
    await pollNotes(pool);
    const { rows } = await pool.query("SELECT at, body FROM brain.events");
    expect(rows.map(row => [row.at.toISOString(), row.body.includes("before"), row.body.endsWith("Day 1999: after")])).toEqual([["2026-06-01T12:00:00.000Z", false, true]]);
  } finally { await pool.end(); }
});

integration("a long note arrives whole across Executor's 64 KB replies, and one holding NUL characters is kept", async () => {
  const { pool } = await freshDatabase("notes_long");
  try {
    const text = `Journal\n${Array.from({ length: 4000 }, (_, i) => `Day ${i}: café ☕ notes`).join("\n")}\nthe last line`;
    // a note pasted from a terminal can carry NULs, which Postgres text refuses
    notesApp([note(1, text), note(2, "Rollout\n\u0000\u0000implementation\u0000plan")]);
    await pollNotes(pool);
    const { rows } = await pool.query<{ body: string }>("SELECT body FROM brain.events WHERE source = 'notes' ORDER BY external_id");
    expect(rows[0]!.body.endsWith(`${text.slice(-2000)}`)).toBe(true);
    expect(rows[1]!.body).toMatch(/implementation ?plan$/);
  } finally { await pool.end(); }
});

it("redacts keys, tokens and values on their labels' lines whole, keeps a note with a value below its label to its title, and leaves prose alone", async () => {
  const stored = async (title: string, text: string) => (await noteEvents([{ id: "x-coredata://store/ICNote/p1", title, folder: "Notes", created: "2024-03-01T15:00:00.000Z",
    modified: "2025-01-01T00:00:00.000Z", locked: false, shared: false, attachments: [], text, more: false }]))[0]!;
  // shapes seen in real notes, with made-up values
  for (const [text, value] of [
    [`Use this token to access the HTTP API:\n${botToken("J")}\nKeep your token secure`, botToken("J").split(":")[1]],
    ["xurl auth apps add x --client-secret kT9_zQ2v_Lm4nB8xR1cY7wP3sD6fH0jGa", "kT9_zQ2v_Lm4nB8xR1cY7wP3sD6fH0jGa"],
    [`call it with ${projectKey} for now`, "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z"],
    ["Tablet password: maple-7731", "maple-7731"], ["Badge ID: 17\nPasscode: 1357/2468", "1357/2468"], ["Groceries\nold phone password 908172", "908172"],
    ["chem quiz, password: blue heron", "heron"], ['gym pass = "blue heron 7"', "heron"], ["Garage door PIN code 2580", "2580"],
  ]) {
    const event = await stored("Setup", text!);
    expect([value, event.body!.includes(value!), event.data!.withheld]).toEqual([value, false, false]);
  }
  for (const [title, text] of [
    ["Door code", "Door code\n\n80642"], ["Locker combo", "Locker combo\n\n12-34-56"], ["Sign-in", "Library sign-in\nhttps://example.org/enter#Q7xWv2Lk9pRt3m"],
    ["Garage", "Garage\nside door PIN:\n4821"], ["Wi-Fi", "Wi-Fi password:\ncorrect horse battery staple"],
  ]) {
    const event = await stored(title!, text!);
    expect([title, event.data!.withheld, event.body!.split("\n\n").at(-1)]).toEqual([title, true, "(It holds a password or code below its label: the text stays in Notes.)"]);
  }
  for (const [title, text] of [
    ["Router", "Remember to change the router password"], ["Stepper", "Each channel has a STEP pin and a DIR pin 13"], ["Sign in", "https://example.com/authorize?code=true&client_id=4f1c"],
    ["Pi", "the code now uses ssh:host links"], ["Costs", "Season Pass: $120"], ["Pie", "Key lime pie\nlimes 4\nsugar 1 cup"],
  ]) {
    const event = await stored(title!, text!);
    expect([title, event.data!.withheld, event.body!.endsWith(text!)]).toEqual([title, false, true]);
  }
});
