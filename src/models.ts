// The brain's model calls (records extraction, library cards and capture enrichment, bookmark topics, image descriptions) go to an
// OpenAI-compatible chat endpoint: LLM_URLS, tried in order (the next when one can't be reached), with the key in
// LLM_API_KEY or the file LLM_API_KEY_FILE. Each call names its role; the role's model and thinking come from
// brain.model_roles when a row exists, else MODEL_<ROLE> ("model" or "model@thinking"), else the seed. memory-mcp never
// holds DATABASE_URL (bin/run-memory-mcp.sh), so a role it calls (reading, when save hydrates an X post) comes from
// MODEL_<ROLE> or the seed.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { BRAND } from "./config.js";

type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export const ROLE_SEEDS = {
  reading: { model: "anthropic/claude-haiku-5-5", thinking: "off" },
  // library cards and saved-page enrichment: Haiku skipped 901 of 2,590 bookmarks, so new cards are written on Sonnet
  cards: { model: "anthropic/claude-sonnet-5-5", thinking: "off" },
  extraction: { model: "anthropic/claude-haiku-5-5", thinking: "off" },
  topics: { model: "anthropic/claude-sonnet-5-6", thinking: "off" },
  // the watcher (watch/decide.ts): scout writes searches and names items that might matter, on every moment; notes reads only
  // those, decides whether to interrupt and writes the note; outcome says afterwards what the agent did with it. A scout that
  // reasons before it answers reads better here: DeepSeek kept 40 of 50 useful moments while passing 38% of them on.
  scout: { model: "deepseek/deepseek-v4.1-flash", thinking: "off" },
  notes: { model: "anthropic/claude-sonnet-5-6", thinking: "low" },
  outcome: { model: "anthropic/claude-sonnet-5-6", thinking: "low" },
} satisfies Record<string, { model: string; thinking: Thinking }>;
export type Role = keyof typeof ROLE_SEEDS;
type Choice = { model: string; thinking: Thinking };

let pool: pg.Pool | undefined;

function rolePool(): pg.Pool {
  const made = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
  // unheard, a lost connection is an uncaught error, which ends the process that asked
  made.on("error", error => console.error("model roles:", error.message));
  return made;
}

/** A role's current model and thinking. */
export async function roleChoice(role: Role): Promise<Choice> {
  if (process.env.DATABASE_URL) {
    pool ??= rolePool();
    const row = (await pool.query<Choice>("SELECT model, thinking FROM brain.model_roles WHERE role=$1", [role])).rows[0];
    if (row) return row;
  }
  const [model, thinking] = (process.env[`MODEL_${role.toUpperCase()}`] ?? "").split("@");
  return model ? { model, thinking: (thinking as Thinking | undefined) ?? "off" } : ROLE_SEEDS[role];
}

export type ContentPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  /** Text, or text and images (an `image_url` is an https link or a base64 `data:` URL; the model must take images). */
  content: string | ContentPart[];
}

const gateways = (process.env.LLM_URLS ?? "http://127.0.0.1:4000").split(",").map(url => url.trim()).filter(Boolean);
const apiKey = () => process.env.LLM_API_KEY ?? (process.env.LLM_API_KEY_FILE ? readFileSync(process.env.LLM_API_KEY_FILE, "utf8").trim() : "");

/** The model's provider refused this prompt: about what was asked, where any other failure is about the endpoint. The
 *  gateway passes a refusal on as an upstream error whose message begins "Refusal". */
export class RefusalError extends Error {}

/** What one call read and wrote, in tokens. */
export interface Usage { model: string; input: number; cached: number; output: number }

/** Models whose providers train on what they are sent, from the JSON file TRAINS_ON_INPUTS names ({"models": ["provider/id", …]}).
 *  None of the brain's calls go to one, whatever a role is set to; a list that is named and can't be read stops them all. */
function refuseTraining(model: string): void {
  const file = process.env.TRAINS_ON_INPUTS;
  if (!file) return;
  const { models } = JSON.parse(readFileSync(file, "utf8")) as { models: string[] };
  if (models.some(listed => listed === model || model.endsWith(`/${listed}`) || listed.endsWith(`/${model}`))) throw new Error(`${model} trains on what it is sent; choose another model for this role`);
}

/** One completion on a role's current model; returns the assistant text. `session` keeps one conversation's cache warm on
 *  one account; `signal` ends a call its caller stopped waiting for; `used` hears what the call spent. */
export async function complete(input: { role: Role; origin?: "nate" | "dross" | "routine" | "worker" | "test" | "replay"; job_id?: string; messages: ChatMessage[]; session?: string; maxTokens?: number; signal?: AbortSignal; used?: (usage: Usage) => void }): Promise<string> {
  const { model, thinking } = await roleChoice(input.role);
  refuseTraining(model);
  const sandbox = process.env.BRAIN_USAGE_ORIGIN;
  const origin = sandbox === "test" || sandbox === "replay" ? sandbox : input.origin ?? "routine";
  const app = `${BRAND}.${origin}.${input.role}.${(input.job_id || randomUUID()).replace(/[^\w:+-]/g, "_")}`;
  const body = JSON.stringify({
    model,
    messages: input.messages,
    max_tokens: input.maxTokens ?? 4096,
    ...(thinking === "off" ? {} : { reasoning_effort: thinking }),
    ...(input.session ? { user: input.session } : {}),
  });
  let lastError: unknown;
  for (const gateway of gateways) {
    let response: Response;
    try {
      response = await fetch(`${gateway}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey()}`,
          "x-omp-app": app,
          ...(input.session ? { "x-session-id": input.session } : {}),
        },
        body,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      lastError = error;
      continue;
    }
    if (!response.ok) {
      const reply = await response.text();
      const Failure = /"message":\s*"Refusal\b/.test(reply) ? RefusalError : Error;
      throw new Failure(`model endpoint ${gateway}: ${response.status} ${reply}`);
    }
    const json = (await response.json()) as { choices?: { message: { content: string | null }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } };
    input.used?.({ model, input: json.usage?.prompt_tokens ?? 0, cached: json.usage?.prompt_tokens_details?.cached_tokens ?? 0, output: json.usage?.completion_tokens ?? 0 });
    const answer = json.choices?.[0];
    if (!answer) throw new Error(`model endpoint ${gateway}: no answer in ${JSON.stringify(json).slice(0, 300)}`);
    if (!answer.message.content && answer.finish_reason === "length") throw new Error(`${model} used all its tokens before it answered`);
    return answer.message.content ?? "";
  }
  throw lastError;
}

/** The JSON object a model was asked to answer with: the text from the first `{` to the last `}`, or, when the model
 *  wrote more after it (a second object, a remark with braces), the first balanced object. Throws when there is none. */
export function replyJson(reply: string): unknown {
  const start = reply.indexOf("{");
  if (start < 0) throw new Error(`no JSON in the reply: ${reply.slice(0, 120)}`);
  try { return JSON.parse(reply.slice(start, reply.lastIndexOf("}") + 1)); } catch { /* more after the object: take the first */ }
  let depth = 0, quoted = false, escaped = false;
  for (let at = start; at < reply.length; at++) {
    const char = reply[at];
    if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; continue; }
    if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) return JSON.parse(reply.slice(start, at + 1));
  }
  throw new Error(`unfinished JSON in the reply: ${reply.slice(start, start + 120)}`);
}
