import { afterEach, expect, it, vi } from "vitest";
import { cursorOk, readCursor } from "../events/store.js";
import { indexEvents } from "../memory/events.js";
import { read, search } from "../memory/search.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { executorProgram } from "./executor.js";
import { htmlText } from "./common.js";
import { pollGmail, repairMail } from "./gmail.js";
import { pollMessages } from "./messages.js";
import { pollCalendar } from "./calendar.js";

vi.mock("./executor.js", () => ({ executorProgram: vi.fn() }));
afterEach(() => { restoreFetch(); vi.restoreAllMocks(); });

// Run the actual connector programs with local app replies. Executor cannot return more than 64 KB.
function inbox<T>(call: (app: string, tool: string, input: T) => unknown) {
  fakeModels(({ body }) => embedding(body.text!));
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  vi.mocked(executorProgram).mockImplementation(async code => {
    const result = await new AsyncFunction("call", code)(call);
    const json = JSON.stringify(result);
    if (Buffer.byteLength(json) > 64_000) throw new Error("Executor return value too large");
    return JSON.parse(json);
  });
}

const integration = it.skipIf(!process.env.TEST_DATABASE_URL);
const hour = 3_600_000;
const time = (hours: number) => new Date(Date.UTC(2026, 0, 1) + hours * hour).toISOString();

integration("a picture with no caption is searchable without copying its file path", async () => {
  const { pool } = await freshDatabase("picture");
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(time(10)));
    await cursorOk(pool, "imessage", JSON.stringify({ after: time(9), rescanned_at: Date.now() }));
    inbox<{ attachments?: boolean }>((_, tool, input) => tool === "list_chats" ? { chats: [{ id: 1, last_message_at: time(9) }] } : {
      messages: [{ id: 12, created_at: time(9), text: "\ufffc", sender: "friend", is_from_me: false,
        attachments: input.attachments ? [{ mime_type: "image/png", original_path: "/home/private.png" }] : [] }],
    });
    await pollMessages(pool);
    await indexEvents(pool);
    const { results } = await search(pool, { exact: true, query: "image/png" });
    expect(results.map(hit => hit.id)).toEqual(["imessage:12"]);
    expect((await read(pool, "imessage:12")).text).toContain("image/png");
    const { rows } = await pool.query("SELECT body, data FROM brain.events WHERE source='imessage'");
    expect(JSON.stringify(rows)).not.toContain("private.png");
  } finally { await pool.end(); }
});

integration("an hourly rescan adds and removes the reaction on an already indexed text", async () => {
  const { pool } = await freshDatabase("tapback");
  try {
    await cursorOk(pool, "imessage", JSON.stringify({ after: time(9), rescanned_at: Date.parse(time(10)) }));
    const clock = vi.spyOn(Date, "now");
    inbox<{ start: string; attachments?: boolean }>((_, tool, input) => tool === "list_chats" ? { chats: [{ id: 1, last_message_at: time(9) }] } : {
      messages: Date.parse(input.start) <= Date.parse(time(9)) ? [{ id: 13, created_at: time(9), text: "At the gate", is_from_me: true,
        reactions: input.attachments && Date.now() === Date.parse(time(11)) ? [{ type: "love", sender: "friend", is_from_me: false, created_at: time(10) }] : [] }] : [],
    });
    for (const h of [10, 11, 12]) {
      clock.mockReturnValue(Date.parse(time(h)));
      await pollMessages(pool);
      await indexEvents(pool);
      const item = await read(pool, "imessage:13");
      expect(item.text).toContain("At the gate");
      if (h === 11) expect(item.text).toMatch(/friend.*love/);
      else expect(item.text).toBe("At the gate");
      const { rows } = await pool.query("SELECT text FROM memory.chunks WHERE item_id='imessage:13'");
      expect(rows.map(row => row.text)).toEqual([item.text]);
    }
  } finally { await pool.end(); }
});

integration("a busy thread fits across bridge replies and attributes the owner's reaction to the owner", async () => {
  const { pool } = await freshDatabase("busy_chat");
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(time(48)));
    await cursorOk(pool, "imessage", JSON.stringify({ after: time(0), rescanned_at: Date.parse(time(0)) }));
    const messages = Array.from({ length: 60 }, (_, i) => ({
      id: 100 - i, created_at: time(46 - i / 2), text: "Long reply. ".repeat(90),
      sender: "friend", is_from_me: false,
      reactions: [{ type: "love", sender: "owner", is_from_me: true, created_at: time(47) }],
    }));
    inbox<{ end: string; limit: number }>((_, tool, input) => tool === "list_chats"
      ? { chats: [{ id: 1, last_message_at: time(46) }] }
      : { messages: messages.filter(m => m.created_at < input.end).slice(0, input.limit) });
    await pollMessages(pool);
    const { rows } = await pool.query("SELECT external_id, body FROM brain.events WHERE kind = 'text.received'");
    expect(rows).toHaveLength(messages.length);
    expect(rows.find(r => r.external_id === "41").body).toContain("Reaction by Alex: love");
  } finally { await pool.end(); }
});

integration("a rescan after a three-day outage starts at the cursor, not two days ago", async () => {
  const { pool } = await freshDatabase("gap");
  try {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse(time(72)));
    await cursorOk(pool, "imessage", JSON.stringify({ after: time(0), rescanned_at: Date.parse(time(0)) }));
    inbox((_, tool) => tool === "list_chats" ? { chats: [{ id: 1, last_message_at: time(1) }] } : {
      messages: [{ id: 14, created_at: time(1), text: "New address", is_from_me: false }],
    });
    await pollMessages(pool);
    await indexEvents(pool);
    expect((await read(pool, "imessage:14")).text).toBe("New address");
  } finally { await pool.end(); }
});

integration("an all-day event runs through its last day, and its notes show once", async () => {
  const { pool } = await freshDatabase("allday");
  try {
    // Apple Calendar names an all-day event's last day, ending at 23:59:59 local.
    inbox(() => ({ event_count: 2, events: [
      { id: "trip", title: "Lake trip", calendar: "Family", notes: "Bring the cooler", is_all_day: true,
        start_date: "2026-12-11T06:00:00Z", start_date_local: "2026-12-11T00:00:00", end_date: "2026-12-13T05:59:59Z", end_date_local: "2026-12-12T23:59:59" },
      { id: "holiday", title: "Office closed", calendar: "Family", is_all_day: true,
        start_date: "2026-12-25T06:00:00Z", start_date_local: "2026-12-25T00:00:00", end_date: "2026-12-26T05:59:59Z", end_date_local: "2026-12-25T23:59:59" },
    ] }));
    await pollCalendar(pool);
    await indexEvents(pool);
    const { rows } = await pool.query("SELECT at, meta->>'end' AS end, body FROM memory.items WHERE source = 'calendar' ORDER BY at");
    expect(rows.map(row => [row.at.toISOString(), row.end])).toEqual([
      ["2026-12-11T06:00:00.000Z", "2026-12-13T06:00:00.000Z"],
      ["2026-12-25T06:00:00.000Z", "2026-12-26T06:00:00.000Z"],
    ]);
    expect(rows[0].body).toContain("2026-12-11 to 2026-12-12, all day");
    expect(rows[0].body.split("Bring the cooler")).toHaveLength(2);
  } finally { await pool.end(); }
});

integration("Gmail keeps the ends of long text and HTML parts across Executor replies", async () => {
  const { pool } = await freshDatabase("mail");
  try {
    await cursorOk(pool, "gmail", "100");
    const cases = [
      { mimeType: "text/plain", text: "ñ".repeat(10_499) + " Final boarding time" },
      { mimeType: "text/html", text: `<html><head><style>${".x{color:red}".repeat(7_000)}</style></head><body><p>Final room number</p></body></html>` },
    ];
    inbox<{ path: { id: string } }>((_, tool, input) => {
      if (tool === "users.history.list") return { historyId: "200", history: [{ messagesAdded: cases.map((_, id) => ({ message: { id: String(id) } })) }] };
      const { id } = input.path;
      const { mimeType, text } = cases[Number(id)]!;
      return { id, threadId: id, internalDate: String(Date.parse(time(1))), payload: { mimeType, body: { data: Buffer.from(text).toString("base64url") } } };
    });
    await pollGmail(pool);
    await indexEvents(pool);
    expect(await readCursor(pool, "gmail")).toBe("200");
    const { rows } = await pool.query("SELECT item_id FROM memory.chunks WHERE text LIKE '%Final %' ORDER BY item_id");
    expect(rows.map(row => row.item_id)).toEqual(["gmail:0", "gmail:1"]);
    const result = await pool.query("SELECT body FROM memory.items ORDER BY id");
    expect(result.rows[0].body.endsWith(cases[0]!.text)).toBe(true);
    expect(result.rows[1].body.split("\n\n").at(-1)).toBe("Final room number");
  } finally { await pool.end(); }
});

integration("Gmail stores the part that carries the mail, not a preheader stub, a picture-only HTML part or HTML sent as plain text", async () => {
  const { pool } = await freshDatabase("parts");
  try {
    await cursorOk(pool, "gmail", "100");
    const base64 = (text: string) => Buffer.from(text).toString("base64url");
    const style = `<style>${".mj-column-per-100{width:100%}".repeat(2_000)}</style>`;
    const mails: Record<string, [plain: string, html: string]> = {
      // A budgeting app's alert: the plain part is the greeting alone; the transaction, after a long style sheet, is only in the HTML.
      review: ["Hi Alex,\r\n\r\nYou have 1 transaction that needs to be reviewed.\r\n\r\nThe Team\r\nsupport@example.com\r\n",
        `<!DOCTYPE html><html><head>${style}</head><body><p>Hi Alex,</p><p>You have 1 transaction that needs to be reviewed.</p><table><tr><td>Corner Coffee Roasters</td><td>Uncategorized</td><td>April 11</td><td>$23.40</td></tr></table><p>The Team</p></body></html>`],
      // A broker's notice whose text/plain part is the HTML source.
      statement: [`<!doctype html><html><head>${style}</head><body><p>Your account statements are ready.</p></body></html>`,
        `<!doctype html><html><head>${style}</head><body><p>Your account statements are ready.</p></body></html>`],
      // A receipt whose plain part is whole keeps it, links included.
      receipt: ["Receipt from Example Labs $10.00 Paid September 14, 2026\r\nDownload receipt (https://pay.example.com/r/1)\r\nThanks for your business.",
        "<html><body><p>Receipt from Example Labs</p><p>$10.00</p><p>Paid September 14, 2026</p><p><a href=\"https://pay.example.com/r/1\">Download receipt</a></p><p>Thanks for your business.</p></body></html>"],
      // A store's promotion: its plain part lists the deals after a stray Outlook comment; its HTML part is pictures under a headline.
      deals: ["<!--[if mso]><table><tr><td><![endif]-->\r\nGift finds under $25: https://shop.example.com/g\r\nDesk lamp $19.99\r\nWool socks $12.50\r\nCoffee grinder $34.00",
        "<html><body><p>Gifts under $50</p><img alt=\"Desk lamp\" src=\"https://img.example.com/1.png\"><img alt=\"Wool socks\" src=\"https://img.example.com/2.png\"></body></html>"],
    };
    inbox<{ path: { id: string } }>((_, tool, input) => {
      if (tool === "users.history.list") return { historyId: "200", history: [{ messagesAdded: Object.keys(mails).map(id => ({ message: { id } })) }] };
      const { id } = input.path;
      const [plain, html] = mails[id]!;
      return { id, threadId: id, internalDate: String(Date.parse(time(1))), payload: { mimeType: "multipart/alternative", parts: [
        { mimeType: "text/plain", body: { data: base64(plain) } }, { mimeType: "text/html", body: { data: base64(html) } },
      ] } };
    });
    await pollGmail(pool);
    await indexEvents(pool);
    const text = async (id: string) => (await read(pool, `gmail:${id}`)).text;
    expect(await text("review")).toMatch(/Corner Coffee Roasters\s+Uncategorized\s+April 11\s+\$23\.40/);
    expect(await text("statement")).toContain("Your account statements are ready.");
    expect(await text("statement")).not.toMatch(/doctype|mj-column/);
    expect(await text("receipt")).toContain("Download receipt (https://pay.example.com/r/1)");
    expect(await text("deals")).toMatch(/Gift finds under \$25: https:\/\/shop\.example\.com\/g\s+Desk lamp \$19\.99/);
    expect(await text("deals")).not.toContain("[if mso]");
  } finally { await pool.end(); }
});

it("reads a price set with superscript cents as dollars and cents, and a footnote as a footnote", () => {
  expect(htmlText("<p>Quantity: 1 <sup>$</sup>27<sup>49</sup></p><p>Earn 3x points<sup>12</sup></p>")).toBe("Quantity: 1 $27.49\nEarn 3x points12");
});

integration("a text attachment does not replace an HTML message in its declared encoding", async () => {
  const { pool } = await freshDatabase("inline");
  try {
    await cursorOk(pool, "gmail", "100");
    inbox((_, tool) => tool === "users.history.list" ? {
      historyId: "200", history: [{ messagesAdded: [{ message: { id: "menu" } }] }],
    } : {
      id: "menu", threadId: "t", internalDate: String(Date.parse(time(1))),
      payload: { parts: [
        { mimeType: "text/plain", filename: "receipt.txt", body: { data: Buffer.from("unrelated").toString("base64url") } },
        { mimeType: "text/html", headers: [{ name: "Content-Type", value: "text/html; charset=iso-8859-1" }],
          body: { data: Buffer.from("<table><tr><td>Café</td><td>Cr&#xE8;me</td></tr></table>", "latin1").toString("base64url") } },
      ] },
    });
    await pollGmail(pool);
    await indexEvents(pool);
    expect((await read(pool, "gmail:menu")).text).toContain("Café Crème");
  } finally { await pool.end(); }
});

integration("repair-mail rewrites stored mail only where the body read again says more, and only when applied", async () => {
  const { pool } = await freshDatabase("repair");
  try {
    const base64 = (text: string) => Buffer.from(text).toString("base64url");
    const html = (body: string) => ({ mimeType: "text/html", body: { data: base64(`<html><body>${body}</body></html>`) } });
    const gmail: Record<string, object> = {
      same: { mimeType: "text/plain", body: { data: base64("Lunch on Friday works.") } },
      stub: { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: base64("You have 1 transaction that needs to be reviewed.") } },
        html("<p>You have 1 transaction that needs to be reviewed.</p><table><tr><td>Corner Coffee Roasters</td><td>$23.40</td></tr></table>")] },
      cut: html("<p>Payment reminder</p><table><tr><td>Due date</td><td>Nov 8, 2026</td></tr><tr><td>Minimum payment due</td><td>$40.00</td></tr></table>"),
      imported: { mimeType: "text/plain", body: { data: base64("Your table for two is confirmed for Saturday at 7 PM.") } },
    };
    inbox<{ path: { id: string } }>((_, tool, input) => {
      if (tool === "users.history.list") return { historyId: "200", history: [{ messagesAdded: [{ message: { id: "same" } }] }] };
      const { id } = input.path;
      if (!(id in gmail)) throw new Error("HTTP 404 notFound");
      return { id, threadId: id, internalDate: String(Date.parse(time(1))), payload: { ...gmail[id], headers: [{ name: "From", value: "Sender <sender@example.com>" }] } };
    });
    await cursorOk(pool, "gmail", "100");
    await pollGmail(pool);
    // What older readers kept: the plain stub, an HTML body cut inside a tag, an import without headers, and mail since deleted.
    await pool.query(`INSERT INTO brain.events (kind, source, external_id, at, title, body, data, route) VALUES
      ('mail.received', 'gmail', 'stub', $1, 'Review', E'From: Sender <sender@example.com>\nTo: \n\nYou have 1 transaction that needs to be reviewed.', '{}', 'drop'),
      ('mail.received', 'gmail', 'cut', $1, 'Reminder', E'From: Sender <sender@example.com>\nTo: \n\nPayment reminder\n\nDue date\n\n <td style="vertical-align: top; font-size:', '{}', 'drop'),
      ('mail.received', 'gmail', 'deleted', $1, 'Gone', E'From: Sender <sender@example.com>\nTo: \n\nOld news', '{}', 'drop')`, [time(1)]);
    await indexEvents(pool);
    await pool.query(`INSERT INTO memory.items (id, source, kind, ext_id, at, body, hash, origin) VALUES ('gmail:imported', 'gmail', 'message', 'imported', $1, 'Your table for two', 'old', 'context')`, [time(1)]);
    const bodies = async () => Object.fromEntries((await pool.query("SELECT ext_id, body FROM memory.items ORDER BY ext_id")).rows.map(row => [row.ext_id, row.body]));
    const before = await bodies();

    const lines: string[] = [];
    expect(await repairMail(pool, { apply: false }, line => lines.push(line))).toEqual({ read: 5, gone: 1, richer: 3 });
    expect(lines.map(line => line.split(" ")[0]).sort()).toEqual(["gmail:cut", "gmail:imported", "gmail:stub"]);
    expect(lines.find(line => line.startsWith("gmail:cut"))).toMatch(/adds amounts 40\.00.*drops markup/);
    await indexEvents(pool);
    expect(await bodies()).toEqual(before);

    expect((await repairMail(pool, { apply: true }, () => {})).richer).toBe(3);
    await indexEvents(pool);
    const after = await bodies();
    expect(after.stub).toMatch(/Corner Coffee Roasters\s+\$23\.40/);
    expect(after.cut).toMatch(/Minimum payment due\s+\$40\.00/);
    expect(after.cut).not.toContain("<td");
    expect(after.imported).toBe("From: Sender <sender@example.com>\nTo:\n\nYour table for two is confirmed for Saturday at 7 PM.");
    expect([after.same, after.deleted]).toEqual([before.same, before.deleted]);
    expect((await repairMail(pool, { apply: false }, () => {})).richer).toBe(0);
  } finally { await pool.end(); }
});
