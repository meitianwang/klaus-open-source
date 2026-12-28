import { randomUUID } from 'node:crypto';
import type { SessionSearchArchiveScope, SessionSearchHitRole } from '../../../contracts/session-search';
import type { Json } from '../../ipc/contract';
import { object, string, type JsonObject } from '../service-types';
import { isBotInternalSessionRow } from './projection';
import { badRequest, MobileError, nonempty } from './protocol';

const OPERATION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/u;

const ALLOWED_SEARCH_ROLES = new Set<string>([
  'title',
  'user',
  'assistant',
  'tool_result',
  'tool',
  'summary',
  'thinking',
  'tool_use',
  'subagent',
]);

export interface ParsedMobileSearchRequest {
  operationId: string;
  params: JsonObject;
}

export interface ParsedMobileHistoryPageOptions {
  cursor?: string;
  aroundTurnId?: string;
  limit?: number;
  itemsView?: 'full' | 'summary';
  sortDirection?: 'asc' | 'desc';
  includeArchived: boolean;
}

export function parseMobileSessionSearchRequest(payload: JsonObject): ParsedMobileSearchRequest {
  if (typeof payload.query !== 'string') throw badRequest('query must be a string');
  const query = payload.query.trim();
  if (!query) throw badRequest('query must not be empty');
  if (query.length > 512) throw badRequest('query is too long');

  let limit = 20;
  if (payload.limit !== undefined && payload.limit !== null) {
    if (typeof payload.limit !== 'number' || !Number.isFinite(payload.limit) || payload.limit < 1 || payload.limit > 50) {
      throw badRequest('limit must be between 1 and 50');
    }
    limit = Math.floor(payload.limit);
  }

  let cursor: string | undefined;
  if (payload.cursor !== undefined && payload.cursor !== null) {
    if (typeof payload.cursor !== 'string' || payload.cursor.length > 256) {
      throw badRequest('cursor must be a bounded string');
    }
    const trimmed = payload.cursor.trim();
    if (trimmed) cursor = trimmed;
  }

  let archiveScope: SessionSearchArchiveScope = 'active';
  if (payload.archiveScope !== undefined && payload.archiveScope !== null) {
    if (payload.archiveScope !== 'active' && payload.archiveScope !== 'all' && payload.archiveScope !== 'archived') {
      throw badRequest('archiveScope must be active, all, or archived');
    }
    archiveScope = payload.archiveScope;
  }

  const optionalPath = (field: 'workspaceId' | 'projectRoot' | 'workdir'): string | undefined => {
    const raw = payload[field];
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string' || raw.length > 1024) throw badRequest(`${field} must be a bounded string`);
    const trimmed = raw.trim();
    return trimmed || undefined;
  };
  const workspaceId = optionalPath('workspaceId');
  const projectRoot = optionalPath('projectRoot');
  const workdir = optionalPath('workdir');

  let workspacePaths: string[] | undefined;
  if (payload.workspacePaths !== undefined && payload.workspacePaths !== null) {
    if (!Array.isArray(payload.workspacePaths) || payload.workspacePaths.length > 64) {
      throw badRequest('workspacePaths must be a bounded array of paths');
    }
    const normalized: string[] = [];
    for (const entry of payload.workspacePaths) {
      if (typeof entry !== 'string' || !entry.trim() || entry.length > 1024) {
        throw badRequest('workspacePaths entries must be non-empty bounded strings');
      }
      normalized.push(entry.trim());
    }
    if (normalized.length > 0) workspacePaths = normalized;
  }

  let roles: SessionSearchHitRole[] | undefined;
  if (payload.roles !== undefined && payload.roles !== null) {
    if (!Array.isArray(payload.roles) || payload.roles.length > 16) {
      throw badRequest('roles must be a bounded array of search roles');
    }
    const normalized: SessionSearchHitRole[] = [];
    for (const entry of payload.roles) {
      if (typeof entry !== 'string' || !ALLOWED_SEARCH_ROLES.has(entry)) {
        throw badRequest('roles contains an unknown search role');
      }
      normalized.push(entry as SessionSearchHitRole);
    }
    if (normalized.length > 0) roles = normalized;
  }

  let sinceMs: number | undefined;
  if (payload.sinceMs !== undefined && payload.sinceMs !== null) {
    if (typeof payload.sinceMs !== 'number' || !Number.isFinite(payload.sinceMs) || payload.sinceMs < 0) {
      throw badRequest('sinceMs must be a non-negative number');
    }
    sinceMs = Math.floor(payload.sinceMs);
  }

  let untilMs: number | undefined;
  if (payload.untilMs !== undefined && payload.untilMs !== null) {
    if (typeof payload.untilMs !== 'number' || !Number.isFinite(payload.untilMs) || payload.untilMs < 0) {
      throw badRequest('untilMs must be a non-negative number');
    }
    untilMs = Math.floor(payload.untilMs);
  }

  let maxHitsPerSession: number | undefined;
  if (payload.maxHitsPerSession !== undefined && payload.maxHitsPerSession !== null) {
    if (typeof payload.maxHitsPerSession !== 'number' || !Number.isFinite(payload.maxHitsPerSession)
      || payload.maxHitsPerSession < 1 || payload.maxHitsPerSession > 3) {
      throw badRequest('maxHitsPerSession must be between 1 and 3');
    }
    maxHitsPerSession = Math.floor(payload.maxHitsPerSession);
  }

  let budgetMs = 3000;
  if (payload.budgetMs !== undefined && payload.budgetMs !== null) {
    if (typeof payload.budgetMs !== 'number' || !Number.isFinite(payload.budgetMs)
      || payload.budgetMs < 50 || payload.budgetMs > 5000) {
      throw badRequest('budgetMs must be between 50 and 5000');
    }
    budgetMs = Math.floor(payload.budgetMs);
  }

  let operationId: string;
  if (payload.operationId !== undefined && payload.operationId !== null) {
    if (typeof payload.operationId !== 'string' || !OPERATION_ID_PATTERN.test(payload.operationId)) {
      throw badRequest('operationId must be a valid operation token');
    }
    operationId = payload.operationId;
  } else {
    operationId = `msearch:${randomUUID()}`;
  }

  const params: JsonObject = {
    query,
    limit,
    archiveScope,
    budgetMs,
    operationId,
    ...(cursor ? { cursor } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    ...(workdir ? { workdir } : {}),
    ...(workspacePaths ? { workspacePaths } : {}),
    ...(roles ? { roles } : {}),
    ...(sinceMs !== undefined ? { sinceMs } : {}),
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(maxHitsPerSession !== undefined ? { maxHitsPerSession } : {}),
  };

  return { operationId, params };
}

export function parseMobileSessionSearchCancelRequest(payload: JsonObject): string {
  const raw = payload.operationId;
  if (typeof raw !== 'string' || !OPERATION_ID_PATTERN.test(raw)) {
    throw badRequest('operationId must be a valid operation token');
  }
  return raw;
}

export function parseMobileHistoryPageOptions(source: URLSearchParams | JsonObject): ParsedMobileHistoryPageOptions {
  const readValue = (key: string): unknown => {
    if (source instanceof URLSearchParams) {
      return source.has(key) ? source.get(key) : undefined;
    }
    return source[key];
  };

  const readBoundedString = (key: string, maxLen: number): string | undefined => {
    const raw = readValue(key);
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== 'string' || raw.length > maxLen) throw badRequest(`${key} must be a bounded string`);
    const trimmed = raw.trim();
    return trimmed || undefined;
  };

  const cursor = readBoundedString('cursor', 256);
  const aroundTurnId = readBoundedString('aroundTurnId', 256);
  if (cursor && aroundTurnId) {
    throw badRequest('cursor and aroundTurnId cannot be combined');
  }

  let limit: number | undefined;
  const rawLimit = readValue('limit');
  if (rawLimit !== undefined && rawLimit !== null && rawLimit !== '') {
    const parsed = typeof rawLimit === 'number' ? rawLimit : Number(rawLimit);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw badRequest('limit must be an integer between 1 and 100');
    }
    limit = parsed;
  }

  let itemsView: 'full' | 'summary' | undefined;
  const rawItemsView = readBoundedString('itemsView', 32);
  if (rawItemsView !== undefined) {
    if (rawItemsView !== 'full' && rawItemsView !== 'summary') {
      throw badRequest('itemsView must be full or summary');
    }
    itemsView = rawItemsView;
  }

  let sortDirection: 'asc' | 'desc' | undefined;
  const rawSort = readBoundedString('sortDirection', 16);
  if (rawSort !== undefined) {
    if (rawSort !== 'asc' && rawSort !== 'desc') {
      throw badRequest('sortDirection must be asc or desc');
    }
    sortDirection = rawSort;
  }

  const rawArchived = readValue('includeArchived');
  const includeArchived = rawArchived === true || rawArchived === '1' || rawArchived === 'true';

  return {
    ...(cursor ? { cursor } : {}),
    ...(aroundTurnId ? { aroundTurnId } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(itemsView ? { itemsView } : {}),
    ...(sortDirection ? { sortDirection } : {}),
    includeArchived,
  };
}

function isCompanionSession(session: JsonObject, hit: JsonObject): boolean {
  const fields = [session.role, session.sessionRole, session.session_role, hit.sessionRole, hit.session_role];
  return fields.some(value => typeof value === 'string' && value.trim().toLowerCase() === 'companion');
}

function compactSearchSessionSummary(session: JsonObject): JsonObject {
  const id = nonempty(session.id) ?? '';
  const summary: JsonObject = { id };
  for (const key of ['title', 'workdir', 'projectRoot', 'workspaceId', 'botId', 'initiatedByBotId', 'botRole'] as const) {
    if (typeof session[key] === 'string' && session[key]) {
      summary[key] = session[key];
    }
  }
  for (const key of ['updatedAt', 'createdAt'] as const) {
    if (typeof session[key] === 'number' && Number.isFinite(session[key])) {
      summary[key] = session[key];
    }
  }
  if (typeof session.archived === 'boolean') summary.archived = session.archived;
  if (typeof session.pinned === 'boolean') summary.pinned = session.pinned;
  else if (typeof session.pinned === 'number' && Number.isFinite(session.pinned)) summary.pinned = session.pinned;
  return summary;
}

export function compactMobileSessionSearchResponse(
  raw: JsonObject,
  options: {
    configRoot: string;
    isCatalogVisible?: (id: string) => boolean;
    operationId: string;
  },
): JsonObject {
  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  const items: Json[] = [];
  for (const entry of rawItems) {
    const hit = object(entry);
    const session = object(hit.session);
    const id = nonempty(session.id);
    if (!id) continue;
    if (isCompanionSession(session, hit)) continue;
    if (isBotInternalSessionRow(session, options.configRoot)) continue;
    if (options.isCatalogVisible && !options.isCatalogVisible(id)) continue;

    // Preserve the engine-redacted snippet verbatim (including `[REDACTED]`).
    const snippet = typeof hit.snippet === 'string' ? hit.snippet : '';
    const rawRole = typeof hit.role === 'string' && ALLOWED_SEARCH_ROLES.has(hit.role)
      ? (hit.role === 'tool' ? 'tool_result' : hit.role)
      : 'assistant';
    const highlightSpans = Array.isArray(hit.highlightSpans)
      ? hit.highlightSpans
        .map(rawSpan => object(rawSpan))
        .filter(span =>
          typeof span.start === 'number'
          && typeof span.end === 'number'
          && Number.isFinite(span.start)
          && Number.isFinite(span.end)
          && span.start >= 0
          && span.end > span.start
          && span.end <= snippet.length)
        .map(span => ({ start: Math.floor(span.start as number), end: Math.floor(span.end as number) }))
      : undefined;
    const matches = typeof hit.matches === 'number' && Number.isFinite(hit.matches) && hit.matches > 0
      ? Math.floor(hit.matches)
      : 1;
    const turnId = nonempty(hit.turnId);
    const messageUuid = nonempty(hit.messageUuid);
    const matchedAt = typeof hit.matchedAt === 'number' && Number.isFinite(hit.matchedAt)
      ? Math.floor(hit.matchedAt)
      : undefined;
    const isArchived = hit.isArchived === true || session.archived === true;
    const subagentId = nonempty(hit.subagentId);
    const subagentTitle = nonempty(hit.subagentTitle);

    items.push({
      session: compactSearchSessionSummary(session),
      role: rawRole,
      snippet,
      ...(highlightSpans && highlightSpans.length > 0 ? { highlightSpans } : {}),
      matches,
      ...(turnId ? { turnId } : {}),
      ...(messageUuid ? { messageUuid } : {}),
      ...(matchedAt !== undefined ? { matchedAt } : {}),
      isArchived,
      ...(subagentId ? { subagentId } : {}),
      ...(subagentTitle ? { subagentTitle } : {}),
    });
  }

  return {
    ok: true,
    items,
    hasMore: raw.hasMore === true,
    ...(nonempty(raw.nextCursor) ? { nextCursor: nonempty(raw.nextCursor)! } : {}),
    ...(typeof raw.complete === 'boolean' ? { complete: raw.complete } : {}),
    ...(typeof raw.backend === 'string' && raw.backend ? { backend: raw.backend } : {}),
    ...(typeof raw.indexState === 'string' && raw.indexState ? { indexState: raw.indexState } : {}),
    ...(typeof raw.elapsedMs === 'number' && Number.isFinite(raw.elapsedMs) ? { elapsedMs: raw.elapsedMs } : {}),
    ...(raw.cancelled === true ? { cancelled: true } : {}),
    operationId: options.operationId,
  };
}

export function isSessionSearchUnsupportedError(error: unknown): boolean {
  if (error instanceof MobileError) {
    return error.code === 'session_search_unavailable' || error.status === 501;
  }
  const record = object(error);
  const code = string(record.code).toUpperCase();
  if (code === 'CHANNEL_NOT_FOUND' || code === 'UNSUPPORTED' || code === 'NOT_IMPLEMENTED' || code === 'METHOD_NOT_FOUND') {
    return true;
  }
  const message = error instanceof Error ? error.message : string(record.message);
  return /unknown channel|not registered|method not found|not allowed|unsupported|session_search_unavailable/iu.test(message);
}

export function translateMobileSearchError(error: unknown): never {
  if (error instanceof MobileError) throw error;
  if (isSessionSearchUnsupportedError(error)) {
    throw new MobileError(501, 'session_search_unavailable', 'Full-text session search is not supported on this desktop');
  }
  throw error;
}
