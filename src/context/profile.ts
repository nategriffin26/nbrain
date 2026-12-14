// The owner's work profile and now.md in the context repo ($BRAIN_CONTEXT), as library triage reads them to say what a
// bookmark could be for (library/cards.ts). Nothing here writes them: the owner keeps the profile files by hand.
//
// Profile files: markdown with `## Section` headings and one statement per `- ` line, which may end in a comment saying
// where it came from (`- Plain words, outcome first. <!-- omp:abc123#4 2026-10-22 -->`); the comment is left out here.
// now.md: `# Now · <day>`, then one `## <name>` block per project with `- ` lines. The block named Life is left out.
import { readFileSync } from "node:fs";
import { CONTEXT } from "../config.js";

/** The profile files that say what a bookmark could be for; how the owner works with agents does not. */
const PROFILE_FILES = ["basics.md", "tastes.md", "goals.md", "projects.md", "outputs.md"];

export interface ProfileLine { file: string; text: string }

const SOURCE = /\s*<!--\s*(.*?)\s*-->\s*$/;
const BULLET = /^\s*[-*]\s+\S/;
const read = (name: string) => { try { return readFileSync(`${CONTEXT}/${name}`, "utf8"); } catch { return ""; } };

/** Every statement of the profile files, in order. */
export function readProfile(): ProfileLine[] {
  return PROFILE_FILES.flatMap(file => read(file).split("\n").filter(raw => BULLET.test(raw))
    .map(raw => ({ file, text: raw.replace(SOURCE, "").replace(/^\s*[-*]\s+/, "").trim() })));
}

export interface NowBlock { name: string; lines: string[] }

/** now.md's work blocks: every block but Life. */
export function readNow(): { day?: string; blocks: NowBlock[] } {
  const text = read("now.md");
  const day = /^#\s+Now\s*·\s*(\d{4}-\d{2}-\d{2})/m.exec(text)?.[1];
  const blocks: NowBlock[] = [];
  let life = false;
  for (const raw of text.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(raw);
    if (heading) {
      life = heading[1]!.toLowerCase() === "life";
      if (!life) blocks.push({ name: heading[1]!, lines: [] });
      continue;
    }
    if (!life && BULLET.test(raw)) blocks.at(-1)?.lines.push(raw.trim());
  }
  return { ...(day ? { day } : {}), blocks };
}
