import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkCancelled } from '../services/download';
import { object, string, type JsonObject } from '../services/service-types';
import { pathInside } from '../services/workspaces';
import { directory, names, present, sourceJson, unique, withinSource } from './files';
import type { ExternalProvider } from './providers';

export interface CodexThreadRecord {
  id: string;
  rolloutPath?: string;
  stem?: string;
  cwd?: string;
  assignedProjectRoot?: string;
  projectless: boolean;
  auxiliary: boolean;
  title?: string;
  updatedAtMs?: number;
}

export interface CodexStoreSnapshot {
  savedProjectRoots: string[];
  projectRootsById: Map<string, string[]>;
  threadsById: Map<string, CodexThreadRecord>;
  threadsByStem: Map<string, CodexThreadRecord>;
  titlesById: Map<string, string>;
  excludedThreadIds: Set<string>;
}

export function rolloutStem(filePath: string): string {
  return filePath.endsWith('.jsonl.zst') ? filePath.slice(0, -'.zst'.length) : filePath;
}

/** Extracts the primary thread UUID from a Codex rollout filename (including `<threadId>_<generationId>` rollovers). */
export function rolloutIdFromPath(filePath: string): string | undefined {
  const stem = rolloutStem(filePath);
  const match = /(?:^|[/\\-])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?\.jsonl$/i.exec(stem);
  return match ? match[1]!.toLowerCase() : undefined;
}

function isAuxiliarySourceField(rawSource: unknown, rawThreadSource: unknown): boolean {
  const threadSource = string(rawThreadSource).trim().toLowerCase();
  if (threadSource && threadSource !== 'user') return true;
  if (typeof rawSource === 'string') {
    const trimmed = rawSource.trim();
    const lower = trimmed.toLowerCase();
    if (lower === 'subagent' || lower === 'internal' || lower === 'guardian' || lower === 'guardian_review') return true;
    if (trimmed.startsWith('{')) {
      try {
        const parsed = object(JSON.parse(trimmed));
        if ('subagent' in parsed || 'internal' in parsed || 'guardian' in parsed) return true;
      } catch { /* ignore malformed JSON */ }
    }
  } else if (rawSource && typeof rawSource === 'object' && !Array.isArray(rawSource)) {
    const entry = object(rawSource);
    if ('subagent' in entry || 'internal' in entry || 'guardian' in entry) return true;
  }
  return false;
}

function toEpochMs(value: unknown): number | undefined {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  const ms = Math.trunc(num > 10_000_000_000 ? num : num * 1000);
  return ms > 0 && ms <= 253402300799999 ? ms : undefined;
}

/** Checks whether a path lies inside Codex's automatic scratch workspace or internal worktree cache. */
export async function isCodexScratchOrWorktreePath(
  candidatePath: string | undefined,
  home: string,
): Promise<{ scratch: boolean; worktree: boolean }> {
  const trimmed = candidatePath?.trim();
  if (!trimmed || !isAbsolute(trimmed)) return { scratch: false, worktree: false };
  const resolvedCandidate = await realpath(trimmed).catch(() => resolve(trimmed));
  const canonicalHome = await realpath(home).catch(() => resolve(home));
  const scratchRoot = await realpath(join(canonicalHome, 'Documents/Codex')).catch(() => join(canonicalHome, 'Documents/Codex'));
  const worktreeRoot = await realpath(join(canonicalHome, '.codex/worktrees')).catch(() => join(canonicalHome, '.codex/worktrees'));
  return {
    scratch: pathInside(resolvedCandidate, scratchRoot),
    worktree: pathInside(resolvedCandidate, worktreeRoot),
  };
}

/** Validates and normalizes an external directory candidate before offering it as a sidebar project. */
export async function normalizeCodexProjectRoot(
  rawPath: string,
  home: string,
  configRoot: string,
  providers: ExternalProvider[],
): Promise<string | undefined> {
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  const existing = await directory(trimmed);
  if (!existing) return undefined;
  const canonical = await realpath(existing).catch(() => resolve(existing));
  const fsRoot = parse(canonical).root;
  const canonicalHome = await realpath(home).catch(() => resolve(home));
  if (canonical === fsRoot || canonical === canonicalHome) return undefined;
  const flags = await isCodexScratchOrWorktreePath(canonical, home);
  if (flags.scratch || flags.worktree) return undefined;
  const internalRoots = await Promise.all(
    [configRoot, ...providers.flatMap(provider => [...provider.homeDirs, ...provider.extraDataDirs, ...provider.sessionRoots])]
      .map(base => realpath(base).catch(() => resolve(base))),
  );
  if (internalRoots.some(base => pathInside(canonical, base))) return undefined;
  return existing;
}

async function resolveRolloutDiskPath(rawRolloutPath: string, codexDir: string): Promise<string | undefined> {
  const trimmed = rawRolloutPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  const stem = rolloutStem(trimmed);
  const candidates = [stem, stem + '.zst'];
  for (const candidate of candidates) {
    try {
      const canonical = await withinSource(candidate, codexDir);
      const info = await stat(canonical);
      if (info.isFile() && info.size > 0) return canonical;
    } catch { /* try next candidate */ }
  }
  return undefined;
}

interface GlobalStateMetadata {
  legacyProjectRoots: Map<string, string[]>;
  legacyOrder: string[];
  legacyToStateId: Map<string, string>;
  stateToLegacyId: Map<string, string>;
  savedWorkspaceRoots: string[];
  threadProjectIds: Map<string, string>;
  threadRootHints: Map<string, string>;
  projectlessThreadIds: Set<string>;
  deletedThreadIds: Set<string>;
  customTitles: Map<string, string>;
}

function emptyGlobalState(): GlobalStateMetadata {
  return {
    legacyProjectRoots: new Map(),
    legacyOrder: [],
    legacyToStateId: new Map(),
    stateToLegacyId: new Map(),
    savedWorkspaceRoots: [],
    threadProjectIds: new Map(),
    threadRootHints: new Map(),
    projectlessThreadIds: new Set(),
    deletedThreadIds: new Set(),
    customTitles: new Map(),
  };
}

function mergeGlobalStateKey(meta: GlobalStateMetadata, key: string, rawValue: unknown): void {
  if (key.startsWith('codex-writing-block-deleted-thread-v1:')) {
    if (rawValue === true || rawValue === 'true') {
      const threadId = key.slice('codex-writing-block-deleted-thread-v1:'.length).trim();
      if (threadId) meta.deletedThreadIds.add(threadId);
    }
    return;
  }
  if (key === 'local-projects') {
    const entries = object(rawValue);
    for (const [projectId, rawEntry] of Object.entries(entries)) {
      const entry = object(rawEntry);
      const roots = Array.isArray(entry.rootPaths)
        ? entry.rootPaths.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())).map(item => item.trim())
        : (typeof entry.rootPath === 'string' && entry.rootPath.trim() ? [entry.rootPath.trim()] : []);
      if (roots.length) meta.legacyProjectRoots.set(projectId, roots);
    }
    return;
  }
  if (key === 'project-order' && Array.isArray(rawValue)) {
    for (const id of rawValue) if (typeof id === 'string' && id.trim()) meta.legacyOrder.push(id.trim());
    return;
  }
  if (key === 'app-server-project-id-by-legacy-project-id-by-host') {
    for (const hostMap of Object.values(object(rawValue))) {
      for (const [legacyId, stateId] of Object.entries(object(hostMap))) {
        if (typeof stateId === 'string' && stateId.trim()) {
          meta.legacyToStateId.set(legacyId, stateId.trim());
          meta.stateToLegacyId.set(stateId.trim(), legacyId);
        }
      }
    }
    return;
  }
  if (key === 'electron-saved-workspace-roots' || key.startsWith('electron-owner-value:electron-saved-workspace-roots:')) {
    if (Array.isArray(rawValue)) {
      for (const root of rawValue) if (typeof root === 'string' && root.trim()) meta.savedWorkspaceRoots.push(root.trim());
    }
    return;
  }
  if (key === 'projectless-thread-ids' && Array.isArray(rawValue)) {
    for (const id of rawValue) if (typeof id === 'string' && id.trim()) meta.projectlessThreadIds.add(id.trim());
    return;
  }
  if (key === 'thread-projectless-output-directories' || key.startsWith('electron-owner-value:thread-projectless-output-directories:')) {
    for (const id of Object.keys(object(rawValue))) if (id.trim()) meta.projectlessThreadIds.add(id.trim());
    return;
  }
  if (key === 'thread-project-assignments') {
    for (const [threadId, assignment] of Object.entries(object(rawValue))) {
      const projectId = typeof assignment === 'string'
        ? assignment.trim()
        : string(object(assignment).projectId).trim();
      if (threadId.trim() && projectId) meta.threadProjectIds.set(threadId.trim(), projectId);
    }
    return;
  }
  if (key === 'thread-workspace-root-hints' || key.startsWith('electron-owner-value:thread-workspace-root-hints:')) {
    for (const [threadId, hint] of Object.entries(object(rawValue))) {
      if (threadId.trim() && typeof hint === 'string' && hint.trim()) meta.threadRootHints.set(threadId.trim(), hint.trim());
    }
    return;
  }
  if (key === 'thread-titles') {
    const titles = object(object(rawValue).titles);
    for (const [threadId, title] of Object.entries(titles)) {
      if (threadId.trim() && typeof title === 'string' && title.trim()) meta.customTitles.set(threadId.trim(), title.trim());
    }
  }
}

async function readGlobalStateMetadata(codexDir: string, signal: AbortSignal): Promise<GlobalStateMetadata> {
  const meta = emptyGlobalState();

  const jsonPath = join(codexDir, '.codex-global-state.json');
  if (await present(jsonPath)) {
    try {
      const doc = await sourceJson(jsonPath, signal, codexDir);
      if (doc) {
        for (const [key, value] of Object.entries(doc)) {
          checkCancelled(signal);
          mergeGlobalStateKey(meta, key, value);
        }
      }
    } catch {
      checkCancelled(signal);
    }
  }

  const sqlitePath = join(codexDir, '.codex-global-state.sqlite');
  if (await present(sqlitePath)) {
    try {
      const canonicalDb = await withinSource(sqlitePath, codexDir);
      const db = new DatabaseSync(canonicalDb, { readOnly: true });
      try {
        const hasSettings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").get();
        if (hasSettings) {
          const rows = db.prepare(
            `SELECT key, value FROM settings
             WHERE key IN (
               'local-projects',
               'project-order',
               'app-server-project-id-by-legacy-project-id-by-host',
               'electron-saved-workspace-roots',
               'projectless-thread-ids',
               'thread-projectless-output-directories',
               'thread-project-assignments',
               'thread-workspace-root-hints',
               'thread-titles'
             )
             OR key LIKE 'electron-owner-value:electron-saved-workspace-roots:%'
             OR key LIKE 'electron-owner-value:thread-projectless-output-directories:%'
             OR key LIKE 'electron-owner-value:thread-workspace-root-hints:%'
             OR key LIKE 'codex-writing-block-deleted-thread-v1:%'`,
          ).all() as Array<{ key?: unknown; value?: unknown }>;
          for (const row of rows) {
            checkCancelled(signal);
            const key = string(row.key);
            const rawVal = row.value;
            if (!key || typeof rawVal !== 'string') continue;
            if (key.startsWith('codex-writing-block-deleted-thread-v1:')) {
              mergeGlobalStateKey(meta, key, rawVal.trim());
              continue;
            }
            try {
              mergeGlobalStateKey(meta, key, JSON.parse(rawVal));
            } catch { /* ignore malformed setting value */ }
          }
        }
      } finally {
        db.close();
      }
    } catch {
      checkCancelled(signal);
    }
  }

  return meta;
}

async function readAutomationRunThreadIds(codexDir: string, signal: AbortSignal): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const dbRel of ['sqlite/codex.db', 'sqlite/codex-dev.db']) {
    checkCancelled(signal);
    const dbPath = join(codexDir, dbRel);
    if (!await present(dbPath)) continue;
    try {
      const canonicalDb = await withinSource(dbPath, codexDir);
      const db = new DatabaseSync(canonicalDb, { readOnly: true });
      try {
        const hasRuns = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_runs'").get();
        if (!hasRuns) continue;
        const rows = db.prepare('SELECT thread_id FROM automation_runs').all() as Array<{ thread_id?: unknown }>;
        for (const row of rows) {
          const id = string(row.thread_id).trim();
          if (id) ids.add(id);
        }
      } finally {
        db.close();
      }
    } catch {
      checkCancelled(signal);
    }
  }
  return ids;
}

/** Loads a read-only index of Codex projects, thread metadata, custom titles, and auxiliary exclusions. */
export async function loadCodexStoreSnapshot(
  home: string,
  configRoot: string,
  providers: ExternalProvider[],
  signal: AbortSignal,
): Promise<CodexStoreSnapshot> {
  const empty: CodexStoreSnapshot = {
    savedProjectRoots: [],
    projectRootsById: new Map(),
    threadsById: new Map(),
    threadsByStem: new Map(),
    titlesById: new Map(),
    excludedThreadIds: new Set(),
  };
  const codexDir = join(home, '.codex');
  if (!await directory(codexDir)) return empty;

  const globalMeta = await readGlobalStateMetadata(codexDir, signal);
  const automationRunThreadIds = await readAutomationRunThreadIds(codexDir, signal);
  const excludedThreadIds = new Set<string>([...globalMeta.deletedThreadIds, ...automationRunThreadIds]);
  const projectRootsById = new Map<string, string[]>();
  const orderedCandidateRoots: string[] = [];

  const registerProjectRoots = async (projectId: string, rawPaths: string[], recordSaved: boolean): Promise<void> => {
    const valid: string[] = [];
    for (const rawPath of rawPaths) {
      const normalized = await normalizeCodexProjectRoot(rawPath, home, configRoot, providers);
      if (normalized) {
        valid.push(normalized);
        if (recordSaved) orderedCandidateRoots.push(normalized);
      }
    }
    if (valid.length) {
      const deduped = unique(valid);
      projectRootsById.set(projectId, deduped);
      const mappedState = globalMeta.legacyToStateId.get(projectId);
      if (mappedState && !projectRootsById.has(mappedState)) projectRootsById.set(mappedState, deduped);
      const mappedLegacy = globalMeta.stateToLegacyId.get(projectId);
      if (mappedLegacy && !projectRootsById.has(mappedLegacy)) projectRootsById.set(mappedLegacy, deduped);
    }
  };

  const stateDbs = (await names(codexDir))
    .filter(name => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(/^state_(\d+)\.sqlite$/.exec(b)?.[1] ?? 0) - Number(/^state_(\d+)\.sqlite$/.exec(a)?.[1] ?? 0));

  const threadsById = new Map<string, CodexThreadRecord>();
  const threadsByStem = new Map<string, CodexThreadRecord>();
  const titlesById = new Map<string, string>();

  for (const dbName of stateDbs.slice(0, 2)) {
    checkCancelled(signal);
    let rawProjectRows: Array<{ id: string; path: string }> = [];
    let rawSpawnChildren: string[] = [];
    let rawThreads: Array<Record<string, unknown>> = [];
    try {
      const canonicalDb = await withinSource(join(codexDir, dbName), codexDir);
      const db = new DatabaseSync(canonicalDb, { readOnly: true });
      try {
        const hasProjectRoots = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_roots'").get();
        const hasProjects = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get();
        if (hasProjectRoots) {
          const cols = new Set((db.prepare('PRAGMA table_info(project_roots)').all() as Array<{ name: string }>).map(col => col.name));
          const pathCol = cols.has('path') ? 'path' : cols.has('root_path') ? 'root_path' : undefined;
          if (pathCol) {
            if (hasProjects && cols.has('project_id')) {
              const projCols = new Set((db.prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map(col => col.name));
              const orderClause = projCols.has('position') && cols.has('position')
                ? 'ORDER BY p.position ASC, pr.position ASC'
                : '';
              const rows = db.prepare(
                `SELECT pr.project_id AS id, pr.${pathCol} AS path
                 FROM project_roots pr
                 LEFT JOIN projects p ON p.id = pr.project_id
                 ${orderClause}`,
              ).all() as Array<{ id?: unknown; path?: unknown }>;
              rawProjectRows = rows
                .filter(row => typeof row.path === 'string')
                .map(row => ({ id: string(row.id), path: String(row.path) }));
            } else {
              const rows = db.prepare(`SELECT ${cols.has('project_id') ? 'project_id AS id,' : "'' AS id,"} ${pathCol} AS path FROM project_roots`).all() as Array<{ id?: unknown; path?: unknown }>;
              rawProjectRows = rows
                .filter(row => typeof row.path === 'string')
                .map(row => ({ id: string(row.id), path: String(row.path) }));
            }
          }
        }

        const hasSpawnEdges = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_spawn_edges'").get();
        if (hasSpawnEdges) {
          rawSpawnChildren = (db.prepare('SELECT child_thread_id FROM thread_spawn_edges').all() as Array<{ child_thread_id?: unknown }>)
            .map(row => string(row.child_thread_id).trim())
            .filter(Boolean);
        }

        const hasThreads = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='threads'").get();
        if (hasThreads) {
          const tCols = new Set((db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(col => col.name));
          const wanted = [
            'id', 'rollout_path', 'cwd', 'source', 'thread_source', 'project_id',
            'name', 'title', 'updated_at', 'updated_at_ms', 'recency_at_ms', 'attached_thread_parent_id',
          ].filter(col => tCols.has(col));
          if (wanted.includes('id')) {
            rawThreads = db.prepare(`SELECT ${wanted.join(', ')} FROM threads`).all() as Array<Record<string, unknown>>;
          }
        }
      } finally {
        db.close();
      }
    } catch {
      checkCancelled(signal);
      continue;
    }

    for (const childId of rawSpawnChildren) excludedThreadIds.add(childId);

    const groupedByProject = new Map<string, string[]>();
    for (const row of rawProjectRows) {
      if (row.id) {
        const list = groupedByProject.get(row.id) ?? [];
        list.push(row.path);
        groupedByProject.set(row.id, list);
      } else {
        const normalized = await normalizeCodexProjectRoot(row.path, home, configRoot, providers);
        if (normalized) orderedCandidateRoots.push(normalized);
      }
    }
    for (const [projectId, paths] of groupedByProject) {
      await registerProjectRoots(projectId, paths, true);
    }

    for (const [legacyId, paths] of globalMeta.legacyProjectRoots) {
      if (!projectRootsById.has(legacyId)) {
        await registerProjectRoots(legacyId, paths, false);
      }
    }

    for (const row of rawThreads) {
      checkCancelled(signal);
      const id = string(row.id).trim();
      if (!id || threadsById.has(id)) continue;
      const parentId = string(row.attached_thread_parent_id).trim();
      const auxiliary = Boolean(parentId)
        || excludedThreadIds.has(id)
        || isAuxiliarySourceField(row.source, row.thread_source);
      if (auxiliary) excludedThreadIds.add(id);

      const rawRollout = string(row.rollout_path).trim();
      const resolvedRollout = !auxiliary && rawRollout ? await resolveRolloutDiskPath(rawRollout, codexDir) : undefined;
      const stem = resolvedRollout
        ? rolloutStem(resolvedRollout)
        : (rawRollout ? rolloutStem(resolve(rawRollout)) : undefined);

      const rawCwd = string(row.cwd).trim() || undefined;
      const cwdFlags = await isCodexScratchOrWorktreePath(rawCwd, home);
      const rootFs = rawCwd && isAbsolute(rawCwd) ? parse(resolve(rawCwd)).root : undefined;
      const explicitProjectless = globalMeta.projectlessThreadIds.has(id)
        || cwdFlags.scratch
        || (rawCwd !== undefined && rootFs !== undefined && resolve(rawCwd) === rootFs);

      let assignedProjectRoot: string | undefined;
      if (!explicitProjectless) {
        const dbProjectId = string(row.project_id).trim();
        const assignedLegacyId = globalMeta.threadProjectIds.get(id);
        const fromProjectId = (dbProjectId ? projectRootsById.get(dbProjectId)?.[0] : undefined)
          ?? (assignedLegacyId ? projectRootsById.get(assignedLegacyId)?.[0] : undefined);
        if (fromProjectId) {
          assignedProjectRoot = fromProjectId;
        } else {
          const hint = globalMeta.threadRootHints.get(id);
          if (hint) {
            assignedProjectRoot = await normalizeCodexProjectRoot(hint, home, configRoot, providers);
          }
        }
      }

      const dbNameTitle = string(row.name).trim();
      const customTitle = globalMeta.customTitles.get(id);
      const bestTitle = customTitle || dbNameTitle || undefined;
      if (bestTitle && !auxiliary) titlesById.set(id, bestTitle);

      const updatedAtMs = toEpochMs(row.recency_at_ms) ?? toEpochMs(row.updated_at_ms) ?? toEpochMs(row.updated_at);
      const record: CodexThreadRecord = {
        id,
        ...(resolvedRollout ? { rolloutPath: resolvedRollout } : {}),
        ...(stem ? { stem } : {}),
        ...(rawCwd ? { cwd: rawCwd } : {}),
        ...(assignedProjectRoot ? { assignedProjectRoot } : {}),
        projectless: explicitProjectless,
        auxiliary,
        ...(bestTitle ? { title: bestTitle } : {}),
        ...(updatedAtMs ? { updatedAtMs } : {}),
      };
      threadsById.set(id, record);
      if (stem) threadsByStem.set(stem, record);
      if (resolvedRollout) threadsByStem.set(rolloutStem(resolvedRollout), record);
    }

    if (rawProjectRows.length || rawThreads.length) break;
  }

  const orderedLegacyIds = unique([...globalMeta.legacyOrder, ...globalMeta.legacyProjectRoots.keys()]);
  for (const legacyId of orderedLegacyIds) {
    const paths = globalMeta.legacyProjectRoots.get(legacyId);
    if (!paths) continue;
    await registerProjectRoots(legacyId, paths, true);
  }
  for (const wsRoot of globalMeta.savedWorkspaceRoots) {
    const normalized = await normalizeCodexProjectRoot(wsRoot, home, configRoot, providers);
    if (normalized) orderedCandidateRoots.push(normalized);
  }
  for (const [id, title] of globalMeta.customTitles) {
    if (!excludedThreadIds.has(id)) titlesById.set(id, title);
  }

  return {
    savedProjectRoots: unique(orderedCandidateRoots),
    projectRootsById,
    threadsById,
    threadsByStem,
    titlesById,
    excludedThreadIds,
  };
}

/** Discovers saved Codex workspace project directories that are not yet registered in Klaus. */
export async function discoverCodexSavedProjects(
  home: string,
  configRoot: string,
  providers: ExternalProvider[],
  knownProjects: string[],
  signal: AbortSignal,
  snapshot?: CodexStoreSnapshot,
): Promise<string[]> {
  const store = snapshot ?? await loadCodexStoreSnapshot(home, configRoot, providers, signal);
  if (!store.savedProjectRoots.length) return [];
  const canonicalKnown = await Promise.all(
    knownProjects.filter(isAbsolute).map(project => realpath(project).catch(() => resolve(project))),
  );
  const discovered: string[] = [];
  for (const candidate of store.savedProjectRoots) {
    checkCancelled(signal);
    const canonical = await realpath(candidate).catch(() => resolve(candidate));
    if (canonicalKnown.some(known => pathInside(canonical, known))) continue;
    discovered.push(candidate);
  }
  return unique(discovered);
}
