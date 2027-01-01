import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { complete, ROLE_SEEDS, roleChoice } from "./models.js";

it("no call goes to a model on the list of those that train on their input, whatever its role is set to", async () => {
  const list = join(await mkdtemp(join(tmpdir(), "nbrain-models-")), "list.json");
  await writeFile(list, '{"models": ["maker/open-model-contributor"]}');
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("TRAINS_ON_INPUTS", list);
  vi.stubEnv("MODEL_SCOUT", "router/maker/open-model-contributor");
  const fetched = vi.fn();
  vi.stubGlobal("fetch", fetched);
  await expect(complete({ role: "scout", messages: [] })).rejects.toThrow("trains on what it is sent");
  vi.stubEnv("TRAINS_ON_INPUTS", `${list}.gone`);
  await expect(complete({ role: "notes", messages: [] })).rejects.toThrow();
  expect(fetched).not.toHaveBeenCalled();
});

it("bug: a reply that spent every token reasoning, or carried no answer at all, surfaced as missing JSON or an undefined read; it says which", async () => {
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("TRAINS_ON_INPUTS", undefined);
  vi.stubEnv("MODEL_SCOUT", "maker/reasoner");
  const answers = (body: unknown) => vi.stubGlobal("fetch", async () => Response.json(body));
  answers({ choices: [{ message: { content: null }, finish_reason: "length" }] });
  await expect(complete({ role: "scout", messages: [] })).rejects.toThrow("maker/reasoner used all its tokens before it answered");
  answers({ error: { message: "upstream went away" } });
  await expect(complete({ role: "scout", messages: [] })).rejects.toThrow("upstream went away");
  answers({ choices: [{ message: { content: "yes" }, finish_reason: "stop" }] });
  await expect(complete({ role: "scout", messages: [] })).resolves.toBe("yes");
});

it("charges a replay to its job, not the production role or an upstream cache key", async () => {
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("TRAINS_ON_INPUTS", undefined);
  vi.stubEnv("BRAIN_USAGE_ORIGIN", "replay");
  const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ choices: [{ message: { content: "ok" } }] }));
  vi.stubGlobal("fetch", send);
  try {
    await complete({ role: "notes", origin: "worker", job_id: "fixture", messages: [] });
    const request = send.mock.calls[0]![1];
    expect(new Headers(request.headers).get("x-omp-app")).toMatch(/\.replay\.notes\.fixture$/);
    expect(request.body).not.toContain("fixture");
  } finally { vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

describe("roleChoice", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("bug: memory-mcp holds no DATABASE_URL, so the role lookup failed and every call it made went out on no model; it takes MODEL_<ROLE> or the seed", async () => {
    vi.stubEnv("DATABASE_URL", undefined);
    vi.stubEnv("MODEL_READING", "");
    await expect(roleChoice("reading")).resolves.toEqual(ROLE_SEEDS.reading);
    vi.stubEnv("MODEL_READING", "openai/gpt-test@low");
    await expect(roleChoice("reading")).resolves.toEqual({ model: "openai/gpt-test", thinking: "low" });
  });
});
