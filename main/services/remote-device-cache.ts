import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { DesktopRouteKind } from '../../contracts/desktop-remote';
import type { Json } from '../ipc/contract';
import type { JsonObject } from './service-types';

export interface CachedRemoteDeviceRow extends JsonObject {
  id: string;
  name: string;
  status: string;
  platform: string | null;
  appVersion: string | null;
  lastSeenAt: number | null;
  features: JsonObject;
  routeKind: DesktopRouteKind | null;
  rttMs: number | null;
}

export interface CachedHostProjectsSnapshot {
  projects: Json[];
  workspaces: Json[];
  homeDir: string | null;
  updatedAt: number;
}

export interface CachedHostGitSnapshot {
  branches: Json | null;
  worktree: Json | null;
  updatedAt: number;
}

const MAX_HISTORY_ROWS_PER_USER = 64;
const MAX_HISTORY_JSON_BYTES = 4 * 1024 * 1024;

/** Local SQLite cache for zero-latency device menus, offline sidebar browsing, and per-host project state. */
export class RemoteDeviceCacheStore {
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(
    private readonly configRoot: string,
    private readonly scopeUser: (userId: string) => string = id => id,
  ) {}

  private key(userId: string): string {
    return userId ? this.scopeUser(userId) : '';
  }

  private open(): DatabaseSync | null {
    if (this.closed) return null;
    if (this.db) return this.db;
    try {
      const dbPath = join(this.configRoot, 'remote-device-cache.sqlite');
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA busy_timeout = 3000;
        CREATE TABLE IF NOT EXISTS cached_devices (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          sort_index INTEGER NOT NULL DEFAULT 0,
          payload_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id)
        );
        CREATE TABLE IF NOT EXISTS cached_host_projects (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          projects_json TEXT NOT NULL,
          workspaces_json TEXT NOT NULL,
          home_dir TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id)
        );
        CREATE TABLE IF NOT EXISTS cached_host_git (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          workdir TEXT NOT NULL,
          branches_json TEXT,
          worktree_json TEXT,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id, workdir)
        );
        CREATE TABLE IF NOT EXISTS cached_host_sessions (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          channel TEXT NOT NULL,
          sessions_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id, channel)
        );
        CREATE TABLE IF NOT EXISTS cached_session_histories (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          history_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id, session_id)
        );
        CREATE TABLE IF NOT EXISTS connected_hosts (
          user_id TEXT NOT NULL,
          host_id TEXT NOT NULL,
          connected_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, host_id)
        );
      `);
      this.db = db;
      return db;
    } catch {
      return null;
    }
  }

  readDevices(userId: string): CachedRemoteDeviceRow[] {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped) return [];
    try {
      const rows = db.prepare(
        'SELECT payload_json FROM cached_devices WHERE user_id = ? ORDER BY sort_index ASC, host_id ASC',
      ).all(scoped) as Array<{ payload_json: string }>;
      const result: CachedRemoteDeviceRow[] = [];
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.payload_json) as CachedRemoteDeviceRow;
          if (parsed && typeof parsed.id === 'string') result.push(parsed);
        } catch { /* Skip corrupted entry. */ }
      }
      return result;
    } catch {
      return [];
    }
  }

  writeDevices(userId: string, devices: readonly CachedRemoteDeviceRow[], now = Date.now()): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped) return;
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('DELETE FROM cached_devices WHERE user_id = ?').run(scoped);
        const insert = db.prepare(
          'INSERT INTO cached_devices (user_id, host_id, sort_index, payload_json, updated_at) VALUES (?, ?, ?, ?, ?)',
        );
        devices.forEach((device, index) => {
          insert.run(scoped, device.id, index, JSON.stringify(device), now);
        });
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } catch { /* Cache persistence is best-effort. */ }
  }

  updateDeviceRoute(userId: string, hostId: string, patch: { status?: string; routeKind?: DesktopRouteKind | null; rttMs?: number | null }, now = Date.now()): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId) return;
    try {
      const row = db.prepare('SELECT payload_json FROM cached_devices WHERE user_id = ? AND host_id = ?').get(scoped, hostId) as { payload_json?: string } | undefined;
      if (!row?.payload_json) return;
      const parsed = JSON.parse(row.payload_json) as CachedRemoteDeviceRow;
      if (patch.status !== undefined) parsed.status = patch.status;
      if (patch.routeKind !== undefined) parsed.routeKind = patch.routeKind;
      if (patch.rttMs !== undefined) parsed.rttMs = patch.rttMs;
      db.prepare('UPDATE cached_devices SET payload_json = ?, updated_at = ? WHERE user_id = ? AND host_id = ?')
        .run(JSON.stringify(parsed), now, scoped, hostId);
    } catch { /* Best-effort update. */ }
  }

  readHostProjects(userId: string, hostId: string): CachedHostProjectsSnapshot | null {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId) return null;
    try {
      const row = db.prepare(
        'SELECT projects_json, workspaces_json, home_dir, updated_at FROM cached_host_projects WHERE user_id = ? AND host_id = ?',
      ).get(scoped, hostId) as { projects_json?: string; workspaces_json?: string; home_dir?: string | null; updated_at?: number } | undefined;
      if (!row?.projects_json) return null;
      const projects = JSON.parse(row.projects_json);
      const workspaces = row.workspaces_json ? JSON.parse(row.workspaces_json) : [];
      return {
        projects: Array.isArray(projects) ? projects : [],
        workspaces: Array.isArray(workspaces) ? workspaces : [],
        homeDir: typeof row.home_dir === 'string' ? row.home_dir : null,
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
      };
    } catch {
      return null;
    }
  }

  writeHostProjects(
    userId: string,
    hostId: string,
    update: { projects?: Json[]; workspaces?: Json[]; homeDir?: string | null },
    now = Date.now(),
  ): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId) return;
    try {
      const existing = this.readHostProjects(userId, hostId);
      const projects = update.projects ?? existing?.projects ?? [];
      const workspaces = update.workspaces ?? existing?.workspaces ?? [];
      const homeDir = update.homeDir !== undefined ? update.homeDir : (existing?.homeDir ?? null);
      db.prepare(`
        INSERT INTO cached_host_projects (user_id, host_id, projects_json, workspaces_json, home_dir, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, host_id) DO UPDATE SET
          projects_json = excluded.projects_json,
          workspaces_json = excluded.workspaces_json,
          home_dir = excluded.home_dir,
          updated_at = excluded.updated_at
      `).run(scoped, hostId, JSON.stringify(projects), JSON.stringify(workspaces), homeDir, now);
    } catch { /* Best-effort cache write. */ }
  }

  readHostGitState(userId: string, hostId: string, workdir: string): CachedHostGitSnapshot | null {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId || !workdir) return null;
    try {
      const row = db.prepare(
        'SELECT branches_json, worktree_json, updated_at FROM cached_host_git WHERE user_id = ? AND host_id = ? AND workdir = ?',
      ).get(scoped, hostId, workdir) as { branches_json?: string | null; worktree_json?: string | null; updated_at?: number } | undefined;
      if (!row) return null;
      return {
        branches: row.branches_json ? JSON.parse(row.branches_json) as Json : null,
        worktree: row.worktree_json ? JSON.parse(row.worktree_json) as Json : null,
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
      };
    } catch {
      return null;
    }
  }

  writeHostGitState(
    userId: string,
    hostId: string,
    workdir: string,
    update: { branches?: Json; worktree?: Json },
    now = Date.now(),
  ): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId || !workdir) return;
    try {
      const existing = this.readHostGitState(userId, hostId, workdir);
      const branches = update.branches !== undefined ? update.branches : (existing?.branches ?? null);
      const worktree = update.worktree !== undefined ? update.worktree : (existing?.worktree ?? null);
      db.prepare(`
        INSERT INTO cached_host_git (user_id, host_id, workdir, branches_json, worktree_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id, host_id, workdir) DO UPDATE SET
          branches_json = excluded.branches_json,
          worktree_json = excluded.worktree_json,
          updated_at = excluded.updated_at
      `).run(
        scoped,
        hostId,
        workdir,
        branches === null ? null : JSON.stringify(branches),
        worktree === null ? null : JSON.stringify(worktree),
        now,
      );
    } catch { /* Best-effort cache write. */ }
  }

  readHostSessions(userId: string, channel: string): Record<string, Json[]> {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !channel) return {};
    try {
      const rows = db.prepare(
        'SELECT host_id, sessions_json FROM cached_host_sessions WHERE user_id = ? AND channel = ?',
      ).all(scoped, channel) as Array<{ host_id: string; sessions_json: string }>;
      const result: Record<string, Json[]> = {};
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.sessions_json);
          if (Array.isArray(parsed)) result[row.host_id] = parsed;
        } catch { /* Ignore invalid JSON. */ }
      }
      return result;
    } catch {
      return {};
    }
  }

  writeHostSessions(userId: string, hostId: string, channel: string, sessions: readonly Json[], now = Date.now()): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId || !channel) return;
    try {
      db.prepare(`
        INSERT INTO cached_host_sessions (user_id, host_id, channel, sessions_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, host_id, channel) DO UPDATE SET
          sessions_json = excluded.sessions_json,
          updated_at = excluded.updated_at
      `).run(scoped, hostId, channel, JSON.stringify(sessions), now);
    } catch { /* Best-effort cache write. */ }
  }

  readConnectedHosts(userId: string): Set<string> {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped) return new Set();
    try {
      const rows = db.prepare(
        'SELECT host_id FROM connected_hosts WHERE user_id = ? ORDER BY connected_at ASC, host_id ASC',
      ).all(scoped) as Array<{ host_id: string }>;
      return new Set(rows.map(row => row.host_id).filter(Boolean));
    } catch {
      return new Set();
    }
  }

  setHostConnected(userId: string, hostId: string, connected: boolean, now = Date.now()): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId) return;
    try {
      if (connected) {
        db.prepare(`
          INSERT INTO connected_hosts (user_id, host_id, connected_at)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id, host_id) DO NOTHING
        `).run(scoped, hostId, now);
      } else {
        db.prepare('DELETE FROM connected_hosts WHERE user_id = ? AND host_id = ?').run(scoped, hostId);
      }
    } catch { /* Best-effort persistence. */ }
  }

  clearHostData(userId: string, hostId: string): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId) return;
    try {
      for (const table of ['connected_hosts', 'cached_host_projects', 'cached_host_git', 'cached_host_sessions', 'cached_session_histories']) {
        db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND host_id = ?`).run(scoped, hostId);
      }
    } catch { /* Best-effort cleanup. */ }
  }

  pruneMissingHosts(userId: string, allowedHostIds: ReadonlySet<string>): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped) return;
    try {
      for (const table of ['connected_hosts', 'cached_host_projects', 'cached_host_git', 'cached_host_sessions', 'cached_session_histories']) {
        const existing = db.prepare(`SELECT DISTINCT host_id FROM ${table} WHERE user_id = ?`).all(scoped) as Array<{ host_id: string }>;
        for (const row of existing) {
          if (!allowedHostIds.has(row.host_id)) {
            db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND host_id = ?`).run(scoped, row.host_id);
          }
        }
      }
    } catch { /* Ignore cleanup failure. */ }
  }

  readSessionHistoryRecord(userId: string, hostId: string, sessionId: string): { value: Json; updatedAt: number } | null {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId || !sessionId) return null;
    try {
      const row = db.prepare(
        'SELECT history_json, updated_at FROM cached_session_histories WHERE user_id = ? AND host_id = ? AND session_id = ?',
      ).get(scoped, hostId, sessionId) as { history_json?: string; updated_at?: number } | undefined;
      if (!row?.history_json) return null;
      return {
        value: JSON.parse(row.history_json) as Json,
        updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
      };
    } catch {
      return null;
    }
  }

  readSessionHistory(userId: string, hostId: string, sessionId: string): Json | null {
    return this.readSessionHistoryRecord(userId, hostId, sessionId)?.value ?? null;
  }

  writeSessionHistory(userId: string, hostId: string, sessionId: string, history: Json, now = Date.now()): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped || !hostId || !sessionId) return;
    try {
      const serialized = JSON.stringify(history);
      if (Buffer.byteLength(serialized) > MAX_HISTORY_JSON_BYTES) return;
      db.prepare(`
        INSERT INTO cached_session_histories (user_id, host_id, session_id, history_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id, host_id, session_id) DO UPDATE SET
          history_json = excluded.history_json,
          updated_at = excluded.updated_at
      `).run(scoped, hostId, sessionId, serialized, now);
      db.prepare(`
        DELETE FROM cached_session_histories
        WHERE user_id = ? AND (host_id, session_id) NOT IN (
          SELECT host_id, session_id FROM cached_session_histories
          WHERE user_id = ?
          ORDER BY updated_at DESC
          LIMIT ?
        )
      `).run(scoped, scoped, MAX_HISTORY_ROWS_PER_USER);
    } catch { /* Best-effort cache write. */ }
  }

  readBootstrapSnapshot(userId: string): JsonObject {
    const devices = this.readDevices(userId);
    const connectedHostIds = [...this.readConnectedHosts(userId)];
    const activeSessions = this.readHostSessions(userId, 'session:list');
    const archivedSessions = this.readHostSessions(userId, 'session:list-archived');
    const projectsByHost: Record<string, JsonObject> = {};
    for (const device of devices) {
      const snapshot = this.readHostProjects(userId, device.id);
      if (snapshot) {
        projectsByHost[device.id] = {
          projects: snapshot.projects,
          workspaces: snapshot.workspaces,
          homeDir: snapshot.homeDir,
          updatedAt: snapshot.updatedAt,
        };
      }
    }
    return {
      accountId: userId || null,
      connectedHostIds,
      devices,
      activeSessions,
      archivedSessions,
      projectsByHost,
    };
  }

  clearUser(userId: string): void {
    const db = this.open();
    const scoped = this.key(userId);
    if (!db || !scoped) return;
    try {
      for (const table of ['connected_hosts', 'cached_devices', 'cached_host_projects', 'cached_host_git', 'cached_host_sessions', 'cached_session_histories']) {
        db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(scoped);
      }
    } catch { /* Ignore cleanup error. */ }
  }

  close(): void {
    this.closed = true;
    try { this.db?.close(); } catch { /* Ignore close error. */ }
    this.db = null;
  }
}
