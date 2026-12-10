import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Json } from '../ipc/contract';
import type { NativeAddon } from '../native/binding';
import { NativeSubscriptionCredentials } from '../native/credentials';
import type { McpOAuthPart } from '../native/mcp-credentials';
import { writePrivateJson } from '../services/account-files';
import { readStoredAuth } from '../services/auth';
import { mcpOAuthServerKey } from '../services/mcp/oauth-schema';
import { object, string, type JsonObject } from '../services/service-types';
import { withSettingsTransaction } from '../services/settings';
import { OFFICIAL_REGION_URLS } from '../../shared/cloud-region';

const MIGRATION_MARKER = '.legacy-international-migration.json';
const EDITION_MARKER = '.desktop-edition.json';
const LEGACY_INTL_KEYCHAIN_SERVICE = 'agent-engine-international';

const SKIPPED_ROOT_ENTRIES = new Set([
  EDITION_MARKER,
  MIGRATION_MARKER,
  'runtime-bin',
  'logs',
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  '.instance-lock',
]);

const SKIPPED_ELECTRON_ENTRIES = new Set([
  'SingletonLock',
  'SingletonSocket',
  'SingletonCookie',
  'lockfile',
  'GPUCache',
  'Code Cache',
  'DawnWebGPUCache',
  'DawnGraphiteCache',
]);

const USER_DATA_FILES = [
  'settings.db',
  'klaus-auth.json',
  'klaus-guest-mode',
  'config.toml',
  'credentials.enc',
  '.credentials.enc',
  'cred.key',
  '.mcp-credentials.enc',
  'mcp.json',
  'keybindings.json',
];

const USER_DATA_DIRECTORIES = [
  'sessions',
  'bots',
  'agents',
  'skills',
  'plugins',
  'cron',
  'transcripts',
  'agent-memory',
];

const ADDITIVE_MERGE_DIRECTORIES = [
  'sessions',
  'bots',
  'projects',
  'agents',
  'skills',
  'uploads',
  'pasted-text',
  'transcripts',
  'agent-memory',
  'visualizations',
];

export interface LegacyInternationalMigrationRecord {
  schemaVersion: 1;
  mode: 'full' | 'merged' | 'none';
  profileMigrated: boolean;
  keychainMigrated: boolean;
  copiedEntries: number;
  migratedAt: number;
}

export interface LegacyProfileMigrationOptions {
  readonly configRoot: string;
  readonly legacyConfigRoot: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
}

export interface KeychainCredentialPort {
  readClaudeAccounts(): Promise<{ accounts: Json[]; error?: string }>;
  readClaudeOAuth(): Promise<{ value: Json | null; error?: string }>;
  writeClaudeAccounts(accounts: Json[]): Promise<{ success: boolean; warning?: string; error?: string }>;
  readMcpOAuthRecord(serverKey: string, part: McpOAuthPart): Promise<{ value: Json | null; error?: string }>;
  writeMcpOAuthRecord(serverKey: string, part: McpOAuthPart, value: Json): Promise<{ success: boolean; error?: string; warning?: string }>;
}

export interface LegacyKeychainMigrationOptions {
  readonly configRoot: string;
  readonly legacyConfigRoot: string;
  readonly userHome: string;
  readonly currentCredentials: KeychainCredentialPort;
  readonly addon?: NativeAddon;
  readonly legacyCredentials?: KeychainCredentialPort;
  readonly platform?: NodeJS.Platform;
  readonly serverConfigs?: readonly JsonObject[];
  readonly log?: (kind: string, detail: string) => void;
  readonly now?: () => number;
}

function isRegularDirectory(targetPath: string): boolean {
  try {
    const stat = lstatSync(targetPath);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

function directoryHasEntries(targetPath: string): boolean {
  if (!isRegularDirectory(targetPath)) return false;
  try {
    return readdirSync(targetPath).length > 0;
  } catch {
    return false;
  }
}

export function readLegacyInternationalMigrationRecord(configRoot: string): LegacyInternationalMigrationRecord | null {
  const markerPath = join(configRoot, MIGRATION_MARKER);
  try {
    const stat = lstatSync(markerPath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) return null;
    const raw = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    if (raw.schemaVersion !== 1 || typeof raw.profileMigrated !== 'boolean' || typeof raw.keychainMigrated !== 'boolean') {
      return null;
    }
    const mode = raw.mode === 'full' || raw.mode === 'merged' || raw.mode === 'none' ? raw.mode : 'none';
    return {
      schemaVersion: 1,
      mode,
      profileMigrated: raw.profileMigrated,
      keychainMigrated: raw.keychainMigrated,
      copiedEntries: typeof raw.copiedEntries === 'number' ? raw.copiedEntries : 0,
      migratedAt: typeof raw.migratedAt === 'number' ? raw.migratedAt : 0,
    };
  } catch {
    return null;
  }
}

function writeMigrationRecord(configRoot: string, record: LegacyInternationalMigrationRecord): void {
  writePrivateJson(join(configRoot, MIGRATION_MARKER), { ...record });
}

/**
 * Inspect whether a profile directory already holds real user assets, ignoring
 * the edition ownership marker and runtime lock files created during startup.
 */
export function hasProfileUserData(profileDir: string): boolean {
  if (!isRegularDirectory(profileDir)) return false;
  for (const name of USER_DATA_FILES) {
    try {
      const stat = lstatSync(join(profileDir, name));
      if (stat.isFile() && !stat.isSymbolicLink()) return true;
    } catch {
      // Continue scanning.
    }
  }
  for (const dirName of USER_DATA_DIRECTORIES) {
    if (directoryHasEntries(join(profileDir, dirName))) return true;
  }
  try {
    for (const entry of readdirSync(profileDir, { withFileTypes: true })) {
      if (entry.isFile() && !entry.isSymbolicLink() && (entry.name.endsWith('-oauth.json') || entry.name.endsWith('-session.json'))) {
        return true;
      }
    }
  } catch {
    // Ignore unreadable directories.
  }
  return false;
}

function shouldSkipCopy(relativeParts: readonly string[], platform: NodeJS.Platform): boolean {
  const top = relativeParts[0];
  if (!top) return false;
  if (relativeParts.length === 1) {
    if (SKIPPED_ROOT_ENTRIES.has(top) || top.endsWith('.lock') || top.endsWith('.sock')) return true;
    if (platform === 'darwin' && top === '.mcp-credential-migrations.json') return true;
  }
  if (top === 'electron' && relativeParts[1] && SKIPPED_ELECTRON_ENTRIES.has(relativeParts[1])) {
    return true;
  }
  const leaf = relativeParts[relativeParts.length - 1]!;
  if (leaf.endsWith('.lock') || leaf.endsWith('.sock')) return true;
  return false;
}

function maxSourceFileMtimeMs(
  sourceRoot: string,
  platform: NodeJS.Platform,
  relativeParts: readonly string[] = [],
): number {
  if (!isRegularDirectory(sourceRoot)) return 0;
  let maxMtime = 0;
  let entries;
  try {
    entries = readdirSync(sourceRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const nextParts = [...relativeParts, entry.name];
    if (shouldSkipCopy(nextParts, platform)) continue;
    const sourcePath = join(sourceRoot, entry.name);
    if (entry.isDirectory()) {
      const childMax = maxSourceFileMtimeMs(sourcePath, platform, nextParts);
      if (childMax > maxMtime) maxMtime = childMax;
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = lstatSync(sourcePath);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.mtimeMs > maxMtime) {
        maxMtime = stat.mtimeMs;
      }
    } catch {
      // Ignore transient files.
    }
  }
  return maxMtime;
}

function copyTreeNonOverwriting(
  sourceRoot: string,
  destinationRoot: string,
  platform: NodeJS.Platform,
  relativeParts: readonly string[] = [],
  afterMs?: number,
): number {
  if (!isRegularDirectory(sourceRoot)) return 0;
  let copied = 0;
  let entries;
  try {
    entries = readdirSync(sourceRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const nextParts = [...relativeParts, entry.name];
    if (shouldSkipCopy(nextParts, platform)) continue;
    const sourcePath = join(sourceRoot, entry.name);
    const destinationPath = join(destinationRoot, entry.name);
    if (entry.isDirectory()) {
      if (afterMs === undefined) {
        mkdirSync(destinationPath, { recursive: true, mode: 0o700 });
      }
      copied += copyTreeNonOverwriting(sourcePath, destinationPath, platform, nextParts, afterMs);
      continue;
    }
    if (!entry.isFile() || existsSync(destinationPath)) continue;
    if (afterMs !== undefined) {
      try {
        const stat = lstatSync(sourcePath);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs <= afterMs) continue;
      } catch {
        continue;
      }
    }
    mkdirSync(dirname(destinationPath), { recursive: true, mode: 0o700 });
    try {
      copyFileSync(sourcePath, destinationPath);
      copied++;
    } catch {
      // Skip transient or locked files without aborting remaining user assets.
    }
  }
  return copied;
}

function stampInternationalAuthAndSettings(configRoot: string): void {
  const storedAuth = object(readStoredAuth(configRoot));
  const token = string(storedAuth.token).trim();
  const userId = string(object(storedAuth.user).id).trim();
  if (token && userId) {
    writePrivateJson(join(configRoot, 'klaus-auth.json'), {
      ...storedAuth,
      region: 'international',
      serverUrl: OFFICIAL_REGION_URLS.international,
    });
  }

  withSettingsTransaction(configRoot, db => {
    db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('server_region', 'international');

    const tablesWithAccountId = [
      'collaboration_local_bindings',
      'collaboration_event_cursors',
      'collaboration_executions',
      'friend_display_messages',
      'friend_follow_up_jobs',
      'friend_inbox_rejections',
      'friend_send_outbox',
      'friend_display_engine_sync',
      'friend_follow_up_roots',
      'friend_task_inbox',
      'friend_grant_templates',
      'friend_task_outbox',
      'friend_reply_receipts',
      'friend_pending_grants',
      'friend_chat_sessions',
      'friend_task_cancellations',
      'friend_conversation_groups',
    ];
    for (const table of tablesWithAccountId) {
      const present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
      if (!present) continue;
      db.prepare(`UPDATE ${table} SET account_id = 'international:' || account_id WHERE account_id NOT LIKE 'international:%' AND account_id NOT LIKE 'custom:%'`).run();
    }
  });

  const remoteCachePath = join(configRoot, 'remote-device-cache.sqlite');
  if (existsSync(remoteCachePath)) {
    let cacheDb: DatabaseSync | undefined;
    try {
      cacheDb = new DatabaseSync(remoteCachePath);
      const cacheTables = [
        'cached_devices',
        'cached_host_projects',
        'cached_host_git',
        'cached_host_sessions',
        'cached_session_histories',
        'connected_hosts',
      ];
      for (const table of cacheTables) {
        const present = cacheDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
        if (!present) continue;
        cacheDb.prepare(`UPDATE ${table} SET user_id = 'international:' || user_id WHERE user_id NOT LIKE 'international:%' AND user_id NOT LIKE 'custom:%'`).run();
      }
    } catch {
      // Cache rows are disposable and regenerate on next discovery if corrupt.
    } finally {
      try { cacheDb?.close(); } catch { /* Ignore close errors. */ }
    }
  }
}

/**
 * Migrate `~/.klaus-international` user assets into `~/.klaus` idempotently
 * while preserving the source directory untouched on disk.
 */
export function migrateLegacyInternationalProfile(options: LegacyProfileMigrationOptions): LegacyInternationalMigrationRecord {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const configRoot = resolve(options.configRoot);
  const legacyConfigRoot = resolve(options.legacyConfigRoot);

  if (configRoot === legacyConfigRoot) {
    return {
      schemaVersion: 1,
      mode: 'none',
      profileMigrated: true,
      keychainMigrated: true,
      copiedEntries: 0,
      migratedAt: now(),
    };
  }

  const existing = readLegacyInternationalMigrationRecord(configRoot);
  const legacyHasUserData = hasProfileUserData(legacyConfigRoot);
  const migrationWatermark = (): number =>
    options.now ? now() : Math.max(now(), Math.ceil(maxSourceFileMtimeMs(legacyConfigRoot, platform)));

  if (existing?.profileMigrated) {
    if (existing.mode === 'none') {
      if (!legacyHasUserData) return existing;
    } else {
      if (!legacyHasUserData) return existing;
      let deltaCopied = 0;
      for (const dirName of ADDITIVE_MERGE_DIRECTORIES) {
        const sourceDir = join(legacyConfigRoot, dirName);
        if (!isRegularDirectory(sourceDir)) continue;
        deltaCopied += copyTreeNonOverwriting(sourceDir, join(configRoot, dirName), platform, [dirName], existing.migratedAt);
      }
      try {
        for (const entry of readdirSync(legacyConfigRoot, { withFileTypes: true })) {
          if (!entry.isFile() || entry.isSymbolicLink()) continue;
          if (!entry.name.endsWith('-oauth.json') && !entry.name.endsWith('-session.json')) continue;
          const sourcePath = join(legacyConfigRoot, entry.name);
          const targetPath = join(configRoot, entry.name);
          if (existsSync(targetPath)) continue;
          const stat = lstatSync(sourcePath);
          if (!stat.isFile() || stat.isSymbolicLink() || stat.mtimeMs <= existing.migratedAt) continue;
          copyFileSync(sourcePath, targetPath);
          deltaCopied++;
        }
      } catch {
        // Best-effort incremental OAuth catch-up.
      }
      if (deltaCopied === 0) return existing;
      const updated: LegacyInternationalMigrationRecord = {
        ...existing,
        keychainMigrated: platform !== 'darwin',
        copiedEntries: existing.copiedEntries + deltaCopied,
        migratedAt: migrationWatermark(),
      };
      writeMigrationRecord(configRoot, updated);
      return updated;
    }
  }

  if (!legacyHasUserData) {
    const record: LegacyInternationalMigrationRecord = {
      schemaVersion: 1,
      mode: 'none',
      profileMigrated: true,
      keychainMigrated: platform !== 'darwin',
      copiedEntries: 0,
      migratedAt: now(),
    };
    if (isRegularDirectory(configRoot)) {
      writeMigrationRecord(configRoot, record);
    }
    return record;
  }

  mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  const destinationHasUserData = hasProfileUserData(configRoot);

  if (!destinationHasUserData) {
    const copiedEntries = copyTreeNonOverwriting(legacyConfigRoot, configRoot, platform);
    stampInternationalAuthAndSettings(configRoot);
    const record: LegacyInternationalMigrationRecord = {
      schemaVersion: 1,
      mode: 'full',
      profileMigrated: true,
      keychainMigrated: platform !== 'darwin',
      copiedEntries,
      migratedAt: migrationWatermark(),
    };
    writeMigrationRecord(configRoot, record);
    return record;
  }

  // Dual-installation merge: keep existing `~/.klaus` settings and active
  // credentials intact while bringing over any missing sessions, Bots, skills,
  // agents, and non-conflicting OAuth files from `~/.klaus-international`.
  let copiedEntries = 0;
  for (const dirName of ADDITIVE_MERGE_DIRECTORIES) {
    const sourceDir = join(legacyConfigRoot, dirName);
    if (!isRegularDirectory(sourceDir)) continue;
    copiedEntries += copyTreeNonOverwriting(sourceDir, join(configRoot, dirName), platform, [dirName]);
  }

  try {
    for (const entry of readdirSync(legacyConfigRoot, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const copyableRootFile = entry.name.endsWith('-oauth.json')
        || entry.name.endsWith('-session.json')
        || entry.name === 'mcp.json'
        || entry.name === 'keybindings.json';
      if (!copyableRootFile) continue;
      const target = join(configRoot, entry.name);
      if (existsSync(target)) continue;
      copyFileSync(join(legacyConfigRoot, entry.name), target);
      copiedEntries++;
    }
  } catch {
    // Best-effort root OAuth file merge.
  }

  const currentAuth = object(readStoredAuth(configRoot));
  const hasCurrentToken = Boolean(string(currentAuth.token).trim() && string(object(currentAuth.user).id).trim());
  if (!hasCurrentToken) {
    const legacyAuth = object(readStoredAuth(legacyConfigRoot));
    const legacyToken = string(legacyAuth.token).trim();
    const legacyUserId = string(object(legacyAuth.user).id).trim();
    if (legacyToken && legacyUserId) {
      writePrivateJson(join(configRoot, 'klaus-auth.json'), {
        ...legacyAuth,
        region: 'international',
        serverUrl: OFFICIAL_REGION_URLS.international,
      });
      withSettingsTransaction(configRoot, db => {
        db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
          .run('server_region', 'international');
      });
      copiedEntries++;
    }
  }

  const record: LegacyInternationalMigrationRecord = {
    schemaVersion: 1,
    mode: 'merged',
    profileMigrated: true,
    keychainMigrated: platform !== 'darwin',
    copiedEntries,
    migratedAt: migrationWatermark(),
  };
  writeMigrationRecord(configRoot, record);
  return record;
}

function claudeAccountIdentity(entry: Json): string {
  const row = object(entry);
  for (const key of ['accountUuid', 'uuid', 'id', 'email']) {
    const val = string(row[key]).trim().toLowerCase();
    if (val) return `${key}:${val}`;
  }
  const nestedAccount = object(row.account);
  for (const key of ['uuid', 'id', 'email']) {
    const val = string(nestedAccount[key]).trim().toLowerCase();
    if (val) return `account.${key}:${val}`;
  }
  const tokens = object(row.claudeAiOauth ?? row.tokens ?? row);
  const access = string(tokens.refreshToken || tokens.accessToken).trim();
  return access ? `token:${access}` : JSON.stringify(entry);
}

function collectConfiguredMcpServerKeys(roots: readonly string[], extraConfigs?: readonly JsonObject[]): string[] {
  const keys = new Set<string>();
  const addConfig = (raw: unknown): void => {
    const cfg = object(raw);
    const transport = string(cfg.transport || cfg.type).toLowerCase();
    const url = string(cfg.url).trim();
    if (!url) return;
    if (transport && !['http', 'sse', 'streamable-http', 'streamable_http'].includes(transport)) return;
    try {
      keys.add(mcpOAuthServerKey({ ...cfg, transport: transport === 'sse' ? 'sse' : 'http', url }));
    } catch {
      // Skip malformed server records.
    }
  };

  for (const cfg of extraConfigs ?? []) addConfig(cfg);
  for (const root of roots) {
    for (const fileName of ['mcp.json', '.mcp.json']) {
      const filePath = join(root, fileName);
      if (!existsSync(filePath)) continue;
      try {
        const parsed = object(JSON.parse(readFileSync(filePath, 'utf8')) as Json);
        const servers = object(parsed.mcpServers ?? parsed.servers);
        for (const value of Object.values(servers)) addConfig(value);
      } catch {
        // Ignore invalid user JSON.
      }
    }
    const catalogPath = join(root, 'mcp-builtin-catalog.json');
    if (existsSync(catalogPath)) {
      try {
        const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as Json;
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(object(parsed).servers) ? object(parsed).servers as Json[] : []);
        for (const item of list) {
          const row = object(item);
          addConfig(row.config ?? row);
        }
      } catch {
        // Ignore unreadable catalog caches.
      }
    }
  }
  return [...keys];
}

/**
 * Copy macOS Keychain items from `agent-engine-international` into
 * `agent-engine` without deleting the legacy Keychain items.
 */
export async function migrateLegacyInternationalKeychain(options: LegacyKeychainMigrationOptions): Promise<{
  migratedClaudeAccounts: number;
  migratedMcpRecords: number;
  skipped: boolean;
}> {
  const platform = options.platform ?? process.platform;
  const now = options.now ?? Date.now;
  const existing = readLegacyInternationalMigrationRecord(options.configRoot);
  if (existing?.keychainMigrated) {
    return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: true };
  }
  if (platform !== 'darwin' && !options.legacyCredentials) {
    if (existing) {
      writeMigrationRecord(options.configRoot, { ...existing, keychainMigrated: true });
    }
    return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: true };
  }
  if (!isRegularDirectory(options.legacyConfigRoot) && !options.legacyCredentials) {
    const base: LegacyInternationalMigrationRecord = existing ?? {
      schemaVersion: 1,
      mode: 'none',
      profileMigrated: true,
      keychainMigrated: true,
      copiedEntries: 0,
      migratedAt: now(),
    };
    if (isRegularDirectory(options.configRoot)) {
      writeMigrationRecord(options.configRoot, { ...base, keychainMigrated: true });
    }
    return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: true };
  }

  let ownedLegacyInstance: NativeSubscriptionCredentials | undefined;
  let legacyPort: KeychainCredentialPort | undefined = options.legacyCredentials;
  if (!legacyPort) {
    if (!options.addon) {
      return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: true };
    }
    try {
      ownedLegacyInstance = new NativeSubscriptionCredentials({
        configRoot: resolve(options.legacyConfigRoot),
        userHome: options.userHome,
        addon: options.addon,
        keychainService: LEGACY_INTL_KEYCHAIN_SERVICE,
      });
      legacyPort = ownedLegacyInstance;
    } catch (error) {
      options.log?.('legacy-intl-keychain', `skipped opening legacy keychain namespace: ${String(error)}`);
      return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: true };
    }
  }

  let migratedClaudeAccounts = 0;
  let migratedMcpRecords = 0;
  try {
    const legacyQueue = await legacyPort.readClaudeAccounts();
    let legacyAccounts = legacyQueue.accounts;
    if (legacyAccounts.length === 0) {
      const single = await legacyPort.readClaudeOAuth();
      if (single.value) legacyAccounts = [single.value];
    }
    if (legacyAccounts.length > 0) {
      const currentQueue = await options.currentCredentials.readClaudeAccounts();
      let currentAccounts = currentQueue.accounts;
      if (currentAccounts.length === 0) {
        const single = await options.currentCredentials.readClaudeOAuth();
        if (single.value) currentAccounts = [single.value];
      }
      const seen = new Set(currentAccounts.map(claudeAccountIdentity));
      const merged = [...currentAccounts];
      for (const candidate of legacyAccounts) {
        const key = claudeAccountIdentity(candidate);
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(candidate);
        migratedClaudeAccounts++;
      }
      if (migratedClaudeAccounts > 0) {
        const written = await options.currentCredentials.writeClaudeAccounts(merged);
        if (!written.success) {
          options.log?.('legacy-intl-keychain', `failed writing merged Claude accounts: ${written.error ?? 'unknown'}`);
          return { migratedClaudeAccounts: 0, migratedMcpRecords: 0, skipped: false };
        }
      }
    }

    const serverKeys = collectConfiguredMcpServerKeys(
      [options.configRoot, options.legacyConfigRoot],
      options.serverConfigs,
    );
    const parts: readonly McpOAuthPart[] = ['discovery', 'client', 'tokens'];
    for (const serverKey of serverKeys) {
      for (const part of parts) {
        const legacyRecord = await legacyPort.readMcpOAuthRecord(serverKey, part);
        if (legacyRecord.value === null) continue;
        const currentRecord = await options.currentCredentials.readMcpOAuthRecord(serverKey, part);
        if (currentRecord.value !== null) continue;
        const saved = await options.currentCredentials.writeMcpOAuthRecord(serverKey, part, legacyRecord.value);
        if (saved.success) migratedMcpRecords++;
      }
    }

    const base: LegacyInternationalMigrationRecord = existing ?? {
      schemaVersion: 1,
      mode: 'none',
      profileMigrated: true,
      keychainMigrated: true,
      copiedEntries: 0,
      migratedAt: now(),
    };
    if (isRegularDirectory(options.configRoot)) {
      writeMigrationRecord(options.configRoot, { ...base, keychainMigrated: true });
    }
    return { migratedClaudeAccounts, migratedMcpRecords, skipped: false };
  } finally {
    if (ownedLegacyInstance) {
      await ownedLegacyInstance.close(2000).catch(() => {});
    }
  }
}
