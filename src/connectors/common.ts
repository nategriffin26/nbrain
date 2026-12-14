import { DOMParser } from "linkedom";
import type { Pool } from "pg";
import { cursorFailed } from "../events/store.js";

/** One connector read. A failed read is recorded on the connector's cursor row and read again at the next schedule. */
export async function guarded(pool: Pool, source: string, read: () => Promise<unknown>): Promise<void> {
  try {
    await read();
  } catch (error) {
    console.error(`connector ${source}:`, error);
    await cursorFailed(pool, source, error);
  }
}

/** Every address in a header ("Sam <sam@x.com>, b@y.com"), lowercased. */
export function addresses(header: string): string[] {
  return [...header.matchAll(/(?:"?[^"<,]*?"?\s*)?<([^<>@\s]+@[^<>\s]+)>|([^\s,<>"']+@[^\s,<>"']+)/g)].map(match => (match[1] ?? match[2] ?? "").toLowerCase()).filter(Boolean);
}

export function htmlText(html: string): string {
  const document = new DOMParser().parseFromString(html, "text/html");
  for (const node of document.querySelectorAll("head, style, script, template")) node.remove();
  for (const node of document.querySelectorAll("br, p, div, tr, li, h1, h2, h3, h4, h5, h6, blockquote")) node.append("\n");
  for (const cell of document.querySelectorAll("td, th")) cell.append(" ");
  // Prices set as $27<sup>49</sup> read $27.49.
  for (const sup of document.querySelectorAll("sup")) if (/^\d\d$/.test(sup.textContent ?? "") && /\d$/.test(sup.previousSibling?.textContent ?? "")) sup.prepend(".");
  // An HTML part can be a fragment, with no body element.
  return Array.from(document.childNodes, node => node.nodeType === 8 ? "" : node.textContent).join("").trim();
}

/** Mail's preheader padding (zero-width and soft-hyphen characters), repeated blanks and runs of empty lines, collapsed. */
export function tidy(text: string): string {
  return text
    .replace(/[\u0000\u034f\u00ad\u200b\u200e\u200f\u2060\ufeff]/g, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/ ?\n(?: ?\n)+/g, "\n\n")
    .trim();
}
