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
interface FakeNote { id: string; name: string; text: string; created: string; modified: string; folder_id?: string; password_protected?: boolean; attachments?: string[]; unlisted?: boolean }

/** A Notes app as Executor's apple-notes answers: newest modified first, `total` and `has_more` on each page, a missing
 *  id refused, Recently Deleted left out of the list. Runs the connector's programs, refusing replies over 64 KB. */
function notesApp(notes: FakeNote[]) {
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

integration("a note's password value never reaches the record; a note left holding a code is private, and a lifted mark stays lifted", async () => {
  const { pool } = await freshDatabase("notes_secret");
  try {
    const notes = [note(1, "Router\nWi-Fi password: correct-horse-battery"), note(2, "Groceries\nmilk, eggs"), note(3, "Door code\n\n80642")];
    notesApp(notes);
    await pollNotes(pool);
    await indexEvents(pool);
    for (const privately of [false, true]) expect((await search(pool, { query: "correct-horse-battery", exact: true, private: privately })).results).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS n FROM brain.events WHERE body LIKE '%correct-horse%'")).rows[0].n).toBe(0);
    expect((await search(pool, { query: "Router", exact: true })).results.map(hit => hit.id)).toEqual(["notes:x-coredata://store/ICNote/p1"]);
    expect((await search(pool, { query: "80642", exact: true })).results).toEqual([]);
    expect((await search(pool, { query: "80642", exact: true, private: true })).results.map(hit => hit.id)).toEqual(["notes:x-coredata://store/ICNote/p3"]);

    await pool.query("DELETE FROM memory.private WHERE target = 'notes:x-coredata://store/ICNote/p3'");
    notes[2] = { ...notes[2]!, text: "Door code\n\n80642\nside gate too", modified: "2026-06-01T12:00:00.000Z" };
    notes[1] = { ...notes[1]!, text: "Groceries\nmilk, eggs\nGarage door PIN code 2580", modified: "2026-06-01T12:05:00.000Z" };
    await pollNotes(pool);
    await indexEvents(pool);
    expect((await search(pool, { query: "side gate", exact: true })).results.map(hit => hit.id)).toEqual(["notes:x-coredata://store/ICNote/p3"]);
    expect((await search(pool, { query: "milk", exact: true })).results).toEqual([]);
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

it("keeps a note findable with its keys and tokens redacted, hides one left holding a password or code, and leaves prose alone", async () => {
  const stored = async (title: string, text: string) => (await noteEvents([{ id: "x-coredata://store/ICNote/p1", title, folder: "Notes", created: "2024-03-01T15:00:00.000Z",
    modified: "2025-01-01T00:00:00.000Z", locked: false, shared: false, attachments: [], text, more: false }]))[0]!;
  // shapes seen in real notes, with made-up values
  for (const [text, value] of [
    ["Use this token to access the HTTP API:\n7012345678:AAH3kz9_0aZqLm2pQx7RtYvWb8NcDeFgHiJ\nKeep your token secure", "AAH3kz9_0aZqLm2pQx7RtYvWb8NcDeFgHiJ"],
    ["xurl auth apps add x --client-secret kT9_zQ2v_Lm4nB8xR1cY7wP3sD6fH0jGa", "kT9_zQ2v_Lm4nB8xR1cY7wP3sD6fH0jGa"],
    ["call it with sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb3dEf6hIj9k for now", "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z"],
    ["Tablet password: maple-7731", "maple-7731"],
  ]) {
    const event = await stored("Setup", text!);
    expect([value, event.body!.includes(value!), event.data!.secret]).toEqual([value, false, false]);
  }
  for (const [title, text] of [
    ["Door code", "Door code\n\n80642"], ["Locker combo", "Locker combo\n\n12-34-56"], ["Work", "Badge ID: 17\nPasscode: 1357/2468"],
    ["List", "Groceries\nold phone password 908172"], ["Homework", "chem quiz, password: blue heron"], ["Sign-in", "Library sign-in\nhttps://example.org/enter#Q7xWv2Lk9pRt3m"],
  ]) expect([title, (await stored(title!, text!)).data!.secret]).toEqual([title, true]);
  for (const [title, text] of [
    ["Router", "Remember to change the router password"], ["Stepper", "Each channel has a STEP pin and a DIR pin 13"], ["Sign in", "https://example.com/authorize?code=true&client_id=4f1c"],
    ["Pi", "the code now uses ssh:host links"], ["Costs", "Season Pass: $120"], ["Pie", "Key lime pie\nlimes 4\nsugar 1 cup"],
  ]) {
    const event = await stored(title!, text!);
    expect([title, event.data!.secret, event.body!.endsWith(text!)]).toEqual([title, false, true]);
  }
});
