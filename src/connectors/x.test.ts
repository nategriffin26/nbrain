import { execFile } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { indexEvents } from "../memory/events.js";
import { embedding, fakeModels, restoreFetch } from "../testai.js";
import { freshDatabase } from "../testdb.js";
import { pollX } from "./x.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("./xreaders.js", () => ({ realDeps: () => ({}) }));
// Hydration reads free sources over the network; here it answers with the post as listed.
vi.mock("./xhydrate.js", () => ({
  hydrateBookmark: async (_: unknown, seed: { id: string; handle: string; text: string; at: number }) => ({
    title: `@${seed.handle}`, body: seed.text, url: `https://x.com/${seed.handle}/status/${seed.id}`, at: seed.at,
    data: { author: seed.handle, posted_at: new Date(seed.at).toISOString() },
  }),
}));
afterEach(() => { restoreFetch(); vi.restoreAllMocks(); });

it.skipIf(!process.env.TEST_DATABASE_URL)("a bookmarked post is dated when it was posted, with the read that found it kept beside", async () => {
  const { pool } = await freshDatabase("bookmarks");
  fakeModels(({ body }) => embedding(body.text!));
  try {
    const posts = [{ id: "2000000000000000001", text: "Already bookmarked", created_at: "2026-12-01T09:00:00.000Z" }];
    vi.mocked(execFile).mockImplementation(((_: string, [path]: string[], __: unknown, done: (error: null, stdout: string, stderr: string) => void) => {
      const page = path === "/2/users/me" ? { data: { id: "42" } } : { data: posts.map(post => ({ ...post, author_id: "7" })), includes: { users: [{ id: "7", username: "someone" }] } };
      done(null, JSON.stringify(page), "");
    }) as never);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T20:00:00Z"));
    await pollX(pool);
    posts.unshift({ id: "2000000000000000002", text: "A thread on retrieval", created_at: "2026-12-02T04:30:00.000Z" });
    clock.mockReturnValue(Date.parse("2026-12-02T17:45:00Z"));
    await pollX(pool);
    await indexEvents(pool);
    const { rows } = await pool.query("SELECT ext_id, at, meta->>'bookmark_found_at' AS found FROM memory.items WHERE source = 'x' ORDER BY at");
    expect(rows.map(row => [row.ext_id, row.at.toISOString(), row.found])).toEqual([
      ["2000000000000000001", "2026-12-01T09:00:00.000Z", "2026-12-01T20:00:00.000Z"],
      ["2000000000000000002", "2026-12-02T04:30:00.000Z", "2026-12-02T17:45:00.000Z"],
    ]);
  } finally { await pool.end(); }
});
