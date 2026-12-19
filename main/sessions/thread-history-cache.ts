// Host cache for the COMPLETE saved transcript of a live session.
//
// The transcript source of truth is the engine's on-disk projection
// (`engine/readThreadHistory`): it keeps every turn a compaction retired, which the
// engine's in-memory `session/history` snapshot deliberately drops (the snapshot IS the
// model context). Reading the rollout on every renderer refresh would re-parse a
// multi-megabyte file per message, so the projected reply is cached here with an
// explicit invalidation discipline instead of a blind TTL:
//
//   - a projected engine chat event that proves the rollout moved (a settled message,
//     a compaction boundary, a terminal turn, a delivered notification) poisons the
//     entry until the next successful capture;
//   - a host mutation that rewrites the rollout (rewind, delete, close) poisons it too;
//   - a new engine generation poisons EVERY entry, because bindings are gone;
//   - a short time-to-live covers whatever no event announces (a writer flush that
//     lands between events).
//
// The revision fast path relaxes the TTL for one situation: the transcript moved
// only in turn METADATA (a status/timing write), not in item content. A cheap
// metadata-only page read reports the engine's opaque itemsRevision; when it
// equals the revision stored with the retained payload — and the capture is
// unpoisoned and still within its freshness window — the full reply is answered
// by merging the fresh metadata over the cached items instead of re-transferring
// every row. Unknown revisions never authorize reuse, so an older engine or a
// legacy projection behaves exactly like before this field existed.
//
// The lagging-flush guard is the correctness half: the rollout writer flushes
// asynchronously, so a read can return FEWER rows than an earlier read of the same
// session. Serving that shorter capture would make settled rows flicker out of the
// transcript, so a capture shorter than the one already served is neither served nor
// cached. Lightweight watermarks survive payload eviction until the live session closes.

import type { Json } from '../ipc/contract';

export interface ThreadHistoryCacheMetrics {
  rowCount: number;
  boundaryCount: number;
}

/**
 * Opaque revision of the engine's persisted item payloads. It changes only when
 * a history record changes, so an equal-revision pair of reads proves the item
 * content is identical even though turn metadata (status/timing) moved. `null`
 * is a real observation meaning "the engine cannot prove a revision" (legacy or
 * lagging projection); it must never be confused with an unobserved value and
 * can never authorize reuse.
 */
export type ItemsRevision = string | null;

export interface ThreadHistoryCacheEntry extends ThreadHistoryCacheMetrics {
  reply: Record<string, Json>;
  capturedAt: number;
  /** Revision observed at capture; absent means never observed (pre-upgrade engine). */
  itemsRevision?: ItemsRevision;
}

/** Projected chat event types that prove the saved rollout moved past a capture. */
export const INVALIDATING_EVENT_TYPES = new Set([
  'user_message',
  'message_complete',
  'tool_end',
  'compact_boundary',
  'compaction_start',
  'compaction_end',
  'compaction_error',
  'done',
  'interrupted',
  'agent_notification',
]);

const CACHE_TTL_MS = 30_000;
/** Freshness bound for the revision-authorized metadata refresh past the plain TTL. */
const REVISION_WINDOW_MS = 5 * 60_000;

/** Row and boundary counts of a stored-history reply, for the lagging-flush guard. */
export function threadHistoryMetrics(reply: Record<string, Json>): ThreadHistoryCacheMetrics {
  const rows = Array.isArray(reply.history) ? reply.history : [];
  let boundaryCount = 0;
  for (const row of rows) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const type = (row as Record<string, Json>).type;
    // The stored reply carries the RAW rollout message shape, where a compaction
    // marker is a `compact_boundary` message; the projected shape calls it `compaction`.
    if (type === 'compact_boundary' || (row as Record<string, Json>).kind === 'compaction') boundaryCount += 1;
  }
  return { rowCount: rows.length, boundaryCount };
}

/**
 * The item revision a full capture reported. A missing field means an older
 * engine that never publishes revisions — treated exactly like "unknown".
 */
export function threadHistoryRevision(reply: Record<string, Json>): ItemsRevision {
  return typeof reply.itemsRevision === 'string' ? reply.itemsRevision : null;
}

export interface ThreadHistoryCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
}

interface CaptureState {
  watermark?: ThreadHistoryCacheMetrics;
  poisoned: boolean;
  /** Revision of the last STORED payload. undefined = never observed (older engine). */
  revision?: ItemsRevision;
}

export interface ThreadHistoryCapture {
  current(): boolean;
}

/**
 * Merge fresh turn metadata over a retained item payload. Item rows, their
 * ordering, and every non-metadata field stay exactly as captured; only the
 * per-turn maps (status/timing/errors/final identity) and the goal projections
 * are replaced by the newer read's values — which is precisely what an
 * equal-revision pair of reads proves safe to do, because those fields can move
 * without any item content changing.
 */
export function mergeThreadHistoryMetadata(
  cached: Record<string, Json>,
  fresh: Record<string, Json>,
): Record<string, Json> {
  const merged: Record<string, Json> = { ...cached };
  for (const field of ['historyTurnIds', 'turnCwds', 'assistantCwds', 'turnFinalMessageIds', 'turnStatuses', 'turnStartedAtMs', 'turnFinishedAtMs', 'turnDurations', 'turnCancelledTools', 'turnErrors', 'turnErrorKinds', 'turnErrorDetails', 'agentNotifications', 'goalCompletions', 'turnGoalMetadata', 'fileChanges']) {
    if (fresh[field] !== undefined) merged[field] = fresh[field];
    else delete merged[field];
  }
  return merged;
}

/** Estimate retained object/string storage without allocating another serialized transcript. */
function retainedBytes(value: Json): number {
  const pending: Json[] = [value];
  const seen = new Set<object>();
  let bytes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (typeof item === 'string') bytes += 24 + item.length * 2;
    else if (item && typeof item === 'object') {
      if (seen.has(item)) continue;
      seen.add(item);
      bytes += 64;
      if (Array.isArray(item)) {
        bytes += item.length * 8;
        for (const child of item) pending.push(child);
      } else {
        for (const [key, child] of Object.entries(item)) {
          bytes += 24 + key.length * 2;
          pending.push(child);
        }
      }
    } else bytes += 8;
  }
  return bytes;
}

export class ThreadHistoryCache {
  private readonly entries = new Map<string, ThreadHistoryCacheEntry & { bytes: number }>();
  private readonly captures = new Map<string, CaptureState>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private bytes = 0;
  private generation?: number;

  constructor(options: ThreadHistoryCacheOptions = {}) {
    this.maxEntries = options.maxEntries ?? 6;
    this.maxBytes = options.maxBytes ?? 32 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxEntries) || this.maxEntries < 0
      || !Number.isSafeInteger(this.maxBytes) || this.maxBytes < 0) throw new Error('Invalid transcript cache budget');
  }

  /** A read admitted before close/rewind cannot republish into the next session lifetime. */
  capture(rendererId: string): ThreadHistoryCapture {
    let state = this.captures.get(rendererId);
    if (!state) { state = { poisoned: false }; this.captures.set(rendererId, state); }
    return { current: () => this.captures.get(rendererId) === state };
  }

  watermark(rendererId: string): ThreadHistoryCacheMetrics | undefined {
    return this.captures.get(rendererId)?.watermark;
  }

  usable(rendererId: string, now: number, minRows: number): ThreadHistoryCacheEntry | undefined {
    const entry = this.entries.get(rendererId);
    if (!entry) return undefined;
    if (now - entry.capturedAt > CACHE_TTL_MS) {
      if (typeof entry.itemsRevision !== 'string' || now - entry.capturedAt > REVISION_WINDOW_MS) this.dropPayload(rendererId);
      return undefined;
    }
    if (this.captures.get(rendererId)?.poisoned || entry.rowCount < minRows) return undefined;
    this.touch(rendererId, entry);
    return entry;
  }

  /** A retained payload may answer a lagging read even after an invalidating event. */
  peek(rendererId: string): ThreadHistoryCacheEntry | undefined {
    const entry = this.entries.get(rendererId);
    if (entry) this.touch(rendererId, entry);
    return entry;
  }

  store(rendererId: string, entry: ThreadHistoryCacheEntry, capture?: ThreadHistoryCapture): boolean {
    if (capture && !capture.current()) return false;
    this.capture(rendererId);
    const state = this.captures.get(rendererId)!;
    state.watermark = { rowCount: entry.rowCount, boundaryCount: entry.boundaryCount };
    state.revision = entry.itemsRevision ?? null;
    state.poisoned = false;
    // The revision rides the retained payload only. A lightweight watermark is
    // not evidence of content identity and must never authorize a merge.
    this.dropPayload(rendererId);
    for (const [id, cached] of this.entries) {
      const maxAge = typeof cached.itemsRevision === 'string' ? REVISION_WINDOW_MS : CACHE_TTL_MS;
      if (entry.capturedAt - cached.capturedAt > maxAge) this.dropPayload(id);
    }
    const bytes = retainedBytes(entry.reply);
    if (this.maxEntries === 0 || bytes > this.maxBytes) return true;
    this.entries.set(rendererId, { ...entry, bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) this.dropPayload(this.entries.keys().next().value!);
    return true;
  }

  noteProjectedEvent(rendererId: string, type: string): boolean {
    if (!rendererId || !INVALIDATING_EVENT_TYPES.has(type)) return false;
    const state = this.captures.get(rendererId);
    if (state) state.poisoned = true;
    return true;
  }

  invalidateSession(rendererId: string): void {
    this.dropPayload(rendererId);
    this.captures.delete(rendererId);
  }

  invalidateGeneration(generation: number): void {
    if (this.generation === generation) return;
    this.generation = generation;
    this.entries.clear();
    this.captures.clear();
    this.bytes = 0;
  }

  /** Whether the current capture is unpoisoned: a fresh entry's payload is still
   * authoritative for CONTENT, so only turn metadata may need re-proving. */
  captureFresh(rendererId: string): boolean {
    const state = this.captures.get(rendererId);
    return state !== undefined && !state.poisoned;
  }

  /** Whether a retained payload may still answer a metadata-only refresh: an
   * unpoisoned capture whose stored revision was proven at the last publish. */
  revisionBase(rendererId: string): { entry: ThreadHistoryCacheEntry; revision: string } | undefined {
    const state = this.captures.get(rendererId);
    const entry = this.entries.get(rendererId);
    if (!state || state.poisoned || typeof state.revision !== 'string') return undefined;
    if (!entry || entry.itemsRevision !== state.revision) return undefined;
    if (Date.now() - entry.capturedAt > REVISION_WINDOW_MS) return undefined;
    return { entry, revision: state.revision };
  }

  diagnostics(): { entries: number; retainedBytes: number; watermarks: number } {
    return { entries: this.entries.size, retainedBytes: this.bytes, watermarks: this.captures.size };
  }

  private touch(rendererId: string, entry: ThreadHistoryCacheEntry & { bytes: number }): void {
    this.entries.delete(rendererId);
    this.entries.set(rendererId, entry);
  }

  private dropPayload(rendererId: string): void {
    const entry = this.entries.get(rendererId);
    if (!entry) return;
    this.bytes -= entry.bytes;
    this.entries.delete(rendererId);
  }
}
