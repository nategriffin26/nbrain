export type SessionHarness = "omp" | "claude" | "codex" | "opencode" | "dross";
export type SessionScope = "work" | "life";
export type SessionPartKind = "prompt" | "answer" | "brief" | "tool_call" | "tool_result";

/** Parsed source text is private until it has passed through session redaction. */
export interface SessionPart {
  entry: string;
  ordinal: number;
  at: string | null;
  role: string;
  kind: SessionPartKind;
  tool: string | null;
  scope: SessionScope;
  text: string;
  /** Record ids a tool result names in place of copying them; the part is hidden while any of them is. */
  cites?: string[];
}

export interface SessionTranscript {
  id: string;
  harness: SessionHarness;
  originalPath: string;
  parentId: string | null;
  /** The session a top-level fork was started from: its prompts are still the owner's, but a private mark on that one covers it. */
  forkedFrom?: string | null;
  cwd: string | null;
  project: string | null;
  title: string | null;
  started: string | null;
  ended: string | null;
  scope: SessionScope;
  scratch: boolean;
  /** Message -> runs. Dross messages without text still participate in privacy. */
  chatRuns?: Record<string, string[]>;
  parts: SessionPart[];
}

export interface ArchivedSession {
  transcript: SessionTranscript;
  archivePath: string;
  sourceFingerprint: string;
  sourceBytes: number;
}
