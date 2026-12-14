// A worker launch arrives through omp's editor, with the same user attribution as a typed prompt.
// Recognize the launcher's complete signature, not a heading, project name or the length of the turn.
const REPORT = /\n\n## Report to the originating [^\n]+ thread\n(?:Your bridge address is registered by omp\. )?Send blockers immediately to \S+ on bridge thread \S+/;
const NOTES = /\n\n## How [^\n]+ works \(from [^\n]+ notes\)\n/;
const DECISIONS = "\n\n## Decisions and notes that apply to this work\n";
const SCHEDULED = /^# [^\n]+ owner run \S+\n\nYou are one run of [^\n]+ owner: a standing loop that works toward [^\n]+ outcomes overnight, one fresh worker per run\./;
// A launcher that writes the brief to BRIEF.md in the worker's folder opens the session with this line alone.
const BRIEF_FILE = /^Read BRIEF\.md in this folder and do it\. Follow its finish contract\.$/;

/** On a session's opening message only. The archive retains the full launch, including its instructions. */
export function workerTask(text: string): string | null {
  const report = REPORT.exec(text);
  if (report) {
    const brief = text.slice(0, report.index);
    const notes = NOTES.exec(brief);
    const decisions = brief.lastIndexOf(DECISIONS);
    return brief.slice(0, notes?.index ?? (decisions < 0 ? brief.length : decisions)).trimEnd();
  }
  // Earlier scheduled launches had their own envelope, sometimes inside an attachment or bracketed paste.
  const opening = text.replace(/^(?:<attachment>\n|\x1b\[200~|\^\[\[200~)/, "");
  return SCHEDULED.test(opening) || BRIEF_FILE.test(opening.trim()) ? text : null;
}
