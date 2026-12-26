import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { MissingSessionScanResult } from '../../contracts/missing-sessions';
import type { Json } from '../ipc/contract';
import { object } from '../ipc/arguments';
import { withSettingsTransaction } from '../services/settings';
import { readSessionListSnapshot, writeSessionListSnapshot } from '../services/session-list-cache';
import { normalizeProjectPath, pathInside } from '../services/workspaces';
import { truncateByGraphemes } from '../../shared/grapheme-truncate';

const HEADER_CACHE_FILE = '.session-header-index-v1.json';
const HEADER_READ_LIMIT_BYTES = 256 * 1024;
const PROVISIONAL_TITLE_MAX_CHARS = 60;

interface ParsedRolloutCandidate {
  id: string;
  fileName: string;
  filePath: string;
  dirPath: string;
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  cwd: string;
  model: string;
  title?: string;
  provisionalTitle?: string;
  hostMetadata?: Json;
}

export interface MissingSessionScanOptions {
  configRoot: string;
  /** Currently indexed active session IDs from the live catalog, if available. */
  indexedActiveIds?: ReadonlySet<string>;
  /** Currently indexed archived session IDs from the live catalog, if available. */
  indexedArchivedIds?: ReadonlySet<string>;
  /** Session IDs intentionally deleted in this host lifecycle and excluded from recovery. */
  excludedIds?: ReadonlySet<string>;
  /** Optional predicate to skip side-task sessions that belong to the side-task registry. */
  isSideTask?: (id: string) => boolean;
}

function isValidSessionId(id: string): boolean {
  const trimmed = id.trim();
  return Boolean(trimmed) && !trimmed.startsWith('__') && trimmed.length <= 512 && !/[\r\n\0/\\]/.test(trimmed);
}

function isUsableWorkdir(configRoot: string, raw: string): string | undefined {
  const normalized = normalizeProjectPath(raw);
  if (!normalized) return undefined;
  if (!normalized.startsWith('ssh://') && !isAbsolute(normalized) && !win32.isAbsolute(normalized)) return undefined;
  const sessionsRoot = resolve(join(configRoot, 'sessions'));
  if (!normalized.startsWith('ssh://') && pathInside(normalized, sessionsRoot)) return undefined;
  return normalized;
}

function extractFirstUserPreview(lines: string[]): string | undefined {
  const displays = new Map<string, Record<string, unknown>>();
  const parsed: Record<string, unknown>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line || (!line.includes('"kind":"message"') && !line.includes('"kind":"event"'))) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      parsed.push(row);
      const message = row.message as Record<string, unknown> | undefined;
      if (row.kind === 'message' && message?.type === 'system' && typeof message.text === 'string' && message.text.includes('"localRender"')) {
        try {
          const record = JSON.parse(message.text) as Record<string, unknown>;
          const render = record.localRender;
          if (typeof record.messageUuid === 'string' && render !== null && typeof render === 'object' && !Array.isArray(render)) {
            displays.set(record.messageUuid, render as Record<string, unknown>);
          }
        } catch {
          // Ignore malformed display metadata records.
        }
      }
    } catch {
      // Ignore partial trailing line inside the bounded read buffer.
    }
  }
  for (const row of parsed) {
    if (row.kind === 'event' && row.event === 'user_goal_instruction') {
      const objective = (row.payload as Record<string, unknown> | undefined)?.objective;
      if (typeof objective === 'string' && objective.trim()) {
        return truncateByGraphemes(objective.trim().replace(/\s+/g, ' '), PROVISIONAL_TITLE_MAX_CHARS);
      }
      continue;
    }
    const message = row.message as Record<string, unknown> | undefined;
    if (row.kind !== 'message' || message?.type !== 'user') continue;
    const display = typeof message.uuid === 'string' ? displays.get(message.uuid) : undefined;
    if (display && (display.friendStatus !== undefined || display.friendContinuation === true)) continue;
    if (typeof display?.displayText === 'string' && display.displayText.trim()) {
      return truncateByGraphemes(display.displayText.trim().replace(/\s+/g, ' '), PROVISIONAL_TITLE_MAX_CHARS);
    }
    const content = Array.isArray(message.content) ? message.content : [];
    const text = content
      .filter((block): block is Record<string, unknown> => typeof block === 'object' && block !== null && (block as Record<string, unknown>).type === 'text')
      .map(block => String(block.text ?? ''))
      .join(' ')
      .trim()
      .replace(/\s+/g, ' ');
    if (text) return truncateByGraphemes(text, PROVISIONAL_TITLE_MAX_CHARS);
  }
  return undefined;
}

/**
 * Read-only header parser for one rollout `.jsonl` file.
 * Never writes, truncates, or touches the source file.
 */
function parseRolloutFileReadOnly(
  filePath: string,
  dirPath: string,
  fileName: string,
  archived: boolean,
): ParsedRolloutCandidate | null {
  let fd: number | undefined;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return null;
    fd = openSync(filePath, 'r');
    const readSize = Math.min(stat.size, HEADER_READ_LIMIT_BYTES);
    const buffer = Buffer.alloc(readSize);
    const bytesRead = readSync(fd, buffer, 0, readSize, 0);
    if (bytesRead <= 0) return null;
    const text = buffer.toString('utf8', 0, bytesRead);
    const lines = text.split('\n');
    const firstLine = lines.find(line => line.trim().length > 0)?.trim();
    if (!firstLine) return null;
    const parsed = JSON.parse(firstLine) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || parsed.kind !== 'session_meta') return null;
    const meta = parsed.meta as Record<string, unknown> | undefined;
    if (!meta || typeof meta !== 'object') return null;
    const rawId = typeof meta.id === 'string' ? meta.id.trim() : '';
    if (!isValidSessionId(rawId)) return null;
    // Only recover main conversations; side tasks and sub-agents stay in their own stores.
    const role = typeof meta.role === 'string' ? meta.role.trim() : '';
    if (role && role !== 'main') return null;
    if (typeof meta.parentThreadId === 'string' && meta.parentThreadId.trim()) return null;

    const rawCreated = typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt) ? Math.floor(meta.createdAt) : 0;
    const mtimeMs = Number.isFinite(stat.mtimeMs) ? Math.floor(stat.mtimeMs) : 0;
    const createdAt = rawCreated > 0 ? rawCreated : mtimeMs;
    const updatedAt = Math.max(createdAt, mtimeMs);
    const cwd = typeof meta.cwd === 'string' ? meta.cwd.trim() : '';
    const model = typeof meta.model === 'string' ? meta.model.trim() : '';
    const title = typeof meta.title === 'string' && meta.title.trim() ? meta.title.trim() : undefined;
    const provisionalTitle = title ? undefined : extractFirstUserPreview(lines);
    const hostMetadata = meta.hostMetadata !== undefined ? (meta.hostMetadata as Json) : undefined;

    return {
      id: rawId,
      fileName,
      filePath,
      dirPath,
      archived,
      createdAt,
      updatedAt,
      cwd,
      model,
      ...(title ? { title } : {}),
      ...(provisionalTitle ? { provisionalTitle } : {}),
      ...(hostMetadata !== undefined ? { hostMetadata } : {}),
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

interface HeaderCacheInspection {
  corrupt: boolean;
  hasShadowedEntry(fileName: string): boolean;
  pruneEntries(fileNames: ReadonlySet<string>): void;
}

/**
 * Inspect the derived `.session-header-index-v1.json` cache file inside a sessions directory.
 * Only flags entries that explicitly shadow a valid rollout with a null/blank cached line
 * (or a corrupt cache file), and never touches any `.jsonl` rollout file.
 */
function inspectHeaderCache(dirPath: string): HeaderCacheInspection {
  const cachePath = join(dirPath, HEADER_CACHE_FILE);
  let raw: string | null = null;
  try {
    raw = readFileSync(cachePath, 'utf8');
  } catch {
    return {
      corrupt: false,
      hasShadowedEntry: () => false,
      pruneEntries: () => {},
    };
  }
  let parsed: { version?: unknown; files?: Record<string, { line?: unknown }> } | null = null;
  try {
    parsed = JSON.parse(raw) as { version?: unknown; files?: Record<string, { line?: unknown }> };
  } catch {
    return {
      corrupt: true,
      hasShadowedEntry: () => true,
      pruneEntries: () => {
        try { unlinkSync(cachePath); } catch { /* ignore */ }
      },
    };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    return {
      corrupt: true,
      hasShadowedEntry: () => true,
      pruneEntries: () => {
        try { unlinkSync(cachePath); } catch { /* ignore */ }
      },
    };
  }
  const files = parsed.files;
  return {
    corrupt: false,
    hasShadowedEntry: (fileName: string) => {
      if (!Object.hasOwn(files, fileName)) return false;
      const entry = files[fileName];
      return !entry || typeof entry.line !== 'string' || !entry.line.trim();
    },
    pruneEntries: (fileNames: ReadonlySet<string>) => {
      let mutated = false;
      const nextFiles: Record<string, unknown> = { ...files };
      for (const name of fileNames) {
        if (Object.hasOwn(nextFiles, name)) {
          delete nextFiles[name];
          mutated = true;
        }
      }
      if (!mutated) return;
      const tempPath = join(dirPath, `.session-header-index-reconcile-${randomUUID()}.tmp`);
      try {
        writeFileSync(tempPath, JSON.stringify({ version: 1, files: nextFiles }), { encoding: 'utf8', mode: 0o600 });
        renameSync(tempPath, cachePath);
      } catch {
        try { unlinkSync(tempPath); } catch { /* ignore */ }
      }
    },
  };
}

function listJsonlFiles(dirPath: string): string[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
      .filter(entry => entry.isFile() && !entry.name.startsWith('.') && entry.name.endsWith('.jsonl'))
      .map(entry => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function ensureHostIndexTables(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS session_recency (session_id TEXT PRIMARY KEY, sort_at INTEGER NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS session_titles (
    session_id TEXT PRIMARY KEY, title TEXT, source TEXT, ai_title_attempted_at INTEGER, updated_at INTEGER NOT NULL
  )`);
  db.exec('CREATE TABLE IF NOT EXISTS session_workdirs (session_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, updated_at INTEGER NOT NULL)');
}

function candidateToSnapshotRow(candidate: ParsedRolloutCandidate, workdir: string | undefined): Json {
  const title = candidate.title ?? candidate.provisionalTitle;
  return {
    id: candidate.id,
    createdAt: candidate.createdAt,
    updatedAt: candidate.updatedAt,
    ...(workdir ? { workdir, cwd: workdir } : candidate.cwd ? { cwd: candidate.cwd } : {}),
    ...(candidate.model ? { model: candidate.model } : {}),
    ...(title ? { title } : {}),
    archived: candidate.archived,
    isWorking: false,
  };
}

/**
 * Reconcile rollout `.jsonl` files in `<configRoot>/sessions/` and `<configRoot>/sessions/archived/`
 * against the host metadata tables and session list snapshots.
 *
 * Guarantees:
 * - Strictly read-only on all `.jsonl` rollout files (never edits, moves, or deletes them).
 * - Never overwrites or weakens existing indexed records (`ON CONFLICT DO NOTHING`).
 * - Never unarchives a session stored under `sessions/archived/`.
 * - Safely skips empty, corrupt, or non-main rollout files.
 * - Idempotent: running twice in a row reports `recovered: 0` on the second pass.
 */
export function scanAndBackfillMissingSessions(options: MissingSessionScanOptions): MissingSessionScanResult {
  const { configRoot, indexedActiveIds, indexedArchivedIds, excludedIds, isSideTask } = options;
  const activeDir = join(configRoot, 'sessions');
  const archivedDir = join(activeDir, 'archived');

  const activeCache = inspectHeaderCache(activeDir);
  const archivedCache = inspectHeaderCache(archivedDir);

  const activeFiles = listJsonlFiles(activeDir);
  const archivedFiles = listJsonlFiles(archivedDir);

  let scanned = 0;
  let skipped = 0;

  // Scan archived first so an archived session is never overridden by a duplicate active file.
  const candidatesById = new Map<string, ParsedRolloutCandidate>();

  const scanDir = (dirPath: string, fileNames: string[], archived: boolean) => {
    for (const fileName of fileNames) {
      scanned++;
      const filePath = join(dirPath, fileName);
      const parsed = parseRolloutFileReadOnly(filePath, dirPath, fileName, archived);
      if (!parsed) {
        skipped++;
        continue;
      }
      if (excludedIds?.has(parsed.id) || isSideTask?.(parsed.id)) {
        skipped++;
        continue;
      }
      const existing = candidatesById.get(parsed.id);
      if (existing) {
        // Keep archived status authoritative if both namespaces ever hold the same ID.
        if (existing.archived && !parsed.archived) {
          skipped++;
          continue;
        }
        if (parsed.updatedAt <= existing.updatedAt) {
          skipped++;
          continue;
        }
      }
      candidatesById.set(parsed.id, parsed);
    }
  };

  scanDir(archivedDir, archivedFiles, true);
  scanDir(activeDir, activeFiles, false);

  const cachedActiveRows = readSessionListSnapshot('active', configRoot) ?? [];
  const cachedArchivedRows = readSessionListSnapshot('archived', configRoot) ?? [];
  const snapshotActiveIds = new Set(cachedActiveRows.map(row => String(object(row)?.id ?? '')).filter(Boolean));
  const snapshotArchivedIds = new Set(cachedArchivedRows.map(row => String(object(row)?.id ?? '')).filter(Boolean));

  const recoveredActiveRows: Json[] = [];
  const recoveredArchivedRows: Json[] = [];
  const recoveredIds: string[] = [];
  const pruneActiveCacheFiles = new Set<string>();
  const pruneArchivedCacheFiles = new Set<string>();

  let alreadyIndexed = 0;
  let recoveredActive = 0;
  let recoveredArchived = 0;

  withSettingsTransaction(configRoot, db => {
    ensureHostIndexTables(db);
    const existingRecency = new Set(
      db.prepare('SELECT session_id FROM session_recency').all().map(row => String(row.session_id)),
    );
    const insertRecency = db.prepare(
      'INSERT INTO session_recency (session_id, sort_at) VALUES (?, ?) ON CONFLICT(session_id) DO NOTHING',
    );
    const insertTitle = db.prepare(
      'INSERT INTO session_titles (session_id, title, source, ai_title_attempted_at, updated_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(session_id) DO NOTHING',
    );
    const insertWorkdir = db.prepare(
      'INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO NOTHING',
    );

    const now = Date.now();
    for (const candidate of candidatesById.values()) {
      const liveIds = candidate.archived ? indexedArchivedIds : indexedActiveIds;
      const snapshotIds = candidate.archived ? snapshotArchivedIds : snapshotActiveIds;
      const cache = candidate.archived ? archivedCache : activeCache;

      const inLiveCatalog = liveIds ? liveIds.has(candidate.id) : true;
      const inSnapshot = snapshotIds.has(candidate.id);
      const inRecency = existingRecency.has(candidate.id);
      const staleHeaderCache = cache.hasShadowedEntry(candidate.fileName);

      // Never treat an archived file as active even if somehow missing from active list.
      if (inLiveCatalog && inSnapshot && inRecency && !staleHeaderCache) {
        alreadyIndexed++;
        continue;
      }

      // Backfill only missing metadata rows; existing user titles/workdirs/recency stay untouched.
      if (!inRecency) {
        insertRecency.run(candidate.id, candidate.updatedAt || candidate.createdAt || now);
        existingRecency.add(candidate.id);
      }

      const seedTitle = candidate.title ?? candidate.provisionalTitle;
      if (seedTitle) {
        const source = candidate.title ? 'seed' : 'provisional';
        insertTitle.run(candidate.id, seedTitle, source, candidate.updatedAt || now);
      }

      const safeWorkdir = isUsableWorkdir(configRoot, candidate.cwd);
      if (safeWorkdir) {
        insertWorkdir.run(candidate.id, safeWorkdir, candidate.updatedAt || now);
      }

      if (staleHeaderCache) {
        if (candidate.archived) pruneArchivedCacheFiles.add(candidate.fileName);
        else pruneActiveCacheFiles.add(candidate.fileName);
      }

      const row = candidateToSnapshotRow(candidate, safeWorkdir);
      if (candidate.archived) {
        if (!inSnapshot) {
          recoveredArchivedRows.push(row);
          snapshotArchivedIds.add(candidate.id);
        }
        recoveredArchived++;
      } else {
        if (!inSnapshot) {
          recoveredActiveRows.push(row);
          snapshotActiveIds.add(candidate.id);
        }
        recoveredActive++;
      }
      recoveredIds.push(candidate.id);
    }
  });

  if (pruneActiveCacheFiles.size > 0 || activeCache.corrupt) {
    activeCache.pruneEntries(pruneActiveCacheFiles);
  }
  if (pruneArchivedCacheFiles.size > 0 || archivedCache.corrupt) {
    archivedCache.pruneEntries(pruneArchivedCacheFiles);
  }

  const sortByRecencyDesc = (rows: Json[]) =>
    [...rows].sort((a, b) => Number(object(b)?.updatedAt ?? 0) - Number(object(a)?.updatedAt ?? 0));

  if (recoveredActiveRows.length > 0) {
    writeSessionListSnapshot('active', sortByRecencyDesc([...cachedActiveRows, ...recoveredActiveRows]), configRoot);
  }
  if (recoveredArchivedRows.length > 0) {
    writeSessionListSnapshot('archived', sortByRecencyDesc([...cachedArchivedRows, ...recoveredArchivedRows]), configRoot);
  }

  return {
    scanned,
    recovered: recoveredIds.length,
    recoveredActive,
    recoveredArchived,
    skipped,
    alreadyIndexed,
    recoveredIds,
  };
}

/**
 * Single-flight wrapper so concurrent UI clicks or IPC calls share one active scan
 * instead of racing on disk/SQLite reconciliation.
 */
export function createMissingSessionScanner(
  runScan: () => Promise<MissingSessionScanResult>,
): () => Promise<MissingSessionScanResult> {
  let inFlight: Promise<MissingSessionScanResult> | null = null;
  return () => {
    if (inFlight) return inFlight;
    const current = Promise.resolve().then(runScan).finally(() => {
      if (inFlight === current) inFlight = null;
    });
    inFlight = current;
    return current;
  };
}
