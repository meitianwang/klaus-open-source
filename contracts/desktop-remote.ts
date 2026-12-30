/** Named desktop capabilities available to computers on the same Klaus account or direct peer link. */
export const DESKTOP_REMOTE_PROTOCOL_VERSION = 1;

const DEVICE_IDENTITY_PREFIX = 'device:';

export function deviceIdentity(hostId: string, id: string): string {
  return `${DEVICE_IDENTITY_PREFIX}${encodeURIComponent(hostId)}:${encodeURIComponent(id)}`;
}

export function parseDeviceIdentity(value: unknown): { hostId: string; id: string } | null {
  if (typeof value !== 'string' || !value.startsWith(DEVICE_IDENTITY_PREFIX)) return null;
  const parts = value.slice(DEVICE_IDENTITY_PREFIX.length).split(':');
  if (parts.length !== 2) return null;
  try {
    const hostId = decodeURIComponent(parts[0]!), id = decodeURIComponent(parts[1]!);
    return hostId && id ? { hostId, id } : null;
  } catch {
    return null;
  }
}

export const DESKTOP_REMOTE_CHANNELS = [
  'session:new', 'session:list', 'session:list-archived', 'session:history', 'session:history-page', 'session:history-items', 'session:runtime-state', 'session:unread-list', 'session:mark-read', 'session:fork', 'session:search', 'session:cancel-search', 'session:search-index-status',
  'session:rename', 'session:set-pinned', 'session:archive', 'session:unarchive', 'session:delete',
  'session:get-workdir', 'session:get-resolved-workdir', 'session:set-workdir', 'session:clear-workdir', 'session:set-workspace', 'session:move-to-project',
  'session:file-changes', 'session:background-processes', 'session:background-process-output', 'session:stop-background-process',
  'session:get-main-model', 'session:set-main-model', 'session:get-main-model-options', 'session:get-custom-main-model-options',
  'session:get-thinking-level', 'session:set-thinking-level', 'session:get-fast-mode', 'session:set-fast-mode',
  'session:get-ultra-mode', 'session:set-ultra-mode', 'session:get-orchestration-mode', 'session:set-orchestration-mode',
  'session:get-collaboration-mode', 'session:set-collaboration-mode',
  'session:get-permission-mode', 'session:set-permission-mode', 'session:get-spec-mode', 'session:set-spec-mode',
  'chat:send', 'chat:upload', 'chat:upload-path',
  'chat:pasted-text-create', 'chat:pasted-text-read', 'chat:pasted-text-remove', 'chat:pasted-text-release',
  'chat:interrupt', 'chat:continue', 'chat:follow-up',
  'chat:edit-message', 'chat:edit-prepare', 'chat:edit-queued', 'chat:rewind-from', 'chat:rewind-preview',
  'chat:queue-snapshot', 'chat:queued-follow-ups', 'chat:remove-queued', 'chat:reorder-queued',
  'chat:client-queue-add', 'chat:client-queue-clear', 'chat:client-queue-deliver', 'chat:client-queue-remove',
  'chat:client-queue-reorder', 'chat:client-queue-restore', 'chat:client-queue-resume', 'chat:client-queue-snapshot',
  'chat:side-question', 'chat:side-question:cancel', 'chat:undo-turn-files', 'chat:undo-turn-files-preview',
  'permission:pending', 'permission:respond', 'elicit:pending', 'elicit:respond', 'question:pending', 'question:answer',
  'planning-input:pending', 'planning-input:answer',
  'plan:get', 'plan:read-document', 'plan:save-document', 'plan:accept', 'plan:feedback', 'plan:cancel',
  'agents:snapshot', 'agents:history', 'agents:background-summaries', 'agents:teammate-messages', 'agents:save-tasks', 'agents:load-tasks',
  'tasks:list', 'side-task:list', 'side-task:create', 'side-task:touch', 'side-task:close',
  'spec:capabilities', 'spec:read-doc', 'spec:save-doc', 'spec:open-doc',
  'goal:get', 'goal:set', 'goal:clear', 'goal:prepare-objective', 'goal:read-objective', 'goal:discard-prepared-objective',
  'engine:contextStats', 'engine:compactSession', 'engine:slashCommands',
  'projects:list', 'projects:add', 'projects:remove', 'projects:resolve-root', 'projects:set-active', 'projects:reorder',
  'workspaces:list', 'workspaces:save', 'workspaces:delete',
  'device-projects:context', 'device-projects:browse', 'device-projects:add',
  'device-projects:validate', 'device-projects:register-target', 'device-projects:clone',
  'git:branches', 'git:uncommitted', 'git:checkout', 'git:commit-paths', 'git:init',
  'worktree:create-from-workdir', 'worktree:status', 'worktree:remove',
  'workspace:list', 'workspace:open', 'workspace:write', 'workspace:rename', 'workspace:delete', 'workspace:get-excludes',
  'diff:summary', 'diff:hunks', 'diff:generateCommitMessage', 'diff:commit',
  'artifacts:remote-resource', 'artifacts:read', 'artifacts:file-url', 'artifacts:inline-visualization-url',
  'engine:workspaceFileSearch', 'engine:workspaceFileSearchSessionStart', 'engine:workspaceFileSearchSessionQuery', 'engine:workspaceFileSearchSessionStop',
  'terminal:start', 'terminal:write', 'terminal:resize', 'terminal:kill',
  'settings:output-styles:list', 'settings:output-styles:set',
  'auth:status',
  'antigravity-auth:status', 'antigravity-auth:models',
  'ark-auth:status', 'ark-auth:models',
  'bailian-auth:status', 'bailian-auth:models',
  'codex-auth:status', 'codex-auth:models',
  'cursor-auth:status', 'cursor-auth:models',
  'gemini-auth:status', 'gemini-auth:models',
  'kimi-auth:status', 'kimi-auth:models',
  'kiro-auth:status', 'kiro-auth:models',
  'minimax-auth:status', 'minimax-auth:models',
  'qoder-auth:status', 'qoder-auth:models',
  'qwenwork-auth:status', 'qwenwork-auth:models',
  'trae-auth:status', 'trae-auth:models',
  'workbuddy-auth:status', 'workbuddy-auth:models',
  'zhipu-auth:status', 'zhipu-auth:models',
  'usage:subscriptions',
] as const;

export const DESKTOP_REMOTE_EVENTS = [
  'chat:event:batch', 'session:updated', 'session:unread-changed', 'permission:request', 'elicit:request', 'question:requested', 'question:resolved',
  'planning-input:requested', 'planning-input:resolved', 'plan:updated',
  'engine:status', 'engine:process-crashed', 'goal:updated', 'background-process:changed',
  'terminal:data', 'terminal:exit',
] as const;

export const DESKTOP_REMOTE_PANEL_KINDS = [
  'monitor',
  'workspace',
  'diff',
  'terminal',
  'side-task',
  'subagent',
  'background-process',
  'planning',
  'goal',
  'spec',
  'compaction-summary',
] as const;

export const DESKTOP_REMOTE_FORBIDDEN_PANEL_KINDS = [
  'browser',
  'digram',
  'model3d',
  'canvas',
  'prototype',
  'video-editing',
  'ppt',
  'design',
  'photo-editing',
  'motion-graphics',
  'equity-research',
  'novel-studio',
] as const;

const channels: ReadonlySet<string> = new Set(DESKTOP_REMOTE_CHANNELS);
const events: ReadonlySet<string> = new Set(DESKTOP_REMOTE_EVENTS);
const remotePanels: ReadonlySet<string> = new Set(DESKTOP_REMOTE_PANEL_KINDS);
export const desktopRemoteChannelAllowed = (channel: string): boolean => channels.has(channel);
export const desktopRemoteEventAllowed = (channel: string): boolean => events.has(channel);
export const desktopRemotePanelAllowed = (kind: string): boolean => remotePanels.has(kind);

export const DESKTOP_REMOTE_FRAME_LIMIT = 28 * 1024 * 1024;
export const DESKTOP_REMOTE_REQUEST_LIMIT = 64 * 1024 * 1024;
export const DESKTOP_REMOTE_CHUNK_BYTES = 96 * 1024;
export const DESKTOP_DIRECT_HEAD_START_MS = 500;
export const DESKTOP_DIRECT_UPGRADE_INTERVAL_MS = 60_000;
export const DESKTOP_RESUME_PROBE_BUDGET_MS = 8_000;

export type DesktopRouteKind = 'lan' | 'vpn' | 'relay';

export interface DesktopDirectEndpoint {
  host: string;
  port: number;
  kind: 'lan' | 'vpn';
}

export interface DesktopDirectAdvertisement {
  port: number;
  certSha256: string;
  endpoints: DesktopDirectEndpoint[];
}

const SHA256_HEX = /^[0-9a-f]{64}$/u;

export function parseDesktopDirectAdvertisement(value: unknown): DesktopDirectAdvertisement | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const port = raw.port;
  const certSha256 = typeof raw.certSha256 === 'string' ? raw.certSha256.trim().toLowerCase() : '';
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 || !SHA256_HEX.test(certSha256)) return null;
  if (!Array.isArray(raw.endpoints)) return null;
  const endpoints: DesktopDirectEndpoint[] = [];
  const seen = new Set<string>();
  for (const entry of raw.endpoints.slice(0, 16)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    const host = typeof item.host === 'string' ? item.host.trim() : '';
    const epPort = typeof item.port === 'number' && Number.isInteger(item.port) && item.port >= 1 && item.port <= 65535 ? item.port : port;
    const kind = item.kind === 'vpn' ? 'vpn' : item.kind === 'lan' ? 'lan' : null;
    if (!host || host.length > 128 || /[\s/?#@\\]/u.test(host) || !kind) continue;
    const key = `${host}:${epPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push({ host, port: epPort, kind });
  }
  return endpoints.length ? { port, certSha256, endpoints } : null;
}

/** Restrict the tree shape as well as its byte size before crossing the host boundary. */
export function desktopRemoteJson(value: unknown): boolean {
  let count = 0;
  const visit = (entry: unknown, depth: number): boolean => {
    if (++count > 300_000 || depth > 48) return false;
    if (entry === null || typeof entry === 'string' || typeof entry === 'boolean') return true;
    if (typeof entry === 'number') return Number.isFinite(entry);
    if (typeof entry !== 'object' || entry === undefined) return false;
    if (Array.isArray(entry)) return entry.every(item => visit(item, depth + 1));
    if (Object.getPrototypeOf(entry) !== Object.prototype && Object.getPrototypeOf(entry) !== null) return false;
    return Object.entries(entry).every(([key, item]) => key !== '__proto__' && visit(item, depth + 1));
  };
  try { return visit(value, 0); } catch { return false; }
}
