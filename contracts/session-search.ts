/**
 * Shared contract for cross-session full-text transcript search across host IPC
 * (`session:search` / `session:cancel-search`) and renderer surfaces.
 */

export type SessionSearchArchiveScope = 'active' | 'all' | 'archived';

export type SessionSearchHitRole = 'user' | 'assistant' | 'tool' | 'summary';

export interface SessionSearchRequest {
  query: string;
  limit?: number;
  archiveScope?: SessionSearchArchiveScope;
  workspaceId?: string | null;
  projectRoot?: string | null;
  operationId?: string;
}

export interface SessionSearchHit {
  session: Record<string, unknown>;
  role: SessionSearchHitRole;
  snippet: string;
  matches: number;
  messageUuid?: string;
}

export interface SessionSearchResponse {
  items: SessionSearchHit[];
  hasMore: boolean;
  cancelled?: boolean;
}

export interface SessionSearchCancelRequest {
  operationId: string;
}

export interface SessionSearchCancelResponse {
  cancelled: boolean;
}
