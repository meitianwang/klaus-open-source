import { isExternalPathMentionQuery } from '../../../../contracts/external-path-completion'
import type { FileHitRow } from './mention-queries'

/**
 * Client-side manager for one persistent workspace file-search session.
 *
 * The native side walked the tree once at open; each {@link search} re-ranks that
 * snapshot for a new query instead of walking again. The session opens on entry
 * and each keystroke's query is pushed into it, rather than issuing a
 * request-response per keystroke.
 *
 * Lifecycle and the two guards that keep it honest:
 *
 * - `open()` is idempotent and coalesces concurrent callers onto one creation
 *   promise, so a fast double-entry never opens two native sessions.
 * - Every search carries a monotonically increasing token; results from a token
 *   that is no longer the latest are dropped. The native session also cancels a
 *   superseded query and resolves it empty, so a stale keystroke cannot paint
 *   over a newer one — the client-side token is the second line of that defense.
 * - `close()` stops the native session and invalidates the token so any in-flight
 *   search resolves empty rather than resurrecting a closed menu's rows.
 *
 * This is deliberately NOT a useQuery: a session is an imperative resource with
 * open/update/stop, and wrapping it in the query cache would model a per-query
 * snapshot cache on top of a thing that already owns its snapshot. The component
 * holds the rows in state and feeds them to the same section shape the query
 * groups use.
 */
export class WorkspaceFileSearchSession {
  private creation: Promise<string | null> | null = null
  private nativeSessionId: string | null = null
  private truncated = false
  private token = 0
  private closing = false

  constructor(
    private readonly engine: {
      workspaceFileSearchSessionStart(sessionId: string | undefined, deadlineMs?: number, root?: string): Promise<{ sessionId: string; truncated?: boolean } | null>
      workspaceFileSearchSessionQuery(searchSessionId: string, query: string, limit?: number, deadlineMs?: number): Promise<FileHitRow[] | null>
      workspaceFileSearchSessionStop(searchSessionId: string): Promise<unknown>
    },
    private readonly sessionId: string | null,
    private readonly root?: string,
    private readonly remoteSearch?: (sessionId: string, query: string, root: string) => Promise<{ hits: FileHitRow[]; truncated?: boolean }>,
    private readonly externalPathSearch?: (query: string, limit: number) => Promise<{ hits: FileHitRow[]; truncated?: boolean }>,
  ) {}

  get isTruncated(): boolean {
    return this.truncated
  }

  /** Open the native session once. Returns the native id, or null if refused. */
  private ensureOpen(): Promise<string | null> {
    if (this.nativeSessionId) return Promise.resolve(this.nativeSessionId)
    if (this.creation) return this.creation
    this.creation = this.engine
      .workspaceFileSearchSessionStart(this.sessionId ?? undefined, 30_000, this.root)
      .then((info) => {
        // A close() that raced the create must not leave an orphan native session.
        if (this.closing) {
          if (info?.sessionId) void this.engine.workspaceFileSearchSessionStop(info.sessionId).catch(() => {})
          return null
        }
        this.nativeSessionId = info?.sessionId ?? null
        this.truncated = Boolean(info?.truncated)
        return this.nativeSessionId
      })
    return this.creation
  }

  /**
   * Re-rank the held snapshot for `query`. Resolves empty if a newer search or a
   * close superseded this one. A failure propagates so the caller can show the
   * file group's own error line.
   */
  async search(query: string, limit = 40): Promise<FileHitRow[]> {
    if (this.closing) return []
    const myToken = ++this.token
    if (isExternalPathMentionQuery(query)) {
      if (this.root?.startsWith('ssh://') || !this.externalPathSearch) return []
      const result = await this.externalPathSearch(query, limit)
      if (myToken !== this.token || this.closing) return []
      this.truncated = Boolean(result?.truncated)
      return Array.isArray(result?.hits)
        ? result.hits.slice(0, limit).map(hit => ({ ...hit, externalPath: true }))
        : []
    }
    if (this.root?.startsWith('ssh://')) {
      if (!this.remoteSearch) throw new Error('SSH search unavailable')
      const scope = this.sessionId || '__draft_project__:' + this.root
      const result = await this.remoteSearch(scope, query, this.root)
      if (myToken !== this.token || this.closing) return []
      this.truncated = !!result.truncated
      return result.hits.slice(0, limit).map(hit => ({ ...hit, remoteRoot: this.root }))
    }
    if (!this.sessionId && !this.root) return []
    const nativeId = await this.ensureOpen()
    if (!nativeId || myToken !== this.token || this.closing) return []
    const hits = await this.engine.workspaceFileSearchSessionQuery(nativeId, query, limit, 5_000)
    // Superseded by a newer keystroke or a close while the rank was in flight.
    if (myToken !== this.token || this.closing) return []
    return Array.isArray(hits) ? hits : []
  }

  /** Stop the native session. Idempotent; safe to call from an unmount or menu close. */
  async close(): Promise<void> {
    this.closing = true
    this.token++
    const nativeId = this.nativeSessionId
    this.nativeSessionId = null
    // If a create is still in flight, its .then sees closing and stops the session
    // itself; nothing further to do here for that case.
    if (nativeId) {
      try { await this.engine.workspaceFileSearchSessionStop(nativeId) } catch { /* already stopped */ }
    }
  }
}
