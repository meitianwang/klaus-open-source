// The existing settings.db remains in the resolved Klaus business-data directory.
// Node's SQLite implementation preserves its schema, WAL transactions and busy timeout.
// Startup takes a consistent snapshot before this store can apply migrations. Reuse
// one connection for the active profile and isolate nested profile access.

import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { configRootFrom } from './config-root';
import { AUTH_MODES, DEFAULT_AUTH_MODE } from './model-sources';

/**
 * Preserve the existing KV schema. Other services create their own tables when needed.
 */
const SETTINGS_DDL = `CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
)`;

/** Absolute path of the settings database for a config root. */
export function settingsDbPath(configRoot: string = configRootFrom()): string {
  return join(configRoot, 'settings.db');
}

/** What went wrong, as a code the renderer already understands. */
export type SettingsFailure =
  | { code: 'SETTINGS_DB_OPEN_FAILED'; message: string }
  | { code: 'SETTINGS_DB_READ_FAILED'; message: string }
  | { code: 'SETTINGS_DB_WRITE_FAILED'; message: string }
  | { code: 'BAD_REQUEST'; message: string };

function preparePrivateSqliteFile(path: string): boolean {
  if (process.platform === 'win32') return false;
  try {
    const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL, 0o600);
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}

function tightenRegularFileMode(path: string): void {
  if (process.platform === 'win32') return;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) return;
    if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

function tightenSqliteFiles(path: string, created: boolean): void {
  if (process.platform === 'win32') return;
  if (created) tightenRegularFileMode(path);
  for (const suffix of ['-wal', '-shm', '-journal']) tightenRegularFileMode(path + suffix);
}

/**
 * Configure bounded contention with the engine's independent database connections.
 * The application-instance guard separately prevents concurrent old and new clients.
 */
function open(configRoot: string): DatabaseSync {
  const path = settingsDbPath(configRoot);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const created = preparePrivateSqliteFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    try {
      const mode = db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode;
      db.exec(mode === 'wal' ? 'PRAGMA synchronous = NORMAL' : 'PRAGMA synchronous = FULL');
    } catch {
      db.exec('PRAGMA synchronous = FULL');
    }
    db.exec(SETTINGS_DDL);
    for (const retiredSearchKey of ['klaus.webSearch.brave.apiKey', 'klaus.webSearch.custom.authorization']) {
      if (db.prepare('SELECT 1 FROM settings WHERE key = ?').get(retiredSearchKey)) {
        db.prepare('DELETE FROM settings WHERE key = ?').run(retiredSearchKey);
      }
    }
    tightenSqliteFiles(path, created);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

interface SettingsConnection {
  db: DatabaseSync;
  depth: number;
  failed: boolean;
}

const connections = new Map<string, SettingsConnection>();

function release(path: string, connection: SettingsConnection): void {
  connections.delete(path);
  if (connection.db.isOpen) connection.db.close();
}

export function closeSettingsDatabases(): void {
  for (const [path, connection] of connections) {
    if (connection.depth === 0) release(path, connection);
  }
}
process.once('exit', closeSettingsDatabases);

export function withSettingsDb<T>(configRoot: string, operation: (db: DatabaseSync) => T): T {
  const path = resolve(settingsDbPath(configRoot));
  let connection = connections.get(path);
  if (!connection?.db.isOpen) {
    closeSettingsDatabases();
    connection = { db: open(configRoot), depth: 0, failed: false };
    connections.set(path, connection);
  }
  const { db } = connection;
  connection.depth++;
  try {
    return operation(db);
  } catch (error) {
    // Never replay a callback that may have already written data.
    if ((error as NodeJS.ErrnoException)?.code === 'ERR_SQLITE_ERROR') connection.failed = true;
    throw error;
  } finally {
    connection.depth--;
    if (!connection.depth && connections.get(path) === connection) {
      if (connection.failed || !db.isOpen || db.isTransaction || connections.size > 1) release(path, connection);
    }
  }
}

/** Nested writes must roll back with the outer operation. */
export function withSettingsTransaction<T>(configRoot: string, operation: (db: DatabaseSync) => T): T {
  return withSettingsDb(configRoot, db => {
    const nested = db.isTransaction;
    db.exec(nested ? 'SAVEPOINT settings_write' : 'BEGIN IMMEDIATE');
    try {
      const result = operation(db);
      if (result instanceof Promise) throw new TypeError('Settings transactions must be synchronous');
      db.exec(nested ? 'RELEASE settings_write' : 'COMMIT');
      return result;
    } catch (error) {
      if (db.isOpen && db.isTransaction) {
        db.exec(nested ? 'ROLLBACK TO settings_write; RELEASE settings_write' : 'ROLLBACK');
      }
      throw error;
    }
  });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * `kv_opt` (`settings.rs:~140-145`): one bound SELECT, `None` when no row matches.
 *
 * A missing key and a malformed key are the same outcome — no row — which is exactly what
 * the dispatch arm's comment relies on (`main.rs:5195-5200`: "a missing or non-string key
 * simply matches no row and the handler answers undefined → null. Rejecting here made every
 * caller that reads a not-yet-written key see a thrown error where a plain empty value is
 * owed").
 */
export function kvOpt(key: string, configRoot: string = configRootFrom()): string | undefined | SettingsFailure {
  try {
    return withSettingsDb(configRoot, db => {
      const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
        | { value: string | number | bigint | Uint8Array | null }
        | undefined;
      if (row === undefined || row.value === null) return undefined;
      // The column is declared TEXT NOT NULL, but node:sqlite can hand back a number or
      // Buffer for a value another writer stored differently. Coercing to string matches the
      // Rust, which types the column as String and would have failed the read otherwise.
      return typeof row.value === 'string' ? row.value : String(row.value);
    });
  } catch (error) {
    return { code: 'SETTINGS_DB_READ_FAILED', message: describe(error) };
  }
}

/** The bridge maps this channel's null result to an absent setting. */
export function kvGet(key: string, configRoot: string = configRootFrom()): string | null | SettingsFailure {
  const found = kvOpt(key, configRoot);
  if (found !== undefined && typeof found === 'object') return found;
  return found ?? null;
}

/** `kv_put` (`settings.rs:~147-155`): an upsert on the primary key. */
function kvPut(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}

/** `kv_del` (`settings.rs:~204-208`). */
export function kvDel(key: string, configRoot: string = configRootFrom()): true | SettingsFailure {
  try {
    return withSettingsDb(configRoot, db => {
      db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      return true as const;
    });
  } catch (error) {
    return { code: 'SETTINGS_DB_WRITE_FAILED', message: describe(error) };
  }
}

/**
 * Public preference writes normalize model sources at the storage boundary.
 * Invalid auth modes resolve to the default source.
 */
export function kvSet(key: string, value: string, configRoot: string = configRootFrom()): true | SettingsFailure {
  let stored = value;
  if (key === 'auth_mode') {
    const source = AUTH_MODES.some(mode => mode === value) ? value : DEFAULT_AUTH_MODE;
    // Store the normalized source: a retired or unknown value must not reach
    // the settings row, or every later read would reject the stored mode.
    stored = source;
  }
  try {
    return withSettingsDb(configRoot, db => {
      kvPut(db, key, stored);
      return true as const;
    });
  } catch (error) {
    return { code: 'SETTINGS_DB_WRITE_FAILED', message: describe(error) };
  }
}

/**
 * `kv_snapshot` (`settings.rs:~184-200`): every stored row, for the one-time migration that
 * hands this profile's preferences to the engine.
 *
 * Not used by P1 boot, but it is the reader the engine-handoff path needs and it shares this
 * module's connection discipline, so it is ported with the rest rather than re-derived later
 * against a different open/close policy.
 */
export function kvSnapshot(configRoot: string = configRootFrom()): Record<string, string> | SettingsFailure {
  try {
    return withSettingsDb(configRoot, db => {
      const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
        key: string | number | bigint | Uint8Array;
        value: string | number | bigint | Uint8Array;
      }>;
      const out: Record<string, string> = {};
      for (const row of rows) {
        out[String(row.key)] = typeof row.value === 'string' ? row.value : String(row.value);
      }
      return out;
    });
  } catch (error) {
    return { code: 'SETTINGS_DB_READ_FAILED', message: describe(error) };
  }
}

/** Is this a failure envelope rather than a value? */
export function isFailure(value: unknown): value is SettingsFailure {
  return typeof value === 'object' && value !== null && 'code' in value && 'message' in value;
}
