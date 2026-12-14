// The library's tool: library finds cards for a plain description within the caller's reach.
import type * as z from "zod";
import { MCP_TOOLS } from "../mcp/contract.js";
import { type Call, reachOf, type Tool } from "../mcp/types.js";
import { findCards } from "./cards.js";
import type { CardKind } from "./types.js";

export const LIBRARY_TOOLS: Record<string, Tool> = {
  library: {
    description: MCP_TOOLS.library.description,
    input: MCP_TOOLS.library.input as z.ZodObject<z.ZodRawShape>,
    scopes: ["work", "life"],
    run: (call: Call, args) => {
      const { query, kind, project, limit } = args as { query: string; kind?: CardKind; project?: string; limit?: number };
      const reach = reachOf(call.agent);
      return findCards(call.reader, { query, ...(kind ? { kind } : {}), ...(project ? { project } : {}), ...(limit ? { limit } : {}), ...(reach ? { reach } : {}) });
    },
  },
};
