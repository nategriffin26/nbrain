// The library's shape as its readers see it (the library tool, fetch card:…, the weekly digest). Cards live in
// memory.cards (schema.sql); library/cards.ts writes and finds them.
import type { CARD_KINDS } from "../mcp/contract.js";
import type { Result } from "../memory/search.js";
import type { Reach } from "../mcp/types.js";

export type CardKind = (typeof CARD_KINDS)[number];

export interface Card {
  id: string;
  item_id: string;
  kind: CardKind;
  /** The item's title: the post, page or note it was read from. */
  title: string;
  source: string;
  what: string;
  why: string;
  craft?: string;
  projects: string[];
  /** The topics its bookmark is filed under, as fetch opens them (topic:<id>). */
  topics?: string[];
  /** The thing itself (a tool's site, the page a post points at), else the item's own url. */
  url?: string;
  /** Paths under $BRAIN_HOME. */
  screenshot?: string;
  recording?: string;
  at: string;
  strength: "strong" | "weak";
}

/** `reach`: what the caller may read (mcp/types.ts; undefined: every item). Private items never come back. */
export interface FindCards { query: string; kind?: CardKind; project?: string; limit?: number; reach?: Reach }
/** `uncarded`: with no strong card, the strong raw search matches among bookmarks and saves that have no card (search's Result, fetchable by id). */
export interface FoundCards { cards: Card[]; nothing_strong?: true; uncarded?: Result[] }
