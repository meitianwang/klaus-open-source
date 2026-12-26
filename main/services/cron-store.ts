import { randomBytes } from 'node:crypto';
import { LEGACY_CRON_STOP_ERRORS } from '../../contracts/cron-runs';
import type { PermissionPreset } from '../../contracts/runtime-settings';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { configRootFrom } from './config-root';
import { withSettingsDb, withSettingsTransaction } from './settings';
import { type JsonObject, object, string, errorMessage } from './service-types';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cron_tasks (
  id TEXT PRIMARY KEY, user_id TEXT, name TEXT, description TEXT,
  schedule TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  thinking TEXT, light_context INTEGER DEFAULT 0,
  delete_after_run INTEGER DEFAULT 0, timezone TEXT, deliver TEXT, webhook_url TEXT,
  webhook_token TEXT, failure_alert TEXT, channel_binding TEXT, created_by TEXT, engine_mode TEXT,
  workspace_id TEXT, permission_preset TEXT, execution_mode TEXT, bot_id TEXT,
  reuse_session INTEGER NOT NULL DEFAULT 0, session_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, task_name TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '', started_at INTEGER NOT NULL, finished_at INTEGER,
  duration_ms INTEGER, trigger_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', error TEXT
);
CREATE INDEX IF NOT EXISTS idx_cron_runs_started ON cron_runs(started_at DESC);
CREATE INDEX IF NOT EXISTS idx_cron_runs_task ON cron_runs(task_id);
`;
const TASK_COLUMNS = 'id,name,description,schedule,prompt,enabled,thinking,delete_after_run,timezone,channel_binding,created_by,notification_policy,model,workdir,workspace_id,permission_preset,execution_mode,bot_id,reuse_session,session_id,created_at,updated_at';
export interface BotRunReport {
  recovered?: boolean;
  botId: string;
  taskId: string;
  taskName: string;
  runId: number;
  sessionId: string;
  startedAt: number;
  sleepMs?: number;
  status: 'success' | 'failed' | 'stopped';
  error: string | null;
  reply: string;
  notificationPolicy: string;
}

export function shouldReportRun(run: Pick<BotRunReport, 'status' | 'error' | 'notificationPolicy'>): boolean {
  return run.status !== 'stopped' && (run.status === 'failed' || !!run.error || run.notificationPolicy === 'all_runs');
}

export const CRON_EXECUTION_MODES = ['default', 'orchestrate', 'parallel'] as const;
export type CronExecutionMode = typeof CRON_EXECUTION_MODES[number];
export const CRON_PERMISSION_PRESETS = ['default', 'auto', 'bypassPermissions'] as const satisfies readonly PermissionPreset[];
export type CronPermissionPreset = typeof CRON_PERMISSION_PRESETS[number];
// Pre-notification-policy databases miss the column; CREATE TABLE IF NOT EXISTS
// cannot add it, so every operation migrates first (cheap PRAGMA check).
function ensureColumns(db: DatabaseSync): void {
  const runColumns = db.prepare('PRAGMA table_info(cron_runs)').all();
  // A NULL owner marks pre-snapshot history. Migrations may resume after any statement.
  for (const name of ['owner_bot', 'report_policy', 'report_reply']) {
    if (!runColumns.some(column => column.name === name)) db.exec(`ALTER TABLE cron_runs ADD COLUMN ${name} TEXT`);
  }
  if (!runColumns.some(column => column.name === 'sleep_ms')) {
    db.exec('ALTER TABLE cron_runs ADD COLUMN sleep_ms INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_cron_pending_reports ON cron_runs(id) WHERE report_policy IS NOT NULL');
  const columns = db.prepare('PRAGMA table_info(cron_tasks)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'notification_policy')) {
    db.exec("ALTER TABLE cron_tasks ADD COLUMN notification_policy TEXT");
  }
  // The model and project-directory picks landed after the table did; older
  // databases keep running with both absent until migrated here.
  if (!columns.some(column => column.name === 'model')) {
    db.exec("ALTER TABLE cron_tasks ADD COLUMN model TEXT");
  }
  if (!columns.some(column => column.name === 'workdir')) {
    db.exec("ALTER TABLE cron_tasks ADD COLUMN workdir TEXT");
  }
  if (!columns.some(column => column.name === 'workspace_id')) {
    db.exec("ALTER TABLE cron_tasks ADD COLUMN workspace_id TEXT");
  }
  const permissionPresetAdded = !columns.some(column => column.name === 'permission_preset');
  if (permissionPresetAdded) {
    db.exec("ALTER TABLE cron_tasks ADD COLUMN permission_preset TEXT");
  }
  // Tasks written before the policy pick existed ran with the scheduler's
  // previous unrestricted override. Persist that behavior explicitly so a
  // later permission default cannot silently tighten or widen old tasks.
  db.prepare("UPDATE cron_tasks SET permission_preset='bypassPermissions' WHERE permission_preset IS NULL").run();
  if (!columns.some(column => column.name === 'execution_mode')) {
    db.exec('ALTER TABLE cron_tasks ADD COLUMN execution_mode TEXT');
  }
  db.exec("UPDATE cron_tasks SET execution_mode='default' WHERE execution_mode IS NULL");
  if (!columns.some(column => column.name === 'bot_id')) {
    db.exec('ALTER TABLE cron_tasks ADD COLUMN bot_id TEXT');
  }
  if (!columns.some(column => column.name === 'reuse_session')) {
    db.exec('ALTER TABLE cron_tasks ADD COLUMN reuse_session INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.some(column => column.name === 'session_id')) {
    db.exec('ALTER TABLE cron_tasks ADD COLUMN session_id TEXT');
  }
  const migration = 'migrated.cron_stopped_runs_v1';
  if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get(migration)) {
    db.prepare("UPDATE cron_runs SET status='stopped',error=NULL WHERE status IN ('failed','success') AND error IN (?,?)")
      .run(...LEGACY_CRON_STOP_ERRORS);
    db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES(?,'1')").run(migration);
  }
}
function integer(value: unknown): number | undefined { return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined; }
function optional(value: unknown): string | null { return typeof value === 'string' ? value : null; }
function optionalText(payload: JsonObject, key: string): string | null {
  const value = payload[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new IpcHandlerError('BAD_REQUEST', `${key} must be a string or null`);
  return value.trim() || null;
}
function permissionPreset(value: unknown): CronPermissionPreset {
  if (value === undefined || value === null) return 'bypassPermissions';
  if (typeof value !== 'string' || !CRON_PERMISSION_PRESETS.includes(value as CronPermissionPreset)) {
    throw new IpcHandlerError('BAD_REQUEST', `permissionPreset must be one of ${CRON_PERMISSION_PRESETS.join(', ')}`);
  }
  return value as CronPermissionPreset;
}
function storedPermissionPreset(value: unknown, taskId: string): CronPermissionPreset {
  if (value === undefined || value === null) return 'bypassPermissions';
  if (typeof value === 'string' && CRON_PERMISSION_PRESETS.includes(value as CronPermissionPreset)) {
    return value as CronPermissionPreset;
  }
  throw new IpcHandlerError('CRON_PERMISSION_PRESET_INVALID', `Scheduled task ${taskId} has an invalid stored permission preset: ${typeof value === 'string' ? JSON.stringify(value) : typeof value}. Only ${CRON_PERMISSION_PRESETS.join(', ')} are allowed, or omit the field for the legacy default.`);
}
function executionMode(value: unknown): CronExecutionMode {
  if (value == null) return 'default';
  if (CRON_EXECUTION_MODES.includes(value as CronExecutionMode)) return value as CronExecutionMode;
  throw new IpcHandlerError('BAD_REQUEST', `executionMode must be one of ${CRON_EXECUTION_MODES.join(', ')}`);
}
function storedExecutionMode(value: unknown, taskId: string): CronExecutionMode {
  if (value == null) return 'default';
  if (CRON_EXECUTION_MODES.includes(value as CronExecutionMode)) return value as CronExecutionMode;
  throw new IpcHandlerError('CRON_EXECUTION_MODE_INVALID', `Scheduled task ${taskId} has an invalid stored execution mode.`);
}
function normalizeChannelBinding(value: unknown): JsonObject {
  const record = object(value);
  if (!value || typeof value !== 'object' || Array.isArray(value) || !string(record.channelId).trim() || !string(record.targetId).trim()) {
    throw new IpcHandlerError('BAD_REQUEST', 'channelBinding requires channelId and targetId');
  }
  return record;
}
function binding(raw: unknown): Json {
  if (typeof raw !== 'string') return null;
  try { const value = object(JSON.parse(raw)); return Object.hasOwn(value, 'channelId') && Object.hasOwn(value, 'targetId') ? value : null; }
  catch { return null; }
}
function task(row: Record<string, unknown>): JsonObject {
  const policy = optional(row.notification_policy);
  return {
    id: string(row.id), name: optional(row.name), description: optional(row.description),
    schedule: string(row.schedule), prompt: string(row.prompt), enabled: row.enabled === 1,
    thinking: optional(row.thinking),
    deleteAfterRun: row.delete_after_run === 1, timezone: optional(row.timezone),
    channelBinding: binding(row.channel_binding), createdBy: optional(row.created_by),
    notificationPolicy: policy === 'all_runs' ? 'all_runs' : 'failed_runs_only',
    model: optional(row.model), workdir: optional(row.workdir), workspaceId: optional(row.workspace_id),
    executionMode: storedExecutionMode(row.execution_mode, string(row.id)),
    permissionPreset: storedPermissionPreset(row.permission_preset, string(row.id)),
    botId: optional(row.bot_id),
    reuseSession: row.reuse_session === 1,
    sessionId: optional(row.session_id),
    createdAt: integer(row.created_at) ?? 0, updatedAt: integer(row.updated_at) ?? 0,
  };
}
function run(row: Record<string, unknown>): JsonObject {
  return { id: Number(row.id), taskId: string(row.task_id), taskName: string(row.task_name), sessionId: string(row.session_id),
    startedAt: Number(row.started_at), finishedAt: integer(row.finished_at) ?? null, durationMs: integer(row.duration_ms) ?? null,
    sleepMs: integer(row.sleep_ms) ?? 0,
    triggerType: string(row.trigger_type), status: string(row.status), error: optional(row.error) };
}

/** Scheduler persistence only. The TS scheduler owns clocks, sessions and cancellation. */
export class CronStore {
  constructor(readonly configRoot = configRootFrom()) {}
  private operation<T>(write: boolean, fn: (db: DatabaseSync) => T): T {
    try {
      return (write ? withSettingsTransaction : withSettingsDb)(this.configRoot, db => { db.exec(SCHEMA); ensureColumns(db); return fn(db); });
    } catch (error) {
      if (error instanceof IpcHandlerError) throw error;
      throw new IpcHandlerError(write ? 'SETTINGS_DB_WRITE_FAILED' : 'SETTINGS_DB_READ_FAILED', errorMessage(error));
    }
  }
  listTasks(): JsonObject[] { return this.operation(false, db => db.prepare(`SELECT ${TASK_COLUMNS} FROM cron_tasks ORDER BY created_at ASC`).all().map(task)); }
  toolTasks(): JsonObject[] { return this.operation(false, db => db.prepare(`SELECT ${TASK_COLUMNS} FROM cron_tasks WHERE user_id='desktop' ORDER BY created_at ASC`).all().map(task)); }
  deleteToolTask(id: string): boolean {
    return this.operation(true, db => {
      if (!db.prepare("SELECT 1 FROM cron_tasks WHERE id=? AND user_id='desktop'").get(id)) return false;
      db.prepare('DELETE FROM cron_runs WHERE task_id=?').run(id);
      return db.prepare("DELETE FROM cron_tasks WHERE id=? AND user_id='desktop'").run(id).changes > 0;
    });
  }
  recoverInterruptedRuns(): number {
    return this.operation(true, db => Number(db.prepare("UPDATE cron_runs SET status='failed',finished_at=?,duration_ms=MAX(0,?-started_at),error='interrupted (app restart)' WHERE status='running'").run(Date.now(), Date.now()).changes));
  }
  recoverInterruptedRunSessions(): string[] {
    return this.operation(true, db => {
      const ids = [...new Set(db.prepare(
        "SELECT session_id FROM cron_runs WHERE status='running' AND session_id!='' AND session_id NOT LIKE 'cron-run-%'",
      ).all().map(row => String(row.session_id)))];
      const now = Date.now();
      db.prepare("UPDATE cron_runs SET status='failed',finished_at=?,duration_ms=MAX(0,?-started_at),error='interrupted (app restart)' WHERE status='running'").run(now, now);
      return ids;
    });
  }
  setTaskSession(taskId: string, sessionId: string, expectedTask?: JsonObject): void {
    if (!taskId || !sessionId) return;
    this.operation(true, db => {
      if (expectedTask) {
        const current = db.prepare('SELECT bot_id,workdir,workspace_id FROM cron_tasks WHERE id=?').get(taskId);
        if (!current || optional(current.bot_id) !== expectedTask.botId || optional(current.workdir) !== expectedTask.workdir
            || optional(current.workspace_id) !== expectedTask.workspaceId) return;
      }
      db.prepare('UPDATE cron_tasks SET session_id=? WHERE id=? AND reuse_session=1').run(sessionId, taskId);
    });
  }
  clearTaskSession(taskId: string, expectedSessionId?: string): void {
    if (!taskId) return;
    this.operation(true, db => {
      if (expectedSessionId) {
        db.prepare('UPDATE cron_tasks SET session_id=NULL WHERE id=? AND session_id=?').run(taskId, expectedSessionId);
      } else {
        db.prepare('UPDATE cron_tasks SET session_id=NULL WHERE id=?').run(taskId);
      }
    });
  }
  clearBoundSession(sessionId: string): void {
    if (!sessionId) return;
    this.operation(true, db => {
      db.prepare('UPDATE cron_tasks SET session_id=NULL WHERE session_id=?').run(sessionId);
    });
  }
  getTask(id: string): JsonObject | null {
    return this.operation(false, db => { const row = db.prepare(`SELECT ${TASK_COLUMNS} FROM cron_tasks WHERE id=?`).get(id); return row ? task(row) : null; });
  }
  upsertTask(payload: JsonObject): void {
    this.operation(true, db => {
      const id = string(payload.id);
      if (!id) throw new IpcHandlerError('BAD_REQUEST', 'task id required');
      const workdir = optionalText(payload, 'workdir');
      const workspaceId = optionalText(payload, 'workspaceId');
      if (workdir && workspaceId) throw new IpcHandlerError('BAD_REQUEST', 'workspaceId and workdir are mutually exclusive');
      const selectedPermission = permissionPreset(payload.permissionPreset);
      if (payload.reuseSession !== undefined && payload.reuseSession !== null && typeof payload.reuseSession !== 'boolean') {
        throw new IpcHandlerError('BAD_REQUEST', 'reuseSession must be a boolean');
      }
      const existing = db.prepare('SELECT channel_binding,created_by,bot_id,workdir,workspace_id,reuse_session,session_id FROM cron_tasks WHERE id=?').get(id), now = Date.now();
      const retainedBinding = binding(existing?.channel_binding);
      const channelBinding = payload.channelBinding === undefined
        ? (retainedBinding !== null ? JSON.stringify(retainedBinding) : null)
        : payload.channelBinding === null ? null : JSON.stringify(normalizeChannelBinding(payload.channelBinding));
      const botId = payload.botId === undefined
        ? (optional(existing?.bot_id) ?? null)
        : payload.botId === null ? null : (optionalText(payload, 'botId') ?? null);
      const reuseSession = payload.reuseSession === undefined
        ? existing?.reuse_session === 1
        : payload.reuseSession === true;
      const targetChanged = Boolean(existing) && (
        optional(existing?.workdir) !== workdir
        || optional(existing?.workspace_id) !== workspaceId
        || optional(existing?.bot_id) !== botId
      );
      if (existing && optional(existing.bot_id) !== botId) {
        // Freeze legacy ownership before replacing the only record of it.
        db.prepare('UPDATE cron_runs SET owner_bot=? WHERE task_id=? AND owner_bot IS NULL')
          .run(optional(existing.bot_id) ?? '', id);
      }
      // Session location and Bot ownership are fixed at creation, so changing
      // them or disabling reuse rotates the bound conversation on the next run.
      const boundSessionId = reuseSession && !targetChanged ? optional(existing?.session_id) : null;
      db.prepare(`INSERT INTO cron_tasks (id,user_id,name,description,schedule,prompt,enabled,thinking,delete_after_run,timezone,channel_binding,created_by,notification_policy,model,workdir,workspace_id,permission_preset,execution_mode,bot_id,reuse_session,session_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        name=excluded.name,description=excluded.description,schedule=excluded.schedule,prompt=excluded.prompt,
        enabled=excluded.enabled,thinking=excluded.thinking,
        delete_after_run=excluded.delete_after_run,timezone=excluded.timezone,notification_policy=excluded.notification_policy,
        model=excluded.model,workdir=excluded.workdir,workspace_id=excluded.workspace_id,
        permission_preset=excluded.permission_preset,channel_binding=excluded.channel_binding,
        execution_mode=excluded.execution_mode,bot_id=excluded.bot_id,
        reuse_session=excluded.reuse_session,session_id=excluded.session_id,updated_at=excluded.updated_at`).run(
        id, optional(payload.userId), optional(payload.name), optional(payload.description), string(payload.schedule), string(payload.prompt), Number(payload.enabled === true), optional(payload.thinking),
        Number(payload.deleteAfterRun === true), optional(payload.timezone), channelBinding,
        optional(payload.createdBy) ?? optional(existing?.created_by) ?? 'manual',
        payload.notificationPolicy === 'all_runs' ? 'all_runs' : 'failed_runs_only',
        optional(payload.model), workdir, workspaceId, selectedPermission, executionMode(payload.executionMode), botId,
        Number(reuseSession), boundSessionId,
        integer(payload.createdAt) || now, now,
      );
    });
  }
  taskSessionIds(id: string): string[] {
    return this.operation(false, db => {
      const bound = db.prepare("SELECT session_id FROM cron_tasks WHERE id=? AND session_id IS NOT NULL AND session_id!='' AND session_id NOT LIKE 'cron-run-%'").get(id);
      const fromRuns = db.prepare(
        "SELECT session_id FROM cron_runs WHERE task_id=? AND session_id!='' AND session_id NOT LIKE 'cron-run-%' ORDER BY started_at DESC,id DESC",
      ).all(id).map(row => String(row.session_id));
      return [...new Set([...(bound ? [String(bound.session_id)] : []), ...fromRuns])];
    });
  }
  deleteTask(id: string): Json {
    return this.operation(true, db => {
      const bound = db.prepare("SELECT session_id FROM cron_tasks WHERE id=? AND session_id IS NOT NULL AND session_id!='' AND session_id NOT LIKE 'cron-run-%'").get(id);
      const fromRuns = db.prepare("SELECT DISTINCT session_id FROM cron_runs WHERE task_id=? AND session_id!='' AND session_id NOT LIKE 'cron-run-%'").all(id).map(row => String(row.session_id));
      const sessionCount = new Set([...(bound ? [String(bound.session_id)] : []), ...fromRuns]).size;
      db.prepare('DELETE FROM cron_runs WHERE task_id=?').run(id);
      const deleted = db.prepare('DELETE FROM cron_tasks WHERE id=?').run(id).changes > 0;
      return { deleted, sessionCount };
    });
  }
  listRuns(filters: JsonObject = {}, ownerBotId?: string): JsonObject[] {
    return this.operation(false, db => {
      const where: string[] = [], values: SQLInputValue[] = [];
      const taskId = string(filters.taskId), status = string(filters.status);
      if (taskId) { where.push('task_id=?'); values.push(taskId); }
      if (ownerBotId) {
        where.push('COALESCE(owner_bot, (SELECT bot_id FROM cron_tasks WHERE id=cron_runs.task_id))=?');
        values.push(ownerBotId);
      }
      if (status === 'failed') where.push("(status='failed' OR (status='success' AND COALESCE(error,'')!=''))");
      else if (status === 'success') where.push("status='success' AND COALESCE(error,'')=''");
      else if (status) { where.push('status=?'); values.push(status); }
      values.push(Math.max(1, Math.min(1000, integer(filters.limit) ?? 200)), Math.max(0, integer(filters.offset) ?? 0));
      return db.prepare(`SELECT id,task_id,task_name,session_id,started_at,finished_at,duration_ms,sleep_ms,trigger_type,status,error FROM cron_runs${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY started_at DESC,id DESC LIMIT ? OFFSET ?`).all(...values).map(run);
    });
  }
  pruneRuns(filters: JsonObject = {}): Json {
    return this.operation(true, db => {
      const values: SQLInputValue[] = [integer(filters.before) ?? Date.now()], id = string(filters.taskId);
      const where = "status!='running' AND started_at<?" + (id ? ' AND task_id=?' : '');
      if (id) values.push(id);
      const sessionCount = Number(db.prepare(`SELECT COUNT(*) AS count FROM cron_runs WHERE ${where} AND session_id!=''`).get(...values)!.count);
      const pruned = Number(db.prepare(`DELETE FROM cron_runs WHERE ${where}`).run(...values).changes);
      return { pruned, sessionCount };
    });
  }
  createRun(taskId: string, taskName: string, trigger: string, ownerBot?: string, policy = 'failed_runs_only', now = Date.now()): { runId: number; sessionId: string } {
    return this.operation(true, db => {
      const sessionId = `cron-run-${taskId}-${now}-${randomBytes(3).toString('hex')}`;
      const owner = ownerBot ?? string(db.prepare('SELECT bot_id FROM cron_tasks WHERE id=?').get(taskId)?.bot_id);
      const row = db.prepare(`INSERT INTO cron_runs(task_id,task_name,session_id,started_at,trigger_type,status,owner_bot,report_policy)
        VALUES(?,?,?,?,?,'running',?,?)`).run(taskId, taskName, sessionId, now, trigger, owner, owner ? policy : null);
      return { runId: Number(row.lastInsertRowid), sessionId };
    });
  }
  bindSession(runId: number, sessionId: string): void { this.operation(true, db => { db.prepare('UPDATE cron_runs SET session_id=? WHERE id=?').run(sessionId, runId); }); }
  finishRun(runId: number, status: string, durationMs: number, error: string | null = null, reply = '', sleepMs = 0): void {
    const normalizedSleepMs = Number.isFinite(sleepMs) ? Math.max(0, Math.round(sleepMs)) : 0;
    this.operation(true, db => {
      db.prepare(`UPDATE cron_runs SET finished_at=?,duration_ms=?,sleep_ms=?,status=?,error=?,
        report_reply=CASE WHEN report_policy IS NOT NULL THEN ? END WHERE id=? AND status='running'`)
        .run(Date.now(), durationMs, normalizedSleepMs, status, error, reply.slice(-4000), runId);
    });
  }
  pendingBotReports(): BotRunReport[] {
    return this.operation(false, db => db.prepare(`SELECT * FROM cron_runs WHERE report_policy IS NOT NULL
      AND status!='running' ORDER BY id`).all().map(row => {
      const sleepMs = integer(row.sleep_ms) ?? 0;
      return {
        recovered: true, runId: Number(row.id), botId: string(row.owner_bot), taskId: string(row.task_id), taskName: string(row.task_name),
        sessionId: string(row.session_id).startsWith('cron-run-') ? '' : string(row.session_id),
        startedAt: Number(row.started_at), ...(sleepMs > 0 ? { sleepMs } : {}), status: string(row.status) as BotRunReport['status'],
        error: optional(row.error), reply: string(row.report_reply), notificationPolicy: string(row.report_policy),
      };
    }));
  }
  acknowledgeBotReport(runId: number): void {
    this.operation(true, db => {
      db.prepare('UPDATE cron_runs SET report_policy=NULL,report_reply=NULL WHERE id=?').run(runId);
    });
  }
  isBotReportAcknowledged(runId: number): boolean {
    return this.operation(false, db => {
      const row = db.prepare('SELECT owner_bot,report_policy FROM cron_runs WHERE id=?').get(runId);
      return Boolean(row && string(row.owner_bot) && row.report_policy === null);
    });
  }
  reapStaleRuns(now = Date.now()): number {
    return this.operation(true, db => Number(db.prepare("UPDATE cron_runs SET status='failed',finished_at=started_at,duration_ms=0,error='interrupted (app restart)' WHERE status='running' AND started_at<?").run(now - 24 * 60 * 60_000).changes));
  }
  disableTask(id: string): void { this.operation(true, db => { db.prepare('UPDATE cron_tasks SET enabled=0,updated_at=? WHERE id=?').run(Date.now(), id); }); }
  hasRunSession(sessionId: string): boolean {
    if (!sessionId) return false;
    return this.operation(false, db => Boolean(
      db.prepare('SELECT 1 FROM cron_runs WHERE session_id=? LIMIT 1').get(sessionId)
      || db.prepare('SELECT 1 FROM cron_tasks WHERE session_id=? LIMIT 1').get(sessionId),
    ));
  }
  botIdForSession(sessionId: string): string | null {
    if (!sessionId) return null;
    return this.operation(false, db => {
      const bound = db.prepare("SELECT bot_id FROM cron_tasks WHERE session_id=? AND bot_id IS NOT NULL AND bot_id!='' LIMIT 1").get(sessionId);
      if (bound && typeof bound.bot_id === 'string' && bound.bot_id.trim()) return bound.bot_id.trim();
      const fromRun = db.prepare(
        "SELECT COALESCE(r.owner_bot,t.bot_id) AS bot_id FROM cron_runs r JOIN cron_tasks t ON t.id=r.task_id WHERE r.session_id=? ORDER BY r.started_at DESC, r.id DESC LIMIT 1",
      ).get(sessionId);
      return fromRun && typeof fromRun.bot_id === 'string' && fromRun.bot_id.trim() ? fromRun.bot_id.trim() : null;
    });
  }
  sessionSources(): JsonObject[] {
    return this.operation(false, db => db.prepare("SELECT id,task_id,task_name,session_id,trigger_type FROM cron_runs WHERE session_id!='' AND session_id NOT LIKE 'cron-run-%' ORDER BY started_at ASC,id ASC").all().map(row => ({ runId: Number(row.id), taskId: string(row.task_id), taskName: string(row.task_name), sessionId: string(row.session_id), triggerType: string(row.trigger_type) })));
  }
}
