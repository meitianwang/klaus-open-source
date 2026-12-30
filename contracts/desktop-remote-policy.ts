/** Transport policy, concurrency priority, and idempotency rules for remote desktop execution. */
export type DesktopRemotePolicy = 'read' | 'stream' | 'control' | 'mutation';
export type DesktopRemotePriority = 'critical' | 'interactive' | 'background';

const reads = new Set([
  'spec:read-doc', 'spec:capabilities', 'session:list', 'session:list-archived', 'session:history', 'session:history-page', 'session:history-items', 'session:runtime-state', 'session:unread-list', 'session:search', 'session:search-index-status',
  'session:get-workdir', 'session:get-resolved-workdir',
  'session:file-changes', 'session:background-processes', 'session:background-process-output',
  'session:get-main-model', 'session:get-main-model-options', 'session:get-custom-main-model-options',
  'session:get-thinking-level', 'session:get-fast-mode', 'session:get-ultra-mode', 'session:get-orchestration-mode',
  'session:get-collaboration-mode', 'session:get-permission-mode', 'session:get-spec-mode',
  'chat:queue-snapshot', 'chat:queued-follow-ups', 'chat:client-queue-snapshot', 'chat:rewind-preview', 'chat:undo-turn-files-preview', 'chat:pasted-text-read',
  'permission:pending', 'elicit:pending', 'question:pending', 'planning-input:pending',
  'plan:get', 'plan:read-document', 'agents:snapshot', 'agents:history',
  'agents:background-summaries', 'agents:teammate-messages', 'agents:load-tasks', 'tasks:list', 'side-task:list',
  'goal:get', 'goal:read-objective', 'engine:contextStats', 'engine:slashCommands', 'projects:list', 'projects:resolve-root', 'workspaces:list',
  'device-projects:context', 'device-projects:browse', 'device-projects:validate', 'git:branches', 'git:uncommitted', 'worktree:status',
  'workspace:list', 'workspace:open', 'workspace:get-excludes', 'diff:summary', 'diff:hunks',
  'artifacts:remote-resource', 'artifacts:read', 'artifacts:file-url', 'artifacts:inline-visualization-url',
  'engine:workspaceFileSearch', 'engine:workspaceFileSearchSessionQuery',
  'settings:output-styles:list', 'auth:status',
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
]);

const controls = new Set([
  'chat:interrupt', 'chat:side-question:cancel', 'permission:respond', 'elicit:respond', 'question:answer',
  'planning-input:answer', 'plan:cancel',
  'session:stop-background-process', 'session:cancel-search', 'terminal:kill',
  'engine:workspaceFileSearchSessionStop',
]);

const streams = new Set(['terminal:write', 'terminal:resize']);

const backgroundReads = new Set([
  'session:list', 'session:list-archived', 'device-projects:context', 'agents:background-summaries',
]);

const subprocessHeavyChannels = new Set([
  'git:branches', 'git:uncommitted', 'git:checkout', 'git:commit-paths', 'git:init',
  'diff:summary', 'diff:hunks', 'diff:generateCommitMessage', 'diff:commit',
  'worktree:create-from-workdir', 'worktree:status', 'worktree:remove',
  'device-projects:context', 'device-projects:validate', 'device-projects:clone',
]);

const coalescableReadChannels = new Set([
  'session:list', 'session:list-archived', 'session:unread-list', 'projects:list', 'workspaces:list',
  'git:branches', 'worktree:status', 'device-projects:context', 'device-projects:browse',
  'session:get-main-model-options', 'session:get-custom-main-model-options', 'engine:slashCommands',
  'session:get-ultra-mode', 'session:get-orchestration-mode', 'session:get-collaboration-mode',
  'settings:output-styles:list', 'auth:status',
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
]);

export function desktopRemotePolicy(channel: string, args: readonly unknown[] = []): DesktopRemotePolicy {
  const input = args[0];
  if (channel === 'terminal:write' && input && typeof input === 'object' && typeof (input as Record<string, unknown>).data === 'string'
    && /[\u0003\u001a]/u.test((input as Record<string, unknown>).data as string)) return 'control';
  return reads.has(channel) ? 'read' : streams.has(channel) ? 'stream' : controls.has(channel) ? 'control' : 'mutation';
}

export function desktopRemotePriority(channel: string, args: readonly unknown[] = [], explicitPriority?: DesktopRemotePriority): DesktopRemotePriority {
  const policy = desktopRemotePolicy(channel, args);
  if (policy === 'control') return 'critical';
  if (explicitPriority) return explicitPriority;
  if (channel === 'chat:send' || channel === 'session:new' || channel === 'chat:continue') return 'critical';
  if (backgroundReads.has(channel)) return 'background';
  return 'interactive';
}

export function desktopRemoteSubprocessHeavy(channel: string): boolean {
  return subprocessHeavyChannels.has(channel);
}

export function desktopRemoteCoalescableRead(channel: string): boolean {
  return coalescableReadChannels.has(channel);
}

export const DESKTOP_TRANSPORT_FEATURES = {
  resultReceipts: 1,
  controlPriority: 1,
  responseChunks: 1,
  readCancellation: 1,
  nativeReset: 1,
  concurrentDispatch: 1,
  directTransport: 1,
  appServerWorkspace: 1,
} as const;

export const DESKTOP_OPERATION_TTL_MS = 10 * 60_000;

export function desktopOperationId(clientId: string, sequence: number): string {
  return `op_${clientId}_${sequence}`;
}

export function desktopOperationSequence(clientId: string, requestId: string): number | undefined {
  const prefix = `op_${clientId}_`;
  if (!requestId.startsWith(prefix)) return;
  const suffix = requestId.slice(prefix.length);
  if (!/^[1-9][0-9]*$/u.test(suffix)) return;
  const value = Number(suffix);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** Compact acknowledged sequences; missing lower operations can arrive after priority traffic. */
export class DesktopRetiredSequences {
  private floor = 0;
  private ranges: Array<[number, number]> = [];
  has(sequence: number): boolean {
    return sequence <= this.floor || this.ranges.some(([first, last]) => sequence >= first && sequence <= last);
  }
  add(sequence: number): void {
    if (this.has(sequence)) return;
    this.ranges.push([sequence, sequence]);
    this.ranges.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const [first, last] of this.ranges) {
      const previous = merged.at(-1);
      if (previous && first <= previous[1] + 1) previous[1] = Math.max(last, previous[1]);
      else merged.push([first, last]);
    }
    while (merged[0]?.[0] === this.floor + 1) this.floor = merged.shift()![1];
    // Refuse unknown old operations conservatively if abandoned sequence gaps fill
    // the bounded interval ledger. Existing admitted records still take precedence.
    if (merged.length > 256) {
      this.floor = merged.at(-1)![1];
      merged.length = 0;
    }
    this.ranges = merged;
  }
}
