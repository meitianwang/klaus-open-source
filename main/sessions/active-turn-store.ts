import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withSettingsTransaction } from '../services/settings';

export const UPDATE_RESUME_TTL_MS = 15 * 60 * 1000;
export const ACTIVE_TURN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const STALE_TURN_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const UPDATE_RESUME_SETTINGS_KEY = 'updater.resume_state_v1';
const MAX_TRACKED_SESSIONS = 200;

interface StoredUpdateResumeState {
  version: 1;
  launchId: string;
  sessionIds: string[];
  savedAtMs: number;
  expiresAtMs: number;
}

function ensureActiveTurnsSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS active_chat_turns (
    session_id TEXT NOT NULL,
    launch_id TEXT NOT NULL,
    observed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (launch_id, session_id)
  )`);
}

function normalizeIds(sessionIds: Iterable<string>): string[] {
  return [...new Set([...sessionIds].filter(id => typeof id === 'string' && id.length > 0))]
    .sort()
    .slice(0, MAX_TRACKED_SESSIONS);
}

/**
 * Crash- and forced-exit-safe two-track session recovery store backed by SQLite:
 *  1. `updater.resume_state_v1`: explicit pre-update snapshot with a 15-minute
 *     expiration window and abort-time cleanup (`clearAfterAbort`).
 *  2. `active_chat_turns`: live per-`launch_id` heartbeat rows that survive
 *     abrupt watchdog exits (`TerminateProcess` / `_exit`) and crashes, bounded
 *     to a 24-hour freshness window on the next launch.
 */
export class ActiveTurnRecoveryStore {
  readonly launchId: string;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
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

  /** Synchronously records live running turns under this process's `launchId`. */
  syncRunningSessions(sessionIds: Iterable<string>): void {
    if (this.frozen) return;
    const ids = normalizeIds(sessionIds);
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
            'INSERT OR REPLACE INTO active_chat_turns (session_id, launch_id, observed_at_ms) VALUES (?, ?, ?)',
          );
          for (const id of ids) insert.run(id, this.launchId, observedAtMs);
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
    const ids = normalizeIds(sessionIds);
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
            'INSERT OR REPLACE INTO active_chat_turns (session_id, launch_id, observed_at_ms) VALUES (?, ?, ?)',
          );
          for (const id of ids) insert.run(id, this.launchId, savedAtMs);
        }
        db.prepare(
          'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        ).run(UPDATE_RESUME_SETTINGS_KEY, JSON.stringify(record));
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

  /** Clears the update-resume snapshot and unfreezes live tracking if install aborts. */
  clearAfterAbort(liveSessionIds?: Iterable<string>): boolean {
    const wasSaved = this.savedForCurrentInstall;
    this.frozen = false;
    this.savedForCurrentInstall = false;
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(UPDATE_RESUME_SETTINGS_KEY) as { value?: unknown } | undefined;
        if (typeof row?.value === 'string') {
          try {
            const parsed = JSON.parse(row.value) as Partial<StoredUpdateResumeState>;
            if (!parsed.launchId || parsed.launchId === this.launchId) {
              db.prepare('DELETE FROM settings WHERE key = ?').run(UPDATE_RESUME_SETTINGS_KEY);
            }
          } catch {
            db.prepare('DELETE FROM settings WHERE key = ?').run(UPDATE_RESUME_SETTINGS_KEY);
          }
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
  takeStartupCandidates(): { updateIds: string[]; interruptedIds: string[]; allIds: string[] } {
    if (this.startupConsumed || this.savedForCurrentInstall) {
      return { updateIds: [], interruptedIds: [], allIds: [] };
    }
    this.startupConsumed = true;
    const now = this.now();
    let updateIds: string[] = [];
    let interruptedIds: string[] = [];
    try {
      withSettingsTransaction(this.configRoot, db => {
        ensureActiveTurnsSchema(db);
        const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(UPDATE_RESUME_SETTINGS_KEY) as { value?: unknown } | undefined;
        if (typeof raw?.value === 'string') {
          db.prepare('DELETE FROM settings WHERE key = ?').run(UPDATE_RESUME_SETTINGS_KEY);
          try {
            const parsed = JSON.parse(raw.value) as Partial<StoredUpdateResumeState>;
            if (
              parsed?.version === 1
              && parsed.launchId !== this.launchId
              && typeof parsed.expiresAtMs === 'number'
              && parsed.expiresAtMs > now
              && Array.isArray(parsed.sessionIds)
            ) {
              updateIds = normalizeIds(parsed.sessionIds.filter((id): id is string => typeof id === 'string'));
            }
          } catch { /* Corrupt resume state is discarded safely. */ }
        }

        const rows = db.prepare(
          'DELETE FROM active_chat_turns WHERE launch_id != ? RETURNING session_id, observed_at_ms',
        ).all(this.launchId) as Array<{ session_id?: unknown; observed_at_ms?: unknown }>;
        const freshCutoff = now - ACTIVE_TURN_MAX_AGE_MS;
        const candidates: string[] = [];
        for (const row of rows) {
          if (typeof row.session_id !== 'string' || !row.session_id) continue;
          const observedAt = typeof row.observed_at_ms === 'number' ? row.observed_at_ms : Number(row.observed_at_ms);
          if (!Number.isFinite(observedAt) || observedAt < freshCutoff) continue;
          if (!updateIds.includes(row.session_id)) candidates.push(row.session_id);
        }
        interruptedIds = normalizeIds(candidates);
      });
    } catch (error) {
      this.log(`active-turn-store startup read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const allIds = [...updateIds, ...interruptedIds.filter(id => !updateIds.includes(id))].slice(0, MAX_TRACKED_SESSIONS);
    return { updateIds, interruptedIds, allIds };
  }
}
