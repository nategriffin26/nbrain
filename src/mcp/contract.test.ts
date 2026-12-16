import { describe, expect, it } from "vitest";
import { MCP_TOOLS, WORK_REACH_TOOLS } from "./contract.js";

// Models pass `source: "gmail"` as often as `source: ["gmail"]`; the array-only schema failed those calls outright.
describe("source filter", () => {
  for (const [reach, tools] of [["every source", MCP_TOOLS], ["work reach", WORK_REACH_TOOLS]] as const) {
    for (const tool of ["search", "changes"] as const) {
      const base = tool === "search" ? { query: "atmos bill" } : { since: "yesterday" };
      it(`${tool} (${reach}) takes one source as a string`, () => {
        expect(tools[tool].input.parse({ ...base, source: "gmail" }).source).toEqual(["gmail"]);
      });
      it(`${tool} (${reach}) takes a list of sources`, () => {
        expect(tools[tool].input.parse({ ...base, source: ["gmail", "imessage"] }).source).toEqual(["gmail", "imessage"]);
      });
      it(`${tool} (${reach}) still rejects a source that is neither`, () => {
        expect(tools[tool].input.safeParse({ ...base, source: 3 }).success).toBe(false);
      });
    }
  }
});
