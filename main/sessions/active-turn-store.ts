import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { RecoveryInterruptReason } from '../../contracts/session-recovery';
import { withSettingsTransaction } from '../services/settings';

export const UPDATE_RESUME_TTL_MS = 15 * 60 * 1000;
export const ACTIVE_TURN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_TURN_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DISPOSITION_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UPDATE_RESUME_SETTINGS_KEY = 'updater.resume_state_v1';
const PENDING_RECOVERY_SETTINGS_KEY = 'sessions.recovery_pending_v1';
const DISPOSITIONS_SETTINGS_KEY = 'sessions.recovery_dispositions_v1';
const MAX_TRACKED_SESSIONS = 200;

export type RecoveryDispositionKind = 'resumed' | 'paused';

export interface RecoveryCandidateRecord {
  sessionId: string;
  reason: RecoveryInterruptReason;
  interruptedAtMs: number;
  tailTurnId?: string | null;
  legacyTimestamp?: boolean;
}

export interface RecoveryDispositionRecord {
  sessionId: string;
  tailTurnId: string | null;
  interruptedAtMs: number;
  disposition: RecoveryDispositionKind;
  resolvedAtMs: number;
}

interface StoredUpdateResumeState {
  version: 1;
  launchId: string;
  sessionIds: string[];
  savedAtMs: number;
  expiresAtMs: number;
}

interface StoredPendingRecoveryState {
  version: 1;
  entries: RecoveryCandidateRecord[];
}

interface StoredDispositionsState {
  version: 1;
  records: Record<string, RecoveryDispositionRecord>;
}

const VALID_REASONS = new Set<RecoveryInterruptReason>(['update', 'restart', 'quit', 'crash']);

function normalizeReason(value: unknown, fallback: RecoveryInterruptReason = 'crash'): RecoveryInterruptReason {
  return typeof value === 'string' && VALID_REASONS.has(value as RecoveryInterruptReason)
    ? value as RecoveryInterruptReason
    : fallback;
}

function ensureActiveTurnsSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS active_chat_turns (
    session_id TEXT NOT NULL,
    launch_id TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL,
    reason TEXT NOT NULL DEFAULT 'crash',
    PRIMARY KEY (launch_id, session_id)
  )`);
  const columns = db.prepare('PRAGMA table_info(active_chat_turns)').all() as Array<{ name?: unknown }>;
  const hasReason = columns.some(col => col.name === 'reason');
  if (!hasReason) {
    db.exec("ALTER TABLE active_chat_turns ADD COLUMN reason TEXT NOT NULL DEFAULT 'crash'");
  }
}

function normalizeIds(sessionIds: Iterable<string>): string[] {
  return [...new Set([...sessionIds].filter(id => typeof id === 'string' && id.length > 0))]
    .sort()
    .slice(0, MAX_TRACKED_SESSIONS);
}

function readJsonSetting<T>(db: DatabaseSync, key: string): T | null {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value?: unknown } | undefined;
  if (typeof row?.value !== 'string') return null;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return null;
  }
}

function writeJsonSetting(db: DatabaseSync, key: string, value: unknown): void {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, JSON.stringify(value));
}

function deleteSetting(db: DatabaseSync, key: string): void {
  db.prepare('DELETE FROM settings WHERE key = ?').run(key);
}

function pruneDispositions(
  records: Record<string, RecoveryDispositionRecord>,
  now: number,
): Record<string, RecoveryDispositionRecord> {
  const cutoff = now - DISPOSITION_PRUNE_AGE_MS;
  const entries = Object.entries(records)
    .filter(([id, rec]) => (
      typeof id === 'string'
      && id.length > 0
      && rec !== null
      && typeof rec === 'object'
      && Number.isFinite(rec.resolvedAtMs)
      && rec.resolvedAtMs >= cutoff
      && (rec.disposition === 'resumed' || rec.disposition === 'paused')
    ))
    .sort((a, b) => b[1].resolvedAtMs - a[1].resolvedAtMs)
    .slice(0, MAX_TRACKED_SESSIONS);
  return Object.fromEntries(entries);
}

/**
 * Crash- and forced-exit-safe recovery store backed by SQLite:
 *  1. `updater.resume_state_v1`: explicit pre-update snapshot with a 15-minute
 *     expiration window and abort-time cleanup (`clearAfterAbort`).
 *  2. `active_chat_turns`: live per-`launch_id` heartbeat rows that survive
 *     normal quit interrupts, relaunches, abrupt watchdog exits, and crashes,
 *     bounded to a 24-hour freshness window on the next launch.
 *  3. `sessions.recovery_pending_v1`: unconfirmed startup recovery prompt entries
 *     so a second crash before the user responds preserves reasons and timestamps.
 *  4. `sessions.recovery_dispositions_v1`: per-session/turn disposition ledger so
 *     paused or resumed items are never re-prompted on later startups.
 */
export class ActiveTurnRecoveryStore {
  readonly launchId: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly userStopped = new Set<string>();
  private lastSyncedKey = '';
  private hadSyncedRows = false;
  private frozen = false;
  private savedForCurrentInstall = false;
  private startupConsumed = false;

  constructor(
    private readonly configRoot: string,
    options: {
      launchId?: string;
      now?: () => number;
      log?: (message: string) => void;
    } = {},
  ) {
    this.launchId = options.launchId ?? randomUUID();
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});
  }

  /**
   * Synchronously records a user-initiated stop for this launch and removes the
   * session from active heartbeat rows immediately, preventing a crash mid-stop
   * from surfacing as an interrupted run on the next startup.
   */
  markUserStopped(sessionId: string): void {
    if (!sessionId) return;
    this.userStopped.add(sessionId);
    if (this.frozen) return;
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        db.prepare('DELETE FROM active_chat_turns WHERE launch_id = ? AND session_id = ?')
          .run(this.launchId, sessionId);
      });
      this.lastSyncedKey = '__force_resync__';
    } catch (error) {
      this.log(`active-turn-store markUserStopped failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Clears a launch-local user-stop marker once a fresh turn starts running. */
  clearUserStopped(sessionId: string): void {
    this.userStopped.delete(sessionId);
  }

  /** Synchronously records live running turns under this process's `launchId`. */
  syncRunningSessions(sessionIds: Iterable<string>): void {
    if (this.frozen) return;
    const ids = normalizeIds([...sessionIds].filter(id => !this.userStopped.has(id)));
    const key = ids.join('\0');
    if (key === this.lastSyncedKey && (ids.length > 0 || !this.hadSyncedRows)) return;
    const observedAtMs = this.now();
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        db.prepare('DELETE FROM active_chat_turns WHERE launch_id = ? OR observed_at_ms < ?')
          .run(this.launchId, observedAtMs - STALE_TURN_PRUNE_AGE_MS);
        if (ids.length > 0) {
          const insert = db.prepare(
            'INSERT OR REPLACE INTO active_chat_turns (session_id, launch_id, observed_at_ms, reason) VALUES (?, ?, ?, ?)',
          );
          for (const id of ids) insert.run(id, this.launchId, observedAtMs, 'crash');
        }
      });
      this.lastSyncedKey = key;
      this.hadSyncedRows = ids.length > 0;
    } catch (error) {
      this.log(`active-turn-store sync failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Captures the explicit update-resume snapshot with a 15-minute expiration and
   * freezes live turn removals so shutdown cannot erase interrupted turns.
   */
  saveForInstall(sessionIds: Iterable<string>): string[] {
    const ids = normalizeIds([...sessionIds].filter(id => !this.userStopped.has(id)));
    const savedAtMs = this.now();
    const record: StoredUpdateResumeState = {
      version: 1,
      launchId: this.launchId,
      sessionIds: ids,
      savedAtMs,
      expiresAtMs: savedAtMs + UPDATE_RESUME_TTL_MS,
    };
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        db.prepare('DELETE FROM active_chat_turns WHERE launch_id = ?').run(this.launchId);
        if (ids.length > 0) {
          const insert = db.prepare(
            'INSERT OR REPLACE INTO active_chat_turns (session_id, launch_id, observed_at_ms, reason) VALUES (?, ?, ?, ?)',
          );
          for (const id of ids) insert.run(id, this.launchId, savedAtMs, 'update');
        }
        writeJsonSetting(db, UPDATE_RESUME_SETTINGS_KEY, record);
      });
      this.frozen = true;
      this.savedForCurrentInstall = true;
      this.lastSyncedKey = ids.join('\0');
      this.hadSyncedRows = ids.length > 0;
    } catch (error) {
      this.log(`active-turn-store saveForInstall failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return ids;
  }

  /**
   * Captures live turns right before a normal quit or explicit app restart and
   * freezes tracking so tearing down engine sessions does not erase them.
   * No-op when an update snapshot has already been saved for this shutdown.
   */
  saveForQuit(sessionIds: Iterable<string>, reason: 'quit' | 'restart' = 'quit'): string[] {
    if (this.savedForCurrentInstall) return [];
    const ids = normalizeIds([...sessionIds].filter(id => !this.userStopped.has(id)));
    const savedAtMs = this.now();
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        db.prepare('DELETE FROM active_chat_turns WHERE launch_id = ?').run(this.launchId);
        if (ids.length > 0) {
          const insert = db.prepare(
            'INSERT OR REPLACE INTO active_chat_turns (session_id, launch_id, observed_at_ms, reason) VALUES (?, ?, ?, ?)',
          );
          for (const id of ids) insert.run(id, this.launchId, savedAtMs, reason);
        }
      });
      this.frozen = true;
      this.lastSyncedKey = ids.join('\0');
      this.hadSyncedRows = ids.length > 0;
    } catch (error) {
      this.log(`active-turn-store saveForQuit failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return ids;
  }

  /** Clears the update-resume snapshot and unfreezes live tracking if install aborts. */
  clearAfterAbort(liveSessionIds?: Iterable<string>): boolean {
    const wasSaved = this.savedForCurrentInstall;
    this.frozen = false;
    this.savedForCurrentInstall = false;
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const parsed = readJsonSetting<Partial<StoredUpdateResumeState>>(db, UPDATE_RESUME_SETTINGS_KEY);
        if (!parsed || !parsed.launchId || parsed.launchId === this.launchId) {
          deleteSetting(db, UPDATE_RESUME_SETTINGS_KEY);
        }
      });
    } catch (error) {
      this.log(`active-turn-store clearAfterAbort failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (liveSessionIds) {
      this.lastSyncedKey = '__force_resync__';
      this.syncRunningSessions(liveSessionIds);
    }
    return wasSaved;
  }

  freeze(): void {
    this.frozen = true;
  }

  unfreeze(liveSessionIds?: Iterable<string>): void {
    if (this.savedForCurrentInstall) return;
    this.frozen = false;
    if (liveSessionIds) {
      this.lastSyncedKey = '__force_resync__';
      this.syncRunningSessions(liveSessionIds);
    }
  }

  /**
   * Consumes both recovery tracks from previous launches once per startup:
   *  - non-expired `updater.resume_state_v1` (<= 15m),
   *  - previous-launch `active_chat_turns` rows within the 24h freshness window.
   */
  takeStartupCandidates(): {
    updateIds: string[];
    interruptedIds: string[];
    allIds: string[];
    records: RecoveryCandidateRecord[];
  } {
    if (this.startupConsumed || this.savedForCurrentInstall) {
      return { updateIds: [], interruptedIds: [], allIds: [], records: [] };
    }
    this.startupConsumed = true;
    const now = this.now();
    let updateIds: string[] = [];
    let interruptedIds: string[] = [];
    const recordMap = new Map<string, RecoveryCandidateRecord>();
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(UPDATE_RESUME_SETTINGS_KEY) as { value?: unknown } | undefined;
        if (typeof raw?.value === 'string') {
          deleteSetting(db, UPDATE_RESUME_SETTINGS_KEY);
          try {
            const parsed = JSON.parse(raw.value) as Partial<StoredUpdateResumeState>;
            if (
              parsed?.version === 1
              && parsed.launchId !== this.launchId
              && typeof parsed.expiresAtMs === 'number'
              && parsed.expiresAtMs > now
              && Array.isArray(parsed.sessionIds)
            ) {
              const savedAtMs = typeof parsed.savedAtMs === 'number' && Number.isFinite(parsed.savedAtMs)
                ? parsed.savedAtMs
                : now;
              updateIds = normalizeIds(parsed.sessionIds.filter((id): id is string => typeof id === 'string'));
              for (const id of updateIds) {
                recordMap.set(id, { sessionId: id, reason: 'update', interruptedAtMs: savedAtMs });
              }
            }
          } catch { /* Corrupt resume state is discarded safely. */ }
        }

        const rows = db.prepare(
          'DELETE FROM active_chat_turns WHERE launch_id != ? RETURNING session_id, observed_at_ms, reason',
        ).all(this.launchId) as Array<{ session_id?: unknown; observed_at_ms?: unknown; reason?: unknown }>;
        const freshCutoff = now - ACTIVE_TURN_MAX_AGE_MS;
        const candidates: string[] = [];
        for (const row of rows) {
          if (typeof row.session_id !== 'string' || !row.session_id) continue;
          const observedAt = typeof row.observed_at_ms === 'number' ? row.observed_at_ms : Number(row.observed_at_ms);
          if (!Number.isFinite(observedAt) || observedAt < freshCutoff) continue;
          const reason = normalizeReason(row.reason, 'crash');
          const existing = recordMap.get(row.session_id);
          if (existing) {
            if (observedAt > existing.interruptedAtMs) existing.interruptedAtMs = observedAt;
          } else {
            candidates.push(row.session_id);
            recordMap.set(row.session_id, { sessionId: row.session_id, reason, interruptedAtMs: observedAt });
          }
        }
        interruptedIds = normalizeIds(candidates);
      });
    } catch (error) {
      this.log(`active-turn-store startup read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const allIds = [...updateIds, ...interruptedIds.filter(id => !updateIds.includes(id))].slice(0, MAX_TRACKED_SESSIONS);
    const records = allIds.flatMap(id => {
      const record = recordMap.get(id);
      return record ? [record] : [];
    });
    return { updateIds, interruptedIds, allIds, records };
  }

  /** Reads pending recovery prompt entries preserved across a crash before user response. */
  loadPendingRecords(): RecoveryCandidateRecord[] {
    const now = this.now();
    const freshCutoff = now - ACTIVE_TURN_MAX_AGE_MS;
    try {
      let result: RecoveryCandidateRecord[] = [];
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const parsed = readJsonSetting<Partial<StoredPendingRecoveryState>>(db, PENDING_RECOVERY_SETTINGS_KEY);
        if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.entries)) return;
        const kept: RecoveryCandidateRecord[] = [];
        for (const raw of parsed.entries) {
          if (!raw || typeof raw.sessionId !== 'string' || !raw.sessionId) continue;
          if (typeof raw.interruptedAtMs !== 'number' || !Number.isFinite(raw.interruptedAtMs)) continue;
          if (raw.interruptedAtMs < freshCutoff) continue;
          kept.push({
            sessionId: raw.sessionId,
            reason: normalizeReason(raw.reason, 'crash'),
            interruptedAtMs: raw.interruptedAtMs,
            ...(raw.tailTurnId === null || typeof raw.tailTurnId === 'string' ? { tailTurnId: raw.tailTurnId } : {}),
          });
        }
        result = kept.slice(0, MAX_TRACKED_SESSIONS);
        if (result.length !== parsed.entries.length) {
          if (result.length === 0) deleteSetting(db, PENDING_RECOVERY_SETTINGS_KEY);
          else writeJsonSetting(db, PENDING_RECOVERY_SETTINGS_KEY, { version: 1, entries: result } satisfies StoredPendingRecoveryState);
        }
      });
      return result;
    } catch (error) {
      this.log(`active-turn-store loadPendingRecords failed: ${error instanceof Error ? error.message : String(error)}`);
      return [];
    }
  }

  /** Persists the current unconfirmed prompt entries so a restart keeps reasons and ages. */
  savePendingRecords(entries: readonly RecoveryCandidateRecord[]): void {
    const normalized = entries
      .filter(entry => entry && typeof entry.sessionId === 'string' && entry.sessionId.length > 0 && Number.isFinite(entry.interruptedAtMs))
      .slice(0, MAX_TRACKED_SESSIONS)
      .map(entry => ({
        sessionId: entry.sessionId,
        reason: normalizeReason(entry.reason, 'crash'),
        interruptedAtMs: entry.interruptedAtMs,
        ...(entry.tailTurnId === null || typeof entry.tailTurnId === 'string' ? { tailTurnId: entry.tailTurnId } : {}),
      }));
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        if (normalized.length === 0) deleteSetting(db, PENDING_RECOVERY_SETTINGS_KEY);
        else writeJsonSetting(db, PENDING_RECOVERY_SETTINGS_KEY, { version: 1, entries: normalized } satisfies StoredPendingRecoveryState);
      });
    } catch (error) {
      this.log(`active-turn-store savePendingRecords failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Checks whether this exact interrupted turn was already resumed or kept paused. */
  isDisposed(sessionId: string, tailTurnId: string | null, interruptedAtMs: number): boolean {
    const record = this.getDisposition(sessionId);
    if (!record) return false;
    if (tailTurnId && record.tailTurnId) {
      if (tailTurnId === record.tailTurnId) return true;
      // Different tail turn ID: a newer turn was interrupted after disposition.
      return false;
    }
    return interruptedAtMs <= record.interruptedAtMs;
  }

  getDisposition(sessionId: string): RecoveryDispositionRecord | null {
    const now = this.now();
    try {
      let found: RecoveryDispositionRecord | null = null;
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const parsed = readJsonSetting<Partial<StoredDispositionsState>>(db, DISPOSITIONS_SETTINGS_KEY);
        const record = parsed?.version === 1 && parsed.records && typeof parsed.records === 'object'
          ? parsed.records[sessionId]
          : undefined;
        if (record && Number.isFinite(record.resolvedAtMs) && record.resolvedAtMs >= now - DISPOSITION_PRUNE_AGE_MS) {
          found = record;
        }
      });
      return found;
    } catch {
      return null;
    }
  }

  /** Records user dispositions atomically and drops them from pending prompt storage. */
  recordDispositions(
    items: readonly { sessionId: string; tailTurnId: string | null; interruptedAtMs: number }[],
    disposition: RecoveryDispositionKind,
  ): void {
    if (items.length === 0) return;
    const now = this.now();
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const parsed = readJsonSetting<Partial<StoredDispositionsState>>(db, DISPOSITIONS_SETTINGS_KEY);
        const nextRecords: Record<string, RecoveryDispositionRecord> = {
          ...(parsed?.version === 1 && parsed.records && typeof parsed.records === 'object' ? parsed.records : {}),
        };
        const disposedIds = new Set<string>();
        for (const item of items) {
          if (!item.sessionId) continue;
          disposedIds.add(item.sessionId);
          nextRecords[item.sessionId] = {
            sessionId: item.sessionId,
            tailTurnId: item.tailTurnId ?? null,
            interruptedAtMs: item.interruptedAtMs,
            disposition,
            resolvedAtMs: now,
          };
        }
        writeJsonSetting(db, DISPOSITIONS_SETTINGS_KEY, {
          version: 1,
          records: pruneDispositions(nextRecords, now),
        } satisfies StoredDispositionsState);

        const pendingParsed = readJsonSetting<Partial<StoredPendingRecoveryState>>(db, PENDING_RECOVERY_SETTINGS_KEY);
        if (pendingParsed?.version === 1 && Array.isArray(pendingParsed.entries)) {
          const remaining = pendingParsed.entries.filter(entry => entry && !disposedIds.has(entry.sessionId));
          if (remaining.length === 0) deleteSetting(db, PENDING_RECOVERY_SETTINGS_KEY);
          else writeJsonSetting(db, PENDING_RECOVERY_SETTINGS_KEY, { version: 1, entries: remaining } satisfies StoredPendingRecoveryState);
        }
      });
    } catch (error) {
      this.log(`active-turn-store recordDispositions failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
