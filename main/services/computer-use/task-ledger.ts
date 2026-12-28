import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensurePrivateDirectory, ensurePrivateFileMode } from './private-file';

export type TaskLedgerStatus = 'running' | 'paused' | 'completed' | 'stopped' | 'error';

export interface TaskLedgerRecord {
  id: string;
  sessionId: string;
  turnId: string;
  ownerPid: number;
  status: TaskLedgerStatus;
  summary: string;
  pauseReason: string | null;
  startedAtMs: number;
  updatedAtMs: number;
}

export interface HourlyInputStatsRecord {
  bucketHour: string;
  clicks: number;
  keystrokes: number;
  batches: number;
  screenshots: number;
  yields: number;
  updatedAtMs: number;
}

export const CRASH_RECOVERY_PAUSE_REASON = 'automatically paused because the app crashed';

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

function hourBucketFor(nowMs: number): string {
  const date = new Date(nowMs);
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:00Z`;
}

/**
 * Durable SQLite ledger for Screen Companion / Computer Use task lifecycles
 * and hourly local input statistics. Detects orphaned running tasks from a
 * crashed previous process on startup and marks them paused cleanly.
 */
export class ComputerUseTaskLedger {
  private readonly dbPath: string;
  private readonly now: () => number;
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(configRoot: string, options?: { now?: () => number; filename?: string }) {
    ensurePrivateDirectory(configRoot);
    this.dbPath = join(configRoot, options?.filename ?? 'computer-use-ledger.sqlite3');
    this.now = options?.now ?? (() => Date.now());
    this.db = new DatabaseSync(this.dbPath);
    ensurePrivateFileMode(this.dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS cu_tasks (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        owner_pid INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        pause_reason TEXT,
        started_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cu_tasks_status ON cu_tasks(status, updated_at_ms DESC);
      CREATE TABLE IF NOT EXISTS cu_hourly_input_stats (
        bucket_hour TEXT PRIMARY KEY,
        clicks INTEGER NOT NULL DEFAULT 0,
        keystrokes INTEGER NOT NULL DEFAULT 0,
        batches INTEGER NOT NULL DEFAULT 0,
        screenshots INTEGER NOT NULL DEFAULT 0,
        yields INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      );
    `);
  }

  /**
   * Reconcile orphaned `running` rows whose owning PID no longer exists,
   * transitioning them to `paused` with the crash-recovery reason.
   */
  reconcileCrashedTasks(isPidAlive: (pid: number) => boolean = defaultPidAlive): TaskLedgerRecord[] {
    if (this.closed) return [];
    const running = this.db.prepare(
      `SELECT id, session_id, turn_id, owner_pid, status, summary, pause_reason, started_at_ms, updated_at_ms
       FROM cu_tasks WHERE status = 'running'`,
    ).all() as Array<Record<string, unknown>>;
    const recovered: TaskLedgerRecord[] = [];
    const nowMs = this.now();
    const update = this.db.prepare(
      `UPDATE cu_tasks SET status = 'paused', pause_reason = ?, updated_at_ms = ? WHERE id = ?`,
    );
    for (const row of running) {
      const pid = Number(row.owner_pid);
      if (isPidAlive(pid)) continue;
      const id = String(row.id);
      update.run(CRASH_RECOVERY_PAUSE_REASON, nowMs, id);
      recovered.push({
        id,
        sessionId: String(row.session_id),
        turnId: String(row.turn_id),
        ownerPid: pid,
        status: 'paused',
        summary: String(row.summary ?? ''),
        pauseReason: CRASH_RECOVERY_PAUSE_REASON,
        startedAtMs: Number(row.started_at_ms),
        updatedAtMs: nowMs,
      });
    }
    return recovered;
  }

  recordTaskStart(input: {
    sessionId: string;
    turnId: string;
    summary?: string;
    ownerPid?: number;
  }): TaskLedgerRecord {
    const id = `${input.sessionId}:${input.turnId}`;
    const nowMs = this.now();
    const pid = input.ownerPid ?? process.pid;
    const summary = (input.summary ?? '').slice(0, 240);
    this.db.prepare(`
      INSERT INTO cu_tasks (id, session_id, turn_id, owner_pid, status, summary, pause_reason, started_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, 'running', ?, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        owner_pid = excluded.owner_pid,
        status = 'running',
        summary = CASE WHEN excluded.summary != '' THEN excluded.summary ELSE cu_tasks.summary END,
        pause_reason = NULL,
        updated_at_ms = excluded.updated_at_ms
    `).run(id, input.sessionId, input.turnId, pid, summary, nowMs, nowMs);
    return {
      id,
      sessionId: input.sessionId,
      turnId: input.turnId,
      ownerPid: pid,
      status: 'running',
      summary,
      pauseReason: null,
      startedAtMs: nowMs,
      updatedAtMs: nowMs,
    };
  }

  recordTaskStatus(input: {
    sessionId: string;
    turnId: string;
    status: TaskLedgerStatus;
    pauseReason?: string | null;
    summary?: string;
  }): void {
    if (this.closed) return;
    const id = `${input.sessionId}:${input.turnId}`;
    const nowMs = this.now();
    this.db.prepare(`
      UPDATE cu_tasks
      SET status = ?,
          pause_reason = ?,
          summary = CASE WHEN ? != '' THEN ? ELSE summary END,
          updated_at_ms = ?
      WHERE id = ?
    `).run(
      input.status,
      input.pauseReason ?? null,
      input.summary ?? '',
      (input.summary ?? '').slice(0, 240),
      nowMs,
      id,
    );
  }

  recordInputStat(kind: 'clicks' | 'keystrokes' | 'batches' | 'screenshots' | 'yields', delta = 1): void {
    if (this.closed || !Number.isFinite(delta) || delta <= 0) return;
    const bucket = hourBucketFor(this.now());
    const nowMs = this.now();
    const inc = Math.max(1, Math.round(delta));
    this.db.prepare(`
      INSERT INTO cu_hourly_input_stats (bucket_hour, clicks, keystrokes, batches, screenshots, yields, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bucket_hour) DO UPDATE SET
        clicks = clicks + excluded.clicks,
        keystrokes = keystrokes + excluded.keystrokes,
        batches = batches + excluded.batches,
        screenshots = screenshots + excluded.screenshots,
        yields = yields + excluded.yields,
        updated_at_ms = excluded.updated_at_ms
    `).run(
      bucket,
      kind === 'clicks' ? inc : 0,
      kind === 'keystrokes' ? inc : 0,
      kind === 'batches' ? inc : 0,
      kind === 'screenshots' ? inc : 0,
      kind === 'yields' ? inc : 0,
      nowMs,
    );
  }

  listTasks(limit = 50): TaskLedgerRecord[] {
    if (this.closed) return [];
    const rows = this.db.prepare(`
      SELECT id, session_id, turn_id, owner_pid, status, summary, pause_reason, started_at_ms, updated_at_ms
      FROM cu_tasks
      ORDER BY updated_at_ms DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(500, Math.round(limit)))) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      id: String(row.id),
      sessionId: String(row.session_id),
      turnId: String(row.turn_id),
      ownerPid: Number(row.owner_pid),
      status: String(row.status) as TaskLedgerStatus,
      summary: String(row.summary ?? ''),
      pauseReason: row.pause_reason == null ? null : String(row.pause_reason),
      startedAtMs: Number(row.started_at_ms),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  readHourlyStats(limit = 24): HourlyInputStatsRecord[] {
    if (this.closed) return [];
    const rows = this.db.prepare(`
      SELECT bucket_hour, clicks, keystrokes, batches, screenshots, yields, updated_at_ms
      FROM cu_hourly_input_stats
      ORDER BY bucket_hour DESC
      LIMIT ?
    `).all(Math.max(1, Math.min(168, Math.round(limit)))) as Array<Record<string, unknown>>;
    return rows.map(row => ({
      bucketHour: String(row.bucket_hour),
      clicks: Number(row.clicks),
      keystrokes: Number(row.keystrokes),
      batches: Number(row.batches),
      screenshots: Number(row.screenshots),
      yields: Number(row.yields),
      updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  getHourlyStats(limit = 24): HourlyInputStatsRecord[] {
    return this.readHourlyStats(limit);
  }

  clearHourlyStats(): void {
    if (this.closed) return;
    this.db.exec('DELETE FROM cu_hourly_input_stats;');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.db.close(); } catch { /* ignore */ }
  }
}
