import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { freshDatabase } from "./testdb.js";

const database = it.skipIf(!process.env.TEST_DATABASE_URL);
const END = "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()";

database.each(["a lost lock", "SIGTERM"])("bug: ingest hung in Node's exit after %s, so nothing replaced it", async cause => {
  const { pool, url } = await freshDatabase(`ingest_${cause === "SIGTERM" ? "stop" : "lock"}`);
  const home = mkdtempSync(join(tmpdir(), "ingest-lock-"));
  // Stands in for Node's hang: an exit that never comes back.
  const stuck = "process.reallyExit = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)";
  const child = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(stuck)}`, "--import", "tsx", join(import.meta.dirname, "ingest.ts")], {
    env: { PATH: process.env.PATH, HOME: home, BRAIN_HOME: home, DATABASE_URL: url, CONNECTORS: "", LLM_URLS: "http://127.0.0.1:1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", (text: string) => { output += text; });
  const ended = new Promise<NodeJS.Signals | null>(resolve => child.once("close", (_code, signal) => resolve(signal)));
  try {
    await vi.waitFor(() => expect(output).toContain("brain ingest:"), 10_000);
    if (cause === "SIGTERM") child.kill("SIGTERM"); else await pool.query(END);
    await vi.waitFor(() => expect(child.signalCode).toBe("SIGKILL"), 5_000);
    await ended;
    if (cause !== "SIGTERM") expect(output).toContain("ingest lock: terminating connection");
  } finally {
    child.kill("SIGKILL");
    await pool.end();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

it("bug: ending ingest before Node printed its uncaught error left no reason in the log", () => {
  const home = mkdtempSync(join(tmpdir(), "ingest-crash-"));
  const { signal, stderr } = spawnSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "ingest.ts")], {
    env: { PATH: process.env.PATH, HOME: home, BRAIN_HOME: home, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", CONNECTORS: "", LLM_URLS: "http://127.0.0.1:1" }, encoding: "utf8", timeout: 20_000,
  });
  rmSync(home, { recursive: true, force: true });
  expect(signal).toBe("SIGKILL");
  expect(stderr).toContain("ingest died: ");
  expect(stderr).toContain("ECONNREFUSED 127.0.0.1:1");
}, 30_000);

database("bug: a lost database ended the watcher, through the pool that reads model roles", async () => {
  const { pool, url } = await freshDatabase("role_pool");
  vi.stubEnv("DATABASE_URL", url);
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const { roleChoice } = await import("./models.js");
    await pool.query("INSERT INTO brain.model_roles (role, model, thinking) VALUES ('notes', 'test/model', 'low')");
    expect((await roleChoice("notes")).model).toBe("test/model");
    await pool.query(END);
    // vitest fails the run on an uncaught error, so hearing it here is the point.
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith("model roles:", expect.stringContaining("terminating connection")));
    expect((await roleChoice("notes")).model).toBe("test/model");
  } finally {
    logged.mockRestore();
    vi.unstubAllEnvs();
    await pool.end();
  }
}, 30_000);
