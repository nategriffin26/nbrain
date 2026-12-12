// A worker launch arrives through omp's editor, with the same user attribution as a typed prompt.
// Recognize the launcher's complete signature, not a heading, project name or the length of the turn.
const REPORT = /\n\n## Report to the originating [^\n]+ thread\n(?:Your bridge address is registered by omp\. )?Send blockers immediately to \S+ on bridge thread \S+/;
const NOTES = /\n\n## How [^\n]+ works \(from [^\n]+ notes\)\n/;
const DECISIONS = "\n\n## Decisions and notes that apply to this work\n";
const SCHEDULED = /^# [^\n]+ owner run \S+\n\nYou are one run of [^\n]+ owner: a standing loop that works toward [^\n]+ outcomes overnight, one fresh worker per run\./;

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
  return SCHEDULED.test(text.replace(/^(?:<attachment>\n|\x1b\[200~|\^\[\[200~)/, "")) ? text : null;
}
