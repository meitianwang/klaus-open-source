import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Json } from '../ipc/contract';
import type { CronStore } from '../services/cron-store';
import { checkCancelled } from '../services/download';
import { EscapedLinkError, PendingAcquisitions, UnreadableSourceError, copyExtensionTree } from '../services/extensions/acquisition';
import { DirectoryMutations } from '../services/extensions/directory-mutations';
import { managedPath } from '../services/extensions/file-store';
import type { HookStyleService } from '../services/extensions/hooks-styles';
import type { SkillService } from '../services/extensions/skills';
import type { PluginService } from '../services/extensions/plugins';
import type { McpConfigurationService } from '../services/mcp/configuration';
import { errorMessage, object, string, type EngineRequest, type JsonObject } from '../services/service-types';
import { pathInside, type WorkspaceStore } from '../services/workspaces';
import { ExternalImportCatalog, type CatalogOptions } from './catalog';
import { loadCodexStoreSnapshot } from './codex-store';
import { discoverExternalCronTasks } from './cron';
import { directory, present, unique } from './files';
import type { ExternalProvider } from './providers';
import { discoverSkills } from './skills';
import { loadImportLedger, recordCompletedImport } from './ledger';
import { readExternalTranscript, importedThreadId, sourceTitles } from './transcripts';

export interface ExternalAgentImportDeps extends Omit<CatalogOptions, 'configRoot' | 'existingCronTasks'> {
  workspaces: WorkspaceStore;
  request: EngineRequest;
  skills: Pick<SkillService, 'withMutation'>;
  hooks: Pick<HookStyleService, 'withMutation'>;
  mcp: Pick<McpConfigurationService, 'importJson' | 'scopeList' | 'scopeMutate'>;
  plugins: Pick<PluginService, 'install' | 'toggle'>;
  cron?: Pick<CronStore, 'listTasks' | 'upsertTask'>;
  onChanged: () => void | Promise<void>;
}
const record = (value: unknown): value is JsonObject => value !== null && typeof value === 'object' && !Array.isArray(value);
/** Converts ecosystem files into named engine requests; it never writes an engine rollout or plugin ledger. */
export class ExternalAgentImportService {
  readonly catalog: ExternalImportCatalog;
  private readonly pending = new PendingAcquisitions();
  private readonly mutations: DirectoryMutations;
  constructor(private readonly deps: ExternalAgentImportDeps) {
    this.catalog = new ExternalImportCatalog({
      ...deps,
      configRoot: deps.workspaces.configRoot,
      knownProjects: () => deps.workspaces.registeredProjectRoots(),
      existingCronTasks: () => deps.cron?.listTasks() ?? [],
    });
    this.mutations = new DirectoryMutations(deps.workspaces);
  }
  detect(payload: JsonObject): Promise<Json> { return this.pending.run(signal => this.catalog.detect(payload, signal)); }
  private async request(method: string, params: Json): Promise<JsonObject> {
    const reply = await this.deps.request(method, params);
    if (!record(reply)) throw new Error('Invalid engine reply: ' + method);
    if (reply.error != null) throw reply.error; return reply;
  }
  private async cwd(raw: unknown): Promise<string | undefined> {
    if (raw === undefined || raw === null || raw === '') return undefined;
    const path = await directory(raw); if (!path) throw new Error('The import project must be an existing absolute directory');
    const allowed = [...this.catalog.approvedProjects, ...this.deps.workspaces.scopeRoots()];
    if (!allowed.includes(path)) throw new Error('Detect or register the project before importing into it');
    return path;
  }
  private async copySkills(provider: ExternalProvider, cwd: string | undefined, signal: AbortSignal, saved: () => void, skipped: (message: string) => void): Promise<void> {
    return this.deps.skills.withMutation(async () => {
      const targetRoot = cwd ?? this.deps.workspaces.configRoot, prefix = cwd ? '.klaus/' : '';
      const found = await discoverSkills(provider, this.deps.home, cwd, this.deps.workspaces.registeredProjectRoots(), signal);
      for (const message of found.skipped) skipped(message);
      for (const skill of found.skills) {
        try {
          checkCancelled(signal);
          const targetRelative = prefix + 'skills/' + skill.folder, target = await managedPath(targetRoot, targetRelative, true);
          if (await present(target)) { skipped(provider.name + ' skills/' + skill.folder + ': destination already exists'); continue; }
          const stage = await mkdtemp(join(dirname(target), '.external-import-'));
          try {
            const copy = join(stage, 'content');
            await copyExtensionTree(skill.source, copy, signal);
            checkCancelled(signal); await managedPath(targetRoot, targetRelative);
            if (await present(target)) { skipped(provider.name + ' skills/' + skill.folder + ': destination already exists'); continue; }
            await rename(copy, target);
            saved();
          } finally { await rm(stage, { recursive: true, force: true }); }
        } catch (error) {
          checkCancelled(signal);
          if (error instanceof EscapedLinkError || error instanceof UnreadableSourceError) skipped(provider.name + ' skills/' + skill.folder + ': ' + error.message);
          else throw error;
        }
      }
    });
  }
  status(): Promise<Json> {
    return this.pending.run(async () => { const rows = await loadImportLedger(this.deps.workspaces.configRoot); return { importedSessionCount: rows.length, latestImportedAtMs: rows.length ? Math.max(...rows.map(row => row.imported_at)) * 1000 : null }; });
  }
  /** Binds previously imported projectless sessions whose source working directory falls under a newly registered project. */
  private async rebindPreviouslyImportedSessions(registeredProject: string): Promise<number> {
    const rows = await loadImportLedger(this.deps.workspaces.configRoot);
    if (!rows.length) return 0;
    const canonicalProject = await realpath(registeredProject).catch(() => resolve(registeredProject));
    let rebound = 0;
    for (const row of rows) {
      if (row.engine_import !== true || !row.source_cwd) continue;
      if (this.deps.workspaces.projectAssignment(row.imported_thread_id)) continue;
      const canonicalSource = await realpath(row.source_cwd).catch(() => resolve(row.source_cwd!));
      if (!pathInside(canonicalSource, canonicalProject)) continue;
      if (this.deps.workspaces.assignImportedSessionToProject(row.imported_thread_id, registeredProject)) rebound++;
    }
    return rebound;
  }
  private async sessions(provider: ExternalProvider, details: JsonObject, signal: AbortSignal, projectRoots: Set<string>, saved: (count: number) => void, failed: (error: unknown) => void): Promise<void> {
    const selected = Array.isArray(details.sessions) ? details.sessions : [];
    if (selected.length > 500) throw new Error('Too many selected external sessions');
    const codexStore = provider.id === 'codex'
      ? await loadCodexStoreSnapshot(this.deps.home, this.deps.workspaces.configRoot, this.catalog.providers, signal)
      : undefined;
    const titles = await sourceTitles(provider, this.deps.home, signal, codexStore);
    const ledgerRows = await loadImportLedger(this.deps.workspaces.configRoot);
    for (const row of selected) {
      try {
        checkCancelled(signal); const path = string(object(row).path);
        const parsed = await readExternalTranscript(
          provider,
          path,
          {
            ...this.catalog.options,
            providers: this.catalog.providers,
            knownProjects: this.deps.workspaces.registeredProjectRoots(),
            titles,
            codexStore,
          },
          signal,
        );
        const hash = parsed.contentSha256, threadId = importedThreadId(parsed.path, hash);
        const prior = ledgerRows.find(entry => entry.source_path === parsed.path && entry.content_sha256 === hash && entry.engine_import === true && entry.imported_thread_id === threadId);
        // Legacy records prove a past compatibility-file import, not a current engine rollout.
        if (prior) {
          if (parsed.project && !this.deps.workspaces.projectAssignment(threadId)) {
            if (this.deps.workspaces.assignImportedSessionToProject(threadId, parsed.project)) {
              projectRoots.add(parsed.project);
              saved(1);
            }
          }
          if (parsed.sourceCwd && !prior.source_cwd) {
            const updatedEntry = { ...prior, source_cwd: parsed.sourceCwd };
            await recordCompletedImport(this.deps.workspaces.configRoot, updatedEntry);
            Object.assign(prior, updatedEntry);
          }
          continue;
        }
        const cwd = parsed.project ?? await managedPath(this.deps.workspaces.configRoot, 'sessions/' + threadId, true);
        if (!parsed.project) await mkdir(cwd, { recursive: true, mode: 0o700 });
        const params: JsonObject = { threadId, cwd, ...(parsed.title ? { title: parsed.title } : {}),
          source: { providerId: provider.id, format: provider.format!, path: parsed.path, contentSha256: hash }, messages: parsed.messages as unknown as Json,
          hostMetadata: { externalImport: { providerId: provider.id, projectless: !parsed.project,
            ...(parsed.sourceCwd ? { sourceCwd: parsed.sourceCwd } : {}), ...(parsed.sourceSessionId ? { sourceSessionId: parsed.sourceSessionId } : {}) } } };
        if (Buffer.byteLength(JSON.stringify(params)) > 16 * 1024 ** 2) throw new Error('Normalized external session exceeds the engine request limit');
        checkCancelled(signal);
        // A lost reply leaves no host receipt. A retry resends the exact identity/content for engine idempotency.
        const reply = await this.deps.workspaces.withDirectoryOperation(async () => [cwd], () => this.request('engine/importExternalSession', params));
        if (reply.threadId !== threadId || reply.persisted !== true || typeof reply.alreadyImported !== 'boolean' || reply.messageCount !== parsed.messages.length) throw new Error('The engine did not confirm external session persistence');
        saved(1);
        if (parsed.project) {
          this.deps.workspaces.assignImportedSessionToProject(threadId, parsed.project);
          projectRoots.add(parsed.project);
        }
        const completedEntry = {
          source_path: parsed.path,
          content_sha256: hash,
          imported_thread_id: threadId,
          imported_at: Math.floor((this.deps.now ?? Date.now)() / 1000),
          source_modified_at: parsed.sourceModifiedAtMs,
          ...(parsed.title ? { title: parsed.title } : {}),
          ...(parsed.sourceCwd ? { source_cwd: parsed.sourceCwd } : {}),
          engine_import: true,
        };
        await recordCompletedImport(this.deps.workspaces.configRoot, completedEntry);
        ledgerRows.push(completedEntry);
      } catch (error) { failed(error); if (signal.aborted) break; }
    }
  }
  private async cronTasks(
    provider: ExternalProvider,
    cwd: string | undefined,
    details: JsonObject,
    signal: AbortSignal,
    projectRoots: Set<string>,
    saved: (count: number) => void,
    skipped: (message: string) => void,
  ): Promise<void> {
    if (!this.deps.cron) throw new Error('Scheduled task storage is unavailable');
    const now = (this.deps.now ?? Date.now)();
    const existing = this.deps.cron.listTasks();
    const codexStore = provider.id === 'codex'
      ? await loadCodexStoreSnapshot(this.deps.home, this.deps.workspaces.configRoot, this.catalog.providers, signal)
      : undefined;
    const discovered = await discoverExternalCronTasks(provider, {
      home: this.deps.home,
      configRoot: this.deps.workspaces.configRoot,
      providers: this.catalog.providers,
      cwd,
      now,
      existingTasks: existing,
      codexStore,
    }, signal);
    for (const message of discovered.skipped) skipped(message);

    const requestedIds = Array.isArray(details.cronTasks) && details.cronTasks.length > 0
      ? new Set((details.cronTasks as JsonObject[]).map(row => string(row.id)).filter(Boolean))
      : null;
    const toSave = requestedIds ? discovered.tasks.filter(task => requestedIds.has(task.id)) : discovered.tasks;
    let count = 0;
    for (const task of toSave) {
      checkCancelled(signal);
      this.deps.cron.upsertTask({
        id: task.id,
        name: task.name,
        schedule: task.schedule,
        ...(task.timezone ? { timezone: task.timezone } : {}),
        prompt: task.prompt,
        enabled: task.enabled,
        deleteAfterRun: task.deleteAfterRun,
        ...(task.workdir ? { workdir: task.workdir } : {}),
        ...(task.thinking ? { thinking: task.thinking } : {}),
        notificationPolicy: task.notificationPolicy,
        createdBy: task.createdBy,
        ...(task.createdAt ? { createdAt: task.createdAt } : {}),
      });
      if (task.workdir) projectRoots.add(task.workdir);
      count++;
    }
    if (count) saved(count);
  }
  import(payload: JsonObject): Promise<Json> {
    return this.pending.run(signal => this.mutations.run(async () => {
      const imported: JsonObject = {}, errors: string[] = [], skipped: string[] = [], projectRoots = new Set<string>(); let mcpChanged = false, cronChanged = false;
      const add = (type: string, count: number): void => { if (count) Object.defineProperty(imported, type, { value: Number(imported[type] ?? 0) + count, enumerable: true, configurable: true, writable: true }); };
      const items = payload.items;
      if (!Array.isArray(items) || items.length > 1000) return { ok: false, imported, errors: ['An array of at most 1000 import items is required'], skipped, projectRoots: [], changed: false, mcpChanged: false };
      // Register project folders first so sessions and project-scoped configurations in the same batch bind to them.
      const orderedItems = [...items].sort((left, right) => {
        const leftFirst = string(object(left).itemType) === 'PROJECTS' ? 0 : 1;
        const rightFirst = string(object(right).itemType) === 'PROJECTS' ? 0 : 1;
        return leftFirst - rightFirst;
      });
      for (const raw of orderedItems) {
        const item = object(raw), type = string(item.itemType);
        try {
          checkCancelled(signal); const provider = this.catalog.provider(string(item.providerId)), cwd = await this.cwd(item.cwd), details = object(item.details);
          if (type === 'CONFIG') throw new Error('No supported cross-client settings conversion for ' + provider.name);
          else if (type === 'HOOKS') throw new Error('No supported cross-client hook conversion for ' + provider.name);
          else if (['COMMANDS', 'SUBAGENTS', 'AGENTS_MD', 'PLUGINS'].includes(type)) throw new Error('No verified source-to-Klaus adapter for ' + type + ' from ' + provider.name);
          else if (type === 'SKILLS') await this.copySkills(provider, cwd, signal, () => add(type, 1), message => skipped.push(message));
          else if (type === 'MCP_SERVER_CONFIG') {
            const source = await this.catalog.mcpSource(provider, cwd, signal, true);
            if (provider.id === 'codex' && cwd && !source.path) throw new Error('Codex project MCP requires a trusted, registered project');
            if (!source.path) throw new Error('No supported MCP configuration found for ' + provider.name);
            const servers = source.servers;
            if (!Object.keys(servers).length) throw new Error('No supported MCP servers found for ' + provider.name);
            if (cwd) {
              const current = await this.deps.mcp.scopeList('project', { cwd });
              if (!Array.isArray(current)) throw new Error(errorMessage(object(current).error) || 'Project MCP scope is unavailable');
              const existing = new Set(current.map(row => string(object(row).name)));
              let count = 0;
              for (const [name, config] of Object.entries(servers)) {
                if (existing.has(name)) continue;
                const result = object(await this.deps.mcp.scopeMutate('project', 'create', { cwd, name, config }));
                if (result.ok === true) { count++; existing.add(name); }
                else errors.push(provider.name + ' MCP ' + name + ': ' + errorMessage(result.error));
              }
              if (count) { add(type, 1); mcpChanged = true; }
            } else {
              const result = object(await this.deps.mcp.importJson({ json: JSON.stringify({ mcpServers: servers }) }));
              if (!Array.isArray(result.imported) || !Array.isArray(result.errors) || typeof result.ok !== 'boolean') throw new Error('Invalid MCP import result');
              if (result.imported.length) { add(type, 1); mcpChanged = true; }
              if (result.ok === false) errors.push(...result.errors.map(error => provider.name + ' MCP: ' + errorMessage(error)));
            }
          } else if (type === 'PROJECTS') {
            const roots = Array.isArray(details.projectRoots) ? details.projectRoots : [];
            const registered = new Set(this.deps.workspaces.registeredProjectRoots());
            for (const value of unique(roots.filter((value): value is string => typeof value === 'string'))) {
              const root = await this.cwd(value); if (!root) continue;
              projectRoots.add(root);
              if (!registered.has(root)) {
                const added = object(this.deps.workspaces.projectsAdd({ path: root }));
                if (added.error) throw new Error(errorMessage(added.error));
                registered.add(root); add(type, 1);
              }
              const rebound = await this.rebindPreviouslyImportedSessions(root);
              if (rebound) add('SESSIONS', rebound);
            }
          } else if (type === 'SESSIONS') await this.sessions(provider, details, signal, projectRoots, count => add(type, count), error => errors.push(provider.name + ' session: ' + errorMessage(error)));
          else if (type === 'CRON_TASKS') {
            await this.cronTasks(provider, cwd, details, signal, projectRoots, count => { add(type, count); cronChanged = true; }, message => skipped.push(message));
          } else throw new Error('Unsupported import item: ' + type);
        } catch (error) { errors.push(string(item.providerId) + ' ' + type + ': ' + errorMessage(error)); if (signal.aborted) break; }
      }
      const changed = Object.keys(imported).length > 0;
      if (changed) try { await this.deps.onChanged(); } catch (error) { errors.push('Imported content was saved, but reloading failed: ' + errorMessage(error)); }
      return { ok: !errors.length, imported, errors, skipped, projectRoots: [...projectRoots].sort(), changed, mcpChanged, ...(cronChanged ? { cronChanged: true } : {}) };
    }, async () => {
      const roots: string[] = [this.deps.workspaces.configRoot];
      for (const raw of Array.isArray(payload.items) ? payload.items : []) {
        const entry = object(raw);
        const resolved = await this.cwd(entry.cwd);
        if (resolved) roots.push(resolved);
        if (string(entry.itemType) === 'PROJECTS') {
          const projectPaths = Array.isArray(object(entry.details).projectRoots) ? object(entry.details).projectRoots as unknown[] : [];
          for (const candidate of projectPaths) {
            const projectRoot = await this.cwd(candidate);
            if (projectRoot) roots.push(projectRoot);
          }
        }
      }
      return unique(roots);
    }));
  }
  async close(): Promise<void> { this.pending.abort(); await this.mutations.close(); await this.pending.close(); }
}
