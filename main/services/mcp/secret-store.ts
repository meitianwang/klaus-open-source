import { dingTalkCatalog, dingTalkServer } from './dingtalk';
import { wecomKeys, wecomScript, wecomServer } from './wecom';
import { safeStorage } from 'electron';
import { createHash } from 'node:crypto';
import { chmod } from 'node:fs/promises';
import type { Json } from '../../ipc/contract';
import { atomicDocument, managedPath, optionalDocument } from '../extensions/file-store';
import { object, type JsonObject } from '../service-types';

export interface McpSecretCipher {
  isAvailable(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(encrypted: Buffer): string;
}

export const electronMcpSecretCipher: McpSecretCipher = {
  isAvailable(): boolean {
    try {
      return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable()
        && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text');
    } catch {
      return false;
    }
  },
  encrypt(plain: string): Buffer {
    return safeStorage.encryptString(plain);
  },
  decrypt(encrypted: Buffer): string {
    return safeStorage.decryptString(encrypted);
  },
};

const SECRETS_FILE_NAME = 'mcp-secrets.bin';
const CACHE_CATALOG_NAME = 'mcp-market-catalog.json';
const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

interface StoredSecretsDocument {
  version: 1;
  servers: Record<string, Record<string, string>>;
}

function emptyDocument(): StoredSecretsDocument {
  return { version: 1, servers: Object.create(null) as Record<string, Record<string, string>> };
}

function ownSet<T extends Record<string, unknown>>(target: T, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function parseDocument(raw: string | undefined): StoredSecretsDocument {
  if (!raw) return emptyDocument();
  const parsed = object(JSON.parse(raw));
  const rawServers = object(parsed.servers);
  const servers = Object.create(null) as Record<string, Record<string, string>>;
  for (const [serverName, entry] of Object.entries(rawServers)) {
    if (!serverName || typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const bag = Object.create(null) as Record<string, string>;
    for (const [secretKey, encoded] of Object.entries(entry as Record<string, unknown>)) {
      if (ENV_KEY_RE.test(secretKey) && typeof encoded === 'string' && encoded.length > 0) {
        ownSet(bag, secretKey, encoded);
      }
    }
    if (Object.keys(bag).length > 0) ownSet(servers, serverName, bag);
  }
  return { version: 1, servers };
}

/**
 * Built-in fallback catalog definitions for known `secret: true` connectors so
 * legacy plaintext values in `config.toml` migrate smoothly even before the
 * remote connector catalog cache has been refreshed on disk.
 */
const STATIC_KNOWN_SECRET_CATALOG: readonly JsonObject[] = [
  {
    id: 'email',
    config: { command: '@klaus/runtime-node', args: ['@klaus/mcp-servers/email-mcp.cjs'] },
    envKeys: [{ key: 'EMAIL_AUTH_CODE', secret: true }],
  },
  {
    id: 'google-gmail',
    config: { command: '@klaus/runtime-node', args: ['@klaus/mcp-servers/google-workspace-mcp.cjs', '--service', 'gmail'], env: { GOOGLE_REFRESH_TOKEN: '${GOOGLE_REFRESH_TOKEN}' } },
    envKeys: [{ key: 'GOOGLE_REFRESH_TOKEN', secret: true }],
  },
  {
    id: 'google-calendar',
    config: { command: '@klaus/runtime-node', args: ['@klaus/mcp-servers/google-workspace-mcp.cjs', '--service', 'calendar'], env: { GOOGLE_REFRESH_TOKEN: '${GOOGLE_REFRESH_TOKEN}' } },
    envKeys: [{ key: 'GOOGLE_REFRESH_TOKEN', secret: true }],
  },
  {
    id: 'google-drive',
    config: { command: '@klaus/runtime-node', args: ['@klaus/mcp-servers/google-workspace-mcp.cjs', '--service', 'drive'], env: { GOOGLE_REFRESH_TOKEN: '${GOOGLE_REFRESH_TOKEN}' } },
    envKeys: [{ key: 'GOOGLE_REFRESH_TOKEN', secret: true }],
  },
  {
    id: 'amap',
    config: { type: 'http', url: 'https://mcp.amap.com/mcp?key=${AMAP_MAPS_API_KEY}' },
    envKeys: [{ key: 'AMAP_MAPS_API_KEY', secret: true }],
  },
  {
    id: 'github',
    config: { type: 'http', url: 'https://api.githubcopilot.com/mcp/', headers: { Authorization: 'Bearer ${GITHUB_PAT}' } },
    envKeys: [{ key: 'GITHUB_PAT', secret: true }],
  },
  {
    id: 'slack',
    config: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-slack'], env: { SLACK_BOT_TOKEN: '${SLACK_BOT_TOKEN}', SLACK_TEAM_ID: '${SLACK_TEAM_ID}' } },
    envKeys: [{ key: 'SLACK_BOT_TOKEN', secret: true }, { key: 'SLACK_TEAM_ID', secret: false }],
  },
  {
    id: 'gmaps',
    config: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-google-maps'], env: { GOOGLE_MAPS_API_KEY: '${GOOGLE_MAPS_API_KEY}' } },
    envKeys: [{ key: 'GOOGLE_MAPS_API_KEY', secret: true }],
  },
  {
    id: 'airtable',
    config: { command: 'npx', args: ['-y', 'airtable-mcp-server'], env: { AIRTABLE_API_KEY: '${AIRTABLE_API_KEY}' } },
    envKeys: [{ key: 'AIRTABLE_API_KEY', secret: true }],
  },
  {
    id: 'huggingface',
    config: { type: 'http', url: 'https://huggingface.co/mcp', headers: { Authorization: 'Bearer ${HF_TOKEN}' } },
    envKeys: [{ key: 'HF_TOKEN', secret: true }],
  },
  {
    id: 'feishu',
    config: { command: 'npx', args: ['-y', '@larksuiteoapi/lark-mcp', 'mcp', '-a', '${FEISHU_APP_ID}', '-s', '${FEISHU_APP_SECRET}'] },
    envKeys: [{ key: 'FEISHU_APP_ID', secret: false }, { key: 'FEISHU_APP_SECRET', secret: true }],
  },
  {
    id: 'baidu-map',
    config: { command: 'npx', args: ['-y', '@baidumap/mcp-server-baidu-map'], env: { BAIDU_MAP_API_KEY: '${BAIDU_MAP_API_KEY}' } },
    envKeys: [{ key: 'BAIDU_MAP_API_KEY', secret: true }],
  },
];

export function declaredSecretKeys(entry: JsonObject | undefined): Set<string> {
  const out = new Set<string>();
  const rows = Array.isArray(entry?.envKeys) ? entry.envKeys : [];
  for (const raw of rows) {
    const row = object(raw);
    if (row.secret === true && typeof row.key === 'string' && ENV_KEY_RE.test(row.key)) {
      out.add(row.key);
    }
  }
  return out;
}

export function declaredNonSecretKeys(entry: JsonObject | undefined): Set<string> {
  const out = new Set<string>();
  const rows = Array.isArray(entry?.envKeys) ? entry.envKeys : [];
  for (const raw of rows) {
    const row = object(raw);
    if (row.secret !== true && typeof row.key === 'string' && ENV_KEY_RE.test(row.key)) {
      out.add(row.key);
    }
  }
  return out;
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchTemplateString(template: string, actual: string): Record<string, string> | null {
  const vars = [...template.matchAll(PLACEHOLDER_RE)];
  if (!vars.length) return template === actual ? {} : null;
  let pattern = '^';
  let cursor = 0;
  const names: string[] = [];
  for (const match of vars) {
    const index = match.index ?? 0;
    const varName = match[1]!;
    pattern += escapeRegexLiteral(template.slice(cursor, index));
    pattern += '([\\s\\S]+?)';
    names.push(varName);
    cursor = index + match[0].length;
  }
  const tail = template.slice(cursor);
  if (!tail) {
    // Make the final variable greedy when anchored at the end of the string.
    pattern = pattern.replace(/\(\[\\s\\S\]\+\?\)$/, '([\\s\\S]+)');
  } else {
    pattern += escapeRegexLiteral(tail);
  }
  pattern += '$';
  const executed = new RegExp(pattern).exec(actual);
  if (!executed) return null;
  const captured: Record<string, string> = Object.create(null) as Record<string, string>;
  for (let i = 0; i < names.length; i++) {
    ownSet(captured, names[i]!, executed[i + 1] ?? '');
  }
  return captured;
}

function rebuildTemplateStringKeepingNonSecrets(
  template: string,
  captured: Record<string, string>,
  secretKeys: ReadonlySet<string>,
): string {
  return template.replace(PLACEHOLDER_RE, (_full, key: string) => {
    if (secretKeys.has(key)) return '${' + key + '}';
    return Object.hasOwn(captured, key) ? captured[key]! : '${' + key + '}';
  });
}

/**
 * Inspect a stored `mcpServers[name]` entry against its catalog definition.
 * Extracts any legacy plaintext `secret: true` values and returns a sanitized
 * copy of the server configuration ready for `config.toml` (zero plaintext secrets).
 */
export function extractLegacyPlaintextSecrets(
  storedRaw: unknown,
  catalogEntry: JsonObject | undefined,
): { extracted: Record<string, string>; sanitized: JsonObject; changed: boolean } {
  const stored = structuredClone(object(storedRaw));
  const extracted = Object.create(null) as Record<string, string>;
  if (!catalogEntry) return { extracted, sanitized: stored, changed: false };
  const secretKeys = declaredSecretKeys(catalogEntry);
  if (!secretKeys.size) return { extracted, sanitized: stored, changed: false };
  const template = object(catalogEntry.config);


  let changed = false;

  // 1. `env` map: strip `secret: true` keys completely from `config.toml`.
  if (stored.env !== null && typeof stored.env === 'object' && !Array.isArray(stored.env)) {
    const envObj = stored.env as JsonObject;
    for (const key of secretKeys) {
      if (Object.hasOwn(envObj, key)) {
        const val = envObj[key];
        if (typeof val === 'string' && val.length > 0 && val !== '${' + key + '}') {
          ownSet(extracted, key, val);
        }
        delete envObj[key];
        changed = true;
      }
    }
    if (Object.keys(envObj).length === 0) {
      delete stored.env;
    }
  }

  // 2. `url` string template (for example `...?key=${AMAP_MAPS_API_KEY}`).
  if (typeof template.url === 'string' && template.url.includes('${') && typeof stored.url === 'string') {
    const captured = matchTemplateString(template.url, stored.url);
    if (captured) {
      for (const [key, val] of Object.entries(captured)) {
        if (secretKeys.has(key) && val && val !== '${' + key + '}') {
          ownSet(extracted, key, val);
        }
      }
      const nextUrl = rebuildTemplateStringKeepingNonSecrets(template.url, captured, secretKeys);
      if (nextUrl !== stored.url) {
        stored.url = nextUrl;
        changed = true;
      }
    }
  }

  // 3. `headers` map template (for example `Authorization: "Bearer ${GITHUB_PAT}"`).
  if (
    template.headers !== null && typeof template.headers === 'object' && !Array.isArray(template.headers)
    && stored.headers !== null && typeof stored.headers === 'object' && !Array.isArray(stored.headers)
  ) {
    const tplHeaders = template.headers as JsonObject;
    const storedHeaders = stored.headers as JsonObject;
    for (const [hKey, tplVal] of Object.entries(tplHeaders)) {
      if (typeof tplVal !== 'string' || !tplVal.includes('${') || typeof storedHeaders[hKey] !== 'string') continue;
      const captured = matchTemplateString(tplVal, storedHeaders[hKey] as string);
      if (!captured) continue;
      for (const [key, val] of Object.entries(captured)) {
        if (secretKeys.has(key) && val && val !== '${' + key + '}') {
          ownSet(extracted, key, val);
        }
      }
      const nextHeader = rebuildTemplateStringKeepingNonSecrets(tplVal, captured, secretKeys);
      if (nextHeader !== storedHeaders[hKey]) {
        ownSet(storedHeaders, hKey, nextHeader);
        changed = true;
      }
    }
  }

  // 4. `args` array template (for example `["-a", "${FEISHU_APP_ID}", "-s", "${FEISHU_APP_SECRET}"]`).
  if (Array.isArray(template.args) && Array.isArray(stored.args)) {
    const nextArgs = [...stored.args];
    let argsChanged = false;
    for (let i = 0; i < template.args.length; i++) {
      const tplArg = template.args[i];
      const storedArg = stored.args[i];
      if (typeof tplArg !== 'string' || !tplArg.includes('${') || typeof storedArg !== 'string') continue;
      const captured = matchTemplateString(tplArg, storedArg);
      if (!captured) continue;
      for (const [key, val] of Object.entries(captured)) {
        if (secretKeys.has(key) && val && val !== '${' + key + '}') {
          ownSet(extracted, key, val);
        }
      }
      const rebuilt = rebuildTemplateStringKeepingNonSecrets(tplArg, captured, secretKeys);
      if (rebuilt !== storedArg) {
        nextArgs[i] = rebuilt;
        argsChanged = true;
      }
    }
    if (argsChanged) {
      stored.args = nextArgs;
      changed = true;
    }
  }

  return { extracted, sanitized: stored, changed };
}

/**
 * Extract non-secret configured values (for example `EMAIL_ADDRESS`, `SLACK_TEAM_ID`,
 * `FEISHU_APP_ID`) so edit forms can display non-sensitive fields without ever
 * touching or echoing encrypted secrets.
 */
export function extractConfiguredNonSecretValues(
  storedRaw: unknown,
  catalogEntry: JsonObject | undefined,
): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (!catalogEntry) return out;
  const nonSecretKeys = declaredNonSecretKeys(catalogEntry);
  if (!nonSecretKeys.size) return out;
  const stored = object(storedRaw);
  const template = object(catalogEntry.config);

  const envObj = object(stored.env);
  for (const key of nonSecretKeys) {
    const val = envObj[key];
    if (typeof val === 'string' && val !== '${' + key + '}') {
      ownSet(out, key, val);
    }
  }

  if (typeof template.url === 'string' && template.url.includes('${') && typeof stored.url === 'string') {
    const captured = matchTemplateString(template.url, stored.url);
    if (captured) {
      for (const [k, v] of Object.entries(captured)) {
        if (nonSecretKeys.has(k) && v !== '${' + k + '}') ownSet(out, k, v);
      }
    }
  }

  if (Array.isArray(template.args) && Array.isArray(stored.args)) {
    for (let i = 0; i < template.args.length; i++) {
      const tplArg = template.args[i];
      const storedArg = stored.args[i];
      if (typeof tplArg !== 'string' || !tplArg.includes('${') || typeof storedArg !== 'string') continue;
      const captured = matchTemplateString(tplArg, storedArg);
      if (captured) {
        for (const [k, v] of Object.entries(captured)) {
          if (nonSecretKeys.has(k) && v !== '${' + k + '}') ownSet(out, k, v);
        }
      }
    }
  }
  return out;
}

/**
 * Inject decrypted secrets into a server configuration in main-process memory only
 * immediately before launching a child MCP process or opening an HTTP/SSE session.
 */
export function hydrateServerSecrets(rawConfig: unknown, secrets: Record<string, string> | undefined): JsonObject {
  const cloned = structuredClone(object(rawConfig));
  if (!secrets || Object.keys(secrets).length === 0) return cloned;

  const referenced = new Set<string>();
  const substitute = (value: Json): Json => {
    if (typeof value === 'string') {
      return value.replace(PLACEHOLDER_RE, (full, key: string) => {
        if (Object.hasOwn(secrets, key)) {
          referenced.add(key);
          return secrets[key]!;
        }
        return full;
      });
    }
    if (Array.isArray(value)) return value.map(item => substitute(item));
    if (value !== null && typeof value === 'object') {
      const out: JsonObject = {};
      for (const [k, v] of Object.entries(value)) ownSet(out, k, substitute(v));
      return out;
    }
    return value;
  };

  const hydrated = object(substitute(cloned));
  const transport = typeof hydrated.type === 'string' ? hydrated.type : 'stdio';
  if (transport === 'stdio') {
    const currentEnv = (hydrated.env !== null && typeof hydrated.env === 'object' && !Array.isArray(hydrated.env))
      ? { ...(hydrated.env as JsonObject) }
      : {};
    let added = false;
    for (const [key, secretValue] of Object.entries(secrets)) {
      if (referenced.has(key)) continue;
      if (!Object.hasOwn(currentEnv, key) || currentEnv[key] === '${' + key + '}') {
        ownSet(currentEnv, key, secretValue);
        added = true;
      }
    }
    if (added || Object.keys(currentEnv).length > 0) {
      if (Object.keys(currentEnv).length > 0) hydrated.env = currentEnv;
    }
  }
  return hydrated;
}

export function validateSecretEnvInput(raw: unknown): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid secretEnv object');
  }
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ENV_KEY_RE.test(key) || typeof value !== 'string' || value.length > 16_384 || /[\r\n\0]/.test(value)) {
      throw new Error('Invalid secret environment field: ' + key);
    }
    if (value.length > 0) ownSet(out, key, value);
  }
  return out;
}

export function validateClearSecretsInput(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error('clearSecrets must be an array');
  const out: string[] = [];
  for (const key of raw) {
    if (typeof key !== 'string' || !ENV_KEY_RE.test(key)) {
      throw new Error('Invalid secret key in clearSecrets');
    }
    out.push(key);
  }
  return [...new Set(out)];
}

/**
 * Resolve known catalog entries by merging dynamic catalog overrides (for example
 * `McpBuiltinService` seed/cache) with the static known-secret fallback table.
 */
export async function loadKnownCatalogEntries(
  configRoot: string,
  extraEntries: readonly JsonObject[] = [],
): Promise<Map<string, JsonObject>> {
  const map = new Map<string, JsonObject>();
  for (const item of STATIC_KNOWN_SECRET_CATALOG) {
    if (typeof item.id === 'string') map.set(item.id, item);
  }
  try {
    const cachePath = await managedPath(configRoot, CACHE_CATALOG_NAME);
    const raw = await optionalDocument(cachePath);
    if (raw) {
      const parsed = object(JSON.parse(raw));
      if (parsed.approvedCatalog === true && Array.isArray(parsed.items)) {
        for (const item of parsed.items) {
          const obj = object(item);
          if (typeof obj.id === 'string') map.set(obj.id, obj);
        }
      }
    }
  } catch {
    // Ignore unreadable or absent cache; static fallback definitions remain active.
  }
  for (const item of extraEntries) {
    if (typeof item.id === 'string') map.set(item.id, item);
  }
  // A stale or malformed catalog must never downgrade either bot credential.
  map.set(dingTalkServer, dingTalkCatalog);
  map.set(wecomServer, {
    id: wecomServer,
    config: { command: '@klaus/runtime-node', args: [wecomScript] },
    envKeys: wecomKeys.map(key => ({ key, secret: true })),
  });
  return map;
}

// Bind each ciphertext to its launch destination, not just a reusable config name.
function destination(name: string, key: string, config: JsonObject): string {
  const sorted = (value: unknown) => Object.entries(object(value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return createHash('sha256').update(JSON.stringify([name, key, config.type ?? 'stdio', config.command,
    config.args ?? [], config.url, sorted(config.env), sorted(config.headers).filter(([, value]) => String(value).includes('${' + key + '}')), config.cwd])).digest('hex');
}

export class McpSecretStore {
  private readonly cipher: McpSecretCipher;

  constructor(
    private readonly configRoot: string,
    cipher?: McpSecretCipher,
  ) {
    this.cipher = cipher ?? electronMcpSecretCipher;
  }

  isAvailable(): boolean {
    return this.cipher.isAvailable();
  }

  private async readDoc(): Promise<StoredSecretsDocument> {
    const path = await managedPath(this.configRoot, SECRETS_FILE_NAME);
    const raw = await optionalDocument(path);
    return parseDocument(raw);
  }

  private async writeDoc(doc: StoredSecretsDocument): Promise<void> {
    const serialized = JSON.stringify({ version: 1, servers: doc.servers });
    const writtenPath = await atomicDocument(this.configRoot, SECRETS_FILE_NAME, serialized);
    if (process.platform !== 'win32') {
      await chmod(writtenPath, 0o600).catch(() => undefined);
    }
  }

  async savedSecretKeys(serverName: string): Promise<string[]> {
    const doc = await this.readDoc();
    const bag = Object.hasOwn(doc.servers, serverName) ? doc.servers[serverName] : undefined;
    return bag ? Object.keys(bag) : [];
  }

  async allSavedSecretKeys(): Promise<Record<string, string[]>> {
    const doc = await this.readDoc();
    const out = Object.create(null) as Record<string, string[]>;
    for (const [serverName, bag] of Object.entries(doc.servers)) {
      const keys = Object.keys(bag);
      if (keys.length > 0) ownSet(out, serverName, keys);
    }
    return out;
  }

  async getServerSecrets(serverName: string, config: JsonObject): Promise<Record<string, string>> {
    const out = Object.create(null) as Record<string, string>;
    if (!this.cipher.isAvailable()) return out;
    const doc = await this.readDoc();
    const bag = Object.hasOwn(doc.servers, serverName) ? doc.servers[serverName] : undefined;
    if (!bag) return out;
    for (const [key, encoded] of Object.entries(bag)) {
      try {
        const decrypted = this.cipher.decrypt(Buffer.from(encoded, 'base64'));
        const binding = destination(serverName, key, config) + ':';
        if (decrypted.startsWith(binding)) ownSet(out, key, decrypted.slice(binding.length));
      } catch {
        // Skip undecryptable entry rather than crashing the MCP runtime.
      }
    }
    return out;
  }

  // Callers hold the configuration mutation queue. Stage encrypted bytes first so a
  // failed keychain or disk write never removes the only usable copy of a credential.
  async commit<T>(servers: JsonObject, changes: Map<string, SecretChange>, writeConfig: () => Promise<T>): Promise<T> {
    if (!changes.size) return writeConfig();
    const previous = await this.readDoc();
    const doc = parseDocument(JSON.stringify(previous));
    for (const [name, change] of changes) {
      const bag = doc.servers[name] ?? Object.create(null) as Record<string, string>;
      if (change.remove) { delete doc.servers[name]; continue; }
      for (const key of change.clear ?? []) delete bag[key];
      for (const [key, value] of Object.entries(validateSecretEnvInput(change.updates))) {
        if (!this.isAvailable()) throw new Error('System credential encryption is unavailable');
        ownSet(bag, key, this.cipher.encrypt(destination(name, key, object(servers[name])) + ':' + value).toString('base64'));
      }
      if (Object.keys(bag).length) ownSet(doc.servers, name, bag);
      else delete doc.servers[name];
    }
    if (JSON.stringify(previous) === JSON.stringify(doc)) return writeConfig();
    await this.writeDoc(doc);
    try { return await writeConfig(); }
    catch (error) { await this.writeDoc(previous); throw error; }
  }
}

export interface SecretChange {
  updates?: Record<string, string>;
  clear?: readonly string[];
  remove?: boolean;
}
