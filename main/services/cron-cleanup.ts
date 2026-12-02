import type { CronStore } from './cron-store';
import { object } from './service-types';

const SESSION_DELETE_CONCURRENCY = 4;

export interface CronCleanupDeps {
  cancelTask?: (id: string) => Promise<string | null>;
  cachedAutomationThreadIds?: (id: string) => string[];
  automationThreadIds?: (id: string) => Promise<string[]>;
  hideSessions?: (ids: string[]) => void;
  deleteSession?: (id: string) => Promise<unknown>;
  onSessionsDeleted?: (ids: string[]) => void;
  onChanged: () => void | Promise<void>;
  log?: (message: string) => void;
  /** Return immediately after deleting the task and hiding known sessions, draining disk/engine session deletion in the background. */
  backgroundSessionCleanup?: boolean;
  isClosing?: () => boolean;
  trackCleanup?: (promise: Promise<void>) => void;
}

function validSessionIds(ids: Iterable<string | null | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (!id || id.startsWith('cron-run-') || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function deleteSessions(sessionIds: string[], deps: CronCleanupDeps): Promise<string[]> {
  if (!sessionIds.length || !deps.deleteSession) return [];
  const succeeded = new Array<string | null>(sessionIds.length).fill(null);
  const workerCount = Math.min(SESSION_DELETE_CONCURRENCY, sessionIds.length);
  let cursor = 0;
  const runWorker = async (): Promise<void> => {
    while (cursor < sessionIds.length) {
      if (deps.isClosing?.()) return;
      const index = cursor++;
      const sessionId = sessionIds[index];
      if (!sessionId) continue;
      try {
        await deps.deleteSession!(sessionId);
        succeeded[index] = sessionId;
      } catch (error) {
        const code = (error as { code?: string } | null)?.code;
        const message = error instanceof Error ? error.message : String(error);
        if (code !== 'SESSION_NOT_FOUND' && code !== 'UNKNOWN_SESSION' && !/session .+ not found/i.test(message)) {
          deps.log?.(`delete run conversation ${sessionId}: ${message}`);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return succeeded.filter((id): id is string => id !== null);
}

export async function deleteCronTaskWithSessions(store: CronStore, id: string, mode: 'settings' | 'tool', deps: CronCleanupDeps) {
  const missing = { deleted: false, sessionCount: 0, deletedSessionIds: [] as string[] };
  if (mode === 'tool' && !store.toolTasks().some(task => task.id === id)) return missing;
  const cancelledSessionId = await deps.cancelTask?.(id);
  const runSessionIds = store.taskSessionIds(id);
  const result = mode === 'tool' ? { deleted: store.deleteToolTask(id), sessionCount: runSessionIds.length } : object(store.deleteTask(id));
  if (mode === 'tool' && !result.deleted) return missing;
  const knownIds = validSessionIds([
    cancelledSessionId,
    ...runSessionIds,
    ...(deps.cachedAutomationThreadIds?.(id) ?? []),
  ]);

  if (deps.backgroundSessionCleanup) {
    if (knownIds.length) {
      deps.hideSessions?.(knownIds);
      deps.onSessionsDeleted?.(knownIds);
    }
    await deps.onChanged();
    if (result.deleted === true || knownIds.length) {
      const job = (async () => {
        if (deps.isClosing?.()) return;
        const metadataIds = validSessionIds(await deps.automationThreadIds?.(id).catch(() => []) ?? []);
        const knownSet = new Set(knownIds);
        const extraIds = metadataIds.filter(sessionId => !knownSet.has(sessionId));
        if (extraIds.length) {
          deps.hideSessions?.(extraIds);
          deps.onSessionsDeleted?.(extraIds);
        }
        const allIds = [...knownIds, ...extraIds];
        if (allIds.length) await deleteSessions(allIds, deps);
      })().catch(error => {
        const message = error instanceof Error ? error.message : String(error);
        deps.log?.(`background delete run conversations for ${id}: ${message}`);
      });
      deps.trackCleanup?.(job);
    }
    return { deleted: result.deleted === true, sessionCount: Number(result.sessionCount), deletedSessionIds: knownIds };
  }

  const metadataSessionIds = await deps.automationThreadIds?.(id).catch(() => []) ?? [];
  const allIds = validSessionIds([...knownIds, ...metadataSessionIds]);
  if (allIds.length) deps.hideSessions?.(allIds);
  const deletedSessionIds = await deleteSessions(allIds, deps);
  if (deletedSessionIds.length) deps.onSessionsDeleted?.(deletedSessionIds);
  await deps.onChanged();
  return { deleted: result.deleted === true, sessionCount: Number(result.sessionCount), deletedSessionIds };
}
