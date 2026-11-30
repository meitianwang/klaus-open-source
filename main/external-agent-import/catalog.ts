import { realpath, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Json } from '../ipc/contract';
import { checkCancelled } from '../services/download';
import { serverConfig, validServerName } from '../services/mcp/entries';
import { object, string, type JsonObject } from '../services/service-types';
import { pathInside } from '../services/workspaces';
import { codexMcpSource, codexProjectTrusted } from './codex-mcp';
import {
  loadCodexStoreSnapshot,
  rolloutIdFromPath,
  type CodexStoreSnapshot,
} from './codex-store';
import { discoverCodexSavedProjects, discoverExternalCronTasks } from './cron';
import { directory, names, present, sourceJson, unique, withinSource } from './files';
import { loadImportLedger, refreshImportedSource, sourceStates } from './ledger';
import { externalProviders, mcpPaths, type ExternalProvider } from './providers';
import { discoverSkills } from './skills';
import {
  isSupportedTranscriptFile,
  peekExternalTranscriptHeader,
  readExternalTranscript,
  sourceTitles,
  summarizeCodexTranscriptForDetect,
  transcriptStem,
  type ExternalTranscriptSummary,
} from './transcripts';

export function sourceMcpServers(provider: ExternalProvider, source: JsonObject | undefined): JsonObject {
  const servers: JsonObject = {};
  for (const [name, raw] of Object.entries(object(source?.mcpServers))) {
    if (!validServerName(name) || !raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const config = structuredClone(raw) as JsonObject;
    if (provider.id === 'claude-code' && typeof config.url === 'string' && !config.type) continue;
    if (!config.type && typeof config.url === 'string') config.type = 'http';
    if (typeof config.url === 'string') {
      try { if (!['http:', 'https:'].includes(new URL(config.url).protocol)) continue; } catch { continue; }
    }
    if (config.disabled === true) { config.enabled = false; delete config.disabled; }
    if (!serverConfig(name, config)) continue;
    Object.defineProperty(servers, name, { value: config, enumerable: true, configurable: true, writable: true });
  }
  return servers;
}
export async function sourceMcpDocument(provider: ExternalProvider, path: string, signal: AbortSignal, strict = false): Promise<JsonObject | undefined> {
  if (provider.id !== 'codex') return sourceJson(path, signal, dirname(path));
  try { return await codexMcpSource(path, signal); }
  catch (error) { if (strict || signal.aborted) throw error; return undefined; }
}
export interface CatalogOptions {
  home: string;
  configRoot: string;
  platform?: NodeJS.Platform;
  appData?: string;
  now?: () => number;
  knownProjects?: () => string[];
  existingCronTasks?: () => JsonObject[];
}
const named = (values: string[]): Json[] => values.slice(0, 80).map(name => ({ name }));
const MAX_SCANNED_TRANSCRIPT_FILES = 5000;
const MAX_RECENT_CANDIDATES = 250;
const MAX_RECENT_SUMMARIES = 200;
const MAX_PROJECT_SUMMARIES = 200;

export class ExternalImportCatalog {
  readonly providers: ExternalProvider[];
  readonly approvedProjects = new Set<string>();
  constructor(readonly options: CatalogOptions) { this.providers = externalProviders(options.home, options); }
  provider(id: string): ExternalProvider {
    const provider = this.providers.find(provider => provider.id === id); if (!provider) throw new Error('Unsupported external provider: ' + id); return provider;
  }
  async mcpPath(provider: ExternalProvider, cwd: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    if (provider.id === 'codex' && cwd && !await codexProjectTrusted(this.options.home, cwd, this.options.knownProjects?.() ?? [], signal)) return undefined;
    for (const path of mcpPaths(provider, this.options.home, cwd)) if (await present(path)) return path;
    return undefined;
  }
  async mcpSource(provider: ExternalProvider, cwd: string | undefined, signal: AbortSignal, strict = false): Promise<{ path: string; servers: JsonObject }> {
    const path = await this.mcpPath(provider, cwd, signal);
    const source = path ? await sourceMcpDocument(provider, path, signal, strict) : undefined;
    const servers = sourceMcpServers(provider, source), paths = path ? [path] : [];
    if (provider.id === 'claude-code' && cwd && this.options.knownProjects?.().includes(cwd)) {
      const localPath = join(this.options.home, '.claude.json');
      const local = await sourceJson(localPath, signal, dirname(localPath));
      const project = object(object(local?.projects)[cwd]);
      const localServers = sourceMcpServers(provider, { mcpServers: object(project.mcpServers) });
      if (Object.keys(localServers).length) {
        for (const [name, config] of Object.entries(localServers)) {
          Object.defineProperty(servers, name, { value: config, enumerable: true, configurable: true, writable: true });
        }
        paths.push(localPath + ' (local scope)');
      }
    }
    return { path: paths.join(' + '), servers };
  }
  private item(provider: ExternalProvider, itemType: string, description: string, cwd: string | undefined, details: JsonObject): JsonObject {
    return { providerId: provider.id, providerName: provider.name, itemType, description, cwd: cwd ?? null, details };
  }
  private async listedSkills(provider: ExternalProvider, cwd: string | undefined, signal: AbortSignal): Promise<string[]> {
    const found = await discoverSkills(provider, this.options.home, cwd, this.options.knownProjects?.() ?? [], signal);
    return found.skills.map(skill => skill.name);
  }
  private isCodexExcludedFile(canonicalPath: string, codexStore: CodexStoreSnapshot | undefined): boolean {
    if (!codexStore) return false;
    const stem = transcriptStem(canonicalPath);
    const byStem = codexStore.threadsByStem.get(stem);
    if (byStem) return byStem.auxiliary || codexStore.excludedThreadIds.has(byStem.id);
    const id = rolloutIdFromPath(canonicalPath);
    if (!id) return false;
    if (codexStore.excludedThreadIds.has(id)) return true;
    const record = codexStore.threadsById.get(id);
    if (!record) return false;
    if (record.auxiliary) return true;
    if (record.rolloutPath && record.stem && record.stem !== stem) return true;
    return false;
  }
  private async collectTranscriptFiles(
    provider: ExternalProvider,
    signal: AbortSignal,
    codexStore?: CodexStoreSnapshot,
  ): Promise<Array<{ path: string; mtime: number }>> {
    if (!provider.format) return [];
    const byStem = new Map<string, { path: string; mtime: number }>();
    const canonicalSessionRoots = await Promise.all(
      provider.sessionRoots.map(async root => ({ root, canonical: await realpath(root).catch(() => resolve(root)) })),
    );
    const walk = async (root: string, path: string, depth: number): Promise<void> => {
      const entries = (await names(path)).reverse();
      for (const name of entries) {
        checkCancelled(signal);
        if (byStem.size >= MAX_SCANNED_TRANSCRIPT_FILES) break;
        if (name === 'subagents') continue;
        const child = join(path, name);
        try {
          const canonical = await withinSource(child, root);
          const info = await stat(canonical);
          if (info.isDirectory() && depth < provider.maxDepth) await walk(root, canonical, depth + 1);
          else if (info.isFile() && isSupportedTranscriptFile(name)) {
            if (provider.id === 'codex' && this.isCodexExcludedFile(canonical, codexStore)) continue;
            const stem = transcriptStem(canonical);
            const existing = byStem.get(stem);
            // Prefer uncompressed .jsonl when both .jsonl and .jsonl.zst exist for the same rollout.
            if (!existing || (existing.path.endsWith('.jsonl.zst') && canonical.endsWith('.jsonl'))) {
              byStem.set(stem, { path: canonical, mtime: info.mtimeMs });
            }
          }
        } catch { checkCancelled(signal); }
      }
    };
    for (const root of provider.sessionRoots) if (await directory(root)) await walk(root, root, 0);

    if (provider.id === 'codex' && codexStore) {
      for (const record of codexStore.threadsById.values()) {
        checkCancelled(signal);
        if (record.auxiliary || !record.rolloutPath || !isSupportedTranscriptFile(record.rolloutPath)) continue;
        const ownerRoot = canonicalSessionRoots.find(
          entry => pathInside(resolve(record.rolloutPath!), resolve(entry.root)) || pathInside(resolve(record.rolloutPath!), entry.canonical),
        )?.root;
        if (!ownerRoot) continue;
        try {
          const canonical = await withinSource(record.rolloutPath, ownerRoot);
          const stem = transcriptStem(canonical);
          const existing = byStem.get(stem);
          if (existing && (!existing.path.endsWith('.jsonl.zst') || canonical.endsWith('.jsonl.zst'))) continue;
          const info = await stat(canonical);
          if (info.isFile()) byStem.set(stem, { path: canonical, mtime: info.mtimeMs });
        } catch { checkCancelled(signal); }
      }
    }

    if (provider.id === 'codex') {
      const byThreadId = new Map<string, { stem: string; entry: { path: string; mtime: number } }>();
      for (const [stem, entry] of byStem.entries()) {
        const id = rolloutIdFromPath(entry.path);
        if (!id) continue;
        const prior = byThreadId.get(id);
        if (!prior) {
          byThreadId.set(id, { stem, entry });
          continue;
        }
        const preferredStem = codexStore?.threadsById.get(id)?.stem;
        const keepCurrent = preferredStem
          ? stem === preferredStem
          : (prior.stem === preferredStem ? false : entry.mtime >= prior.entry.mtime);
        if (keepCurrent) {
          byStem.delete(prior.stem);
          byThreadId.set(id, { stem, entry });
        } else {
          byStem.delete(stem);
        }
      }
    }

    return [...byStem.values()];
  }
  async detectRoot(
    provider: ExternalProvider,
    cwd: string | undefined,
    signal: AbortSignal,
    codexStore?: CodexStoreSnapshot,
  ): Promise<JsonObject[]> {
    const result: JsonObject[] = [];
    const mcp = await this.mcpSource(provider, cwd, signal);
    const servers = Object.keys(mcp.servers);
    if (servers.length) result.push(this.item(provider, 'MCP_SERVER_CONFIG', 'Migrate ' + provider.name + ' MCP servers from ' + mcp.path, cwd, { mcpServers: named(servers) }));
    const skills = await this.listedSkills(provider, cwd, signal);
    if (skills.length) result.push(this.item(provider, 'SKILLS', 'Migrate ' + provider.name + ' skills', cwd, { skills: named(skills) }));
    const cron = await discoverExternalCronTasks(provider, {
      home: this.options.home,
      configRoot: this.options.configRoot,
      providers: this.providers,
      cwd,
      now: (this.options.now ?? Date.now)(),
      existingTasks: this.options.existingCronTasks?.(),
      codexStore,
    }, signal);
    if (cron.tasks.length) {
      result.push(this.item(provider, 'CRON_TASKS', 'Migrate scheduled tasks from ' + provider.name, cwd, {
        cronTasks: cron.tasks.slice(0, 80).map(task => ({
          id: task.id,
          name: task.name,
          schedule: task.schedule,
          ...(task.timezone ? { timezone: task.timezone } : {}),
          enabled: task.enabled,
          ...(task.workdir ? { workdir: task.workdir } : {}),
        })),
      }));
    }
    return result;
  }
  private isAgeExemptCodexFile(filePath: string, codexStore: CodexStoreSnapshot | undefined, canonicalArchivedRoot: string): boolean {
    if (pathInside(filePath, canonicalArchivedRoot)) return true;
    if (!codexStore) return false;
    const byStem = codexStore.threadsByStem.get(transcriptStem(filePath));
    if (byStem && !byStem.auxiliary) return true;
    const id = rolloutIdFromPath(filePath);
    if (!id) return false;
    const byId = codexStore.threadsById.get(id);
    return Boolean(byId && !byId.auxiliary);
  }
  async recentSessions(
    provider: ExternalProvider,
    signal: AbortSignal,
    filesOverride?: Array<{ path: string; mtime: number }>,
    codexStoreOverride?: CodexStoreSnapshot,
  ): Promise<JsonObject[]> {
    if (!provider.format) return [];
    const codexStore = provider.id === 'codex'
      ? (codexStoreOverride ?? await loadCodexStoreSnapshot(this.options.home, this.options.configRoot, this.providers, signal))
      : undefined;
    const canonicalArchivedRoot = provider.id === 'codex'
      ? await realpath(join(this.options.home, '.codex/archived_sessions')).catch(() => resolve(this.options.home, '.codex/archived_sessions'))
      : '';
    const titles = await sourceTitles(provider, this.options.home, signal, codexStore);
    const ledgerRows = await loadImportLedger(this.options.configRoot);
    const states = sourceStates(ledgerRows);
    const files = filesOverride ?? await this.collectTranscriptFiles(provider, signal, codexStore);
    const now = (this.options.now ?? Date.now)();
    // Sources whose recorded import already matches the current file state are not offered again.
    const candidates = files
      .filter(file => {
        if (provider.id === 'codex' && this.isAgeExemptCodexFile(file.path, codexStore, canonicalArchivedRoot)) return true;
        return provider.maxAgeMs === undefined || !file.mtime || now - file.mtime <= provider.maxAgeMs;
      })
      .filter(file => {
        const state = states.get(file.path);
        return !(state && (state.sourceModifiedAtMs === file.mtime || (state.sourceModifiedAtMs === undefined && file.mtime <= state.importedAtMs)));
      })
      .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path))
      .slice(0, MAX_RECENT_CANDIDATES);

    const summaries: ExternalTranscriptSummary[] = [];
    const knownProjects = this.options.knownProjects?.();
    for (const file of candidates) {
      try {
        checkCancelled(signal);
        const ageExempt = provider.id === 'codex' && this.isAgeExemptCodexFile(file.path, codexStore, canonicalArchivedRoot);
        if (provider.format === 'codex-jsonl' && !states.has(file.path)) {
          const summary = await summarizeCodexTranscriptForDetect(
            provider,
            file.path,
            { ...this.options, providers: this.providers, knownProjects, titles, codexStore },
            signal,
          );
          if (!summary) continue;
          if (!ageExempt && provider.maxAgeMs !== undefined && now - summary.latestTimestampMs > provider.maxAgeMs) continue;
          summaries.push(summary);
        } else {
          const parsed = await readExternalTranscript(
            provider,
            file.path,
            { ...this.options, providers: this.providers, knownProjects, titles, codexStore },
            signal,
          );
          if (!ageExempt && provider.maxAgeMs !== undefined && now - parsed.latestTimestampMs > provider.maxAgeMs) continue;
          if (states.has(parsed.path)) {
            if (ledgerRows.some(row => row.source_path === parsed.path && row.content_sha256 === parsed.contentSha256)) {
              await refreshImportedSource(this.options.configRoot, parsed.path, parsed.contentSha256, file.mtime);
              continue;
            }
          }
          summaries.push(parsed);
        }
        if (summaries.length >= MAX_RECENT_SUMMARIES) break;
      } catch { checkCancelled(signal); }
    }
    return summaries
      .sort((a, b) => b.latestTimestampMs - a.latestTimestampMs || a.path.localeCompare(b.path))
      .slice(0, MAX_RECENT_SUMMARIES)
      .map(parsed => ({
        path: parsed.path,
        ...(parsed.project ? { cwd: parsed.project } : {}),
        ...(parsed.sourceCwd ? { sourceCwd: parsed.sourceCwd } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
      }));
  }
  async projectSessions(
    provider: ExternalProvider,
    projectRoot: string,
    signal: AbortSignal,
    filesOverride?: Array<{ path: string; mtime: number }>,
    codexStoreOverride?: CodexStoreSnapshot,
  ): Promise<JsonObject[]> {
    if (!provider.format) return [];
    const canonicalRoot = await realpath(projectRoot).catch(() => resolve(projectRoot));
    const codexStore = provider.id === 'codex'
      ? (codexStoreOverride ?? await loadCodexStoreSnapshot(this.options.home, this.options.configRoot, this.providers, signal))
      : undefined;
    const titles = await sourceTitles(provider, this.options.home, signal, codexStore);
    const ledgerRows = await loadImportLedger(this.options.configRoot);
    const states = sourceStates(ledgerRows);
    const files = (filesOverride ?? await this.collectTranscriptFiles(provider, signal, codexStore))
      .filter(file => {
        const state = states.get(file.path);
        return !(state && (state.sourceModifiedAtMs === file.mtime || (state.sourceModifiedAtMs === undefined && file.mtime <= state.importedAtMs)));
      })
      .sort((a, b) => b.mtime - a.mtime || a.path.localeCompare(b.path));
    const summaries: ExternalTranscriptSummary[] = [];
    const knownProjects = unique([...(this.options.knownProjects?.() ?? []), projectRoot]);
    for (const file of files) {
      checkCancelled(signal);
      if (summaries.length >= MAX_PROJECT_SUMMARIES) break;
      const header = await peekExternalTranscriptHeader(provider, file.path, signal, codexStore);
      if (!header || header.auxiliary || !header.sourceCwd) continue;
      const canonicalSourceCwd = await realpath(header.sourceCwd).catch(() => resolve(header.sourceCwd!));
      if (!pathInside(canonicalSourceCwd, canonicalRoot)) continue;
      try {
        if (provider.format === 'codex-jsonl' && !states.has(file.path)) {
          const summary = await summarizeCodexTranscriptForDetect(
            provider,
            file.path,
            { ...this.options, providers: this.providers, knownProjects, titles, codexStore },
            signal,
          );
          if (!summary) continue;
          const matchCandidate = summary.project ?? summary.sourceCwd;
          if (!matchCandidate) continue;
          const parsedCanonicalCwd = await realpath(matchCandidate).catch(() => resolve(matchCandidate));
          if (!pathInside(parsedCanonicalCwd, canonicalRoot)) continue;
          summaries.push(summary);
        } else {
          const parsed = await readExternalTranscript(
            provider,
            file.path,
            { ...this.options, providers: this.providers, knownProjects, titles, codexStore },
            signal,
          );
          const matchCandidate = parsed.project ?? parsed.sourceCwd;
          if (!matchCandidate) continue;
          const parsedCanonicalCwd = await realpath(matchCandidate).catch(() => resolve(matchCandidate));
          if (!pathInside(parsedCanonicalCwd, canonicalRoot)) continue;
          if (states.has(parsed.path)) {
            if (ledgerRows.some(row => row.source_path === parsed.path && row.content_sha256 === parsed.contentSha256)) {
              await refreshImportedSource(this.options.configRoot, parsed.path, parsed.contentSha256, file.mtime);
              continue;
            }
          }
          summaries.push(parsed);
        }
      } catch { checkCancelled(signal); }
    }
    return summaries
      .sort((a, b) => b.latestTimestampMs - a.latestTimestampMs || a.path.localeCompare(b.path))
      .slice(0, MAX_PROJECT_SUMMARIES)
      .map(parsed => ({
        path: parsed.path,
        cwd: parsed.project ?? projectRoot,
        ...(parsed.sourceCwd ? { sourceCwd: parsed.sourceCwd } : {}),
        ...(parsed.title ? { title: parsed.title } : {}),
      }));
  }
  async detect(payload: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const items: JsonObject[] = [], unsupported: string[] = [];
    this.approvedProjects.clear();
    const registered = unique(this.options.knownProjects?.() ?? []);
    const hasCodex = this.providers.some(provider => provider.id === 'codex');
    const codexStore = hasCodex
      ? await loadCodexStoreSnapshot(this.options.home, this.options.configRoot, this.providers, signal)
      : undefined;
    const filesByProvider = new Map<string, Array<{ path: string; mtime: number }>>();
    const getFiles = async (provider: ExternalProvider): Promise<Array<{ path: string; mtime: number }>> => {
      let cached = filesByProvider.get(provider.id);
      if (!cached) {
        cached = await this.collectTranscriptFiles(provider, signal, provider.id === 'codex' ? codexStore : undefined);
        filesByProvider.set(provider.id, cached);
      }
      return cached;
    };

    for (const provider of this.providers) {
      checkCancelled(signal);
      const storeForProvider = provider.id === 'codex' ? codexStore : undefined;
      const sessions = payload.includeHome === false
        ? []
        : await this.recentSessions(provider, signal, await getFiles(provider), storeForProvider);
      if (payload.includeHome !== false) {
        items.push(...await this.detectRoot(provider, undefined, signal, storeForProvider));
        if (provider.id === 'codex') {
          const savedProjects = await discoverCodexSavedProjects(
            this.options.home,
            this.options.configRoot,
            this.providers,
            registered,
            signal,
            codexStore,
          );
          for (const savedRoot of savedProjects) this.approvedProjects.add(savedRoot);
          if (savedProjects.length) {
            items.push(this.item(provider, 'PROJECTS', 'Use existing ' + provider.name + ' project folders', undefined, { projectRoots: savedProjects }));
          }
        }
        if (sessions.length) items.push(this.item(provider, 'SESSIONS', 'Migrate recent chat sessions from ' + provider.name, undefined, { sessions }));
      }
      const roots = unique([...registered, ...sessions.map(session => string(session.sourceCwd)).filter(root => registered.some(project => pathInside(root, project)))]);
      for (const raw of roots) {
        const root = await directory(raw); if (!root) continue;
        this.approvedProjects.add(root);
        items.push(...await this.detectRoot(provider, root, signal, storeForProvider));
      }
    }

    const coveredGlobalSessionPaths = new Set<string>(
      items
        .filter(item => item.itemType === 'SESSIONS' && item.cwd === null)
        .flatMap(item => (Array.isArray(object(item.details).sessions) ? (object(item.details).sessions as JsonObject[]) : []).map(row => string(row.path))),
    );

    for (const raw of Array.isArray(payload.workspaceRoots) ? payload.workspaceRoots : []) {
      if (typeof raw !== 'string') continue;
      const root = await directory(raw); if (!root) { unsupported.push(raw); continue; }
      this.approvedProjects.add(root);
      for (const provider of this.providers) {
        checkCancelled(signal);
        const storeForProvider = provider.id === 'codex' ? codexStore : undefined;
        const sourceItems = await this.detectRoot(provider, root, signal, storeForProvider);
        const scopedSessions = (await this.projectSessions(provider, root, signal, await getFiles(provider), storeForProvider))
          .filter(session => !coveredGlobalSessionPaths.has(string(session.path)));
        if (scopedSessions.length) {
          sourceItems.push(this.item(provider, 'SESSIONS', 'Migrate chat sessions for this project from ' + provider.name, root, { sessions: scopedSessions }));
        }
        items.push(...sourceItems);
        if (!sourceItems.length) continue;
        const registeredAncestor = registered.some(project => pathInside(root, project));
        const existing = items.some(item => item.providerId === provider.id && item.itemType === 'PROJECTS' && (object(item.details).projectRoots as Json[]).includes(root));
        if (!registeredAncestor && !existing) items.push(this.item(provider, 'PROJECTS', 'Use existing ' + provider.name + ' project folders', root, { projectRoots: [root] }));
      }
    }
    const seen = new Set<string>(), deduped = items.filter(item => {
      const key = JSON.stringify({ providerId: item.providerId, itemType: item.itemType, cwd: item.cwd, details: item.details });
      if (seen.has(key)) return false; seen.add(key); return true;
    });
    return { items: deduped, providers: this.providers.flatMap(provider => {
      const count = deduped.filter(item => item.providerId === provider.id).length;
      return count ? [{ id: provider.id, name: provider.name, accent: provider.accent, itemCount: count }] : [];
    }), unsupportedProjects: unsupported };
  }
}
