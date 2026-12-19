import type { Json } from '../ipc/contract';
import { object } from '../ipc/arguments';
import { IpcHandlerError } from '../ipc/registry';
import type { RpcRequestOptions } from '../engine/request-scheduler';
import type { EngineClientLike } from './service';
import { rawHistoryMessages } from './lifecycle';
import { goalTurnMetadataMap } from './workflow-snapshots';

/** The largest turn page the engine accepts; one history read stays bounded by it. */
const HISTORY_PAGE_LIMIT = 100;
const OVERSIZED_PAGE_ERROR = 'decoded message length too large';

/**
 * A saved-history capture plus the item revision that was live when its rows were
 * read. `revision` is a proven single value shared by every page, `null` means the
 * pages agreed on "unknown" (a legacy row without the field), and `false` means the
 * pages DISAGREED — the transcript moved mid-walk and the assembled snapshot mixes
 * two states, so it must not be cached or treated as one coherent revision. The
 * distinction between "uniformly unknown" and "mixed" matters: only the latter
 * invalidates the capture itself.
 */
export type ProvenRevision = string | null | false;

export interface StoredHistoryCapture {
  reply: Record<string, Json>;
  revision: ProvenRevision;
  /** True when pages disagreed: the caller must re-read instead of caching. */
  changed(): boolean;
}

/** Read the original transcript without starting a provider or acquiring a writer. */
export async function readStoredHistory(
  client: EngineClientLike, threadId: string, current: () => void, agentId?: string, scheduling?: RpcRequestOptions,
): Promise<Record<string, Json>> {
  return (await captureStoredHistory(client, threadId, current, agentId, scheduling)).reply;
}

/**
 * Read the original transcript and keep the per-page item revisions visible to the
 * caller, so a cache can prove content identity across a later metadata-only read.
 */
export async function captureStoredHistory(
  client: EngineClientLike, threadId: string, current: () => void, agentId?: string, scheduling?: RpcRequestOptions,
  options: { itemsView?: 'full' | 'notLoaded' } = {},
): Promise<StoredHistoryCapture> {
  // Pages arrive newest-first (each page's rows oldest-first inside it), so the
  // assembled transcript reverses the page order. A whole history therefore
  // crosses the wire as bounded frames instead of one reply sized by the
  // conversation, which is what kept a 90 MB image-bearing rollout from ever
  // being a single frame on the engine's stdout.
  const pages: Json[][] = [];
  // Paged reads carry the turn metadata of THEIR window only, so the assembled
  // whole merges every page's maps instead of keeping the last page's.
  const MERGED_TURN_FIELDS = ['historyTurnIds', 'turnFinalMessageIds', 'turnStatuses', 'turnStartedAtMs', 'turnFinishedAtMs', 'turnDurations', 'turnCancelledTools', 'turnErrors', 'turnErrorKinds'] as const;
  // A reuse capture starts from a retained full payload and refreshes ONLY these
  // fields from the metadata-only read; item rows and everything else stay put.
  const mergedMaps: Record<string, Record<string, Json>> = Object.fromEntries(MERGED_TURN_FIELDS.map(field => [field, {}]));
  const mergedErrorDetails: Record<string, Json> = {};
  let sawErrorDetails = false;
  const savedNotifications: Json[] = [];
  const goalCompletions = new Map<string, Json>();
  const turnGoalMetadata: Record<string, Json> = Object.create(null);
  const fileChangePages: Json[][] = [];
  let sawFileChanges = false;
  // All pages of one capture must agree on a single revision value. Agreement on
  // null is a uniformly unknown (legacy) engine; disagreement marks the whole
  // assembled snapshot as mixed and unusable for reuse.
  let revision: ProvenRevision = null;
  let revisionsSeen = false;
  let cursor: string | undefined, reply: Record<string, Json> | undefined;
  const itemsView = options.itemsView ?? 'full';
  let pageLimit = HISTORY_PAGE_LIMIT;
  for (let page = 0; page < 1024; page++) {
    let rawOne: unknown;
    try {
      rawOne = await client.requestWithTimeout(
        agentId === undefined ? 'engine/readThreadHistory' : 'engine/readSubagentHistory',
        { threadId, ...(agentId === undefined ? { limit: pageLimit, itemsView, ...(cursor ? { cursor } : {}) } : { agentId }) }, 30_000, scheduling,
      );
    } catch (error) {
      if (agentId === undefined && pageLimit > 1 && String((error as { message?: unknown })?.message ?? '').includes(OVERSIZED_PAGE_ERROR)) {
        pageLimit = Math.max(1, Math.floor(pageLimit / 2));
        continue;
      }
      throw error;
    }
    const one = object(rawOne);
    current();
    if (one?.error != null) {
      const errText = typeof one.error === 'string' ? one.error : 'Stored conversation history is unavailable';
      if (agentId === undefined && pageLimit > 1 && errText.includes(OVERSIZED_PAGE_ERROR)) {
        pageLimit = Math.max(1, Math.floor(pageLimit / 2));
        continue;
      }
      throw new IpcHandlerError('ENGINE_REQUEST_FAILED', errText);
    }
    if (!one || one.threadId !== threadId || (agentId !== undefined && one.agentId !== agentId)) {
      throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned history for a different conversation');
    }
    pages.push(rawHistoryMessages(one));
    // Every view reports the same durable token. A metadata-only walk relies on it
    // exactly like a full capture does, so it is tracked for all items views.
    const pageRevision = typeof one.itemsRevision === 'string' ? one.itemsRevision : null;
    if (!revisionsSeen) { revision = pageRevision; revisionsSeen = true; }
    else if (revision !== pageRevision) revision = false;
    for (const field of MERGED_TURN_FIELDS) {
      const value = object(one[field]);
      if (!value) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', `The engine omitted the stored history field ${field}`);
      const bucket = mergedMaps[field];
      if (!bucket) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', `The engine omitted the stored history field ${field}`);
      Object.assign(bucket, value);
    }
    for (const field of ['turnCwds', 'assistantCwds']) {
      const value = object(one[field]);
      if (value) Object.assign(mergedMaps[field] ??= Object.create(null), value);
    }
    if (one.turnErrorDetails !== undefined) {
      const value = object(one.turnErrorDetails);
      if (!value) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid saved error details');
      Object.assign(mergedErrorDetails, value);
      sawErrorDetails = true;
    }
    if (!Array.isArray(one.agentNotifications)) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine omitted saved agent notifications');
    savedNotifications.push(...(Array.isArray(one.agentNotifications) ? one.agentNotifications : []));
    if (one.fileChanges !== undefined) {
      if (!Array.isArray(one.fileChanges)) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid saved file changes');
      sawFileChanges = true;
      fileChangePages.push(one.fileChanges);
    }
    Object.assign(turnGoalMetadata, goalTurnMetadataMap(one.turnGoalMetadata));
    if (one.goalCompletions !== undefined && !Array.isArray(one.goalCompletions)) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid saved goal completions');
    for (const value of Array.isArray(one.goalCompletions) ? one.goalCompletions : []) {
      const record = object(value), goal = object(record?.goal);
      if (typeof goal?.goalId === 'string') goalCompletions.set(JSON.stringify([goal.goalId, record?.goalRevision]), value);
    }
    reply = one;
    const pageInfo = object(one.page) ?? {}, next = typeof pageInfo.nextCursor === 'string' ? pageInfo.nextCursor : undefined;
    if (pageInfo.hasMore !== true || !next) break;
    if (next === cursor) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned an unchanged history cursor');
    cursor = next;
  }
  if (!reply) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned no history page');
  reply = { ...reply, history: pages.reverse().flat(), ...mergedMaps, ...(sawErrorDetails ? { turnErrorDetails: mergedErrorDetails } : {}), agentNotifications: savedNotifications, ...(Object.keys(turnGoalMetadata).length ? { turnGoalMetadata } : {}), ...(goalCompletions.size ? { goalCompletions: [...goalCompletions.values()] } : {}), ...(sawFileChanges ? { fileChanges: fileChangePages.reverse().flat() } : {}) };
  for (const field of ['historyTurnIds', 'turnFinalMessageIds', 'turnStatuses', 'turnStartedAtMs', 'turnFinishedAtMs', 'turnDurations', 'turnCancelledTools', 'turnErrors', 'turnErrorKinds']) {
    if (!object(reply[field])) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', `The engine omitted the stored history field ${field}`);
  }
  if (reply.turnErrorDetails !== undefined && !object(reply.turnErrorDetails)) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned invalid saved error details');
  if (!Array.isArray(reply.agentNotifications)) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine omitted saved agent notifications');
  return { reply, revision, changed: () => revision === false };
}
