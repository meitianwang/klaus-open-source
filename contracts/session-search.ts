/**
 * Shared contract for cross-session full-text transcript search across host IPC
 * (`session:search` / `session:cancel-search` / `session:search-index-status`)
 * and renderer surfaces.
 */

export type SessionSearchArchiveScope = 'active' | 'all' | 'archived';

export type SessionSearchHitRole =
  | 'title'
  | 'user'
  | 'assistant'
  | 'tool_result'
  | 'tool'
  | 'summary'
  | 'thinking'
  | 'tool_use'
  | 'subagent';

export type SessionSearchBackend = 'fts5' | 'scan' | 'hybrid';

export type SessionSearchIndexState =
  | 'none'
  | 'building'
  | 'ready'
  | 'rebuilding'
  | 'degraded';

export interface SessionSearchHighlightSpan {
  start: number;
  end: number;
}

export interface SessionSearchRequest {
  query: string;
  limit?: number;
  cursor?: string;
  archiveScope?: SessionSearchArchiveScope;
  workspaceId?: string | null;
  projectRoot?: string | null;
  workdir?: string | null;
  workspacePaths?: string[];
  roles?: SessionSearchHitRole[];
  sinceMs?: number;
  untilMs?: number;
  maxHitsPerSession?: number;
  budgetMs?: number;
  includeRemote?: boolean;
  operationId?: string;
}

export interface SessionSearchHit {
  session: Record<string, unknown>;
  role: SessionSearchHitRole;
  snippet: string;
  highlightSpans?: SessionSearchHighlightSpan[];
  matches: number;
  turnId?: string;
  messageUuid?: string;
  matchedAt?: number;
  isArchived?: boolean;
  subagentId?: string;
  subagentTitle?: string;
  deviceId?: string;
  deviceName?: string;
}

export interface SessionSearchRemoteFailure {
  hostId: string;
  deviceName?: string;
  reason: 'offline' | 'timeout' | 'unsupported' | 'error';
  message?: string;
}

export interface SessionSearchResponse {
  items: SessionSearchHit[];
  hasMore: boolean;
  nextCursor?: string;
  complete?: boolean;
  backend?: SessionSearchBackend;
  indexState?: SessionSearchIndexState;
  elapsedMs?: number;
  cancelled?: boolean;
  remoteFailures?: SessionSearchRemoteFailure[];
}

export interface SessionSearchCancelRequest {
  operationId: string;
}

export interface SessionSearchCancelResponse {
  cancelled: boolean;
}

export interface SessionSearchIndexStatus {
  backend: SessionSearchBackend;
  state: SessionSearchIndexState;
  indexedSessions: number;
  totalSessions: number;
  pendingDirty: number;
  lastUpdatedAt?: number;
  lastError?: string;
}
