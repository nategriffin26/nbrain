import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readFile, readdir, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createZstdDecompress, zstdCompress, zstdDecompress } from "node:zlib";
import { discoverSessionSources, parseSession } from "./sources.js";
import type { SessionSource, SessionSourceOptions } from "./sources.js";
import type { ArchivedSession, SessionHarness, SessionTranscript } from "./types.js";

const compress = promisify(zstdCompress);
const decompress = promisify(zstdDecompress);

export interface ArchiveOptions extends SessionSourceOptions {
  /** The sessions directory under the configured brain home. */
  archiveRoot: string;
}

/** Read a retained version without consulting the original harness or database. */
export async function readArchivedSession(archivePath: string, harness: SessionHarness, originalPath: string): Promise<SessionTranscript> {
  const transcript = parseSession(await decompress(await readFile(archivePath)), harness, originalPath);
  if (!transcript) throw new Error("Archived session has no session header");
  return transcript;
}

async function retainVersion(directory: string, id: string, raw: Buffer): Promise<string> {
  const contentDigest = createHash("sha256").update(raw).digest("hex");
  // Encode identifiers rather than allowing source names to become path components.
  const filename = `${encodeURIComponent(id)}.${contentDigest}`;
  let archivePath = join(directory, `${filename}.jsonl.zst`);
  let compressed: Buffer | undefined;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (;;) {
    let handle;
    try { handle = await open(archivePath, "wx", 0o600); }
    catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      try {
        const retained = await decompress(await readFile(archivePath));
        if (createHash("sha256").update(retained).digest("hex") === contentDigest) return archivePath;
      } catch { /* An interrupted write is retained, never overwritten. */ }
      archivePath = join(directory, `${filename}.${randomUUID()}.jsonl.zst`);
      continue;
    }
    try {
      compressed ??= await compress(raw);
      await handle.writeFile(compressed);
      await handle.sync();
    } finally { await handle.close(); }
    // The catalog is updated only after the complete immutable file is durable.
    const parent = await open(directory, "r");
    try { await parent.sync(); } finally { await parent.close(); }
    return archivePath;
  }
}

async function archiveSourceVersion(source: SessionSource, options: ArchiveOptions): Promise<ArchivedSession | null> {
  let snapshot;
  try { snapshot = await source.read(); }
  catch {
    options.onError?.({ harness: source.harness, originalPath: source.originalPath, name: "SourceReadError" });
    return null;
  }
  let transcript;
  try {
    transcript = parseSession(snapshot.raw, source.harness, source.originalPath);
    if (!transcript || source.sessionId && transcript.id !== source.sessionId) throw new Error("Session identity is unavailable");
    if (source.parentId) transcript.parentId = source.parentId;
  } catch {
    options.onError?.({ harness: source.harness, originalPath: source.originalPath, name: "SourceParseError" });
    return null;
  }
  if (transcript.scratch) return null;
  try {
    const month = transcript.started?.slice(0, 7) ?? "undated";
    const archivePath = await retainVersion(join(options.archiveRoot, source.harness, month), transcript.id, snapshot.raw);
    return { transcript, archivePath, sourceFingerprint: snapshot.sourceFingerprint, sourceBytes: snapshot.raw.length };
  } catch {
    options.onError?.({ harness: source.harness, originalPath: source.originalPath, name: "ArchiveWriteError" });
    return null;
  }
}

/** Reuse only committed projections. The caller also sees unchanged sources to reconcile parent links. */
export async function* archiveSessions(options: ArchiveOptions, isCurrent?: (source: SessionSource) => boolean): AsyncGenerator<ArchivedSession> {
  for await (const source of discoverSessionSources(options)) {
    if (source.scratch || isCurrent?.(source)) continue;
    const canonical = await archiveSourceVersion(source, options);
    let complete = canonical !== null;
    for (const version of source.versions?.() ?? []) {
      if (!await archiveSourceVersion(version, options)) complete = false;
    }
    if (complete && canonical) yield canonical;
  }
}

/** A divergent version usually differs within its first lines; comparing this much of both rejects it cheaply. */
const OPENING_BYTES = 64 * 1024;

/** Call after ingest with all catalog heads, without a concurrent catalog writer. A version goes as soon as its bytes
 *  exactly prefix the latest verified version, however busy the session is, except while `backupStage` holds a
 *  `running.<pid>` marker: a backup dumps the catalog and then copies the archive, so every head it dumped must stay
 *  until it ends. */
export async function pruneSupersededArchives(heads: ReadonlyArray<{ archivePath: string }>, backupStage: string): Promise<{ pruned: number; bytes: number; backup?: true }> {
  const counts = { pruned: 0, bytes: 0 };
  // A stage that can't be read counts as a running backup.
  const backups = await readdir(backupStage).then(names => names.some(name => name.startsWith("running.")), error => error?.code !== "ENOENT");
  if (backups) return { ...counts, backup: true };
  const latestPaths = new Set(heads.map(head => resolve(head.archivePath)));
  const versionName = /^(.+)\.([a-f0-9]{64})(?:\.[a-f0-9-]+)?\.jsonl\.zst$/;
  const versionsByHarness = new Map<string, Map<string, Array<{ path: string; digest: string }>>>();
  for (const head of heads) {
    const latestPath = resolve(head.archivePath);
    const latestName = versionName.exec(basename(latestPath));
    if (!latestName) continue;
    const harnessDirectory = dirname(dirname(latestPath));
    let versionsBySession = versionsByHarness.get(harnessDirectory);
    if (!versionsBySession) {
      versionsBySession = new Map();
      versionsByHarness.set(harnessDirectory, versionsBySession);
      for (const month of await readdir(harnessDirectory, { withFileTypes: true })) {
        if (!month.isDirectory() || !/^(?:\d{4}-\d{2}|undated)$/.test(month.name)) continue;
        const directory = join(harnessDirectory, month.name);
        for (const candidate of await readdir(directory, { withFileTypes: true })) {
          if (!candidate.isFile()) continue;
          const name = versionName.exec(candidate.name);
          const session = name?.[1], digest = name?.[2];
          const path = join(directory, candidate.name);
          if (!session || !digest || latestPaths.has(path)) continue;
          const versions = versionsBySession.get(session);
          if (versions) versions.push({ path, digest });
          else versionsBySession.set(session, [{ path, digest }]);
        }
      }
    }
    let latestOpening: Buffer | undefined;
    for (const candidate of versionsBySession.get(latestName[1]!) ?? []) {
      let latest: Buffer, older: Buffer, compressedBytes: number;
      try {
        latestOpening ??= await opening(latestPath);
        const olderOpening = await opening(candidate.path);
        if (!olderOpening.equals(latestOpening.subarray(0, olderOpening.length))) continue;
        // Re-read and hash immediately before each removal; a previous prefix verdict is never reused.
        latest = await decompress(await readFile(latestPath));
        const compressed = await readFile(candidate.path);
        compressedBytes = compressed.length;
        older = await decompress(compressed);
      } catch { continue; }
      if (older.length >= latest.length
        || createHash("sha256").update(latest).digest("hex") !== latestName[2]
        || createHash("sha256").update(older).digest("hex") !== candidate.digest
        || createHash("sha256").update(latest.subarray(0, older.length)).digest("hex") !== candidate.digest) continue;
      try { await unlink(candidate.path); }
      catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
        throw error;
      }
      counts.pruned++;
      counts.bytes += compressedBytes;
    }
  }
  return counts;
}

/** The first OPENING_BYTES of an archive version's raw bytes (all of them when it is shorter). */
async function opening(path: string): Promise<Buffer> {
  const source = createReadStream(path);
  const raw = source.pipe(createZstdDecompress());
  source.once("error", error => raw.destroy(error));
  const chunks: Buffer[] = [];
  let length = 0;
  try {
    for await (const chunk of raw as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= OPENING_BYTES) break;
    }
  } finally {
    raw.destroy();
    source.destroy();
  }
  return Buffer.concat(chunks).subarray(0, OPENING_BYTES);
}
