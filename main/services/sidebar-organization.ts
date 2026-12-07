import { randomUUID } from 'node:crypto';
import {
  customSectionIdFromKey,
  customSectionKey,
  isCustomSectionKey,
  SIDEBAR_ORGANIZE_MODES,
  SIDEBAR_PREFERENCES_KEY,
  SIDEBAR_PROJECT_ORDER_CHANGED_KEY,
  SIDEBAR_SECTION_KEYS,
  SIDEBAR_SORT_MODES,
  type SidebarOrganizeMode,
  type SidebarSectionKey,
  type SidebarSortMode,
  type TopLevelSidebarSectionKey,
} from '../../contracts/sidebar-collapse';
import type { Json } from '../ipc/contract';
import { object, string, type JsonObject } from './service-types';
import { withSettingsDb, withSettingsTransaction } from './settings';
import type { WorkspaceStore } from './workspaces';

export interface StoredCustomSection {
  id: string;
  name: string;
  itemKeys: string[];
}

export interface StoredSidebarPreferences {
  mode: SidebarOrganizeMode;
  sortMode: SidebarSortMode;
  pinnedSortMode: 'manual' | 'updated_at';
  sectionOrder: TopLevelSidebarSectionKey[];
  projectListExpanded: boolean;
  connectionOrder: string[];
  customSections: StoredCustomSection[];
  pinnedProjectKeys: string[];
  pinnedThreadOrder: string[];
  recentThreadOrder: string[];
  projectThreadOrders: Record<string, string[]>;
}

const BUILTIN_SECTION_SET = new Set<string>(SIDEBAR_SECTION_KEYS);

function parseStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function reconcileKeys<T extends string>(stored: readonly T[], active: readonly T[], insertNewBefore?: T): T[] {
  const activeSet = new Set<string>(active);
  const kept: T[] = [];
  const seen = new Set<string>();
  for (const key of stored) {
    if (!activeSet.has(key) || seen.has(key)) continue;
    seen.add(key);
    kept.push(key);
  }
  const additions = active.filter(key => !seen.has(key));
  if (!additions.length) return kept;
  if (insertNewBefore) {
    const anchor = kept.indexOf(insertNewBefore);
    if (anchor >= 0) {
      return [...kept.slice(0, anchor), ...additions, ...kept.slice(anchor)];
    }
  }
  return [...kept, ...additions];
}

export function parseStoredSidebarPreferences(raw: unknown): StoredSidebarPreferences {
  const source = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const mode = typeof source.mode === 'string' && (SIDEBAR_ORGANIZE_MODES as readonly string[]).includes(source.mode)
    ? (source.mode as SidebarOrganizeMode)
    : 'project';
  const sortMode = typeof source.sortMode === 'string' && (SIDEBAR_SORT_MODES as readonly string[]).includes(source.sortMode)
    ? (source.sortMode as SidebarSortMode)
    : 'updated_at';
  const pinnedSortMode = source.pinnedSortMode === 'updated_at' ? 'updated_at' : 'manual';

  const customSections: StoredCustomSection[] = [];
  const seenSectionIds = new Set<string>();
  if (Array.isArray(source.customSections)) {
    for (const entry of source.customSections) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      const id = string(rec.id).trim();
      const name = string(rec.name).trim();
      if (!id || !name || seenSectionIds.has(id)) continue;
      seenSectionIds.add(id);
      customSections.push({
        id,
        name: name.slice(0, 120),
        itemKeys: parseStringList(rec.itemKeys).filter(token => token.startsWith('thread:') || token.startsWith('project:')),
      });
    }
  }

  const activeSectionKeys: TopLevelSidebarSectionKey[] = [
    ...SIDEBAR_SECTION_KEYS,
    ...customSections.map(section => customSectionKey(section.id)),
  ];
  const validSectionSet = new Set<string>(activeSectionKeys);
  const rawSectionOrder = parseStringList(source.sectionOrder).filter(
    (key): key is TopLevelSidebarSectionKey => validSectionSet.has(key),
  );
  const sectionOrder = reconcileKeys(rawSectionOrder, activeSectionKeys, 'projects');

  const projectThreadOrders: Record<string, string[]> = {};
  if (source.projectThreadOrders && typeof source.projectThreadOrders === 'object' && !Array.isArray(source.projectThreadOrders)) {
    for (const [key, list] of Object.entries(source.projectThreadOrders as Record<string, unknown>)) {
      const trimmed = key.trim();
      if (!trimmed) continue;
      const parsed = parseStringList(list);
      if (parsed.length) projectThreadOrders[trimmed] = parsed;
    }
  }

  return {
    mode,
    sortMode,
    pinnedSortMode,
    sectionOrder,
    projectListExpanded: source.projectListExpanded === true,
    connectionOrder: parseStringList(source.connectionOrder),
    customSections,
    pinnedProjectKeys: parseStringList(source.pinnedProjectKeys),
    pinnedThreadOrder: parseStringList(source.pinnedThreadOrder),
    recentThreadOrder: parseStringList(source.recentThreadOrder),
    projectThreadOrders,
  };
}

export function readSidebarPreferencesFromDb(configRoot: string): StoredSidebarPreferences {
  try {
    return withSettingsDb(configRoot, db => {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row.name)));
      if (!tables.has('settings')) return parseStoredSidebarPreferences(null);
      const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(SIDEBAR_PREFERENCES_KEY)?.value;
      if (typeof raw !== 'string') return parseStoredSidebarPreferences(null);
      try {
        return parseStoredSidebarPreferences(JSON.parse(raw));
      } catch {
        return parseStoredSidebarPreferences(null);
      }
    });
  } catch {
    return parseStoredSidebarPreferences(null);
  }
}

export function updateSidebarPreferencesInDb<T>(
  configRoot: string,
  mutator: (prefs: StoredSidebarPreferences) => { prefs: StoredSidebarPreferences; result: T },
): T {
  return withSettingsTransaction(configRoot, db => {
    db.exec('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    const raw = db.prepare('SELECT value FROM settings WHERE key = ?').get(SIDEBAR_PREFERENCES_KEY)?.value;
    let parsed: unknown = null;
    if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
    }
    const current = parseStoredSidebarPreferences(parsed);
    const { prefs, result } = mutator(current);
    const normalized = parseStoredSidebarPreferences(prefs);
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(SIDEBAR_PREFERENCES_KEY, JSON.stringify(normalized));
    return result;
  });
}

function insertBeforeOrPrepend(list: readonly string[], item: string, beforeItem?: string): string[] {
  const without = list.filter(entry => entry !== item);
  if (beforeItem) {
    const idx = without.indexOf(beforeItem);
    if (idx >= 0) {
      return [...without.slice(0, idx), item, ...without.slice(idx)];
    }
  }
  return [item, ...without];
}

export function decodeProjectReference(rawProjectId: string): { hostId: string; key: string; sidebarKey: string } {
  const trimmed = rawProjectId.trim();
  if (!trimmed) throw new Error('projectId must be a non-empty string.');
  if (trimmed.startsWith('[')) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(trimmed); } catch { parsed = null; }
    if (Array.isArray(parsed) && parsed.length === 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && parsed[0] && parsed[1]) {
      const hostId = parsed[0];
      const key = parsed[1];
      const sidebarKey = hostId === 'local'
        ? key
        : key.startsWith('ws:')
          ? `device:${hostId}:ws:${key.slice(3)}`
          : `device:${hostId}:project:${key}`;
      return { hostId, key, sidebarKey };
    }
  }
  if (trimmed.startsWith('device:')) {
    const parts = trimmed.split(':');
    if (parts.length >= 4 && parts[1] && (parts[2] === 'project' || parts[2] === 'ws')) {
      const hostId = parts[1];
      const rest = parts.slice(3).join(':');
      return {
        hostId,
        key: parts[2] === 'ws' ? `ws:${rest}` : rest,
        sidebarKey: trimmed,
      };
    }
  }
  return { hostId: 'local', key: trimmed, sidebarKey: trimmed };
}

function normalizeSectionToken(raw: string, customSections: readonly StoredCustomSection[]): TopLevelSidebarSectionKey {
  const trimmed = raw.trim();
  if (BUILTIN_SECTION_SET.has(trimmed)) return trimmed as SidebarSectionKey;
  if (isCustomSectionKey(trimmed)) {
    const id = customSectionIdFromKey(trimmed)!;
    if (!customSections.some(section => section.id === id)) {
      throw new Error(`Unknown sidebar section: ${trimmed}`);
    }
    return trimmed;
  }
  const byId = customSections.find(section => section.id === trimmed);
  if (byId) return customSectionKey(byId.id);
  const byName = customSections.find(section => section.name === trimmed);
  if (byName) return customSectionKey(byName.id);
  throw new Error(`Unknown sidebar section: ${trimmed}`);
}

function resolveCustomSectionId(raw: string, customSections: readonly StoredCustomSection[]): string {
  const trimmed = raw.trim();
  const candidate = isCustomSectionKey(trimmed) ? customSectionIdFromKey(trimmed)! : trimmed;
  const byId = customSections.find(section => section.id === candidate);
  if (byId) return byId.id;
  const byName = customSections.find(section => section.name === trimmed);
  if (byName) return byName.id;
  throw new Error(`Unknown custom sidebar section: ${trimmed}`);
}

export interface SidebarOrganizationController {
  snapshot(): StoredSidebarPreferences;
  moveThreadToProject(args: {
    threadId: string;
    projectId: string | null;
    hostId?: string;
    beforeThreadId?: string;
  }): Promise<JsonObject>;
  createSection(args: { name: string; afterSectionId?: string }): JsonObject;
  renameSection(args: { sectionId: string; name: string }): JsonObject;
  deleteSection(args: { sectionId: string }): JsonObject;
  moveThreadToSection(args: { threadId: string; sectionId: string | null; beforeThreadId?: string }): Promise<JsonObject>;
  moveProjectToSection(args: { projectId: string; sectionId: string | null; beforeItemId?: string }): JsonObject;
  reorderSection(args: { sectionId: string; itemIds: string[] }): JsonObject;
  reorderProjects(args: { projectIds: string[] }): JsonObject;
  reorderSections(args: { sectionIds: string[] }): JsonObject;
  updatePreferences(args: {
    grouping?: { mode: SidebarOrganizeMode };
    sorting?: { chats?: SidebarSortMode; pinned?: 'manual' | 'updated_at' };
  }): JsonObject;
}

export function createSidebarOrganizationController(deps: {
  configRoot: string;
  workspaces: WorkspaceStore;
  sessions: {
    listSessions(): Promise<Json[]>;
    setPinned(id: string, pinned: boolean): Promise<Json>;
  };
  onPreferencesChanged(key: string): void;
}): SidebarOrganizationController {
  const notifyPrefs = () => deps.onPreferencesChanged(SIDEBAR_PREFERENCES_KEY);
  const notifyProjectOrder = () => deps.onPreferencesChanged(SIDEBAR_PROJECT_ORDER_CHANGED_KEY);

  return {
    snapshot() {
      return readSidebarPreferencesFromDb(deps.configRoot);
    },

    async moveThreadToProject(args) {
      const hostId = args.hostId && args.hostId !== 'local' ? args.hostId : 'local';
      if (args.projectId === null) {
        if (hostId !== 'local') {
          throw new Error('Conversations on a remote computer cannot be made projectless. Move the conversation to another project on that computer instead.');
        }
        const rows = await deps.sessions.listSessions();
        const found = rows.map(object).find(row => row.id === args.threadId);
        const fallbackWorkdir = typeof found?.workdir === 'string' ? found.workdir : undefined;
        const moved = object(await deps.workspaces.moveSessionToProject({
          sessionId: args.threadId,
          targetProjectKey: null,
          fallbackWorkdir: fallbackWorkdir ?? null,
        }));
        if (moved.error !== undefined) throw new Error(string(moved.error));
        if (args.beforeThreadId) {
          updateSidebarPreferencesInDb(deps.configRoot, prefs => ({
            prefs: {
              ...prefs,
              recentThreadOrder: insertBeforeOrPrepend(prefs.recentThreadOrder, args.threadId, args.beforeThreadId),
            },
            result: null,
          }));
          notifyPrefs();
        }
        return { ok: true, threadId: args.threadId, projectId: null };
      }

      const decoded = decodeProjectReference(args.projectId);
      if (decoded.hostId !== hostId) {
        throw new Error('Cannot move a conversation across different computers. Choose a project hosted on the same computer.');
      }
      if (hostId !== 'local') {
        throw new Error('Cross-project conversation moves on remote computers must be performed on that computer.');
      }

      const rows = await deps.sessions.listSessions();
      const found = rows.map(object).find(row => row.id === args.threadId);
      const fallbackWorkdir = typeof found?.workdir === 'string' ? found.workdir : undefined;
      const verdict = object(await deps.workspaces.moveSessionToProject({
        sessionId: args.threadId,
        targetProjectKey: decoded.key,
        addMissingFolders: false,
        fallbackWorkdir: fallbackWorkdir ?? null,
      }));
      if (verdict.needsFolderConfirmation === true) {
        const missing = Array.isArray(verdict.missingFolders) ? verdict.missingFolders.map(String) : [];
        const targetName = string(verdict.targetProjectName, decoded.key);
        throw new Error(
          `Moving this conversation into "${targetName}" requires adding folder access (${missing.join(', ')}) to "${targetName}". Ask the user to move the chat in the sidebar or project menu so they can confirm folder access.`,
        );
      }
      if (verdict.error !== undefined) throw new Error(string(verdict.error));
      const finalKey = string(verdict.projectKey, decoded.key);
      if (args.beforeThreadId) {
        updateSidebarPreferencesInDb(deps.configRoot, prefs => {
          const currentList = prefs.projectThreadOrders[finalKey] ?? [];
          return {
            prefs: {
              ...prefs,
              projectThreadOrders: {
                ...prefs.projectThreadOrders,
                [finalKey]: insertBeforeOrPrepend(currentList, args.threadId, args.beforeThreadId),
              },
            },
            result: null,
          };
        });
        notifyPrefs();
      }
      return {
        ok: true,
        threadId: args.threadId,
        projectId: JSON.stringify(['local', finalKey]),
      };
    },

    createSection(args) {
      const cleanName = args.name.trim();
      if (!cleanName) throw new Error('Section name must not be empty.');
      const section = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const id = randomUUID();
        const key = customSectionKey(id);
        const created: StoredCustomSection = { id, name: cleanName.slice(0, 120), itemKeys: [] };
        const customSections = [...prefs.customSections, created];
        let sectionOrder = [...prefs.sectionOrder];
        if (args.afterSectionId) {
          const anchorToken = normalizeSectionToken(args.afterSectionId, prefs.customSections);
          const idx = sectionOrder.indexOf(anchorToken);
          if (idx >= 0) {
            sectionOrder = [...sectionOrder.slice(0, idx + 1), key, ...sectionOrder.slice(idx + 1)];
          } else {
            sectionOrder.push(key);
          }
        } else {
          const projectsIdx = sectionOrder.indexOf('projects');
          if (projectsIdx >= 0) {
            sectionOrder = [...sectionOrder.slice(0, projectsIdx), key, ...sectionOrder.slice(projectsIdx)];
          } else {
            sectionOrder.push(key);
          }
        }
        return {
          prefs: { ...prefs, customSections, sectionOrder },
          result: created,
        };
      });
      notifyPrefs();
      return { ok: true, section: { id: section.id, key: customSectionKey(section.id), name: section.name } };
    },

    renameSection(args) {
      const cleanName = args.name.trim();
      if (!cleanName) throw new Error('Section name must not be empty.');
      const renamed = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const id = resolveCustomSectionId(args.sectionId, prefs.customSections);
        const customSections = prefs.customSections.map(section =>
          section.id === id ? { ...section, name: cleanName.slice(0, 120) } : section,
        );
        return {
          prefs: { ...prefs, customSections },
          result: customSections.find(section => section.id === id)!,
        };
      });
      notifyPrefs();
      return { ok: true, section: { id: renamed.id, key: customSectionKey(renamed.id), name: renamed.name } };
    },

    deleteSection(args) {
      const removedId = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const id = resolveCustomSectionId(args.sectionId, prefs.customSections);
        const key = customSectionKey(id);
        return {
          prefs: {
            ...prefs,
            customSections: prefs.customSections.filter(section => section.id !== id),
            sectionOrder: prefs.sectionOrder.filter(entry => entry !== key),
          },
          result: id,
        };
      });
      notifyPrefs();
      return { ok: true, deletedSectionId: removedId };
    },

    async moveThreadToSection(args) {
      const rawSection = args.sectionId === null ? '' : args.sectionId.trim();
      const token = `thread:${args.threadId}`;

      if (rawSection === 'pinned') {
        const pinResult = object(await deps.sessions.setPinned(args.threadId, true));
        if (pinResult.error !== undefined) throw new Error(string(pinResult.error));
        updateSidebarPreferencesInDb(deps.configRoot, prefs => ({
          prefs: {
            ...prefs,
            customSections: prefs.customSections.map(section => ({
              ...section,
              itemKeys: section.itemKeys.filter(item => item !== token),
            })),
            pinnedThreadOrder: insertBeforeOrPrepend(prefs.pinnedThreadOrder, args.threadId, args.beforeThreadId),
          },
          result: null,
        }));
        notifyPrefs();
        return { ok: true, threadId: args.threadId, sectionId: 'pinned' };
      }

      if (!rawSection || rawSection === 'recent' || rawSection === 'threads' || rawSection === 'chats' || rawSection === 'projects') {
        await deps.sessions.setPinned(args.threadId, false);
        updateSidebarPreferencesInDb(deps.configRoot, prefs => ({
          prefs: {
            ...prefs,
            customSections: prefs.customSections.map(section => ({
              ...section,
              itemKeys: section.itemKeys.filter(item => item !== token),
            })),
            pinnedThreadOrder: prefs.pinnedThreadOrder.filter(id => id !== args.threadId),
            ...(args.beforeThreadId
              ? { recentThreadOrder: insertBeforeOrPrepend(prefs.recentThreadOrder, args.threadId, args.beforeThreadId) }
              : {}),
          },
          result: null,
        }));
        notifyPrefs();
        return { ok: true, threadId: args.threadId, sectionId: null };
      }

      await deps.sessions.setPinned(args.threadId, false);
      const targetId = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const id = resolveCustomSectionId(rawSection, prefs.customSections);
        const beforeToken = args.beforeThreadId
          ? (args.beforeThreadId.startsWith('thread:') || args.beforeThreadId.startsWith('project:')
            ? args.beforeThreadId
            : `thread:${args.beforeThreadId}`)
          : undefined;
        const customSections = prefs.customSections.map(section => {
          const stripped = section.itemKeys.filter(item => item !== token);
          if (section.id !== id) return { ...section, itemKeys: stripped };
          return {
            ...section,
            itemKeys: insertBeforeOrPrepend(stripped, token, beforeToken),
          };
        });
        return {
          prefs: {
            ...prefs,
            customSections,
            pinnedThreadOrder: prefs.pinnedThreadOrder.filter(entry => entry !== args.threadId),
          },
          result: id,
        };
      });
      notifyPrefs();
      return { ok: true, threadId: args.threadId, sectionId: targetId };
    },

    moveProjectToSection(args) {
      const decoded = decodeProjectReference(args.projectId);
      const known = new Set(deps.workspaces.listUnifiedProjects().map(item => item.id));
      if (decoded.hostId === 'local' && !known.has(decoded.sidebarKey)) {
        throw new Error('Unknown projectId. Call list_projects to find available projects.');
      }
      const projectKey = decoded.sidebarKey;
      const itemToken = `project:${projectKey}`;
      const rawSection = args.sectionId === null ? '' : args.sectionId.trim();

      if (rawSection === 'pinned') {
        updateSidebarPreferencesInDb(deps.configRoot, prefs => ({
          prefs: {
            ...prefs,
            pinnedProjectKeys: insertBeforeOrPrepend(prefs.pinnedProjectKeys, projectKey, args.beforeItemId),
            customSections: prefs.customSections.map(section => ({
              ...section,
              itemKeys: section.itemKeys.filter(entry => entry !== itemToken),
            })),
          },
          result: null,
        }));
        notifyPrefs();
        return { ok: true, projectId: args.projectId, sectionId: 'pinned' };
      }

      if (!rawSection || rawSection === 'projects' || rawSection === 'threads') {
        updateSidebarPreferencesInDb(deps.configRoot, prefs => ({
          prefs: {
            ...prefs,
            pinnedProjectKeys: prefs.pinnedProjectKeys.filter(entry => entry !== projectKey),
            customSections: prefs.customSections.map(section => ({
              ...section,
              itemKeys: section.itemKeys.filter(entry => entry !== itemToken),
            })),
          },
          result: null,
        }));
        notifyPrefs();
        return { ok: true, projectId: args.projectId, sectionId: 'projects' };
      }

      const targetId = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const id = resolveCustomSectionId(rawSection, prefs.customSections);
        const beforeToken = args.beforeItemId
          ? (args.beforeItemId.startsWith('thread:') || args.beforeItemId.startsWith('project:')
            ? args.beforeItemId
            : `project:${decodeProjectReference(args.beforeItemId).sidebarKey}`)
          : undefined;
        const customSections = prefs.customSections.map(section => {
          const stripped = section.itemKeys.filter(entry => entry !== itemToken);
          if (section.id !== id) return { ...section, itemKeys: stripped };
          return {
            ...section,
            itemKeys: insertBeforeOrPrepend(stripped, itemToken, beforeToken),
          };
        });
        return {
          prefs: {
            ...prefs,
            pinnedProjectKeys: prefs.pinnedProjectKeys.filter(entry => entry !== projectKey),
            customSections,
          },
          result: id,
        };
      });
      notifyPrefs();
      return { ok: true, projectId: args.projectId, sectionId: targetId };
    },

    reorderSection(args) {
      const rawSection = args.sectionId.trim();
      const ordered = parseStringList(args.itemIds);
      if (!ordered.length) throw new Error('itemIds must contain at least one id.');

      updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        if (rawSection === 'pinned') {
          const threadIds: string[] = [];
          const projectKeys: string[] = [];
          for (const entry of ordered) {
            if (entry.startsWith('project:')) projectKeys.push(entry.slice('project:'.length));
            else if (entry.startsWith('thread:')) threadIds.push(entry.slice('thread:'.length));
            else if (prefs.pinnedProjectKeys.includes(entry)) projectKeys.push(entry);
            else threadIds.push(entry);
          }
          return {
            prefs: {
              ...prefs,
              ...(threadIds.length ? { pinnedThreadOrder: reconcileKeys(threadIds, [...new Set([...threadIds, ...prefs.pinnedThreadOrder])]) } : {}),
              ...(projectKeys.length ? { pinnedProjectKeys: reconcileKeys(projectKeys, prefs.pinnedProjectKeys) } : {}),
            },
            result: null,
          };
        }

        if (rawSection === 'recent' || rawSection === 'threads' || rawSection === 'chats') {
          const clean = ordered.map(entry => (entry.startsWith('thread:') ? entry.slice('thread:'.length) : entry));
          return {
            prefs: {
              ...prefs,
              recentThreadOrder: reconcileKeys(clean, [...new Set([...clean, ...prefs.recentThreadOrder])]),
            },
            result: null,
          };
        }

        if (rawSection.startsWith('project:')) {
          const projectKey = decodeProjectReference(rawSection.slice('project:'.length)).sidebarKey;
          const clean = ordered.map(entry => (entry.startsWith('thread:') ? entry.slice('thread:'.length) : entry));
          const prev = prefs.projectThreadOrders[projectKey] ?? [];
          return {
            prefs: {
              ...prefs,
              projectThreadOrders: {
                ...prefs.projectThreadOrders,
                [projectKey]: reconcileKeys(clean, [...new Set([...clean, ...prev])]),
              },
            },
            result: null,
          };
        }

        const customId = resolveCustomSectionId(rawSection, prefs.customSections);
        const customSections = prefs.customSections.map(section => {
          if (section.id !== customId) return section;
          const normalizedTokens = ordered.map(token => {
            if (token.startsWith('thread:') || token.startsWith('project:')) return token;
            const projMatch = section.itemKeys.find(k => k === `project:${token}`);
            if (projMatch) return projMatch;
            return `thread:${token}`;
          });
          return {
            ...section,
            itemKeys: reconcileKeys(normalizedTokens, section.itemKeys),
          };
        });
        return { prefs: { ...prefs, customSections }, result: null };
      });
      notifyPrefs();
      return { ok: true, sectionId: rawSection };
    },

    reorderProjects(args) {
      const requestedKeys = parseStringList(args.projectIds).map(id => decodeProjectReference(id).sidebarKey);
      if (!requestedKeys.length) throw new Error('projectIds must contain at least one projectId.');
      const existingKeys = deps.workspaces.listUnifiedProjects().map(item => item.id);
      const merged = reconcileKeys(requestedKeys, [...new Set([...requestedKeys, ...existingKeys])]);
      const state = object(deps.workspaces.projectsReorder({ keys: merged }));
      if (state.error !== undefined) throw new Error(string(state.error));
      notifyProjectOrder();
      return { ok: true, sidebarOrder: merged };
    },

    reorderSections(args) {
      const rawIds = parseStringList(args.sectionIds);
      if (!rawIds.length) throw new Error('sectionIds must contain at least one section id.');
      const sectionOrder = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const tokens = rawIds.map(id => normalizeSectionToken(id, prefs.customSections));
        const active: TopLevelSidebarSectionKey[] = [
          ...SIDEBAR_SECTION_KEYS,
          ...prefs.customSections.map(section => customSectionKey(section.id)),
        ];
        const nextOrder = reconcileKeys(tokens, active);
        return {
          prefs: { ...prefs, sectionOrder: nextOrder },
          result: nextOrder,
        };
      });
      notifyPrefs();
      return { ok: true, sectionOrder };
    },

    updatePreferences(args) {
      const updated = updateSidebarPreferencesInDb(deps.configRoot, prefs => {
        const next: StoredSidebarPreferences = { ...prefs };
        if (args.grouping?.mode) {
          if (!(SIDEBAR_ORGANIZE_MODES as readonly string[]).includes(args.grouping.mode)) {
            throw new Error(`Invalid grouping mode: ${args.grouping.mode}`);
          }
          next.mode = args.grouping.mode;
        }
        if (args.sorting?.chats) {
          if (!(SIDEBAR_SORT_MODES as readonly string[]).includes(args.sorting.chats)) {
            throw new Error(`Invalid chat sort mode: ${args.sorting.chats}`);
          }
          next.sortMode = args.sorting.chats;
        }
        if (args.sorting?.pinned) {
          if (args.sorting.pinned !== 'manual' && args.sorting.pinned !== 'updated_at') {
            throw new Error(`Invalid pinned sort mode: ${args.sorting.pinned}`);
          }
          next.pinnedSortMode = args.sorting.pinned;
        }
        return { prefs: next, result: next };
      });
      notifyPrefs();
      return {
        ok: true,
        preferences: {
          mode: updated.mode,
          sortMode: updated.sortMode,
          pinnedSortMode: updated.pinnedSortMode,
        },
      };
    },
  };
}
