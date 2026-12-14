// Gmail through Executor's Gmail app. Instead of a time-window
// query the cursor is Gmail's own history id: each poll lists the messages added since it, reads each (headers and the
// text body) and moves the cursor. The first poll only records where the mailbox is now (start from now).
import type { Pool } from "pg";
import { insertEvent, readCursor, cursorOk, type NewEvent } from "../events/store.js";
import { addresses, guarded, htmlText, tidy } from "./common.js";
import { executorProgram } from "./executor.js";

const SOURCE = "gmail";
// Executor returns at most 64 KB. Page the encoded parts, leaving room for the headers, and decode only after reassembly.
const PAGE = 40_000;

export interface Listed { historyId: string; ids: string[]; expired?: boolean }
/** One text part, base64url as Gmail sends it: `encoded` holds what was read so far of its `length` characters. */
export interface Part { encoded: string; length: number; charset: string | null }
export interface Mail {
  id: string; threadId: string; labels: string[]; internalDate: string; snippet: string;
  headers: Record<string, string>; plain: Part | null; html: Part | null;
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

// Both text parts are read: which one carries the mail is decided after decoding (mailText).
const READ = (id: string, plainAt: number, htmlAt: number) => `
let m;
try { m = await call("gmail", "users.messages.get", { path: { userId: "me", id: ${JSON.stringify(id)} }, query: { format: "full" } }); }
catch (error) { if (/\\b404\\b|notFound/i.test(String(error?.message ?? error))) return null; throw error; }
const mime = (part, type) => {
  if (!part || part.filename) return;
  if (part.mimeType === type && part.body?.data) return part;
  for (const child of part.parts ?? []) { const found = mime(child, type); if (found) return found; }
};
let room = ${PAGE};
const page = (type, at) => {
  const part = mime(m.payload, type);
  if (!part) return null;
  const encoded = part.body.data.slice(at, at + room);
  room -= encoded.length;
  const contentType = part.headers?.find(h => h.name.toLowerCase() === "content-type")?.value ?? "";
  return { encoded, length: part.body.data.length, charset: /charset\\s*=\\s*["']?([^;"'\\s]+)/i.exec(contentType)?.[1] ?? null };
};
const headers = {};
for (const h of m.payload?.headers ?? []) {
  const n = h.name.toLowerCase();
  if (["from", "to", "cc", "subject", "list-unsubscribe"].includes(n)) headers[n] = String(h.value ?? "").slice(0, 1000);
}
return { id: m.id, threadId: m.threadId, labels: m.labelIds ?? [], internalDate: m.internalDate, snippet: m.snippet ?? "", headers,
  plain: page("text/plain", ${plainAt}), html: page("text/html", ${htmlAt}) };`;

/** One mail with both text parts whole, or null when it is gone (deleted, also part-way through the read). */
export async function readMail(id: string): Promise<Mail | null> {
  const mail = await executorProgram<Mail | null>(READ(id, 0, 0));
  while (mail && [mail.plain, mail.html].some(part => part && part.encoded.length < part.length)) {
    const next = await executorProgram<Mail | null>(READ(id, mail.plain?.encoded.length ?? 0, mail.html?.encoded.length ?? 0));
    if (!next) return null;
    if (mail.plain) mail.plain.encoded += next.plain?.encoded ?? "";
    if (mail.html) mail.html.encoded += next.html?.encoded ?? "";
  }
  return mail;
}

function decode(part: Part): string {
  const bytes = Buffer.from(part.encoded, "base64url");
  try { return new TextDecoder(part.charset ?? undefined).decode(bytes); }
  catch { return bytes.toString("utf8"); } // unknown charset
}

const words = (text: string) => text.replace(/https?:\/\/\S+/g, "").match(/[\p{L}\p{N}]+/gu)?.length ?? 0;
/** Money figures by value: "$1,850" and "1850.00 USD" are one figure. */
const amounts = (text: string) =>
  new Set(Array.from(text.matchAll(/[$€£]\s?(\d[\d,]*(?:\.\d\d)?)|(\d[\d,]*\.\d\d)\s?(?:USD|EUR|GBP)\b/g), match => Number((match[1] ?? match[2]!).replaceAll(",", "")).toFixed(2)));
/** HTML markup: a tag or a comment, also a tag cut off at the end. */
const MARKUP = /<(?:!--|!doctype\s|[a-z][a-z0-9]*(?:\s[^<>]*)?(?:\/?>|$))/i;

/**
 * The text a mail carries: its plain part (read as HTML when it holds markup), unless the HTML part's text has twice its
 * words or more distinct money figures. Transactional mail often sends only a preheader,
 * or a different summary, as plain text; promotions often put their text in the plain part and pictures in the HTML.
 */
export function mailText(mail: Pick<Mail, "plain" | "html" | "snippet">): string {
  const html = mail.html && htmlText(decode(mail.html));
  if (!mail.plain) return html ?? mail.snippet;
  const raw = decode(mail.plain);
  const plain = MARKUP.test(raw) ? htmlText(raw) : raw;
  if (html === null) return plain;
  return words(html) > 2 * words(plain) || amounts(html).size > amounts(plain).size ? html : plain;
}

/** The event one mail makes. */
export function mailEvent(mail: Mail): NewEvent {
  const text = tidy(mailText(mail)).replace(/https?:\/\/[^\s<>]{80,}/g, "<link>");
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
      const mail = await readMail(id);
      if (mail) await insertEvent(pool, mailEvent(mail));
    }
    await cursorOk(pool, SOURCE, listed.historyId);
  });
}

/** The From/To/Cc lines mailEvent puts first. An import stored none, so bodies are compared without them. */
const HEADER = /^From:[^\n]*\nTo:[^\n]*(?:\nCc:[^\n]*)?(?:\n\n|$)/;
const LINK = /https?:\/\/\S+|<link>/g;

/** What a mail's text read again says beyond the stored text (words, money figures, links, markup it drops), and what of
 *  the stored text it loses (money figures; links, each `<link>` marker counted); undefined when it says nothing more. */
export function compareBodies(fresh: string, stored: string): { says: string; loses: string[] } | undefined {
  const [now, was] = [fresh.replace(HEADER, ""), stored.replace(HEADER, "")];
  if (now === was) return undefined;
  const [had, has] = [amounts(was), amounts(now)];
  const added = [...has].filter(each => !had.has(each));
  const unmarked = MARKUP.test(was.replaceAll("<link>", "")) && !MARKUP.test(now.replaceAll("<link>", ""));
  if (!unmarked && words(now) <= words(was) && added.length === 0) return undefined;
  const [before, after] = [was.match(LINK) ?? [], now.match(LINK) ?? []];
  const unmatched = [...before];
  for (const link of after) { const at = unmatched.indexOf(link); if (at >= 0) unmatched.splice(at, 1); }
  const dropped = [...had].filter(each => !has.has(each));
  return {
    says: [`words ${words(was)} → ${words(now)}`, ...(added.length ? [`adds amounts ${added.join(" ")}`] : []),
      ...(after.length > before.length ? [`links ${before.length} → ${after.length}`] : []), ...(unmarked ? ["drops markup"] : [])].join(", "),
    loses: [...(dropped.length ? [`amounts ${dropped.join(" ")}`] : []), ...(unmatched.length ? [`${unmatched.length} of ${before.length} links`] : [])],
  };
}
