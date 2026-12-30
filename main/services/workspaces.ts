import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, win32 } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { configRootFrom } from './config-root';
import { settingsDbPath, withSettingsDb, withSettingsTransaction } from './settings';
import { object, string, type JsonObject, type ServicePush } from './service-types';
import { DirectoryLeases } from './directory-leases';
import { splitSshWorkdir, type SshWorkdir } from './ssh-files';
import { isFriendScratchWorkdir } from './friend-directory';
import { managedWorktreeRoot } from './worktree-storage-settings';
import {
  INSTALLATION_DIRECTORY_ERROR_CODE,
  INSTALLATION_DIRECTORY_ERROR_MESSAGE,
  isPathInsideInstallationDirectory,
  stripWindowsExtendedPrefix,
  type InstallationDirectoryContext,
} from './installation-directory-guard';

export {
  INSTALLATION_DIRECTORY_ERROR_CODE,
  INSTALLATION_DIRECTORY_ERROR_MESSAGE,
  isPathInsideInstallationDirectory,
  resolveClientInstallationDirectory,
  type InstallationDirectoryContext,
} from './installation-directory-guard';

export const DRAFT_PROJECT_SCOPE_PREFIX = '__draft_project__:';
export const DRAFT_WORKSPACE_SCOPE_PREFIX = '__draft_workspace__:';
export function isDraftWorkspaceScopeId(sessionId: string): boolean {
  return sessionId.startsWith(DRAFT_PROJECT_SCOPE_PREFIX) || sessionId.startsWith(DRAFT_WORKSPACE_SCOPE_PREFIX);
}

export interface WorkspaceGroup { id: string; name: string; roots: string[] }
export interface WorkspaceDeps {
  configRoot?: string;
  isSessionKnown?: (sessionId: string) => boolean | Promise<boolean>;
  onSessionWorkdirChanged: (sessionId: string) => void | Promise<void>;
  /** Called after a group is deleted with `deleteSessions`, so the host can drop the transcripts. */
  onDeleteWorkspaceSessions?: (sessionIds: string[]) => void | Promise<void>;
  push: ServicePush;
  /** Restore a missing managed working copy only when storage owns a saved snapshot. */
  restoreStorageWorkdir?: (path: string) => Promise<void>;
  pickDirectory: () => Promise<string | null>;
  /** Multi-select variant of `pickDirectory`; an empty array means the user cancelled. Defaults to wrapping `pickDirectory`. */
  pickDirectories?: () => Promise<string[]>;
  /** Optional installation-directory context override (used by tests to simulate packaged Windows/macOS layouts). */
  installationDirectory?: InstallationDirectoryContext;
}

export function pathInside(path: string, root: string): boolean {
  const winPath = /^[a-zA-Z]:(?:[/\\]|$)/u.test(path) || path.startsWith('\\\\');
  const winRoot = /^[a-zA-Z]:(?:[/\\]|$)/u.test(root) || root.startsWith('\\\\');
  if (winPath !== winRoot) return false;
  if (winPath) {
    const rel = win32.relative(win32.resolve(root).toLowerCase(), win32.resolve(path).toLowerCase());
    return rel === '' || (!win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\'));
  }
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')));
}

export function normalizeProjectPath(input: unknown): string | undefined {
  const raw = string(input).trim();
  if (!raw || raw.includes('\0')) return undefined;
  if (raw.startsWith('ssh://')) {
    const rest = raw.slice('ssh://'.length);
    const slash = rest.indexOf('/');
    if (slash < 0) return raw;
    const remotePath = rest.slice(slash).replace(/\/+$/, '') || '/';
    return `ssh://${rest.slice(0, slash)}${remotePath}`;
  }
  const stripped = stripWindowsExtendedPrefix(raw);
  if (!isAbsolute(stripped) && !win32.isAbsolute(stripped)) return undefined;
  if (/^[a-zA-Z]:(?:[/\\]|$)/u.test(stripped) || stripped.startsWith('\\\\')) {
    const normalized = win32.normalize(stripped);
    const trimmed = normalized.replace(/\\+$/, '');
    if (/^[a-zA-Z]:$/u.test(trimmed)) return `${trimmed[0]!.toUpperCase()}:\\`;
    if (/^[a-zA-Z]:\\/u.test(trimmed)) return `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}`;
    const parsedRoot = win32.parse(normalized).root.replace(/\\+$/, '');
    return trimmed && trimmed !== parsedRoot ? trimmed : win32.parse(normalized).root;
  }
  const trimmed = stripped.replace(/\/+$/, '');
  return trimmed || '/';
}

export function projectPathComparisonKey(path: string): string {
  return /^[a-zA-Z]:\\/u.test(path) || path.startsWith('\\\\') ? path.toLowerCase() : path;
}

function resolveRegisteredProjectPath(roots: readonly string[], candidate: string): string {
  const key = projectPathComparisonKey(candidate);
  return roots.find(root => projectPathComparisonKey(root) === key) ?? candidate;
}

function get(db: DatabaseSync, key: string): string | undefined {
  const value = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value;
  return typeof value === 'string' ? value : undefined;
}
function put(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
function json(raw: string | undefined): unknown {
  try { return JSON.parse(raw ?? 'null'); } catch { return null; }
}
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}
function roots(value: unknown): string[] {
  return [...new Set(strings(value).map(normalizeProjectPath).filter((item): item is string => item !== undefined))];
}
function groups(db: DatabaseSync): WorkspaceGroup[] {
  const value = json(get(db, 'workspace.groups'));
  if (!Array.isArray(value)) return [];
  return value.flatMap(raw => {
    const row = object(raw), id = string(row.id).trim(), paths = roots(row.roots);
    const rawName = string(row.name).trim();
    const name = rawName || (paths.length ? basename(paths[0]!) : '');
    return id && (paths.length > 0 || name.length > 0) ? [{ id, name, roots: paths }] : [];
  });
}

/** Keep `sidebar.preferences` references consistent when a project key is upgraded or deleted. */
function rewriteSidebarPreferencesProjectKey(db: DatabaseSync, oldKey: string, nextKey: string | null): void {
  const raw = json(get(db, 'sidebar.preferences'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const prefs = { ...(raw as Record<string, unknown>) };
  let dirty = false;
  if (Array.isArray(prefs.pinnedProjectKeys)) {
    const updated = [...new Set(prefs.pinnedProjectKeys.flatMap(item => {
      if (typeof item !== 'string') return [];
      if (item !== oldKey) return [item];
      dirty = true;
      return nextKey ? [nextKey] : [];
    }))];
    if (dirty) prefs.pinnedProjectKeys = updated;
  }
  if (Array.isArray(prefs.customSections)) {
    const oldToken = `project:${oldKey}`;
    const nextToken = nextKey ? `project:${nextKey}` : null;
    let sectionsDirty = false;
    const sections = prefs.customSections.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const rec = entry as Record<string, unknown>;
      if (!Array.isArray(rec.itemKeys)) return entry;
      let rowChanged = false;
      const itemKeys = [...new Set(rec.itemKeys.flatMap(token => {
        if (typeof token !== 'string') return [];
        if (token !== oldToken) return [token];
        rowChanged = true;
        return nextToken ? [nextToken] : [];
      }))];
      if (!rowChanged) return entry;
      sectionsDirty = true;
      return { ...rec, itemKeys };
    });
    if (sectionsDirty) {
      prefs.customSections = sections;
      dirty = true;
    }
  }
  if (prefs.projectThreadOrders && typeof prefs.projectThreadOrders === 'object' && !Array.isArray(prefs.projectThreadOrders)) {
    const orders = { ...(prefs.projectThreadOrders as Record<string, unknown>) };
    if (Object.hasOwn(orders, oldKey)) {
      const existing = orders[oldKey];
      delete orders[oldKey];
      if (nextKey && !Object.hasOwn(orders, nextKey)) orders[nextKey] = existing;
      prefs.projectThreadOrders = orders;
      dirty = true;
    }
  }
  if (dirty) put(db, 'sidebar.preferences', JSON.stringify(prefs));
}
function ensureTables(db: DatabaseSync): void {
  db.exec('CREATE TABLE IF NOT EXISTS session_workdirs (session_id TEXT PRIMARY KEY, workdir TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS session_workspaces (session_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  // A session's project membership is its own record, independent
  // of the directory the session runs in. A worktree session keeps the worktree
  // path as its cwd while this row pins it to the origin repository's project.
  db.exec('CREATE TABLE IF NOT EXISTS session_project_assignments (session_id TEXT PRIMARY KEY, project_root TEXT NOT NULL, updated_at INTEGER NOT NULL)');
}
function assignmentOf(db: DatabaseSync, sessionId: string): string | undefined {
  const value = db.prepare('SELECT project_root FROM session_project_assignments WHERE session_id = ?').get(sessionId)?.project_root;
  return typeof value === 'string' && value ? value : undefined;
}
function managedWorktreeOrigin(db: DatabaseSync, path: string): string | undefined {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_worktree_origins'").get()) return undefined;
  const value = db.prepare('SELECT repo_root FROM managed_worktree_origins WHERE path = ?').get(path)?.repo_root;
  return typeof value === 'string' && value ? value : undefined;
}
/** One-time cleanup of managed worktree paths that older builds registered as projects. */
function migrateWorktreeProjects(db: DatabaseSync, isManaged: (path: string) => boolean): void {
  if (get(db, 'workspace.worktree_projects_separated.v1') === '1') return;
  const saved = projectState(db);
  const keptRoots = saved.roots.filter(root => !isManaged(root));
  const keptOrder = saved.order.filter(root => !isManaged(root));
  const staleLabels = Object.keys(saved.labels).filter(root => isManaged(root));
  if (keptRoots.length !== saved.roots.length || keptOrder.length !== saved.order.length || staleLabels.length) {
    saved.roots = keptRoots; saved.order = keptOrder;
    for (const root of staleLabels) delete saved.labels[root];
    writeProjectState(db, saved, true);
  }
  if (saved.active && isManaged(saved.active)) put(db, 'workspace.active_root', '');
  put(db, 'workspace.worktree_projects_separated.v1', '1');
}

/**
 * Friendship scratch directories that reached the registry before the bind guard
 * existed: drop them from the registry, the dragged sidebar order and the session
 * assignments that filed conversations under the scratch path. The shared space is
 * a product-owned conversation home, never a project identity.
 */
function migrateFriendHomeProjects(db: DatabaseSync, isFriendHome: (path: string) => boolean): void {
  if (get(db, 'workspace.friend_home_projects_separated.v1') === '1') return;
  ensureTables(db);
  const saved = projectState(db);
  const homes = new Set(saved.roots.filter(isFriendHome));
  for (const key of saved.order) if (isFriendHome(key)) homes.add(key);
  const assigned = db.prepare('SELECT session_id, project_root FROM session_project_assignments').all()
    .map(row => ({ sessionId: string(row.session_id), root: string(row.project_root) }))
    .filter(row => isFriendHome(row.root));
  const activeIsHome = saved.active !== null && isFriendHome(saved.active);
  if (homes.size || assigned.length || activeIsHome) {
    saved.roots = saved.roots.filter(root => !homes.has(root));
    saved.order = saved.order.filter(key => !homes.has(key));
    for (const root of homes) delete saved.labels[root];
    if (activeIsHome) { saved.active = null; put(db, 'workspace.active_root', ''); }
    writeProjectState(db, saved, true);
    put(db, 'workspace.sidebar_project_order', JSON.stringify(sidebarProjectOrder(db).filter(key => !homes.has(key))));
    for (const row of assigned) db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(row.sessionId);
  }
  put(db, 'workspace.friend_home_projects_separated.v1', '1');
}
/** Roots owned by workspace groups: member folders live inside their container. */
function workspaceMemberRoots(db: DatabaseSync): Set<string> {
  return new Set(groups(db).flatMap(group => group.roots));
}
function projectState(db: DatabaseSync) {
  return {
    roots: strings(json(get(db, 'workspace.roots'))),
    order: strings(json(get(db, 'workspace.project_order'))),
    labels: Object.fromEntries(Object.entries(object(json(get(db, 'workspace.labels')))).filter((entry): entry is [string, string] => typeof entry[1] === 'string')),
    active: get(db, 'workspace.active_root')?.trim() || null,
  };
}

/**
 * The sidebar's Projects-section order, dragged by the user.
 *
 * This row covers MORE than the project registry: the section also holds
 * multi-folder workspace containers (`ws:<id>`) and friend groups
 * (`friend:<id>`), neither of which is a registered root. It is therefore kept
 * as its own row rather than folded into `workspace.project_order`, whose keys
 * are registry paths and which every other host consumer (the project picker,
 * worktree registration, the mobile projection) reads as exactly that.
 *
 * The two rows are written together and kept consistent: the registry order is
 * derived from this one, so the picker lists projects in the order the sidebar
 * shows them. See `projectsReorder`.
 */
function sidebarProjectOrder(db: DatabaseSync): string[] {
  return strings(json(get(db, 'workspace.sidebar_project_order')));
}
function writeProjectState(db: DatabaseSync, saved: ReturnType<typeof projectState>, labels: boolean): void {
  put(db, 'workspace.roots', JSON.stringify(saved.roots));
  put(db, 'workspace.project_order', JSON.stringify(saved.order));
  if (labels) put(db, 'workspace.labels', JSON.stringify(saved.labels));
}

/** The existing one-time cleanup preserves explicitly labelled or independently used projects. */
function migrateMembers(db: DatabaseSync): void {
  if (get(db, 'workspace.project_members_separated.v1') === '1') return;
  ensureTables(db);
  const members = new Set(groups(db).flatMap(group => group.roots));
  if (members.size) {
    const standalone = new Set(db.prepare('SELECT sw.workdir FROM session_workdirs sw LEFT JOIN session_workspaces ws ON ws.session_id = sw.session_id WHERE ws.session_id IS NULL').all().map(row => row.workdir));
    const saved = projectState(db), before = { roots: [...saved.roots], projectOrder: [...saved.order], activeRoot: saved.active };
    saved.roots = saved.roots.filter(root => !members.has(root) || Object.hasOwn(saved.labels, root) || standalone.has(root));
    saved.order = saved.order.filter(root => saved.roots.includes(root));
    if (saved.active && !saved.roots.includes(saved.active)) { saved.active = null; put(db, 'workspace.active_root', ''); }
    if (JSON.stringify(before) !== JSON.stringify({ roots: saved.roots, projectOrder: saved.order, activeRoot: saved.active })) {
      put(db, 'workspace.project_members_separated.backup.v1', JSON.stringify(before));
    }
    writeProjectState(db, saved, false);
  }
  put(db, 'workspace.project_members_separated.v1', '1');
}
function registerProject(db: DatabaseSync, rawPath: string, label?: string, options: { promote?: boolean; clearLabel?: boolean } = {}): string {
  migrateMembers(db);
  const saved = projectState(db);
  const path = resolveRegisteredProjectPath(saved.roots, rawPath);
  const isNew = !saved.roots.includes(path);
  const ordered = new Set(saved.order);
  const missing = saved.roots.filter(root => !ordered.has(root)).sort((a, b) => basename(a).localeCompare(basename(b)));
  if (missing.length) saved.order = [...saved.order, ...missing];
  if (isNew) {
    const sidebarOrder = sidebarProjectOrder(db);
    const inSidebarOrder = sidebarOrder.some(key => projectPathComparisonKey(key) === projectPathComparisonKey(path));
    if (options.promote) {
      saved.roots = [path, ...saved.roots];
      saved.order = [path, ...saved.order.filter(root => root !== path)];
      if (sidebarOrder.length && !inSidebarOrder) put(db, 'workspace.sidebar_project_order', JSON.stringify([path, ...sidebarOrder]));
    } else {
      saved.roots = [...saved.roots, path];
      saved.order = [...saved.order.filter(root => root !== path), path];
      if (sidebarOrder.length && !inSidebarOrder) put(db, 'workspace.sidebar_project_order', JSON.stringify([...sidebarOrder, path]));
    }
  }
  const cleanLabel = label?.trim();
  let labelMutated = false;
  if (cleanLabel) {
    saved.labels[path] = cleanLabel;
    labelMutated = true;
  } else if (options.clearLabel && Object.hasOwn(saved.labels, path)) {
    delete saved.labels[path];
    labelMutated = true;
  }
  writeProjectState(db, saved, labelMutated);
  return path;
}

/** Owns workspace preferences, never the engine or the lifetime of user folders. */
export class WorkspaceStore {
  readonly configRoot: string;
  private readonly scratch = new Map<string, string>();
  private readonly invalidationListeners = new Set<(sessionId: string) => void>();
  private readonly directoryLeases = new DirectoryLeases();
  private readonly directoryReservations = new Map<symbol, string[]>();
  constructor(private readonly deps: WorkspaceDeps) { this.configRoot = deps.configRoot ?? configRootFrom(); }

  isInsideInstallationDirectory(path: string): boolean {
    return isPathInsideInstallationDirectory(path, this.deps.installationDirectory);
  }
  private installationDirectoryBlockedResult(): JsonObject {
    return { error: INSTALLATION_DIRECTORY_ERROR_MESSAGE, errorCode: INSTALLATION_DIRECTORY_ERROR_CODE };
  }

  isManagedWorktree(path: string): boolean {
    const roots = [join(this.configRoot, 'worktrees'), managedWorktreeRoot(this.configRoot)];
    if (roots.some(root => resolve(path) !== resolve(root) && pathInside(path, root))) return true;
    return this.readExistingSettings(false, db => {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_worktree_origins'").get()) return false;
      return db.prepare('SELECT 1 FROM managed_worktree_origins WHERE path = ?').get(resolve(path)) !== undefined;
    });
  }
  customWorkdir(sessionId: string): string | undefined {
    return withSettingsDb(this.configRoot, db => {
      ensureTables(db);
      const value = db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(sessionId)?.workdir;
      return typeof value === 'string' && value ? value : undefined;
    });
  }
  private draftScope(sessionId: string): { workspaceId?: string; roots: string[] } {
    if (sessionId.startsWith(DRAFT_WORKSPACE_SCOPE_PREFIX)) {
      const workspaceId = sessionId.slice(DRAFT_WORKSPACE_SCOPE_PREFIX.length);
      const group = this.readExistingSettings<WorkspaceGroup | undefined>(undefined, db =>
        groups(db).find(group => group.id === workspaceId));
      if (!group) throw new IpcHandlerError('FORBIDDEN', 'Unknown draft workspace');
      return {
        workspaceId,
        roots: group.roots.length ? group.roots : [join(this.configRoot, 'sessions', '__draft__')],
      };
    }
    const path = normalizeProjectPath(sessionId.slice(DRAFT_PROJECT_SCOPE_PREFIX.length));
    if (path?.startsWith('ssh://')) {
      const registered = this.readExistingSettings(false, db => {
        const saved = projectState(db);
        return saved.active === path || saved.roots.includes(path) || groups(db).some(group => group.roots.includes(path));
      });
      if (registered) return { roots: [path] };
    } else if (path && isAbsolute(path) && this.scopeRoots().includes(resolve(path))) {
      return { roots: [resolve(path)] };
    }
    throw new IpcHandlerError('FORBIDDEN', 'Unregistered draft project directory');
  }
  workspaceId(sessionId: string): string | undefined {
    if (isDraftWorkspaceScopeId(sessionId)) return this.draftScope(sessionId).workspaceId;
    return withSettingsDb(this.configRoot, db => {
      ensureTables(db);
      const value = db.prepare('SELECT workspace_id FROM session_workspaces WHERE session_id = ?').get(sessionId)?.workspace_id;
      return typeof value === 'string' && value ? value : undefined;
    });
  }
  /** Decorate a complete metadata page without opening settings.db per row. */
  decorateSessionRows(rows: Json[], database?: DatabaseSync): Json[] {
    if (!rows.length) return [];
    const decorate = (db: DatabaseSync): Json[] => {
      ensureTables(db);
      const ids = rows.map(row => object(row).id).filter((id): id is string => typeof id === 'string');
      const bindings = new Map(db.prepare(`SELECT s.session_id, d.workdir, w.workspace_id, p.project_root FROM (SELECT value AS session_id FROM json_each(?)) s
        LEFT JOIN session_workdirs d ON d.session_id = s.session_id
        LEFT JOIN session_workspaces w ON w.session_id = s.session_id
        LEFT JOIN session_project_assignments p ON p.session_id = s.session_id`).all(JSON.stringify(ids))
        .map(row => [String(row.session_id), row]));
      const paths = rows.map(row => normalizeProjectPath(object(row).workdir)).filter((path): path is string => Boolean(path)).map(path => resolve(path));
      const origins = new Map(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'managed_worktree_origins'").get()
        ? db.prepare('SELECT path, repo_root FROM managed_worktree_origins WHERE path IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(paths)).map(row => [String(row.path), row.repo_root]) : []);
      const managedRoots = [join(this.configRoot, 'worktrees'), managedWorktreeRoot(this.configRoot, db)];
      const sessionsRoot = join(this.configRoot, 'sessions');
      const savedRoots = projectState(db).roots;
      const projectRoots = new Map<string, string | null>();
      return rows.map(row => {
        const value = object(row), id = value.id;
        if (typeof id !== 'string') return row;
        const bound = bindings.get(id);
        const workspaceMembership = typeof bound?.workspace_id === 'string' && bound.workspace_id ? bound.workspace_id : null;
        const explicitlyProjectless = !workspaceMembership && typeof bound?.project_root === 'string' && bound.project_root === '';
        const normalizedWorkdir = normalizeProjectPath(value.workdir);
        const managedSession = Boolean(normalizedWorkdir && !normalizedWorkdir.startsWith('ssh://') && pathInside(normalizedWorkdir, sessionsRoot));
        const rawBoundRoot = !explicitlyProjectless && typeof bound?.project_root === 'string' && bound.project_root ? normalizeProjectPath(bound.project_root) : undefined;
        let projectRoot = rawBoundRoot && (rawBoundRoot.startsWith('ssh://') || !pathInside(rawBoundRoot, sessionsRoot))
          ? resolveRegisteredProjectPath(savedRoots, rawBoundRoot)
          : null;
        if (!explicitlyProjectless && !projectRoot && !managedSession && normalizedWorkdir) {
          if (!projectRoots.has(normalizedWorkdir)) {
            const managed = origins.has(resolve(normalizedWorkdir)) || managedRoots.some(root => resolve(normalizedWorkdir) !== resolve(root) && pathInside(normalizedWorkdir, root));
            const rawRoot = managed ? normalizeProjectPath(origins.get(resolve(normalizedWorkdir))) : normalizedWorkdir;
            projectRoots.set(normalizedWorkdir, rawRoot ? resolveRegisteredProjectPath(savedRoots, rawRoot) : null);
          }
          projectRoot = projectRoots.get(normalizedWorkdir) ?? null;
        }
        const boundWorkdir = typeof bound?.workdir === 'string' && bound.workdir ? bound.workdir : null;
        const boundScratch = Boolean(boundWorkdir && !boundWorkdir.startsWith('ssh://') && pathInside(boundWorkdir, sessionsRoot));
        return { ...value,
          workdir: boundWorkdir && !boundScratch ? boundWorkdir : managedSession ? null : value.workdir ?? null,
          workspaceId: workspaceMembership,
          projectRoot,
          ...(explicitlyProjectless ? { projectless: true } : {}),
        };
      });
    };
    return database ? decorate(database) : withSettingsDb(this.configRoot, decorate);
  }
  workspaceRoots(workspaceId: string): string[] {
    return withSettingsDb(this.configRoot, db => groups(db).find(group => group.id === workspaceId)?.roots ?? []);
  }
  /**
   * Resolve local filesystem roots (repo roots plus any bound worktree workdirs)
   * matching a workspace or project filter for engine-side full-text search.
   */
  localSearchCwdsForScope(scope: { workspaceId?: string | null; projectRoot?: string | null }): { cwds: string[]; isRemoteOnly: boolean } | null {
    const workspaceId = typeof scope.workspaceId === 'string' && scope.workspaceId.trim() ? scope.workspaceId.trim() : undefined;
    const rawProjectRoot = typeof scope.projectRoot === 'string' && scope.projectRoot.trim() ? normalizeProjectPath(scope.projectRoot.trim()) : undefined;
    if (!workspaceId && !rawProjectRoot) return null;
    const normalizeRootEntry = (value: unknown): string | undefined => {
      const normalized = normalizeProjectPath(value);
      if (!normalized) return undefined;
      if (normalized.startsWith('ssh://')) return normalized.replace(/\/+$/, '') || normalized;
      return resolve(normalized);
    };
    const defaultRoot = rawProjectRoot ? normalizeRootEntry(rawProjectRoot) : undefined;
    return this.readExistingSettings<{ cwds: string[]; isRemoteOnly: boolean }>(
      { cwds: defaultRoot ? [defaultRoot] : [], isRemoteOnly: false },
      db => {
        const roots = new Set<string>();
        const addRoot = (value: unknown) => {
          const entry = normalizeRootEntry(value);
          if (entry) roots.add(entry);
        };
        const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
        if (workspaceId) {
          const group = tables.has('settings') ? groups(db).find(item => item.id === workspaceId) : undefined;
          for (const root of group?.roots ?? []) addRoot(root);
          if (tables.has('session_workspaces') && tables.has('session_workdirs')) {
            const rows = db.prepare('SELECT d.workdir FROM session_workspaces w JOIN session_workdirs d ON d.session_id = w.session_id WHERE w.workspace_id = ?').all(workspaceId);
            for (const row of rows) addRoot(row.workdir);
          }
        }
        if (rawProjectRoot) {
          addRoot(rawProjectRoot);
          if (tables.has('session_project_assignments') && tables.has('session_workdirs')) {
            const rows = db.prepare('SELECT d.workdir FROM session_project_assignments p JOIN session_workdirs d ON d.session_id = p.session_id WHERE p.project_root = ?').all(rawProjectRoot);
            for (const row of rows) addRoot(row.workdir);
          }
        }
        const localBaseRoots = [...roots].filter(item => !item.startsWith('ssh://'));
        if (tables.has('managed_worktree_origins') && localBaseRoots.length > 0) {
          const origins = db.prepare('SELECT path, repo_root FROM managed_worktree_origins').all();
          for (const row of origins) {
            const repoRoot = normalizeProjectPath(row.repo_root);
            const wtPath = normalizeProjectPath(row.path);
            if (!repoRoot || !wtPath || repoRoot.startsWith('ssh://') || wtPath.startsWith('ssh://')) continue;
            const resolvedRepo = resolve(repoRoot);
            if (localBaseRoots.some(base => resolvedRepo === base || pathInside(resolvedRepo, base))) {
              roots.add(resolve(wtPath));
            }
          }
        }
        return { cwds: [...roots], isRemoteOnly: false };
      },
    );
  }
  extraRoots(sessionId: string): string[] {
    if (isDraftWorkspaceScopeId(sessionId)) return this.draftScope(sessionId).roots.slice(1);
    return this.workspaceRoots(this.workspaceId(sessionId) ?? '').slice(1); }
  contextNote(sessionId: string): string | undefined {
    const paths = this.workspaceRoots(this.workspaceId(sessionId) ?? '');
    if (paths.length < 2) return undefined;
    return 'You are working in a multi-folder workspace. The current working directory is the primary folder; the other folders below are part of the same workspace and are readable, writable, and searched by default. Use absolute paths to read, edit, or run commands in any of them.\n\nWorkspace folders:\n'
      + paths.map((path, i) => '- ' + path + (i === 0 ? ' (primary, current working directory)' : '') + '\n').join('')
      + '\nFile search (grep/glob) spans every folder above by default; pass an explicit path to narrow the search to one folder.';
  }
  rememberScratchWorkdir(sessionId: string, path: string): void { this.scratch.set(sessionId, path); }
  private readExistingSettings<T>(absent: T, operation: (db: DatabaseSync) => T): T {
    const path = settingsDbPath(this.configRoot);
    try { statSync(path); } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return absent;
      throw error;
    }
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 3000');
      return operation(db);
    } finally { db.close(); }
  }
  private readCustomWorkdir(sessionId: string): string | undefined {
    return this.readExistingSettings<string | undefined>(undefined, db => {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_workdirs'").get()) return undefined;
      const value = db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(sessionId)?.workdir;
      return typeof value === 'string' && value ? value : undefined;
    });
  }
  /** Read scope authority without migrations or mkdir while an operation awaits admission. */
  registeredProjectRoots(): string[] {
    return this.readExistingSettings<string[]>([], db => {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
      const saved = tables.has('settings') ? projectState(db) : { roots: [], active: null };
      // The Projects registry alone. Session workdir bindings and workspace
      // memberships are separate registries with their own lifetimes; deriving
      // project identity from them made removal of one surface resurrect or
      // erase the other.
      const paths = [...saved.roots, ...(saved.active ? [saved.active] : [])]
        .filter(path => !pathInside(path, join(this.configRoot, 'sessions')) && !this.isManagedWorktree(path));
      return [...new Set(paths.filter(path => !path.startsWith('ssh://') && isAbsolute(path)).map(path => resolve(path)))];
    });
  }
  /** Every root the user explicitly owns: registered projects plus workspace member folders. Extension scopes validate against this, never against session bindings. */
  scopeRoots(): string[] {
    return this.readExistingSettings<string[]>([], db => {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
      const saved = tables.has('settings') ? projectState(db) : { roots: [], active: null };
      const paths = [...saved.roots, ...(saved.active ? [saved.active] : []),
        ...(tables.has('settings') ? groups(db).flatMap(group => group.roots) : [])];
      // A managed worktree a session actually runs in stays a writable
      // extension scope (its own cwd) while remaining absent from Projects.
      if (tables.has('session_workdirs')) {
        const members = new Set(tables.has('session_workspaces') ? db.prepare('SELECT session_id FROM session_workspaces').all().map(row => String(row.session_id)) : []);
        const directories = new Set(db.prepare('SELECT session_id,workdir FROM session_workdirs').all()
          .filter(row => !members.has(String(row.session_id))).map(row => String(row.workdir)));
        const managedRoots = [join(this.configRoot, 'worktrees'), ...(tables.has('settings') ? [managedWorktreeRoot(this.configRoot, db)] : [])];
        const origins = new Set(tables.has('managed_worktree_origins')
          ? db.prepare('SELECT path FROM managed_worktree_origins').all().map(row => String(row.path)) : []);
        // Classify distinct directories against this snapshot without opening a
        // settings connection for every historical session binding.
        for (const path of directories) {
          if (origins.has(resolve(path)) || managedRoots.some(root => resolve(path) !== resolve(root) && pathInside(path, root))) paths.push(path);
        }
      }
      const filtered = paths.filter(path => !pathInside(path, join(this.configRoot, 'sessions')));
      return [...new Set(filtered.filter(path => !path.startsWith('ssh://') && isAbsolute(path)).map(path => resolve(path)))];
    });
  }
  /** The roots a session's extensions span: its workspace's member folders, else its own workdir. */
  sessionRoots(sessionId: string): string[] {
    const sessionsRoot = join(this.configRoot, 'sessions');
    if (isDraftWorkspaceScopeId(sessionId)) {
      return this.draftScope(sessionId).roots
        .filter(path => isAbsolute(path) && !pathInside(path, sessionsRoot))
        .map(path => resolve(path));
    }
    return this.readExistingSettings<string[]>([], db => {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
      const workspaceId = tables.has('session_workspaces')
        ? db.prepare('SELECT workspace_id FROM session_workspaces WHERE session_id = ?').get(sessionId)?.workspace_id : undefined;
      if (typeof workspaceId === 'string' && workspaceId) {
        const group = groups(db).find(item => item.id === workspaceId);
        if (group) return group.roots.map(path => resolve(path));
      }
      if (!tables.has('session_workdirs')) return [];
      const workdir = db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(sessionId)?.workdir;
      return typeof workdir === 'string' && workdir && !pathInside(workdir, sessionsRoot) ? [resolve(workdir)] : [];
    });
  }
  /** A live chat owns its managed worktree until the chat is deleted or rebound. */
  sessionsInDirectory(root: string): string[] {
    const bound = this.readExistingSettings<string[]>([], db => {
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_workdirs'").get()) return [];
      return db.prepare('SELECT session_id, workdir FROM session_workdirs').all()
        .filter(row => pathInside(String(row.workdir), root))
        .map(row => String(row.session_id));
    });
    return [...new Set([...bound, ...[...this.scratch].filter(([, path]) => pathInside(path, root)).map(([id]) => id)])];
  }
  /** Resolve the binding without creating its cwd, for lease acquisition and cleanup. */
  resolveSessionDirectory(sessionId: string): string {
    if (!sessionId || sessionId.includes('\0')) throw new IpcHandlerError('BAD_REQUEST', 'invalid sessionId');
    if (isDraftWorkspaceScopeId(sessionId)) return this.draftScope(sessionId).roots[0]!;
    return this.readCustomWorkdir(sessionId) ?? (sessionId.startsWith('__')
      ? join(this.configRoot, 'sessions', '__klaus__')
      : this.scratch.get(sessionId) ?? join(this.configRoot, 'sessions', sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')));
  }
  // The execution cwd of an SSH chat is a local scratch directory. Persist
  // the actual workspace binding with the displayed message instead.
  recordAssistantCwd(sessionId: string, messageId: string, executionCwd?: string): string {
    const cwd = this.resolveSessionDirectory(sessionId);
    if (!cwd.startsWith('ssh://') && executionCwd && isAbsolute(executionCwd)) return executionCwd;
    return withSettingsTransaction(this.configRoot, db => {
      db.exec('CREATE TABLE IF NOT EXISTS assistant_workdirs (session_id TEXT, message_id TEXT, cwd TEXT NOT NULL, PRIMARY KEY(session_id, message_id))');
      db.prepare('INSERT OR IGNORE INTO assistant_workdirs VALUES (?, ?, ?)').run(sessionId, messageId, cwd);
      return String(db.prepare('SELECT cwd FROM assistant_workdirs WHERE session_id=? AND message_id=?').get(sessionId, messageId)!.cwd);
    });
  }
  restoreAssistantCwds(sessionId: string, history: Json): void {
    const rows = object(history).messages;
    if (!Array.isArray(rows)) return;
    this.readExistingSettings(undefined, db => {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_workdirs'").get()) return;
      const sources = new Map(db.prepare('SELECT message_id, cwd FROM assistant_workdirs WHERE session_id=?')
        .all(sessionId).map(record => [record.message_id, record.cwd]));
      for (const value of rows) {
        const row = object(value);
        if (row.role !== 'assistant' || typeof row.uuid !== 'string') continue;
        const cwd = sources.get(row.uuid);
        if (typeof cwd === 'string') row.cwd = cwd;
      }
    });
  }
  forgetAssistantCwds(sessionId: string): void {
    withSettingsDb(this.configRoot, db => {
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_workdirs'").get()) {
        db.prepare('DELETE FROM assistant_workdirs WHERE session_id=?').run(sessionId);
      }
    });
  }
  /** The SSH target and remote root when this session's binding is remote, else null. */
  remoteBinding(sessionId: string): SshWorkdir | null {
    return splitSshWorkdir(this.resolveSessionDirectory(sessionId));
  }
  /** Local-only consumers refuse remote bindings loudly instead of misreading the URL as a path. */
  requireLocalSessionDirectory(sessionId: string): string {
    const path = this.resolveSessionDirectory(sessionId);
    if (path.startsWith('ssh://')) throw new IpcHandlerError('REMOTE_WORKSPACE', 'This surface does not support remote workspaces yet');
    return path;
  }
  async sessionDirectory(sessionId: string): Promise<string> {
    const path = this.resolveSessionDirectory(sessionId);
    if (path.startsWith('ssh://')) return path;
    if (isDraftWorkspaceScopeId(sessionId)) {
      if (this.isManagedWorktree(path)) await this.deps.restoreStorageWorkdir?.(path);
      return path;
    }
    await this.deps.restoreStorageWorkdir?.(path);
    return this.withDirectoryOperation(async () => [path], async () => {
      if (this.readCustomWorkdir(sessionId)) {
        let directory;
        try { directory = await stat(path); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new IpcHandlerError('WORKDIR_MISSING', 'This chat’s working directory no longer exists');
          throw error;
        }
        if (!directory.isDirectory()) throw new IpcHandlerError('WORKDIR_MISSING', 'This chat’s working directory is not a directory');
        if (this.isManagedWorktree(path)) {
          try { if (!(await stat(join(path, '.git'))).isFile()) throw new IpcHandlerError('WORKTREE_MISSING', 'This chat’s worktree no longer exists'); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new IpcHandlerError('WORKTREE_MISSING', 'This chat’s worktree no longer exists');
            throw error;
          }
        }
        return path;
      }
      await mkdir(path, { recursive: true, mode: 0o700 }); return path;
    });
  }
  withDirectoryOperation<T>(roots: () => Promise<string[]>, operation: () => T | Promise<T>): Promise<T> {
    return this.directoryLeases.run(roots, operation);
  }
  async quiesceDirectory(root: string, drain: (roots: string[]) => void | Promise<void> = () => {}): Promise<() => void> {
    const id = Symbol('workspace-directory');
    try {
      const release = await this.directoryLeases.quiesce(root, async roots => {
        this.directoryReservations.set(id, roots); await drain(roots);
      });
      return () => { this.directoryReservations.delete(id); release(); };
    } catch (error) { this.directoryReservations.delete(id); throw error; }
  }
  directoryOverlaps(paths: string[], roots: string[]): Promise<boolean> { return this.directoryLeases.overlaps(paths, roots); }

  /** Clear durable and scratch references after removal, while its reservation is held. */
  async detachDirectory(root: string): Promise<string[]> {
    const target = resolve(root), canonical = [...new Set([target, ...[...this.directoryReservations.values()].filter(paths => paths.includes(target)).flat()])];
    const snapshot = (db: DatabaseSync) => {
      ensureTables(db);
      return {
        workdirs: db.prepare('SELECT session_id, workdir FROM session_workdirs ORDER BY session_id').all(),
        memberships: db.prepare('SELECT session_id, workspace_id FROM session_workspaces ORDER BY session_id').all(),
        groups: groups(db), projects: projectState(db), scratch: [...this.scratch],
        sidebarOrder: sidebarProjectOrder(db),
      };
    };
    for (let attempt = 0; attempt < 8; attempt++) {
      const before = withSettingsDb(this.configRoot, snapshot), removed = new Set<string>();
      const candidates = [...before.workdirs.map(row => String(row.workdir)), ...before.groups.flatMap(group => group.roots), ...before.projects.roots,
        ...before.projects.order, ...Object.keys(before.projects.labels), ...(before.projects.active ? [before.projects.active] : []), ...before.scratch.map(([, path]) => path)];
      for (const path of [...new Set(candidates)]) if (await this.directoryLeases.overlaps([path], canonical)) removed.add(path);
      const affectedGroups = new Set(before.groups.filter(group => group.roots.some(path => removed.has(path))).map(group => group.id));
      const ids = new Set(before.workdirs.filter(row => removed.has(String(row.workdir))).map(row => String(row.session_id)));
      for (const row of before.memberships) if (affectedGroups.has(String(row.workspace_id))) ids.add(String(row.session_id));
      for (const [id, path] of before.scratch) if (removed.has(path)) ids.add(id);
      const committed = withSettingsTransaction(this.configRoot, db => {
        if (JSON.stringify(snapshot(db)) !== JSON.stringify(before)) return false;
        for (const id of ids) {
          db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(id);
          db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(id);
          db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(id);
        }
        const keptGroups = before.groups
          .map(group => ({
            ...group,
            hadFolders: group.roots.length > 0,
            roots: group.roots.filter(path => !removed.has(path)),
          }))
          .filter(group => group.roots.length > 0 || !group.hadFolders)
          .map(({ id, name, roots }) => ({ id, name, roots }));
        if (affectedGroups.size) put(db, 'workspace.groups', JSON.stringify(keptGroups));
        const saved = before.projects;
        saved.roots = saved.roots.filter(path => !removed.has(path)); saved.order = saved.order.filter(path => !removed.has(path));
        for (const path of removed) delete saved.labels[path];
        writeProjectState(db, saved, true);
        // A detached directory also loses its dragged sidebar slot; the row keeps
        // workspace and friend keys, which are not paths and so are unaffected.
        put(db, 'workspace.sidebar_project_order', JSON.stringify(before.sidebarOrder.filter(key => !removed.has(key))));
        if (saved.active && removed.has(saved.active)) put(db, 'workspace.active_root', '');
        return true;
      });
      if (!committed) continue;
      for (const [id, path] of before.scratch) if (removed.has(path)) this.scratch.delete(id);
      const detached = [...ids].sort();
      // Resource cleanup happens after the DB commit. Avoid rebuilding engines in this hook.
      for (const id of detached) {
        for (const listener of this.invalidationListeners) listener(id);
        this.deps.push('chat:event', { type: 'workspace:invalidated', sessionId: id });
      }
      return detached;
    }
    throw new IpcHandlerError('WORKSPACE_BUSY', 'Workspace bindings changed while removing the directory');
  }
  async getWorkdir(payload: JsonObject): Promise<Json> {
    const id = string(payload.sessionId);
    const known = (await this.deps.isSessionKnown?.(id)) || await this.hasTranscript(id);
    return { custom: this.customWorkdir(id) ?? null, hasMessages: known };
  }
  async getResolvedWorkdir(payload: JsonObject): Promise<Json> {
    const id = string(payload.sessionId);
    return { workdir: id ? await this.sessionDirectory(id) : null };
  }
  private async hasTranscript(id: string): Promise<boolean> {
    if (!id || /[/\\\0]/.test(id)) return false;
    const exists = async (path: string) => { try { return (await stat(path)).size > 0; } catch { return false; } };
    try {
      const root = join(this.configRoot, 'projects');
      const dirs = await readdir(root);
      // One project directory accumulates per workdir ever seen, which reaches
      // tens of thousands of entries; a sequential stat per directory made
      // every historical-session open pay seconds inside session:get-workdir.
      // Probe in parallel chunks and stop at the first hit instead.
      for (let i = 0; i < dirs.length; i += 512) {
        const hits = await Promise.all(dirs.slice(i, i + 512).map(dir => exists(join(root, dir, id + '.jsonl'))));
        if (hits.some(hit => hit)) return true;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    try {
      for (const file of await readdir(join(this.configRoot, 'sessions'))) {
        if (file.replace(/^\d{10,}-/, '') === id + '.jsonl' && await exists(join(this.configRoot, 'sessions', file))) return true;
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    return false;
  }

  /** Used by session creation/import before an engine session exists. */
  bindSession(sessionId: string, context: { workdir?: string; workspaceId?: string; projectRoot?: string }): void {
    if (!sessionId) throw new IpcHandlerError('BAD_REQUEST', 'invalid sessionId');
    withSettingsTransaction(this.configRoot, db => {
      ensureTables(db);
      const group = context.workspaceId ? groups(db).find(item => item.id === context.workspaceId) : undefined;
      if (context.workspaceId && !group) throw new IpcHandlerError('BAD_REQUEST', 'unknown workspace');
      if (group && group.roots.length === 0) {
        const explicitWorkdir = normalizeProjectPath(context.workdir);
        if (explicitWorkdir) {
          db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(sessionId, explicitWorkdir, Date.now());
        } else {
          db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(sessionId);
        }
        db.prepare('INSERT INTO session_workspaces (session_id, workspace_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, updated_at = excluded.updated_at').run(sessionId, group.id, Date.now());
        db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(sessionId);
        return;
      }
      const paths = group?.roots;
      const path = paths?.[0] ?? normalizeProjectPath(context.workdir);
      if (!path) throw new IpcHandlerError('BAD_REQUEST', 'invalid dir');
      db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(sessionId, path, Date.now());
      if (context.workspaceId) {
        db.prepare('INSERT INTO session_workspaces (session_id, workspace_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, updated_at = excluded.updated_at').run(sessionId, context.workspaceId, Date.now());
      } else {
        db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(sessionId);
        // A friendship's shared directory is a product-owned conversation home,
        // not a user project: binding a session there must neither register it
        // into the project registry nor steal the default project for new chats.
        // A workspace member folder is never a bare project: binding an
        // unbound session there must not register it nor steal the default.
        const isSessionScratch = !path.startsWith('ssh://') && pathInside(path, join(this.configRoot, 'sessions'));
        if (!isSessionScratch && !this.isManagedWorktree(path) && !isFriendScratchWorkdir(this.configRoot, path) && !workspaceMemberRoots(db).has(path)) {
          const canonical = registerProject(db, path);
          put(db, 'workspace.active_root', canonical);
        }
      }
      // Project membership is locked at bind time and never follows the cwd: a
      // workspace session belongs to no bare project, a managed worktree session
      // belongs to the origin repository, and an explicit projectRoot (passed at
      // creation) wins over inference so the assignment survives later rebinds.
      const isSessionScratch = !path.startsWith('ssh://') && pathInside(path, join(this.configRoot, 'sessions'));
      const explicit = normalizeProjectPath(context.projectRoot);
      const rawAssignment = context.workspaceId || isSessionScratch ? undefined
        : explicit ?? (this.isManagedWorktree(path) ? normalizeProjectPath(managedWorktreeOrigin(db, path))
          : isFriendScratchWorkdir(this.configRoot, path) ? undefined : normalizeProjectPath(path));
      const assignment = rawAssignment ? resolveRegisteredProjectPath(projectState(db).roots, rawAssignment) : undefined;
      if (assignment) {
        db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET project_root = excluded.project_root, updated_at = excluded.updated_at').run(sessionId, assignment, Date.now());
      } else {
        db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(sessionId);
      }
    });
  }
  /**
   * Assigns an imported session to a registered project without changing the
   * user's active project selection.
   */
  assignImportedSessionToProject(sessionId: string, projectPath: string): boolean {
    const normalized = normalizeProjectPath(projectPath);
    if (!sessionId || !normalized) return false;
    return withSettingsTransaction(this.configRoot, db => {
      ensureTables(db);
      const saved = projectState(db);
      const assignment = resolveRegisteredProjectPath(saved.roots, normalized);
      if (!saved.roots.includes(assignment)) return false;
      const now = Date.now();
      db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(sessionId, assignment, now);
      db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(sessionId);
      db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET project_root = excluded.project_root, updated_at = excluded.updated_at').run(sessionId, assignment, now);
      return true;
    });
  }
  forgetSession(sessionId: string): void {
    withSettingsTransaction(this.configRoot, db => {
      ensureTables(db);
      db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(sessionId);
      db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(sessionId);
    });
  }
  /** The project a session belongs to, independent of the directory it runs in. */
  projectAssignment(sessionId: string): string | undefined {
    return withSettingsDb(this.configRoot, db => {
      ensureTables(db);
      return assignmentOf(db, sessionId);
    });
  }
  /** Origin repository of a managed worktree path; undefined for anything else. */
  resolveProjectRoot(path: string): string | undefined {
    const normalized = normalizeProjectPath(path);
    if (!normalized) return undefined;
    return withSettingsDb(this.configRoot, db => {
      ensureTables(db);
      if (!this.isManagedWorktree(normalized)) return normalized;
      return managedWorktreeOrigin(db, normalized);
    });
  }
  private async changed(sessionId: string): Promise<void> {
    for (const listener of this.invalidationListeners) listener(sessionId);
    try { await this.deps.onSessionWorkdirChanged(sessionId); }
    finally { this.deps.push('chat:event', { type: 'workspace:invalidated', sessionId }); }
  }
  onInvalidated(listener: (sessionId: string) => void): () => void {
    this.invalidationListeners.add(listener); return () => { this.invalidationListeners.delete(listener); };
  }
  async setWorkdir(payload: JsonObject, assertCurrent?: () => void): Promise<Json> {
    const id = string(payload.sessionId), dir = normalizeProjectPath(payload.dir);
    if (!id) return { error: 'invalid sessionId' };
    if (!dir) return { error: 'invalid dir' };
    if (this.isInsideInstallationDirectory(dir)) return this.installationDirectoryBlockedResult();
    return this.withDirectoryOperation(async () => [dir], async () => {
      assertCurrent?.();
      if (!dir.startsWith('ssh://')) {
        const directory = await stat(dir).catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new IpcHandlerError('WORKDIR_MISSING', 'The selected working directory no longer exists');
          throw error;
        });
        if (!directory.isDirectory()) throw new IpcHandlerError('WORKDIR_MISSING', 'The selected working directory is not a directory');
      }
      this.bindSession(id, { workdir: dir }); await this.changed(id); return { ok: true };
    });
  }
  async clearWorkdir(payload: JsonObject): Promise<Json> {
    const id = string(payload.sessionId); if (!id) return { error: 'invalid sessionId' };
    this.forgetSession(id); await this.changed(id); return { ok: true };
  }
  async setWorkspace(payload: JsonObject): Promise<Json> {
    const id = string(payload.sessionId).trim(), workspaceId = string(payload.workspaceId).trim();
    if (!id) return { error: 'invalid sessionId' };
    if (!workspaceId) return this.clearWorkdir({ sessionId: id });
    const group = withSettingsDb(this.configRoot, db => groups(db).find(item => item.id === workspaceId));
    if (!group) return { error: 'unknown workspace' };
    const paths = group.roots;
    if (!paths.length) {
      this.bindSession(id, { workspaceId });
      await this.changed(id);
      return { ok: true };
    }
    return this.withDirectoryOperation(async () => paths, async () => {
      if (JSON.stringify(this.workspaceRoots(workspaceId)) !== JSON.stringify(paths)) {
        throw new IpcHandlerError('WORKSPACE_CHANGED', 'Workspace folders changed; select the workspace again');
      }
      this.bindSession(id, { workspaceId }); await this.changed(id); return { ok: true };
    });
  }
  async pickWorkdir(): Promise<Json> { return { path: await this.deps.pickDirectory() }; }
  async pickWorkdirs(): Promise<Json> {
    const pick = this.deps.pickDirectories ?? (async () => {
      const one = await this.deps.pickDirectory();
      return one ? [one] : [];
    });
    return { paths: [...new Set(strings(await pick()))] };
  }
  list(): Json {
    return withSettingsTransaction(this.configRoot, db => { migrateMembers(db); return { workspaces: groups(db).map(group => ({ ...group })) }; });
  }
  save(payload: JsonObject): Json {
    const paths = roots(payload.roots);
    const rawName = string(payload.name).trim();
    if (!paths.length && !rawName) return { error: 'a workspace needs at least one folder' };
    if (paths.some(path => this.isInsideInstallationDirectory(path))) return this.installationDirectoryBlockedResult();
    const replaceRaw = payload.replaceProjectPath !== undefined ? normalizeProjectPath(payload.replaceProjectPath) : undefined;
    const invalidated = new Set<string>();
    const result = withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); ensureTables(db);
      const id = string(payload.id).trim() || randomUUID(), name = rawName || basename(paths[0]!);
      const saved = groups(db), index = saved.findIndex(group => group.id === id), group = { id, name, roots: paths };
      const previous = index >= 0 ? saved[index] : undefined;
      const key = `ws:${id}`;
      let replacedProjectKey: string | undefined;
      if (replaceRaw) {
        const projects = projectState(db);
        const oldPath = resolveRegisteredProjectPath(projects.roots, replaceRaw);
        replacedProjectKey = oldPath;
        projects.roots = projects.roots.filter(root => root !== oldPath);
        projects.order = projects.order.filter(root => root !== oldPath);
        delete projects.labels[oldPath];
        writeProjectState(db, projects, true);
        if (projects.active === oldPath) put(db, 'workspace.active_root', '');
        const sidebarOrder = sidebarProjectOrder(db);
        if (sidebarOrder.length) {
          const slot = sidebarOrder.findIndex(entry => projectPathComparisonKey(entry) === projectPathComparisonKey(oldPath));
          const nextOrder = slot >= 0
            ? sidebarOrder.map((entry, idx) => (idx === slot ? key : entry)).filter((entry, idx, arr) => arr.indexOf(entry) === idx)
            : [key, ...sidebarOrder.filter(entry => entry !== key)];
          put(db, 'workspace.sidebar_project_order', JSON.stringify(nextOrder));
        }
        rewriteSidebarPreferencesProjectKey(db, oldPath, key);
        const assignedRows = db.prepare('SELECT session_id FROM session_project_assignments WHERE project_root = ?').all(oldPath);
        const unboundWorkdirs = db.prepare(`
          SELECT d.session_id, d.workdir FROM session_workdirs d
          LEFT JOIN session_workspaces w ON w.session_id = d.session_id
          LEFT JOIN session_project_assignments p ON p.session_id = d.session_id
          WHERE w.session_id IS NULL AND (p.session_id IS NULL OR p.project_root != '')
        `).all();
        const memberSessionIds = new Set<string>(assignedRows.map(row => String(row.session_id)));
        for (const row of unboundWorkdirs) {
          const sid = String(row.session_id), dir = normalizeProjectPath(row.workdir);
          if (!dir) continue;
          const origin = !dir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(dir))) : undefined;
          const owner = origin ?? dir;
          if (projectPathComparisonKey(owner) === projectPathComparisonKey(oldPath)) memberSessionIds.add(sid);
        }
        const now = Date.now();
        for (const sid of memberSessionIds) {
          const curDir = normalizeProjectPath(db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(sid)?.workdir);
          db.prepare('INSERT INTO session_workspaces (session_id, workspace_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, updated_at = excluded.updated_at').run(sid, id, now);
          db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(sid);
          if (!paths.length) {
            db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(sid);
          } else {
            const primary = paths[0]!;
            const wtOrigin = curDir && !curDir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(curDir))) : undefined;
            const keepWorktree = Boolean(
              wtOrigin && paths.some(root => !root.startsWith('ssh://') && projectPathComparisonKey(wtOrigin) === projectPathComparisonKey(root)),
            );
            const targetWorkdir = keepWorktree && curDir ? curDir : primary;
            db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(sid, targetWorkdir, now);
          }
          invalidated.add(sid);
        }
      }
      if (index < 0) {
        saved.push(group);
        if (!replaceRaw) {
          const sidebarOrder = sidebarProjectOrder(db);
          if (sidebarOrder.length && !sidebarOrder.includes(key)) put(db, 'workspace.sidebar_project_order', JSON.stringify([key, ...sidebarOrder]));
        }
      } else {
        saved[index] = group;
        if (previous && JSON.stringify(previous.roots) !== JSON.stringify(paths)) {
          const boundIds = db.prepare('SELECT session_id FROM session_workspaces WHERE workspace_id = ?').all(id).map(row => String(row.session_id));
          const now = Date.now();
          for (const sid of boundIds) {
            const curDir = normalizeProjectPath(db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(sid)?.workdir);
            if (!paths.length) {
              db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(sid);
            } else {
              const primary = paths[0]!;
              const wtOrigin = curDir && !curDir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(curDir))) : undefined;
              const keepWorktree = Boolean(
                wtOrigin && paths.some(root => !root.startsWith('ssh://') && projectPathComparisonKey(wtOrigin) === projectPathComparisonKey(root)),
              );
              if (!keepWorktree) {
                db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(sid, primary, now);
              }
            }
            invalidated.add(sid);
          }
        }
      }
      put(db, 'workspace.groups', JSON.stringify(saved));
      return {
        id,
        projectKey: key,
        ...(replacedProjectKey ? { replacedProjectKey } : {}),
        workspaces: saved.map(item => ({ ...item })),
      };
    });
    for (const sid of invalidated) {
      for (const listener of this.invalidationListeners) listener(sid);
      Promise.resolve(this.deps.onSessionWorkdirChanged(sid)).catch(() => {});
      this.deps.push('chat:event', { type: 'workspace:invalidated', sessionId: sid });
    }
    return result;
  }
  delete(payload: JsonObject): Json {
    const id = string(payload.id).trim(); if (!id) return { error: 'invalid id' };
    return withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); ensureTables(db);
      const sessionIds = db.prepare('SELECT session_id FROM session_workspaces WHERE workspace_id = ?').all(id).map(row => String(row.session_id));
      const saved = groups(db).filter(group => group.id !== id);
      const now = Date.now();
      for (const sessionId of sessionIds) {
        // A deleted group must never strand its sessions: without this the
        // membership row points at a group that no longer exists and the
        // sidebar has no partition left to show the conversation in.
        db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(sessionId);
        if (payload.deleteSessions === true) {
          // The user chose to take the conversations with the group; unbinding
          // every durable row here lets the host delete their transcripts.
          db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(sessionId);
          db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(sessionId);
        } else {
          // Mark surviving sessions projectless so they appear in Recent while
          // preserving `session_workdirs` for ongoing relative paths.
          db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET project_root = excluded.project_root, updated_at = excluded.updated_at').run(sessionId, '', now);
        }
      }
      put(db, 'workspace.groups', JSON.stringify(saved));
      // Drop this container's slot from the dragged sidebar order in the same
      // transaction, so a deleted workspace cannot keep a reserved position.
      put(db, 'workspace.sidebar_project_order', JSON.stringify(sidebarProjectOrder(db).filter(key => key !== `ws:${id}`)));
      rewriteSidebarPreferencesProjectKey(db, `ws:${id}`, null);
      return { workspaces: saved.map(group => ({ ...group })), deletedSessions: sessionIds };
    });
  }
  projectsList(): Json {
    return withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); migrateWorktreeProjects(db, path => this.isManagedWorktree(path)); migrateFriendHomeProjects(db, path => isFriendScratchWorkdir(this.configRoot, path)); ensureTables(db);
      const saved = projectState(db), counts = new Map<string, number>(), members = workspaceMemberRoots(db);
      const touch = (path: string, count = 0) => {
        // Friendship scratch homes belong to their friend group, never to the
        // project rows: registry residue from older builds stays invisible
        // instead of resurfacing as a UUID-named row.
        if (!path.trim() || pathInside(path, join(this.configRoot, 'sessions')) || this.isManagedWorktree(path)
          || isFriendScratchWorkdir(this.configRoot, path)) return;
        // Workspace member folders stay inside their container: a registry row
        // left behind for one (the one-time separation cleanup kept members
        // with orphan session bindings) must not render as a bare project.
        if (members.has(path) && !Object.hasOwn(saved.labels, path)) return;
        counts.set(path, (counts.get(path) ?? 0) + count);
      };
      saved.roots.forEach(path => touch(path));
      // Only the explicit registry feeds this list. Deriving projects from
      // unbound session workdirs resurrected directories whose sessions were
      // long deleted (their orphan binding rows outlive the transcript), and
      // promoted workspace member folders to bare projects the user never
      // registered — both invisible to projectsRemove, which only edits the
      // registry, so the row came back on the next read.
      if (saved.active) touch(saved.active);
      const sidebarOrder = sidebarProjectOrder(db);
      const order = sidebarOrder.length ? sidebarOrder : saved.order;
      const paths = [...counts].sort(([a], [b]) => {
        const ar = order.indexOf(a), br = order.indexOf(b);
        return (ar < 0 ? Infinity : ar) - (br < 0 ? Infinity : br) || basename(a).localeCompare(basename(b));
      });
      return { roots: paths.map(([path, conversationCount]) => ({ path, updatedAt: 0, conversationCount,
        ...(Object.hasOwn(saved.labels, path) ? { label: saved.labels[path]! } : {}) })), activeRoot: saved.active, labels: saved.labels,
        sidebarOrder };
    });
  }
  /**
   * Persist the user's drag order for the sidebar's Projects section.
   *
   * `keys` is the section's complete top-to-bottom key list: workspace
   * containers (`ws:<id>`), friend groups (`friend:<id>`) and project paths
   * interleaved exactly as the user left them. The whole list is authoritative,
   * so this rewrites the row rather than moving one entry — a partial write
   * would leave two rows that each claim an order.
   *
   * The registry's own order row is derived from the same drag in the same
   * transaction: only keys that are registered roots become registry entries, so
   * a project row that came from a session's unregistered working directory stays
   * a sidebar fact without silently registering a project. Roots that are
   * registered but absent from the drag keep their previous relative order at the
   * end, so this can never drop one.
   */
  projectsReorder(payload: JsonObject): Json {
    const keys = [...new Set(strings(payload.keys).map(key => key.trim()).filter(Boolean))];
    if (!keys.length) return { error: 'invalid keys' };
    withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); const saved = projectState(db);
      const dragged = keys
        .map(key => normalizeProjectPath(key))
        .map(path => path !== undefined ? resolveRegisteredProjectPath(saved.roots, path) : undefined)
        .filter((path): path is string => path !== undefined && saved.roots.includes(path));
      const draggedSet = new Set(dragged);
      saved.order = [...dragged, ...saved.order.filter(path => !draggedSet.has(path) && saved.roots.includes(path))];
      writeProjectState(db, saved, false);
      put(db, 'workspace.sidebar_project_order', JSON.stringify(keys));
    });
    return this.projectsList();
  }
  projectsAdd(payload: JsonObject): Json {
    const path = normalizeProjectPath(payload.path); if (!path) return { error: 'invalid path' };
    if (this.isInsideInstallationDirectory(path)) return this.installationDirectoryBlockedResult();
    const options = payload.keepOrder === true ? { promote: false } : { promote: true };
    withSettingsTransaction(this.configRoot, db => registerProject(db, path, string(payload.label), payload.clearLabel === true ? { ...options, clearLabel: true } : options));
    return this.projectsList();
  }
  /** Commit a fully validated device selection without leaving partial project entries. */
  registerDeviceTarget(projects: string[], paths: string[], workspaceName?: string, assertCurrent?: () => void): { workspaceId: string | null } {
    const normalized = paths.map(normalizeProjectPath), normalizedProjects = projects.map(normalizeProjectPath);
    if (!normalized.length || [...normalized, ...normalizedProjects].some(path => !path || path.startsWith('ssh://'))
      || new Set(normalized).size !== normalized.length) {
      throw new IpcHandlerError('BAD_REQUEST', 'A device target needs distinct absolute folders');
    }
    if ([...normalized, ...normalizedProjects].some(path => path && this.isInsideInstallationDirectory(path))) {
      throw new IpcHandlerError('INSTALLATION_DIRECTORY', INSTALLATION_DIRECTORY_ERROR_MESSAGE);
    }
    return withSettingsTransaction(this.configRoot, db => {
      assertCurrent?.(); migrateMembers(db);
      const folders = normalized as string[];
      for (const path of new Set(normalizedProjects as string[])) registerProject(db, path);
      let workspaceId: string | null = null;
      if (workspaceName !== undefined) {
        const saved = groups(db), existing = saved.find(group => group.roots.length === folders.length
          && group.roots.every((path, index) => path === folders[index]));
        if (existing) workspaceId = existing.id;
        else {
          workspaceId = randomUUID();
          saved.push({ id: workspaceId, name: workspaceName.trim() || basename(folders[0]!), roots: folders });
          put(db, 'workspace.groups', JSON.stringify(saved));
        }
      }
      assertCurrent?.();
      return { workspaceId };
    });
  }
  projectsRemove(payload: JsonObject): Json {
    const normalized = normalizeProjectPath(payload.path); if (!normalized) return { error: 'invalid path' };
    withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); ensureTables(db); const saved = projectState(db);
      const path = resolveRegisteredProjectPath(saved.roots, normalized);
      saved.roots = saved.roots.filter(root => root !== path); saved.order = saved.order.filter(root => root !== path);
      delete saved.labels[path]; writeProjectState(db, saved, true);
      // The dragged sidebar order names this row too; leaving it behind would keep
      // a slot reserved for a project that is gone.
      put(db, 'workspace.sidebar_project_order', JSON.stringify(sidebarProjectOrder(db).filter(key => key !== path)));
      rewriteSidebarPreferencesProjectKey(db, path, null);
      if (saved.active === path) put(db, 'workspace.active_root', '');
      if (payload.unassignSessions === true) {
        const now = Date.now();
        const assigned = db.prepare('SELECT session_id FROM session_project_assignments WHERE project_root = ?').all(path);
        for (const row of assigned) {
          db.prepare('UPDATE session_project_assignments SET project_root = ?, updated_at = ? WHERE session_id = ?').run('', now, String(row.session_id));
        }
        const unbound = db.prepare(`
          SELECT d.session_id, d.workdir FROM session_workdirs d
          LEFT JOIN session_workspaces w ON w.session_id = d.session_id
          LEFT JOIN session_project_assignments p ON p.session_id = d.session_id
          WHERE w.session_id IS NULL AND p.session_id IS NULL
        `).all();
        for (const row of unbound) {
          const sid = String(row.session_id), dir = normalizeProjectPath(row.workdir);
          if (!dir) continue;
          const origin = !dir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(dir))) : undefined;
          const owner = origin ?? dir;
          if (projectPathComparisonKey(owner) === projectPathComparisonKey(path)) {
            db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?)').run(sid, '', now);
          }
        }
      }
    });
    return this.projectsList();
  }

  /** Unified snapshot of all saved local projects (0, 1, or N folders) in sidebar order. */
  listUnifiedProjects(): Array<{ id: string; name: string; roots: string[]; kind: 'group' | 'root' }> {
    return withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db);
      migrateWorktreeProjects(db, candidate => this.isManagedWorktree(candidate));
      migrateFriendHomeProjects(db, candidate => isFriendScratchWorkdir(this.configRoot, candidate));
      ensureTables(db);
      const savedGroups = groups(db);
      const savedProjects = projectState(db);
      const members = workspaceMemberRoots(db);
      const sessionsRoot = join(this.configRoot, 'sessions');
      const items = new Map<string, { id: string; name: string; roots: string[]; kind: 'group' | 'root' }>();
      for (const group of savedGroups) {
        const id = `ws:${group.id}`;
        items.set(id, { id, name: group.name, roots: [...group.roots], kind: 'group' });
      }
      const includeRoot = (path: string) => {
        if (!path.trim() || (!path.startsWith('ssh://') && pathInside(path, sessionsRoot)) || this.isManagedWorktree(path)
          || isFriendScratchWorkdir(this.configRoot, path)) return;
        if (members.has(path) && !Object.hasOwn(savedProjects.labels, path)) return;
        if (!items.has(path)) {
          items.set(path, {
            id: path,
            name: savedProjects.labels[path] || basename(path) || path,
            roots: [path],
            kind: 'root',
          });
        }
      };
      savedProjects.roots.forEach(includeRoot);
      if (savedProjects.active) includeRoot(savedProjects.active);
      const sidebarOrder = sidebarProjectOrder(db);
      const order = sidebarOrder.length ? sidebarOrder : savedProjects.order;
      return [...items.values()].sort((a, b) => {
        const ar = order.indexOf(a.id), br = order.indexOf(b.id);
        return (ar < 0 ? Infinity : ar) - (br < 0 ? Infinity : br) || a.name.localeCompare(b.name);
      });
    });
  }

  /**
   * Move an existing conversation to a target project (`ws:<id>` or registered
   * folder `<path>`), or remove it from its project (`targetProjectKey = null`).
   *
   * When moving from a project with folders not covered by the target project,
   * refuses silent folder expansion unless `addMissingFolders === true` and
   * returns `{ ok: false, needsFolderConfirmation: true, missingFolders, ... }`
   * so the UI can confirm folder access with the owner first.
   */
  async moveSessionToProject(payload: JsonObject): Promise<Json> {
    const id = string(payload.sessionId).trim();
    if (!id || id.includes('\0')) return { error: 'invalid sessionId' };
    const rawTarget = payload.targetProjectKey;
    const targetInput = rawTarget === null || rawTarget === undefined ? '' : string(rawTarget).trim();
    const fallbackWorkdir = normalizeProjectPath(payload.fallbackWorkdir);
    const addMissingFolders = payload.addMissingFolders === true;
    const confirmWithoutAddingFolders = payload.confirmWithoutAddingFolders === true;
    const sessionsRoot = join(this.configRoot, 'sessions');

    if (!targetInput) {
      withSettingsTransaction(this.configRoot, db => {
        ensureTables(db);
        const now = Date.now();
        const curWs = db.prepare('SELECT workspace_id FROM session_workspaces WHERE session_id = ?').get(id)?.workspace_id;
        const curDir = normalizeProjectPath(db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(id)?.workdir) ?? fallbackWorkdir;
        if (typeof curWs === 'string' && curWs && !curDir) {
          const primary = groups(db).find(group => group.id === curWs)?.roots[0];
          if (primary) {
            db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(id, primary, now);
          }
        } else if (curDir && !db.prepare('SELECT 1 FROM session_workdirs WHERE session_id = ?').get(id)) {
          db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?)').run(id, curDir, now);
        }
        db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(id);
        db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET project_root = excluded.project_root, updated_at = excluded.updated_at').run(id, '', now);
      });
      await this.changed(id);
      return { ok: true, projectKey: null };
    }

    const coversFolder = (root: string, folder: string): boolean => {
      if (root.startsWith('ssh://') || folder.startsWith('ssh://')) return root === folder;
      return pathInside(folder, root);
    };

    const plan = withSettingsDb(this.configRoot, db => {
      migrateMembers(db); ensureTables(db);
      const savedGroups = groups(db);
      const savedProjects = projectState(db);
      const curWsRow = db.prepare('SELECT workspace_id FROM session_workspaces WHERE session_id = ?').get(id)?.workspace_id;
      const curWsId = typeof curWsRow === 'string' && curWsRow ? curWsRow : null;
      const curAssignRow = db.prepare('SELECT project_root FROM session_project_assignments WHERE session_id = ?').get(id)?.project_root;
      const explicitlyUnassigned = !curWsId && typeof curAssignRow === 'string' && curAssignRow === '';
      const curAssignedRoot = !explicitlyUnassigned && typeof curAssignRow === 'string' && curAssignRow
        ? resolveRegisteredProjectPath(savedProjects.roots, normalizeProjectPath(curAssignRow) ?? curAssignRow)
        : null;
      const curDir = normalizeProjectPath(db.prepare('SELECT workdir FROM session_workdirs WHERE session_id = ?').get(id)?.workdir) ?? fallbackWorkdir;

      let sourceRoots: string[] = [];
      let currentProjectKey: string | null = null;
      if (curWsId) {
        currentProjectKey = `ws:${curWsId}`;
        sourceRoots = savedGroups.find(group => group.id === curWsId)?.roots ?? [];
      } else if (curAssignedRoot) {
        currentProjectKey = curAssignedRoot;
        sourceRoots = [curAssignedRoot];
      } else if (!explicitlyUnassigned && curDir && (curDir.startsWith('ssh://') || (!pathInside(curDir, sessionsRoot) && !isFriendScratchWorkdir(this.configRoot, curDir)))) {
        const origin = !curDir.startsWith('ssh://') && this.isManagedWorktree(curDir)
          ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(curDir)))
          : undefined;
        const owner = origin ?? curDir;
        const resolved = resolveRegisteredProjectPath(savedProjects.roots, owner);
        if (savedProjects.roots.includes(resolved)) {
          currentProjectKey = resolved;
          sourceRoots = [resolved];
        }
      }

      if (targetInput.startsWith('ws:')) {
        const wsId = targetInput.slice(3).trim();
        const group = savedGroups.find(item => item.id === wsId);
        if (!group) return { kind: 'error' as const, error: 'unknown project' };
        const canonicalKey = `ws:${group.id}`;
        if (currentProjectKey === canonicalKey) return { kind: 'noop' as const, projectKey: canonicalKey };
        const missingFolders = sourceRoots.filter(folder => !group.roots.some(root => coversFolder(root, folder)));
        return {
          kind: 'group' as const,
          wsId: group.id,
          projectKey: canonicalKey,
          projectName: group.name,
          targetRoots: [...group.roots],
          missingFolders,
          curDir: curDir ?? null,
        };
      }

      const normPath = normalizeProjectPath(targetInput);
      if (!normPath) return { kind: 'error' as const, error: 'unknown project' };
      const regPath = resolveRegisteredProjectPath(savedProjects.roots, normPath);
      if (!savedProjects.roots.includes(regPath)) return { kind: 'error' as const, error: 'unknown project' };
      if (currentProjectKey && projectPathComparisonKey(currentProjectKey) === projectPathComparisonKey(regPath)) {
        return { kind: 'noop' as const, projectKey: regPath };
      }
      const targetRoots = [regPath];
      const projectName = savedProjects.labels[regPath] || basename(regPath) || regPath;
      const missingFolders = sourceRoots.filter(folder => !targetRoots.some(root => coversFolder(root, folder)));
      return {
        kind: 'root' as const,
        regPath,
        projectKey: regPath,
        projectName,
        targetRoots,
        missingFolders,
        curDir: curDir ?? null,
      };
    });

    if (plan.kind === 'error') return { error: plan.error };
    if (plan.kind === 'noop') return { ok: true, projectKey: plan.projectKey, unchanged: true };
    if (plan.missingFolders.length > 0 && !addMissingFolders && !confirmWithoutAddingFolders) {
      return {
        ok: false,
        needsFolderConfirmation: true,
        missingFolders: plan.missingFolders,
        targetProjectKey: plan.projectKey,
        targetProjectName: plan.projectName,
      };
    }

    const foldersToAdd = addMissingFolders ? plan.missingFolders : [];
    if (foldersToAdd.some(path => this.isInsideInstallationDirectory(path))) {
      return this.installationDirectoryBlockedResult();
    }
    const finalRoots = [...plan.targetRoots, ...foldersToAdd];
    const localOperationRoots = finalRoots.filter(path => !path.startsWith('ssh://'));

    const applyMove = async (): Promise<Json> => {
      const coInvalidated = new Set<string>([id]);
      let finalProjectKey = plan.projectKey;
      let replacedProjectKey: string | undefined;

      if (plan.kind === 'root' && foldersToAdd.length > 0) {
        // Adding folders to a single-folder bare project upgrades it in place
        // to a multi-folder project container while keeping its slot and members.
        const saved = object(this.save({
          name: plan.projectName,
          roots: finalRoots,
          replaceProjectPath: plan.regPath,
        }));
        const upgradedId = string(saved.id).trim();
        finalProjectKey = `ws:${upgradedId}`;
        replacedProjectKey = plan.regPath;
        withSettingsTransaction(this.configRoot, db => {
          ensureTables(db);
          const now = Date.now();
          const primary = finalRoots[0]!;
          const wtOrigin = plan.curDir && !plan.curDir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(plan.curDir))) : undefined;
          const keepWorktree = Boolean(
            wtOrigin && finalRoots.some(root => !root.startsWith('ssh://') && projectPathComparisonKey(wtOrigin) === projectPathComparisonKey(root)),
          );
          const workdir = keepWorktree && plan.curDir ? plan.curDir : primary;
          db.prepare('INSERT INTO session_workspaces (session_id, workspace_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, updated_at = excluded.updated_at').run(id, upgradedId, now);
          db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(id);
          db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(id, workdir, now);
        });
      } else if (plan.kind === 'group') {
        if (foldersToAdd.length > 0) {
          this.save({ id: plan.wsId, name: plan.projectName, roots: finalRoots });
        }
        withSettingsTransaction(this.configRoot, db => {
          ensureTables(db);
          const now = Date.now();
          db.prepare('INSERT INTO session_workspaces (session_id, workspace_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workspace_id = excluded.workspace_id, updated_at = excluded.updated_at').run(id, plan.wsId, now);
          db.prepare('DELETE FROM session_project_assignments WHERE session_id = ?').run(id);
          if (!finalRoots.length) {
            db.prepare('DELETE FROM session_workdirs WHERE session_id = ?').run(id);
          } else {
            const primary = finalRoots[0]!;
            const wtOrigin = plan.curDir && !plan.curDir.startsWith('ssh://') ? normalizeProjectPath(managedWorktreeOrigin(db, resolve(plan.curDir))) : undefined;
            const keepWorktree = Boolean(
              wtOrigin && finalRoots.some(root => !root.startsWith('ssh://') && projectPathComparisonKey(wtOrigin) === projectPathComparisonKey(root)),
            );
            const workdir = keepWorktree && plan.curDir ? plan.curDir : primary;
            db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(id, workdir, now);
          }
        });
      } else {
        withSettingsTransaction(this.configRoot, db => {
          ensureTables(db);
          const now = Date.now();
          const primary = plan.regPath;
          const keepWorktree = Boolean(
            plan.curDir && !plan.curDir.startsWith('ssh://') && !primary.startsWith('ssh://')
            && managedWorktreeOrigin(db, resolve(plan.curDir))
            && projectPathComparisonKey(normalizeProjectPath(managedWorktreeOrigin(db, resolve(plan.curDir))) ?? '') === projectPathComparisonKey(primary),
          );
          const workdir = keepWorktree && plan.curDir ? plan.curDir : primary;
          db.prepare('DELETE FROM session_workspaces WHERE session_id = ?').run(id);
          db.prepare('INSERT INTO session_project_assignments (session_id, project_root, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET project_root = excluded.project_root, updated_at = excluded.updated_at').run(id, primary, now);
          db.prepare('INSERT INTO session_workdirs (session_id, workdir, updated_at) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET workdir = excluded.workdir, updated_at = excluded.updated_at').run(id, workdir, now);
        });
      }

      for (const sid of coInvalidated) await this.changed(sid);
      return {
        ok: true,
        projectKey: finalProjectKey,
        ...(replacedProjectKey ? { replacedProjectKey } : {}),
        addedFolders: foldersToAdd,
      };
    };

    return localOperationRoots.length
      ? this.withDirectoryOperation(async () => localOperationRoots, applyMove)
      : applyMove();
  }
  projectsSetActive(payload: JsonObject): Json {
    const raw = payload.path, path = raw == null || raw === '' ? '' : normalizeProjectPath(raw);
    if (path === undefined) return { error: 'invalid path' };
    if (path && this.isInsideInstallationDirectory(path)) return this.installationDirectoryBlockedResult();
    withSettingsTransaction(this.configRoot, db => {
      migrateMembers(db); migrateWorktreeProjects(db, candidate => this.isManagedWorktree(candidate));
      migrateFriendHomeProjects(db, candidate => isFriendScratchWorkdir(this.configRoot, candidate));
      // A managed worktree is never a project identity: activating one selects
      // its origin repository instead of registering the scratch directory.
      // A friendship scratch home or projectless session scratch directory is
      // never one either: activating it keeps the previous default project
      // instead of registering the scratch folder or stealing new-chat defaults.
      const isSessionScratch = Boolean(path && !path.startsWith('ssh://') && pathInside(path, join(this.configRoot, 'sessions')));
      if (path && (isSessionScratch || isFriendScratchWorkdir(this.configRoot, path) || workspaceMemberRoots(db).has(path))) return;
      const project = path ? (this.isManagedWorktree(path) ? normalizeProjectPath(managedWorktreeOrigin(db, path)) ?? '' : path) : '';
      if (project) { const canonical = registerProject(db, project); put(db, 'workspace.active_root', canonical); }
      else put(db, 'workspace.active_root', '');
    });
    return this.projectsList();
  }
  /** Map a cwd (possibly a managed worktree) to the project it belongs to. */
  projectsResolveRoot(payload: JsonObject): Json {
    const path = string(payload.path);
    if (!path.trim()) return { root: null };
    return { root: this.resolveProjectRoot(path) ?? null };
  }
}
