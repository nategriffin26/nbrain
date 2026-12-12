// Gmail through Executor's Gmail app. Instead of a time-window
// query the cursor is Gmail's own history id: each poll lists the messages added since it, reads each (headers and the
// text body) and moves the cursor. The first poll only records where the mailbox is now (start from now).
import type { Pool } from "pg";
import { insertEvent, readCursor, cursorOk, type NewEvent } from "../events/store.js";
import { addresses, guarded, htmlText, tidy } from "./common.js";
import { executorProgram } from "./executor.js";

const SOURCE = "gmail";
// Executor returns at most 64 KB. Page the encoded part, leaving room for the headers, and decode only after reassembly.
const PAGE = 40_000;

export interface Listed { historyId: string; ids: string[]; expired?: boolean }
export interface Mail {
  id: string; threadId: string; labels: string[]; internalDate: string; snippet: string;
  headers: Record<string, string>; encoded: string; html: boolean; charset?: string; more: boolean;
}

const LIST = (start: string) => `
const out = new Set();
let token, historyId = ${JSON.stringify(start)};
try {
  do {
    const page = await call("gmail", "users.history.list", { path: { userId: "me" }, query: { startHistoryId: ${JSON.stringify(start)}, historyTypes: ["messageAdded"], maxResults: 500, ...(token ? { pageToken: token } : {}) } });
    for (const h of page.history ?? []) for (const a of h.messagesAdded ?? []) { const l = a.message.labelIds ?? []; if (!l.includes("DRAFT") && !l.includes("SPAM")) out.add(a.message.id); }
    historyId = page.historyId ?? historyId;
    token = page.nextPageToken;
  } while (token);
} catch (error) {
  if (/\\b404\\b|notFound/i.test(String(error?.message ?? error))) return { historyId: String((await call("gmail", "users.getProfile", { path: { userId: "me" } })).historyId), ids: [], expired: true };
  throw error;
}
return { historyId: String(historyId), ids: [...out] };`;

const READ = (id: string, offset: number) => `
let m;
try { m = await call("gmail", "users.messages.get", { path: { userId: "me", id: ${JSON.stringify(id)} }, query: { format: "full" } }); }
catch (error) { if (/\\b404\\b|notFound/i.test(String(error?.message ?? error))) return null; throw error; }
const mime = (part, type) => {
  if (!part || part.filename) return;
  if (part.mimeType === type && part.body?.data) return part;
  for (const child of part.parts ?? []) { const found = mime(child, type); if (found) return found; }
};
const part = mime(m.payload, "text/plain") ?? mime(m.payload, "text/html");
const data = part?.body?.data ?? "";
const contentType = part?.headers?.find(h => h.name.toLowerCase() === "content-type")?.value ?? "";
const headers = {};
for (const h of m.payload?.headers ?? []) {
  const n = h.name.toLowerCase();
  if (["from", "to", "cc", "subject", "list-unsubscribe"].includes(n)) headers[n] = String(h.value ?? "").slice(0, 1000);
}
return { id: m.id, threadId: m.threadId, labels: m.labelIds ?? [], internalDate: m.internalDate, snippet: m.snippet ?? "", headers,
  encoded: data.slice(${offset}, ${offset + PAGE}), more: data.length > ${offset + PAGE}, html: part?.mimeType === "text/html",
  charset: /charset\\s*=\\s*["']?([^;"'\\s]+)/i.exec(contentType)?.[1] };`;

function decode(mail: Mail): string {
  if (!mail.encoded) return mail.snippet;
  const bytes = Buffer.from(mail.encoded, "base64url");
  let text: string;
  try { text = new TextDecoder(mail.charset).decode(bytes); }
  catch { text = bytes.toString("utf8"); } // unknown charset
  return mail.html ? htmlText(text) : text;
}

/** The event one mail makes. */
export function mailEvent(mail: Mail): NewEvent {
  const text = tidy(decode(mail)).replace(/https?:\/\/[^\s<>]{80,}/g, "<link>");
  const from = mail.headers.from ?? "";
  const sent = mail.labels.includes("SENT");
  const header = `From: ${from}\nTo: ${mail.headers.to ?? ""}${mail.headers.cc ? `\nCc: ${mail.headers.cc}` : ""}`;
  return {
    kind: sent ? "mail.sent" : "mail.received",
    source: SOURCE,
    external_id: mail.id,
    at: Number(mail.internalDate),
    title: (mail.headers.subject || "(no subject)").slice(0, 400),
    body: `${header}\n\n${text}`,
    url: `https://mail.google.com/mail/u/0/#all/${mail.id}`,
    data: {
      from: addresses(from)[0] ?? from, to: addresses(mail.headers.to ?? ""), cc: addresses(mail.headers.cc ?? ""), threadId: mail.threadId,
      labels: mail.labels, ...(mail.headers["list-unsubscribe"] ? { list_unsubscribe: true } : {}), snippet: mail.snippet,
    },
  };
}

export async function pollGmail(pool: Pool): Promise<void> {
  await guarded(pool, SOURCE, async () => {
    const cursor = await readCursor(pool, SOURCE);
    if (cursor === null) {
      const { historyId } = await executorProgram<{ historyId: string }>(`return { historyId: String((await call("gmail", "users.getProfile", { path: { userId: "me" } })).historyId) };`);
      await cursorOk(pool, SOURCE, historyId);
      return;
    }
    const listed = await executorProgram<Listed>(LIST(cursor));
    if (listed.expired) console.warn("gmail: history cursor expired; restarting from the mailbox's current position");
    for (const id of listed.ids) {
      let mail = await executorProgram<Mail | null>(READ(id, 0));
      while (mail?.more) {
        const next = await executorProgram<Mail | null>(READ(id, mail.encoded.length));
        if (!next) { mail = null; break; } // deleted during the read
        mail.encoded += next.encoded;
        mail.more = next.more;
      }
      if (mail) await insertEvent(pool, mailEvent(mail));
    }
    await cursorOk(pool, SOURCE, listed.historyId);
  });
}
