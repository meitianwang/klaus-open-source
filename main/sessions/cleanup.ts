import { lstat, readdir, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { IpcHandlerError } from '../ipc/registry';

const COLD_SEGMENTS_DIR = '.segments';
const DEFAULT_ORPHAN_SEGMENT_MIN_AGE_MS = 60_000;
const ROLLOUT_OR_LEASE_FILE = /^(\d+)-(.+?)\.jsonl(?:\.zst)?(?:\.lock|\.migration\.pending)?$/;

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';
const missingOrNotDir = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

const LEGACY_SIDECAR_SUFFIXES = ['.jsonl', '.thinking.json', '.session-meta.json'] as const;
const SIDECAR_SCAN_CONCURRENCY = 64;
const MAX_CACHED_PROJECT_ROOTS = 16;
const NEGATIVE_CACHE_FRESH_WINDOW_NS = 2_000_000_000n;

interface ProjectSidecarCacheEntry {
  mtimeNs: bigint;
  hasSidecars: boolean;
}

const projectSidecarCache = new Map<string, Map<string, ProjectSidecarCacheEntry>>();

function isLegacySidecarFile(name: string): boolean {
  return LEGACY_SIDECAR_SUFFIXES.some(suffix => name.endsWith(suffix));
}

function sidecarCacheForRoot(projectsRoot: string): Map<string, ProjectSidecarCacheEntry> {
  const existing = projectSidecarCache.get(projectsRoot);
  if (existing) return existing;
  if (projectSidecarCache.size >= MAX_CACHED_PROJECT_ROOTS) {
    const oldest = projectSidecarCache.keys().next().value;
    if (oldest !== undefined) projectSidecarCache.delete(oldest);
  }
  const created = new Map<string, ProjectSidecarCacheEntry>();
  projectSidecarCache.set(projectsRoot, created);
  return created;
}

async function runWithConcurrency<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (index < items.length) {
        await work(items[index++]!);
      }
    }),
  );
}
export function persistentSessionIdentity(id: string): void {
  if (!/^[a-zA-Z0-9_-]{1,256}$/u.test(id) || id.startsWith('__')) throw new IpcHandlerError('BAD_REQUEST', 'A persistent conversation identity is required');
}
async function ownedDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new IpcHandlerError('UNSAFE_SESSION_DIRECTORY', 'The managed conversation directory was replaced');
    return true;
  } catch (error) { if (missing(error)) return false; throw error; }
}
/** A delete checkbox never authorizes removing a bound project or another profile directory. */
export async function scratchDirectory(configRoot: string, id: string): Promise<string> {
  persistentSessionIdentity(id);
  const root = join(configRoot, 'sessions'), path = join(root, id);
  if (await ownedDirectory(root)) await ownedDirectory(path);
  return path;
}
export async function removeScratchDirectory(configRoot: string, id: string): Promise<void> {
  const path = await scratchDirectory(configRoot, id);
  await rm(path, { recursive: true, force: true });
}
/** Remove migrated renderer sidecars only after the engine confirms deleting its own history. */
export async function removeSessionSidecars(configRoot: string, id: string): Promise<void> {
  persistentSessionIdentity(id);
  const projects = join(configRoot, 'projects');
  if (await ownedDirectory(projects)) {
    const dirNames: string[] = [];
    for (const entry of await readdir(projects, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      dirNames.push(entry.name);
    }
    const rootCache = sidecarCacheForRoot(projects);
    const liveNames = new Set(dirNames);
    for (const cachedName of rootCache.keys()) {
      if (!liveNames.has(cachedName)) rootCache.delete(cachedName);
    }
    const targetNames = new Set(LEGACY_SIDECAR_SUFFIXES.map(suffix => id + suffix));
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    await runWithConcurrency(dirNames, SIDECAR_SCAN_CONCURRENCY, async dirName => {
      const dirPath = join(projects, dirName);
      let info;
      try {
        info = await lstat(dirPath, { bigint: true });
      } catch (error) {
        if (missingOrNotDir(error)) {
          rootCache.delete(dirName);
          return;
        }
        throw error;
      }
      if (!info.isDirectory() || info.isSymbolicLink()) {
        rootCache.delete(dirName);
        return;
      }
      const cached = rootCache.get(dirName);
      if (
        cached
        && !cached.hasSidecars
        && cached.mtimeNs === info.mtimeNs
        && nowNs >= info.mtimeNs
        && nowNs - info.mtimeNs >= NEGATIVE_CACHE_FRESH_WINDOW_NS
      ) {
        return;
      }
      let files: string[];
      try {
        files = await readdir(dirPath);
      } catch (error) {
        if (missingOrNotDir(error)) {
          rootCache.delete(dirName);
          return;
        }
        throw error;
      }
      let hasOtherSidecars = false;
      const toDelete: string[] = [];
      for (const file of files) {
        if (targetNames.has(file)) toDelete.push(file);
        else if (!hasOtherSidecars && isLegacySidecarFile(file)) hasOtherSidecars = true;
      }
      for (const file of toDelete) {
        await rm(join(dirPath, file), { force: true });
      }
      if (toDelete.length > 0) {
        rootCache.delete(dirName);
      } else {
        rootCache.set(dirName, { mtimeNs: info.mtimeNs, hasSidecars: hasOtherSidecars });
      }
    });
  }
  const transcripts = join(configRoot, 'transcripts');
  if (await ownedDirectory(transcripts)) await rm(join(transcripts, id + '.jsonl'), { force: true });
  await removeSessionColdSegments(configRoot, id);
}

/**
 * Remove `sessions/.segments/<id>` cold-segment archive directory for a deleted
 * conversation without touching shared `<configRoot>/media` or `media/cas` pools.
 */
export async function removeSessionColdSegments(configRoot: string, id: string): Promise<void> {
  persistentSessionIdentity(id);
  const sessionsRoot = join(configRoot, 'sessions');
  if (!(await ownedDirectory(sessionsRoot))) return;
  const segmentsRoot = join(sessionsRoot, COLD_SEGMENTS_DIR);
  if (!(await ownedDirectory(segmentsRoot))) return;
  const target = join(segmentsRoot, id);
  if (await ownedDirectory(target)) {
    await rm(target, { recursive: true, force: true });
  }
  try {
    const remaining = await readdir(segmentsRoot);
    if (remaining.length === 0) await rmdir(segmentsRoot);
  } catch {
    // Ignore concurrent creation or non-empty directory races.
  }
}

export interface OrphanColdSegmentsCleanupOptions {
  /** Known live/active conversation IDs that must never be treated as orphans. */
  activeSessionIds?: ReadonlySet<string>;
  /** Minimum age in milliseconds before an unreferenced segment directory is reclaimed (default: 60s). */
  minAgeMs?: number;
  /** Clock injection for deterministic unit tests. */
  nowMs?: number;
}

export interface OrphanColdSegmentsCleanupResult {
  scanned: number;
  removed: number;
  skipped: number;
  removedIds: string[];
}

async function collectReferencedRolloutIds(dirPath: string, into: Set<string>): Promise<void> {
  let entries;
  try {
    if (!(await ownedDirectory(dirPath))) return;
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    if (missingOrNotDir(error)) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      const match = entry.name.match(ROLLOUT_OR_LEASE_FILE);
      if (match?.[2]) into.add(match[2]);
    }
  }
}

/**
 * Reclaim orphan `sessions/.segments/<threadId>` directories whose owning rollout
 * no longer exists in `sessions/` or `sessions/archived/` and has no active writer
 * lease, pending migration journal, or live session handle. Shared `<configRoot>/media`
 * and `<configRoot>/media/cas` objects are never touched.
 */
export async function cleanupOrphanColdSegments(
  configRoot: string,
  options: OrphanColdSegmentsCleanupOptions = {},
): Promise<OrphanColdSegmentsCleanupResult> {
  const result: OrphanColdSegmentsCleanupResult = {
    scanned: 0,
    removed: 0,
    skipped: 0,
    removedIds: [],
  };
  const sessionsRoot = join(configRoot, 'sessions');
  if (!(await ownedDirectory(sessionsRoot))) return result;
  const segmentsRoot = join(sessionsRoot, COLD_SEGMENTS_DIR);
  if (!(await ownedDirectory(segmentsRoot))) return result;

  const referencedIds = new Set<string>(options.activeSessionIds ?? []);
  await collectReferencedRolloutIds(sessionsRoot, referencedIds);
  await collectReferencedRolloutIds(join(sessionsRoot, 'archived'), referencedIds);

  const minAgeMs = Math.max(0, options.minAgeMs ?? DEFAULT_ORPHAN_SEGMENT_MIN_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();

  let entries;
  try {
    entries = await readdir(segmentsRoot, { withFileTypes: true });
  } catch (error) {
    if (missingOrNotDir(error)) return result;
    throw error;
  }

  for (const entry of entries) {
    result.scanned++;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      result.skipped++;
      continue;
    }
    const threadId = entry.name;
    // Skip hidden staging directories (e.g. `.import-*`), unsafe names, or live/existing sessions.
    if (
      threadId.startsWith('.')
      || threadId.startsWith('__')
      || !/^[a-zA-Z0-9_-]{1,256}$/u.test(threadId)
      || referencedIds.has(threadId)
    ) {
      result.skipped++;
      continue;
    }
    const segDir = join(segmentsRoot, threadId);
    let stat;
    try {
      stat = await lstat(segDir);
    } catch (error) {
      if (missing(error)) {
        result.skipped++;
        continue;
      }
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      result.skipped++;
      continue;
    }
    if (minAgeMs > 0 && Number.isFinite(stat.mtimeMs) && nowMs - stat.mtimeMs < minAgeMs) {
      result.skipped++;
      continue;
    }
    await rm(segDir, { recursive: true, force: true });
    result.removed++;
    result.removedIds.push(threadId);
  }

  try {
    const remaining = await readdir(segmentsRoot);
    if (remaining.length === 0) await rmdir(segmentsRoot);
  } catch {
    // Ignore concurrent mutations.
  }

  return result;
}
