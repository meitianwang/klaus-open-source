import { resolve } from 'node:path';
import { isAntigravityHarnessAlias, isAntigravityPlaceholder, pickAntigravityModelMetadata } from '../../../shared/antigravity-model-catalog';
import { visibleAntigravityModelOptions } from '../../../shared/antigravity-presentation';
import { isKiroRoutingAlias, pickKiroModelMetadata } from '../../../shared/kiro-model-catalog';
import { pickFastModeMetadata } from '../../../shared/model-fast-mode';
import type { Json } from '../../ipc/contract';
import { isHiddenBuiltinSlashCommand } from '../../../contracts/slash-command-visibility';
import { object, string, type JsonObject } from '../service-types';
import { FOLLOW_UP_MODE_KEY } from './follow-ups';
import { COMPOSER_PREDICTIONS_ACCEPTED_KEY, COMPOSER_PREDICTIONS_ENABLED_KEY } from '../composer-predictions';
import { NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, isBotTaskSessionDuplicateNotificationEnabled } from '../../../shared/notification-preferences';
import { MOBILE_AUTH_MODES, MOBILE_FEATURES, nonempty, optionText, pathBase, type MobileCall } from './protocol';
import { modelOptionForValue, modelOptionHasValue, modelOptionsForValue, pickCursorModelMetadata } from '../../../shared/cursor-model-catalog';

const rows = (value: unknown): JsonObject[] => Array.isArray(value) ? value.map(object) : [];

export function isBotInternalPath(dirPath: string | null | undefined, configRoot?: string | null): boolean {
  if (!dirPath || typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed) return false;
  if (configRoot && configRoot.trim()) {
    const botsRoot = resolve(configRoot, 'bots');
    const resolved = resolve(trimmed);
    if (resolved === botsRoot || resolved.startsWith(`${botsRoot}/`) || resolved.startsWith(`${botsRoot}\\`)) {
      return true;
    }
  }
  return /(?:^|[\\/])\.klaus[\\/]bots(?:[\\/]|$)/u.test(trimmed);
}

export function isBotInternalSessionRow(row: JsonObject, configRoot?: string | null): boolean {
  if (string(row.threadSource) === 'bot') return true;
  const role = string(row.botRole);
  if (role === 'home' || role === 'group-member' || role === 'look-around' || role === 'tidy-up' || role === 'followup-check' || role === 'proactive-watch') return true;
  const candidatePath = nonempty(row.projectRoot) ?? nonempty(row.workdir);
  return isBotInternalPath(candidatePath, configRoot);
}

export function projectRows(sessions: JsonObject[], workspace: JsonObject, configRoot?: string | null): JsonObject[] {
  const projects = new Map<string, JsonObject>();
  const registeredOrder: string[] = [];
  for (const row of rows(workspace.roots)) {
    const path = nonempty(row.path); if (!path || isBotInternalPath(path, configRoot)) continue;
    if (!projects.has(path)) registeredOrder.push(path);
    projects.set(path, { workdir: path, label: optionText(row.label) || pathBase(path), updatedAt: integer(row.updatedAt), conversationCount: integer(row.conversationCount) });
  }
  for (const row of sessions) {
    if (isBotInternalSessionRow(row, configRoot)) continue;
    // A session belongs to its ORIGIN project, not to the directory it runs in. Worktree sessions
    // carry `projectRoot` (`sessions/service.ts:1828`); keying them by `workdir` gave every worktree
    // its own phantom project on the phone, and made "new chat in project" impossible for the real
    // project. Worktree directories are never project identities.
    const path = nonempty(row.projectRoot) ?? nonempty(row.workdir); if (!path || nonempty(row.workspaceId)) continue;
    const entry = projects.get(path);
    if (entry) { entry.updatedAt = Math.max(integer(entry.updatedAt), integer(row.updatedAt)); entry.conversationCount = integer(entry.conversationCount) + 1; }
    else projects.set(path, { workdir: path, label: nonempty(object(workspace.labels)[path]) || pathBase(path), updatedAt: integer(row.updatedAt), conversationCount: 1 });
  }
  const rank = new Map(registeredOrder.map((path, index) => [path, index]));
  return [...projects.values()].sort((a, b) => {
    const ar = rank.get(string(a.workdir)), br = rank.get(string(b.workdir));
    if (ar !== undefined && br !== undefined) return ar - br;
    if (ar !== undefined) return -1;
    if (br !== undefined) return 1;
    return string(a.label).localeCompare(string(b.label)) || string(a.workdir).localeCompare(string(b.workdir));
  });
}
/**
 * Multi-folder workspace groups (`workspaces:list`), the identity the desktop sidebar shows for
 * sessions bound to a workspace. `projectRows` deliberately skips those sessions, so without this
 * projection a phone never sees the group — nor the conversations inside it — at all.
 */
export function projectWorkspaceGroups(sessions: JsonObject[], groups: JsonObject[], sidebarOrder?: unknown): JsonObject[] {
  const out = new Map<string, JsonObject>();
  const naturalOrder: string[] = [];
  for (const group of groups) {
    const id = nonempty(group.id); if (!id) continue;
    const roots = (Array.isArray(group.roots) ? group.roots : []).map(nonempty).filter((root): root is string => root !== null);
    if (!roots.length) continue;
    if (!out.has(id)) naturalOrder.push(id);
    out.set(id, { id, name: optionText(group.name) || pathBase(roots[0]!), roots, updatedAt: 0, conversationCount: 0 });
  }
  for (const row of sessions) {
    const id = nonempty(row.workspaceId); if (!id) continue;
    const entry = out.get(id); if (!entry) continue;
    entry.updatedAt = Math.max(integer(entry.updatedAt), integer(row.updatedAt));
    entry.conversationCount = integer(entry.conversationCount) + 1;
  }
  const dragged = (Array.isArray(sidebarOrder) ? sidebarOrder : [])
    .map(key => typeof key === 'string' && key.startsWith('ws:') ? key.slice(3) : null)
    .filter((id): id is string => id !== null && out.has(id));
  const draggedRank = new Map(dragged.map((id, index) => [id, index]));
  const naturalRank = new Map(naturalOrder.map((id, index) => [id, index]));
  return [...out.values()].sort((a, b) => {
    const da = draggedRank.get(string(a.id)), db = draggedRank.get(string(b.id));
    if (da !== undefined && db !== undefined) return da - db;
    if (da !== undefined) return -1;
    if (db !== undefined) return 1;
    return (naturalRank.get(string(a.id)) ?? 0) - (naturalRank.get(string(b.id)) ?? 0);
  });
}
function integer(value: unknown): number { return typeof value === 'number' && Number.isSafeInteger(value) ? value : 0; }
function stringsOf(value: unknown): string[] { return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : []; }
export function normalizeCommands(value: Json): JsonObject[] {
  const seen = new Set<string>(), commands: JsonObject[] = [];
  for (const raw of rows(value)) {
    const name = string(raw.name).trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_:-]*$/u.test(name) || seen.has(name)) continue;
    seen.add(name); const command: JsonObject = { name };
    for (const key of ['displayName', 'description', 'argumentHint', 'source', 'type']) {
      const text = optionText(raw[key]); if (text) command[key] = text;
    }
    commands.push(command); if (commands.length === 200) break;
  }
  return commands.sort((a, b) => string(a.name).localeCompare(string(b.name)));
}
function commandGroup(command: JsonObject): string {
  const source = string(command.source).toLowerCase(), type = string(command.type).toLowerCase();
  for (const [key, group] of [['skill', 'skills'], ['plugin', 'plugins'], ['mcp', 'mcp']] as const) {
    if (source.includes(key) || type.includes(key) || (key === 'mcp' && string(command.name).toLowerCase().includes(key))) return group;
  }
  return 'slash';
}
export function composerMenu(commands: JsonObject[], runtime: JsonObject): JsonObject {
  const grouped = (group: string): string[] => commands.filter(row => commandGroup(row) === group).map(row => string(row.name));
  const group = (id: string, title: string, subtitle: string, icon: string): JsonObject => {
    let names = grouped(id); if (id === 'slash' && !names.length) names = commands.map(row => string(row.name));
    return { id, kind: 'command_group', title, subtitle, icon, enabled: !!names.length, count: names.length, commandNames: names };
  };
  const styleCount = rows(runtime.outputStyleOptions).length;
  return { items: [
    { id: 'image', kind: 'attachment', title: 'Image', subtitle: 'Add an image to the current desktop conversation.', icon: 'photo', enabled: true },
    { id: 'file', kind: 'attachment', title: 'Add File', subtitle: 'Send a local file to the desktop composer.', icon: 'paperclip', enabled: true },
    group('skills', 'Skills', 'Run desktop skills exposed for remote control.', 'sparkles'),
    group('plugins', 'Plugins', 'Run desktop plugin commands exposed for remote control.', 'shippingbox'),
    group('mcp', 'MCP', 'Use desktop MCP command entry points.', 'square.grid.2x2'),
    group('slash', 'Slash Commands', 'Insert desktop-approved slash commands.', 'slash.circle'),
    { id: 'style', kind: 'desktop_managed', title: 'Use Style', subtitle: 'Change the desktop response style.', icon: 'paintbrush', enabled: styleCount > 0, count: styleCount, desktopManaged: true },
  ] };
}
export class MobileProjection {
  constructor(
    private readonly call: MobileCall,
    private readonly active: () => string | undefined,
    private readonly working: ReadonlySet<string>,
    private readonly awaiting: ReadonlySet<string>,
    private readonly catalogRows?: () => Promise<JsonObject[]>,
    private readonly unread: ReadonlySet<string> = new Set(),
    private readonly awaitingInput: ReadonlySet<string> = new Set(),
    private readonly configRoot?: string,
    private readonly resolveMissingCatalogRows?: (ids: string[]) => Promise<JsonObject[]>,
  ) {}
  async sessions(): Promise<JsonObject[]> {
    let rawRows = this.catalogRows ? await this.catalogRows() : rows(await this.call('session:list'));
    if (this.catalogRows && this.resolveMissingCatalogRows) {
      const present = new Set(rawRows.map(row => string(row.id)).filter(Boolean));
      const attentionIds = new Set<string>([
        ...this.working,
        ...this.awaiting,
        ...this.awaitingInput,
        ...this.unread,
      ]);
      const missing = [...attentionIds].filter(id => id && !present.has(id));
      if (missing.length > 0) {
        const extra = await this.resolveMissingCatalogRows(missing);
        for (const row of extra) {
          const id = string(row.id);
          if (id && !present.has(id)) {
            present.add(id);
            rawRows = [...rawRows, row];
          }
        }
      }
    }
    return rawRows
      .filter(row => {
        const role = string(row.botRole);
        return role !== 'look-around' && role !== 'tidy-up' && role !== 'group-member' && role !== 'followup-check' && role !== 'proactive-watch';
      })
      .map(row => ({ ...row, isWorking: this.working.has(string(row.id)) }));
  }
  async workspace(): Promise<JsonObject> { try { return object(await this.call('projects:list')); } catch { return {}; } }
  async workspaceGroups(): Promise<JsonObject[]> {
    try { return rows(object(await this.call('workspaces:list')).workspaces); } catch { return []; }
  }
  activeFor(sessions: JsonObject[]): string | null {
    const tracked = this.active();
    if (tracked && sessions.some(row => row.id === tracked)) return tracked;
    const regular = sessions.find(row => !isBotInternalSessionRow(row, this.configRoot));
    return nonempty(regular?.id) ?? nonempty(sessions[0]?.id);
  }
  private async authMode(): Promise<string> {
    let mode: Json; try { mode = await this.call('settings:kv:get', { key: 'auth_mode' }); } catch { mode = null; }
    return MOBILE_AUTH_MODES.includes(string(mode)) ? string(mode) : 'custom';
  }
  async desktopState(sessions?: JsonObject[]): Promise<JsonObject> {
    sessions ??= await this.sessions(); const id = this.activeFor(sessions), workspace = await this.workspace();
    const groups = await this.workspaceGroups();
    return { activeSessionId: id, activeWorkdir: nonempty(sessions.find(row => row.id === id)?.workdir) || nonempty(workspace.activeRoot),
      runningSessionIds: sessions.filter(row => row.isWorking === true).map(row => row.id!),
      awaitingInteractionSessionIds: sessions.map(row => string(row.id)).filter(id => id && this.awaiting.has(id)),
      awaitingInputSessionIds: sessions.map(row => string(row.id)).filter(id => id && this.awaitingInput.has(id)),
      unreadSessionIds: sessions.filter(row => row.isWorking !== true).map(row => string(row.id)).filter(id => id && this.unread.has(id)),
      projects: projectRows(sessions, workspace, this.configRoot),
      workspaces: projectWorkspaceGroups(sessions, groups, workspace.sidebarOrder),
      ...(Array.isArray(workspace.sidebarOrder) ? { sidebarOrder: stringsOf(workspace.sidebarOrder) } : {}),
      authMode: await this.authMode() };
  }
  async commands(sessionId: string | null | undefined = this.active()): Promise<JsonObject[]> {
    // The phone has no manual compaction surface: context management is the
    // engine's automatic job, so the CLI-only compaction row never reaches it.
    return normalizeCommands(await this.call('engine:slashCommands', { ...(sessionId ? { sessionId } : {}), remoteControl: true }))
      .filter(command => !isHiddenBuiltinSlashCommand(command, 'mobile'));
  }
  async runtimeConfig(sessionId?: string | null): Promise<JsonObject> {
    const id = sessionId === undefined ? this.activeFor(await this.sessions()) : sessionId;
    const main = object(await this.call('session:get-main-model', id ? { sessionId: id } : {}));
    // Per-conversation like the model: reading the global default here would show
    // the phone a level the conversation it is displaying is not running with.
    const thinking = object(await this.call('session:get-thinking-level', id ? { sessionId: id } : {}));
    const fast = object(await this.call('session:get-fast-mode', id ? { sessionId: id } : {}));
    const styles = await this.outputStyles(), cursor = main.source === 'cursor' || string(main.mode).startsWith('cursor:');
    const kiro = main.source === 'kiro' || string(main.mode).startsWith('kiro:');
    type ProjectedModelOption = JsonObject & { value: string; inRecommendedSort?: boolean };
    const options: ProjectedModelOption[] = cursor || kiro ? [] : [{ value: 'auto', label: 'Auto' }], seen = new Set(options.map(option => string(option.value)));
    for (const channel of ['session:get-main-model-options', 'session:get-custom-main-model-options']) {
      const answer = object(await this.call(channel, {}));
      for (const row of rows(answer.options)) {
        const value = nonempty(row.value); if (!value || seen.has(value)) continue;
        if ((kiro && value === 'auto') || value.startsWith('kiro:') && isKiroRoutingAlias(value)
          || value.startsWith('antigravity:') && (isAntigravityHarnessAlias(value) || isAntigravityPlaceholder(value))) continue;
        seen.add(value); const option: ProjectedModelOption = { value, label: optionText(row.label) || value };
        const description = optionText(row.description); if (description) option.description = description;
        if (value.startsWith('antigravity:') && row.inRecommendedSort === true) option.inRecommendedSort = true;
        Object.assign(option, pickCursorModelMetadata(row), pickAntigravityModelMetadata(row), pickKiroModelMetadata(row), pickFastModeMetadata(row));
        options.push(option);
      }
    }
    const selectedMode = string(main.mode);
    const projectedOptions = modelOptionsForValue(options, selectedMode);
    const visibleOptions = visibleAntigravityModelOptions(projectedOptions);
    if (selectedMode.startsWith('antigravity:') && !visibleOptions.some(row => row.value === selectedMode || modelOptionHasValue(row, selectedMode))) {
      const current = modelOptionForValue(projectedOptions, selectedMode);
      if (current) visibleOptions.push(current);
    }
    const mainModelOptions: JsonObject[] = visibleOptions.map(row => {
      if (!Object.hasOwn(row, 'inRecommendedSort')) return row;
      const { inRecommendedSort: _, ...clean } = row;
      return clean;
    });
    const mode = await this.call('settings:kv:get', { key: FOLLOW_UP_MODE_KEY });
    const predictionsRaw = await this.call('settings:kv:get', { key: COMPOSER_PREDICTIONS_ENABLED_KEY });
    const predictionsAcceptedRaw = await this.call('settings:kv:get', { key: COMPOSER_PREDICTIONS_ACCEPTED_KEY });
    const botTaskSessionNotificationsRaw = await this.call('settings:kv:get', { key: NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY });
    const composerPredictionsEnabled = predictionsRaw !== 'off' && predictionsRaw !== 'false' && predictionsRaw !== '0';
    const composerPredictionsAccepted = predictionsAcceptedRaw === 'on' || predictionsAcceptedRaw === 'true' || predictionsAcceptedRaw === '1';
    const botTaskSessionNotificationsEnabled = isBotTaskSessionDuplicateNotificationEnabled(botTaskSessionNotificationsRaw);
    return { followUpMode: mode === 'steer' ? 'steer' : 'queue', composerPredictionsEnabled, composerPredictionsAccepted, botTaskSessionNotificationsEnabled, mainModel: nonempty(main.mode), thinkingLevel: nonempty(thinking.level), fastMode: fast.enabled === true, fastModeSupported: fast.supported === true,
      ...(fast.billing === 'extraCredits' ? { fastModeBilling: 'extraCredits' } : {}), authMode: await this.authMode(), outputStyle: styles.current,
      mainModelOptions, authModeOptions: MOBILE_AUTH_MODES.map(value => ({ value, label: ({ subscription: 'Claude Subscription', custom: 'Custom', codex: 'Codex', cursor: 'Cursor', qoder: 'Qoder', qwenwork: 'QwenWork', workbuddy: 'WorkBuddy', antigravity: 'Antigravity', gemini: 'Gemini API Key', trae: 'TRAE CN', kiro: 'Kiro', kimi: 'Kimi', bailian: 'Bailian Token Plan', minimax: 'MiniMax M Plan', zhipu: 'Zhipu Coding Plan', ark: 'Ark Coding Plan' } as Record<string, string>)[value] ?? value })), outputStyleOptions: styles.options };
  }
  private async outputStyles(): Promise<{ current: string | null; options: JsonObject[] }> {
    let answer: JsonObject; try { answer = object(await this.call('settings:output-styles:list', {})); } catch { return { current: null, options: [] }; }
    const defaultStyle = optionText(answer.defaultStyle) || 'default', current = optionText(answer.current) || defaultStyle, seen = new Set<string>();
    const options: JsonObject[] = [];
    for (const row of rows(answer.styles)) {
      const value = optionText(row.id); if (!value || seen.has(value)) continue;
      seen.add(value); const option: JsonObject = { value, label: value === defaultStyle ? 'Normal' : optionText(row.name) || value, active: row.active === true || value === current, isDefault: row.isDefault === true || value === defaultStyle };
      for (const key of ['description', 'source']) { const text = optionText(row[key]); if (text) option[key] = text; }
      options.push(option);
    }
    const rank = (row: JsonObject): number => row.value === defaultStyle || row.isDefault === true ? 0 : row.value === 'Learning' ? 1 : row.value === 'Explanatory' ? 2 : row.value === 'Academic' ? 3 : row.source === 'builtin' ? 4 : row.source === 'plugin' ? 5 : 6;
    options.sort((a, b) => rank(a) - rank(b) || string(a.label).toLowerCase().localeCompare(string(b.label).toLowerCase()));
    return { current, options };
  }
  async bootstrap(catalog = false, metadataOnly = false): Promise<JsonObject> {
    const sessions = await this.sessions(), activeSessionId = this.activeFor(sessions), desktopState = await this.desktopState(sessions);
    if (metadataOnly) return { protocolVersion: 3, features: { ...MOBILE_FEATURES, ...(catalog ? { catalogSync: 1 } : {}) }, sessions: catalog ? [] : sessions, activeSessionId, desktopState, projects: desktopState.projects! };
    const slashCommands = await this.commands(activeSessionId), runtimeConfig = await this.runtimeConfig(activeSessionId);
    return { protocolVersion: 3, features: { ...MOBILE_FEATURES, ...(catalog ? { catalogSync: 1 } : {}) }, sessions: catalog ? [] : sessions, activeSessionId, desktopState, projects: desktopState.projects!, runtimeConfig, slashCommands, composerAddMenu: composerMenu(slashCommands, runtimeConfig) };
  }
}
