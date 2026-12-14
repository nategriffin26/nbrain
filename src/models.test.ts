import { afterEach, describe, expect, it, vi } from "vitest";
import { ROLE_SEEDS, roleChoice } from "./models.js";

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
