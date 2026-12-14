// The owner's work profile in the context repo ($BRAIN_CONTEXT), as library triage reads it to say what a bookmark could
// be for (library/cards.ts). Nothing here writes it: the owner keeps the profile files by hand.
//
// Profile files: markdown with `## Section` headings and one statement per `- ` line, which may end in a comment naming
// its sources and day (`- Plain words, outcome first. <!-- omp:abc123#4 2026-10-22 -->`). The retired curator wrote the
// lines that cite items, and nothing removes such a line once its item is marked private. So triage reads only the owner's
// own lines: no comment, or one whose only source is `owner`. now.md, which the curator also wrote, is not read at all.
import { readFileSync } from "node:fs";
import { CONTEXT } from "../config.js";

/** The profile files that say what a bookmark could be for; how the owner works with agents does not. */
const PROFILE_FILES = ["basics.md", "tastes.md", "goals.md", "projects.md", "outputs.md"];

export interface ProfileLine { file: string; text: string }

const SOURCE = /\s*<!--\s*(.*?)\s*-->\s*$/;
const BULLET = /^\s*[-*]\s+\S/;
const OWNER_ONLY = /^owner(?:\s+\d{4}-\d{2}-\d{2})?$/;
const read = (name: string) => { try { return readFileSync(`${CONTEXT}/${name}`, "utf8"); } catch { return ""; } };

/** Every statement of the profile files the owner wrote, in order, without its comment. */
export function readProfile(): ProfileLine[] {
  return PROFILE_FILES.flatMap(file => read(file).split("\n").flatMap(raw => {
    const comment = SOURCE.exec(raw)?.[1];
    if (!BULLET.test(raw) || (comment && !OWNER_ONLY.test(comment))) return [];
    return [{ file, text: raw.replace(SOURCE, "").replace(/^\s*[-*]\s+/, "").trim() }];
  }));
}
