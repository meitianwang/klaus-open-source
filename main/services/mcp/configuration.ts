import { isAbsolute, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Json } from '../../ipc/contract';
import { IpcHandlerError } from '../../ipc/registry';
import { DirectoryMutations } from '../extensions/directory-mutations';
import { atomicDocument, managedPath, optionalDocument } from '../extensions/file-store';
import { registeredRoots } from '../extensions/scopes';
import { errorMessage, object, string, type EngineRequest, type JsonObject } from '../service-types';
import type { WorkspaceStore } from '../workspaces';
import { carryEnabled, enabled, resolveServerTables, serverConfig, setEnabled, setToolEnabled, validServerName, type McpDeclarations } from './entries';
import { dingTalkLaunchSecrets, dingTalkServer, isDingTalkTarget, prepareDingTalk } from './dingtalk';
import { isWecomTarget, wecomKeys, wecomServer } from './wecom';
import { prepareBuiltinInstall } from './builtin-config';
import {
  declaredSecretKeys,
  extractLegacyPlaintextSecrets,
  hydrateServerSecrets,
  loadKnownCatalogEntries,
  McpSecretStore,
  validateClearSecretsInput,
  validateSecretEnvInput,
  type McpSecretCipher, type SecretChange,
} from './secret-store';

export interface McpConfigurationDeps {
  workspaces: WorkspaceStore;
  resourcesRoot?: string;
  configRoot?: string;
  marketBaseUrl?: () => string;
  secretCipher?: McpSecretCipher;
  request: EngineRequest;
  /** Reload live declarations and mark other sessions stale after the durable write. */
  onChanged: (cwd?: string) => void | Promise<void>;
  /** Optional hook invoked after a catalog/built-in server is installed or updated. */
  onBuiltinInstalled?: (id: string) => void | Promise<void>;
  /** Read the existing renderer thread's cwd without activating another session. */
  resolveCwd?: (sessionId: string) => Promise<string>;
  diagnostic?: (path: string, error: unknown) => void;
}
interface ConfigSnapshot { values: JsonObject; version: string }
type Scope = 'project' | 'local';
type Mutation = 'import' | 'create' | 'update' | 'toggle' | 'remove';
const NAME_ERROR = 'Invalid name: only letters, numbers, hyphens, underscores';
const record = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
const rows = (servers: JsonObject, user = false): JsonObject[] => Object.entries(servers).map(([name, config]) => ({ name, config, ...(user ? { enabled: enabled(config) } : {}) }));
class SavedConfigurationError extends Error { constructor(error: unknown) { super('MCP configuration was saved, but reloading the live session failed: ' + errorMessage(error)); } }
const failed = (error: unknown): JsonObject => ({ ok: false, error: errorMessage(error), ...(error instanceof SavedConfigurationError ? { saved: true, reloadRequired: true } : {}) });
const missingServer = (name: string): Error => new Error('MCP server "' + name + '" not found');
const own = (target: JsonObject, key: string, value: Json): void => { Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true }); };
const quote = (key: string): string => '"' + key.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
function table(value: unknown, label: string): JsonObject {
  if (value === undefined) return {};
  if (!record(value)) throw new Error('Invalid ' + label + ' object');
  return structuredClone(value);
}

// Compare the complete declaration inside the mutation, before display redaction.
// Preserve unfamiliar options so they cannot silently collapse into a duplicate.
function comparableServer(entry: JsonObject): JsonObject {
  const config = { ...entry };
  if (config.type === undefined) config.type = 'stdio';
  if (config.enabled === true) delete config.enabled;
  if (config.alwaysLoad === false) delete config.alwaysLoad;
  if (config.required === false) delete config.required;
  if (config.protocol === 'auto') delete config.protocol;
  if (Array.isArray(config.disabledTools) && config.disabledTools.every(tool => typeof tool === 'string')) {
    config.disabledTools = [...new Set(config.disabledTools)].sort();
    if (!config.disabledTools.length) delete config.disabledTools;
  }
  if (config.type === 'stdio' && Array.isArray(config.args) && !config.args.length) delete config.args;
  const map = config.type === 'stdio' ? 'env' : 'headers';
  const values = config[map];
  if (record(values) && !Object.keys(values).length) delete config[map];
  return config;
}

function importConflict(name: string, previous: Json, incoming: Json): string | undefined {
  if (record(previous) && record(incoming) && serverConfig(name, previous) && serverConfig(name, incoming)
    && isDeepStrictEqual(comparableServer(previous), comparableServer(incoming))) return undefined;
  return name + ': already exists with a different configuration';
}

function stripEnvKeys(config: JsonObject, keys: Iterable<string>): void {
  if (!record(config.env)) return;
  const envObj = config.env;
  for (const key of keys) {
    if (Object.hasOwn(envObj, key)) delete envObj[key];
  }
  if (Object.keys(envObj).length === 0) delete config.env;
}

/** Config ownership stays split: engine user/local sections and a project-owned JSON file. */
export class McpConfigurationService {
  private readonly mutations: DirectoryMutations;
  private readonly secretStore: McpSecretStore;
  private readonly registeredCatalog = new Map<string, JsonObject>();
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;

  constructor(private readonly deps: McpConfigurationDeps) {
    this.mutations = new DirectoryMutations(deps.workspaces);
    this.secretStore = new McpSecretStore(deps.configRoot ?? deps.workspaces.configRoot, deps.secretCipher);
  }

  registerCatalogEntries(entries: readonly JsonObject[]): void {
    for (const raw of entries) {
      const entry = object(raw);
      if (typeof entry.id === 'string' && entry.id) {
        this.registeredCatalog.set(entry.id, structuredClone(entry));
      }
    }
  }

  private get configRoot(): string {
    return this.deps.configRoot ?? this.deps.workspaces.configRoot;
  }

  private catalogEntries(): Promise<Map<string, JsonObject>> {
    return loadKnownCatalogEntries(this.configRoot, [...this.registeredCatalog.values()]);
  }

  private active(): void { if (this.closed) throw new IpcHandlerError('SERVICE_CLOSED', 'The MCP configuration service is closed'); }
  private track<T>(action: () => Promise<T>): Promise<T> {
    try { this.active(); } catch (error) { return Promise.reject(error); }
    const pending = action(); this.pending.add(pending); return pending.finally(() => { this.pending.delete(pending); });
  }
  private async request(method: string, params: Json): Promise<ConfigSnapshot> {
    this.active(); const reply = object(await this.deps.request(method, params));
    if (reply.error != null) throw reply.error;
    if (!record(reply.values) || typeof reply.version !== 'string') throw new Error('Invalid engine config snapshot');
    return { values: reply.values, version: reply.version };
  }
  private snapshot(): Promise<ConfigSnapshot> { return this.request('config/read', {}); }
  private write(snapshot: ConfigSnapshot, edits: JsonObject[]): Promise<ConfigSnapshot> {
    return this.request('config/batchWrite', { edits, expectedVersion: snapshot.version });
  }
  private async refresh(cwd?: string): Promise<void> { try { await this.deps.onChanged(cwd); } catch (error) { throw new SavedConfigurationError(error); } }
  private run<T>(action: () => Promise<T>, roots?: () => Promise<string[]>): Promise<T> {
    return this.track(() => this.mutations.run(action, roots));
  }
  private cwd(value: unknown, registered = false): string {
    if (typeof value !== 'string' || !value.trim()) throw new Error('no project workdir');
    if (value.includes('\0') || value.startsWith('ssh://') || !isAbsolute(value)) throw new Error('invalid project workdir');
    const cwd = resolve(value);
    if (registered && !registeredRoots(this.deps.workspaces).includes(cwd)) throw new Error('unknown project workdir');
    return cwd;
  }
  private async project(cwd: string): Promise<JsonObject> {
    const path = await managedPath(cwd, '.klaus/mcp.json');
    try {
      const raw = await optionalDocument(path); if (raw === undefined) return {};
      const parsed: unknown = JSON.parse(raw); if (!record(parsed)) throw new Error('Invalid project MCP document');
      return table(parsed.mcpServers, 'mcpServers');
    } catch (error) { this.deps.diagnostic?.(path, error); throw error; }
  }
  private localProject(values: JsonObject, cwd: string): { key: string; entry: JsonObject; aliases: string[] } {
    const projects = table(values.projects, 'projects'), aliases = Object.keys(projects).filter(key => resolve(key) === cwd);
    const key = aliases[0] ?? cwd;
    return { key, aliases, entry: table(projects[key], 'project entry') };
  }
  private local(values: JsonObject, cwd: string): JsonObject { return table(this.localProject(values, cwd).entry.mcpServers, 'local mcpServers'); }

  private async scrub(servers: JsonObject, changes = new Map<string, SecretChange>()) {
    const catalog = await this.catalogEntries();
    for (const [name, raw] of Object.entries(servers)) {
      const { extracted, sanitized, changed } = extractLegacyPlaintextSecrets(raw, catalog.get(name));
      if (!changed) continue;
      const explicit = changes.get(name);
      for (const key of explicit?.clear ?? []) delete extracted[key];
      changes.set(name, { ...explicit, updates: { ...extracted, ...explicit?.updates } });
      own(servers, name, sanitized);
    }
    return changes;
  }

  private async saveServers(snapshot: ConfigSnapshot, servers: JsonObject, changes = new Map<string, SecretChange>()) {
    await this.scrub(servers, changes);
    return this.secretStore.commit(servers, changes, () => this.write(snapshot, [
      { keyPath: 'mcpServers', value: servers, mergeStrategy: 'replace' },
    ]));
  }

  private async readAndMigrateUserServers(providedValues?: JsonObject) {
    const values = providedValues ?? (await this.snapshot()).values;
    const userServers = table(values.mcpServers, 'mcpServers');
    const changes = await this.scrub(userServers);
    if (!changes.size) return { values, userServers };
    return this.mutations.run(async () => {
      const fresh = await this.snapshot();
      const servers = table(fresh.values.mcpServers, 'mcpServers');
      const updates = await this.scrub(servers);
      if (updates.size) await this.saveServers(fresh, servers, updates);
      return { values: fresh.values, userServers: servers };
    });
  }

  list(): Promise<Json> {
    return this.track(async () => {
      const { userServers } = await this.readAndMigrateUserServers();
      const savedByServer = await this.secretStore.allSavedSecretKeys();
      return Object.entries(userServers).map(([name, rawConfig]) => {
        const config = structuredClone(object(rawConfig));
        const savedKeys = savedByServer[name] ?? [];
        if (savedKeys.length > 0) {
          stripEnvKeys(config, savedKeys);
        }
        return {
          name,
          config,
          enabled: enabled(rawConfig),
          ...(savedKeys.length > 0 ? { savedSecretKeys: savedKeys } : {}),
        };
      });
    });
  }

  installBuiltin(
    id: string,
    entry: JsonObject,
    environment: JsonObject,
    signal?: AbortSignal,
    clearSecrets: readonly string[] = [],
  ): Promise<Json> {
    return this.run(async (): Promise<Json> => {
      try {
        signal?.throwIfAborted();
        if (!validServerName(id) || id.length > 128 || entry.id !== id) throw new Error('Invalid builtin MCP identity');
        this.registerCatalogEntries([entry]);
        const snapshot = await this.snapshot();
        const servers = table(snapshot.values.mcpServers, 'mcpServers');
        const savedKeys = new Set(await this.secretStore.savedSecretKeys(id));
        signal?.throwIfAborted();
        const previous = Object.hasOwn(servers, id) ? servers[id] : undefined;
        const prepared = id === dingTalkServer
          ? prepareDingTalk(this.configRoot, previous, entry, environment, savedKeys, clearSecrets)
          : prepareBuiltinInstall(id, previous, entry, environment, { savedSecretKeys: savedKeys, clearSecrets });
        if (Object.keys(prepared.secretUpdates).length > 0 && !this.secretStore.isAvailable()) {
          throw new Error('System credential encryption is unavailable; refusing to store connector secrets in plaintext');
        }
        own(servers, id, prepared.config);
        await this.deps.onBuiltinInstalled?.(id);
        await this.saveServers(snapshot, servers, new Map([[id, {
          updates: prepared.secretUpdates, clear: prepared.clearedSecretKeys,
        }]]));
        await this.refresh();
        return { ok: true };
      } catch (error) { return failed(error); }
    }).catch((error): Json => failed(error));
  }

  create(payload: JsonObject): Promise<Json> {
    const name = string(payload.name);
    return this.run(async (): Promise<Json> => {
      try {
        if (!name) throw new Error('name is required'); if (!validServerName(name)) throw new Error(NAME_ERROR);
        const secretEnv = validateSecretEnvInput(payload.secretEnv);
        if (Object.keys(secretEnv).length > 0 && !this.secretStore.isAvailable()) {
          throw new Error('System credential encryption is unavailable; refusing to store connector secrets in plaintext');
        }
        const snapshot = await this.snapshot(), servers = table(snapshot.values.mcpServers, 'mcpServers');
        if (Object.hasOwn(servers, name)) throw new Error('MCP server "' + name + '" already exists');
        const nextConfig = Object.fromEntries(
          Object.entries(payload).filter(([key]) => key !== 'name' && key !== 'secretEnv' && key !== 'clearSecrets'),
        );
        if (name === dingTalkServer) throw new Error('Configure DingTalk in the connector catalog');
        if (name === wecomServer) {
          if (!isWecomTarget(nextConfig) || Object.keys(object(nextConfig.env)).length || wecomKeys.some(key => !secretEnv[key])) {
            throw new Error('Configure WeCom with encrypted credentials in the connector catalog');
          }
          await this.deps.onBuiltinInstalled?.(name);
        }
        stripEnvKeys(nextConfig, Object.keys(secretEnv));
        own(servers, name, nextConfig);
        await this.saveServers(snapshot, servers, new Map([[name, { updates: secretEnv }]]));
        await this.refresh(); return { ok: true, name };
      } catch (error) { return { ...failed(error), name }; }
    }).catch((error): Json => ({ ...failed(error), name }));
  }

  private edit(
    payload: JsonObject,
    transform: (entry: Json, servers: JsonObject, name: string) => void | SecretChange | Promise<SecretChange | void>,
  ): Promise<Json> {
    return this.run(async () => {
      const name = string(payload.name), snapshot = await this.snapshot(), servers = table(snapshot.values.mcpServers, 'mcpServers');
      if (!Object.hasOwn(servers, name)) throw missingServer(name);
      const change = await transform(servers[name]!, servers, name);
      await this.saveServers(snapshot, servers, change ? new Map([[name, change]]) : undefined);
      await this.refresh(); return { ok: true };
    }).catch(failed);
  }

  update(payload: JsonObject): Promise<Json> {
    return this.edit(payload, async (previous, servers, name) => {
      if (name === dingTalkServer) throw new Error('Edit DingTalk credentials in the connector catalog');
      const secretEnv = validateSecretEnvInput(payload.secretEnv);
      const clearSecrets = validateClearSecretsInput(payload.clearSecrets);
      const catalog = await this.catalogEntries();
      const catalogSecrets = declaredSecretKeys(catalog.get(name));
      const existingSaved = new Set(await this.secretStore.savedSecretKeys(name));
      const next = object(structuredClone(payload.config === undefined ? {} : payload.config));

      // Never allow an already-secret or catalog-declared secret env key to fall back into config.toml plaintext.
      if (record(next.env)) {
        for (const [k, v] of Object.entries(next.env)) {
          if ((catalogSecrets.has(k) || existingSaved.has(k)) && typeof v === 'string') {
            if (v.length > 0 && v !== '${' + k + '}') {
              own(secretEnv as unknown as JsonObject, k, v);
            }
            delete next.env[k];
          }
        }
        if (Object.keys(next.env).length === 0) delete next.env;
      }
      if (name === wecomServer && !isWecomTarget(next)) throw new Error('Invalid WeCom connector target');
      stripEnvKeys(next, Object.keys(secretEnv));

      if (Object.keys(secretEnv).length > 0 && !this.secretStore.isAvailable()) {
        throw new Error('System credential encryption is unavailable; refusing to store connector secrets in plaintext');
      }
      carryEnabled(previous, next);
      own(servers, name, next);
      if (clearSecrets.length) setEnabled(next, false);
      const target = (row: JsonObject) => [row.type ?? 'stdio', row.command, row.args ?? [], row.url, row.env ?? {}];
      if ([...existingSaved].some(key => !secretEnv[key] && !clearSecrets.includes(key))
        && !isDeepStrictEqual(target(object(previous)), target(next))) {
        throw new Error('Re-enter credentials when changing the server target');
      }
      return { updates: secretEnv, clear: clearSecrets };
    });
  }

  toggle(payload: JsonObject): Promise<Json> {
    if (typeof payload.enabled !== 'boolean') return Promise.resolve(failed('enabled must be a boolean'));
    return this.edit(payload, entry => { if (!record(entry)) throw new Error('Invalid MCP server object'); setEnabled(entry, payload.enabled === true); });
  }
  setToolEnabled(payload: JsonObject): Promise<Json> {
    if (!string(payload.toolName)) return Promise.resolve(failed('toolName is required'));
    if (typeof payload.enabled !== 'boolean') return Promise.resolve(failed('enabled must be a boolean'));
    return this.edit(payload, entry => { if (!record(entry)) throw new Error('Invalid MCP server object'); setToolEnabled(entry, string(payload.toolName), payload.enabled === true); });
  }
  remove(payload: JsonObject): Promise<Json> {
    return this.edit(payload, (_, servers, name) => {
      delete servers[name];
      return { remove: true };
    }).then(result => {
      if (object(result).saved === true) throw new IpcHandlerError('MCP_RELOAD_FAILED', string(object(result).error)); return object(result).ok === true;
    });
  }
  importJson(payload: JsonObject): Promise<Json> {
    const imported: string[] = [];
    return this.run(async () => {
      let parsed: unknown; try { parsed = JSON.parse(string(payload.json)); } catch { return { ok: false, imported: [], errors: ['Invalid JSON'] }; }
      const candidates = record(parsed) && Object.hasOwn(parsed, 'mcpServers') ? parsed.mcpServers : parsed;
      if (!record(candidates)) return { ok: false, imported: [], errors: ['Expected mcpServers object'] };
      const snapshot = await this.snapshot(), servers = table(snapshot.values.mcpServers, 'mcpServers'), errors: string[] = [];
      for (const [name, config] of Object.entries(candidates)) {
        if (name === dingTalkServer) errors.push('Configure DingTalk in the connector catalog');
        else if (!validServerName(name)) errors.push(name + ': invalid name');
        else if (Object.hasOwn(servers, name)) {
          const conflict = importConflict(name, servers[name]!, config);
          if (conflict) errors.push(conflict);
        }
        else { own(servers, name, config); imported.push(name); }
      }
      if (imported.length) { await this.saveServers(snapshot, servers); await this.refresh(); }
      return { ok: !errors.length, imported, errors };
    }).catch(error => ({ ok: false, imported: error instanceof SavedConfigurationError ? imported : [], errors: [errorMessage(error)], ...(error instanceof SavedConfigurationError ? { saved: true, reloadRequired: true } : {}) }));
  }
  scopeList(scope: Scope, payload: JsonObject): Promise<Json> {
    if (payload.cwd === undefined || payload.cwd === null || payload.cwd === '') return Promise.resolve([]);
    return this.track(async () => {
      const workspace = string(payload.workspaceId).trim();
      if (workspace) {
        // A workspace tab spans every member folder's project config; `root`
        // tells the page which folder declared each server.
        const out: JsonObject[] = [];
        for (const root of this.deps.workspaces.workspaceRoots(workspace)) {
          const cwd = this.cwd(root);
          const servers = scope === 'project' ? await this.project(cwd) : this.local((await this.snapshot()).values, cwd);
          for (const row of rows(servers)) if (!out.some(existing => string(existing.name) === string(row.name))) out.push({ ...row, root: cwd });
        }
        return out;
      }
      const cwd = this.cwd(payload.cwd);
      return rows(scope === 'project' ? await this.project(cwd) : this.local((await this.snapshot()).values, cwd));
    });
  }
  scopeMutate(scope: Scope, mutation: Mutation, payload: JsonObject): Promise<Json> {
    let cwd = '';
    return this.run(async () => {
      const name = string(payload.name), config = structuredClone(payload.config === undefined ? {} : payload.config);
      const creating = mutation === 'create' || mutation === 'import';
      if (name === dingTalkServer && (creating || mutation === 'update')) {
        throw new Error('Configure DingTalk in the connector catalog');
      }
      if (creating) { if (!name) throw new Error('name is required'); if (!validServerName(name)) throw new Error(NAME_ERROR); }
      if (mutation === 'toggle' && typeof payload.enabled !== 'boolean') throw new Error('enabled must be a boolean');
      // A workspace-scoped mutation writes the group's primary folder, the same
      // root its sessions resolve their project config from.
      const workspace = string(payload.workspaceId).trim();
      if (workspace && !string(payload.cwd).trim()) {
        const primary = this.deps.workspaces.workspaceRoots(workspace)[0];
        if (!primary) throw new Error('unknown workspace');
        payload = { ...payload, cwd: primary };
      }
      const snapshot = scope === 'local' ? await this.snapshot() : undefined;
      const servers = snapshot ? this.local(snapshot.values, cwd) : await this.project(cwd);
      const present = Object.hasOwn(servers, name);
      if (mutation === 'import' && present) {
        const conflict = importConflict(name, servers[name]!, config);
        return conflict ? failed(conflict) : { ok: true, skipped: true };
      }
      if (mutation === 'create' && present) throw new Error('MCP server "' + name + '" already exists');
      if (!creating && !present) throw missingServer(name);
      if (mutation !== 'remove' && mutation !== 'toggle' && scope === 'local' && !serverConfig(name, config)) throw new Error('invalid MCP server "' + name + '": need a "command" (stdio) or "url" (http/sse) field');
      if (mutation === 'remove') delete servers[name];
      else if (mutation === 'toggle') {
        if (!record(servers[name])) throw new Error('Invalid MCP server object');
        setEnabled(servers[name] as JsonObject, payload.enabled === true);
      }
      else { if (mutation === 'update') carryEnabled(servers[name], config); own(servers, name, config); }
      if (snapshot) {
        const project = this.localProject(snapshot.values, cwd);
        if (project.aliases.length > 1) throw new Error('Duplicate local project keys resolve to the same directory');
        const edits: JsonObject[] = [];
        if (project.key !== cwd) {
          edits.push({ keyPath: 'projects.' + quote(project.key), value: null, mergeStrategy: 'delete' });
          edits.push({ keyPath: 'projects.' + quote(cwd), value: { ...project.entry, mcpServers: servers }, mergeStrategy: 'replace' });
        } else edits.push({ keyPath: 'projects.' + quote(cwd) + '.mcpServers', value: servers, mergeStrategy: 'replace' });
        await this.write(snapshot, edits);
      } else await atomicDocument(cwd, '.klaus/mcp.json', JSON.stringify({ mcpServers: servers }, null, 2));
      await this.refresh(cwd); return { ok: true };
    }, async () => { cwd = this.cwd(payload.cwd, true); await managedPath(cwd, '.klaus/mcp.json'); return [cwd, this.deps.workspaces.configRoot]; }).catch(failed);
  }
  sessionStatus(payload: JsonObject): Promise<Json> {
    return this.track(async () => {
      const workspace = string(payload.workspaceId).trim();
      let cwd = string(payload.cwd);
      if (!cwd && !workspace && string(payload.sessionId)) {
        if (!this.deps.resolveCwd) throw new Error('MCP session cwd resolver is unavailable');
        cwd = await this.deps.resolveCwd(string(payload.sessionId));
      }
      const extra = cwd && string(payload.sessionId) ? this.deps.workspaces.extraRoots(string(payload.sessionId)) : [];
      if (cwd) cwd = this.cwd(cwd);
      const roots = workspace ? this.deps.workspaces.workspaceRoots(workspace) : cwd ? [cwd, ...extra] : [];
      const values = (await this.snapshot()).values, user = table(values.mcpServers, 'mcpServers');
      const project = roots.length ? await this.mergedProject(roots) : {};
      const local = roots.length ? this.local(values, roots[0]!) : {};
      return [['user', user], ['project', project], ['local', local]].flatMap(([scope, servers]) => Object.entries(servers!).map(([name, config]) => ({
        name, scope, status: 'declared', enabled: enabled(config), transport: serverConfig(name, config)?.transport ?? 'invalid',
      }))) as Json;
    });
  }
  resolvedServerSet(cwd: string, configValues?: JsonObject, extraRoots: string[] = [], hydrate = true): Promise<McpDeclarations> {
    return this.track(async () => {
      if (cwd) cwd = this.cwd(cwd);
      const { values, userServers } = await this.readAndMigrateUserServers(configValues);
      const project = cwd ? await this.mergedProject([cwd, ...extraRoots]) : {};
      const local = cwd ? this.local(values, cwd) : {};
      const protectedNames = new Set<string>();
      const unavailable: McpDeclarations['skipped'] = [];
      const saved = await this.secretStore.allSavedSecretKeys();
      for (const [name, raw] of Object.entries(userServers)) {
        const keys = saved[name];
        if (!enabled(raw) || Object.hasOwn(project, name) || Object.hasOwn(local, name)) continue;
        if (!keys && name !== dingTalkServer) continue;
        if (!hydrate) { protectedNames.add(name); continue; }
        const stored = await this.secretStore.getServerSecrets(name, object(raw));
        let secrets: Record<string, string> | undefined = stored;
        if (keys?.some(key => !Object.hasOwn(stored, key))) secrets = undefined;
        else if (name === dingTalkServer) {
          secrets = isDingTalkTarget(object(raw)) ? dingTalkLaunchSecrets(this.configRoot, stored) : undefined;
        }
        if (!secrets) {
          delete userServers[name];
          unavailable.push({ name, scope: 'user', reason: 'credentials-unavailable' });
          continue;
        }
        own(userServers, name, hydrateServerSecrets(raw, secrets));
      }
      const resolved = resolveServerTables(userServers, project, local, {
        resourcesRoot: this.deps.resourcesRoot,
        configRoot: this.deps.configRoot,
        marketBaseUrl: this.deps.marketBaseUrl?.(),
        isElectron: Boolean(process.versions.electron),
      });
      resolved.skipped.push(...unavailable);
      if (protectedNames.size) resolved.protectedNames = protectedNames;
      return resolved;
    });
  }
  /** Project tables of every root the session spans; later member folders override earlier ones. A broken member file cannot hide the others, but the session's own root failing is authoritative. */
  private async mergedProject(roots: string[]): Promise<JsonObject> {
    const merged: JsonObject = {};
    for (const [index, root] of roots.entries()) {
      if (!root || root.startsWith('ssh://')) continue;
      try { Object.assign(merged, await this.project(this.cwd(root))); }
      catch (error) { if (index === 0) throw error; /* An unreadable member folder contributes nothing. */ }
    }
    return merged;
  }
  /** Explicit authorization uses the selected declaration even when that server is disabled. */
  oauthServerConfig(name: string, cwd: string, extraRoots: string[] = []): Promise<JsonObject | undefined> {
    return this.track(async () => {
      if (cwd) cwd = this.cwd(cwd);
      const { values, userServers } = await this.readAndMigrateUserServers();
      let raw: Json | undefined;
      let isUserScope = false;
      for (const [scopeName, source] of [
        ['user', userServers],
        ['project', cwd ? await this.mergedProject([cwd, ...extraRoots]) : {}],
        ['local', cwd ? this.local(values, cwd) : {}],
      ] as const) {
        if (Object.hasOwn(source, name)) {
          raw = source[name];
          isUserScope = scopeName === 'user';
        }
      }
      if (isUserScope && raw !== undefined && ['http', 'sse'].includes(string(object(raw).type))) {
        const storedSecrets = await this.secretStore.getServerSecrets(name, object(raw));
        raw = hydrateServerSecrets(raw, storedSecrets);
      }
      const parsed = serverConfig(name, raw);
      return parsed && ['http', 'sse'].includes(string(parsed.transport)) ? parsed : undefined;
    });
  }
  async close(): Promise<void> { this.closed = true; await this.mutations.close(); await Promise.allSettled([...this.pending]); }
}
