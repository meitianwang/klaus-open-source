import { payload, requiredString } from '../arguments';
import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { ChannelRegistry, IpcHandlerError } from '../registry';
import type { HostState } from '../../services/host-state';
import type { SessionService } from '../../sessions/service';
import type { SessionEventPump } from '../../sessions/events';
import { exportThread } from '../../sessions/lifecycle';
import { localScratchDir } from '../../services/session-init';
import { kvGet, kvSet, isFailure } from '../../services/settings';
import { SIDEBAR_UNREAD_SESSIONS_KEY, parseSidebarUnreadSessions, serializeSidebarUnreadSessions } from '../../../shared/sidebar-preferences';
import { emptyInterruptedRecoverySnapshot, type InterruptedRecoverySnapshot, type RecoveryResolveRequest, type RecoveryResolveResult } from '../../../contracts/session-recovery';
import type { Json } from '../contract';

export function registerSessionHandlers(registry: ChannelRegistry, deps: {
  sessions: SessionService;
  state: HostState;
  events: SessionEventPump;
  configRoot: string;
  chooseExportPath(defaultPath: string): Promise<string | undefined>;
  onAttentionResolved?(kind: 'permission' | 'elicit', payload: Json): void;
  onUnreadChanged?(): void | Promise<void>;
  recoveryState?(): InterruptedRecoverySnapshot;
  recoveryResolve?(request: RecoveryResolveRequest): Promise<RecoveryResolveResult>;
}): void {
  const { sessions, state, events } = deps;
  registry.registerAll({
    'session:new': context => {
      const value = payload(context);
      if (value.workdir != null && typeof value.workdir !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'workdir must be a path');
      if (value.workspaceId != null && typeof value.workspaceId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'workspaceId must be a string');
      if (value.projectRoot != null && typeof value.projectRoot !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'projectRoot must be a path');
      if (value.orchestrationMode !== undefined && typeof value.orchestrationMode !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'orchestrationMode must be a boolean');
      if (value.ultraMode !== undefined && typeof value.ultraMode !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'ultraMode must be a boolean');
      return sessions.newSession({ workdir: value.workdir as string | null | undefined, workspaceId: value.workspaceId as string | null | undefined,
        projectRoot: value.projectRoot as string | null | undefined,
        ...(typeof value.orchestrationMode === 'boolean' ? { orchestrationModeOverride: value.orchestrationMode } : {}),
        ...(typeof value.ultraMode === 'boolean' ? { ultraModeOverride: value.ultraMode } : {}) });
    },
    'session:list': () => sessions.listSessions(),
    'session:mention-candidates': context => {
      const value = payload(context);
      if (value.query !== undefined && typeof value.query !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'query must be a string');
      if (value.cursor !== undefined && typeof value.cursor !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'cursor must be a string');
      if (value.limit !== undefined && typeof value.limit !== 'number') throw new IpcHandlerError('BAD_REQUEST', 'limit must be a number');
      return sessions.mentionCandidates({
        ...(typeof value.query === 'string' ? { query: value.query } : {}),
        ...(typeof value.cursor === 'string' ? { cursor: value.cursor } : {}),
        ...(typeof value.limit === 'number' ? { limit: value.limit } : {}),
      }) as unknown as Promise<Json>;
    },
    'session:runtime-state': context => {
      const ids = payload(context).sessionIds;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > 256
        || ids.some(id => typeof id !== 'string' || !id || id.length > 512))) {
        throw new IpcHandlerError('BAD_REQUEST', 'sessionIds must be a bounded list of conversation identities');
      }
      return sessions.runtimeState(ids as string[] | undefined) as unknown as Promise<Json>;
    },
    'session:unread-list': () => {
      const stored = kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, deps.configRoot);
      if (isFailure(stored)) throw new IpcHandlerError(stored.code, stored.message);
      return { unreadSessionIds: parseSidebarUnreadSessions(stored) };
    },
    'session:mark-read': async context => {
      const value = payload(context);
      const clearAll = value.all === true;
      if (value.all !== undefined && typeof value.all !== 'boolean') {
        throw new IpcHandlerError('BAD_REQUEST', 'all must be a boolean');
      }
      const ids = value.sessionIds;
      if (ids !== undefined && (!Array.isArray(ids) || ids.length > 512
        || ids.some(id => typeof id !== 'string' || !id || id.length > 512))) {
        throw new IpcHandlerError('BAD_REQUEST', 'sessionIds must be a bounded list of conversation identities');
      }
      const stored = kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, deps.configRoot);
      if (isFailure(stored)) throw new IpcHandlerError(stored.code, stored.message);
      const current = parseSidebarUnreadSessions(stored);
      if (!clearAll && (!Array.isArray(ids) || ids.length === 0)) {
        return { unreadSessionIds: current };
      }
      const removeSet = clearAll ? null : new Set((ids as string[]).map(id => id.trim()).filter(Boolean));
      const next = removeSet ? current.filter(id => !removeSet.has(id)) : [];
      if (next.length !== current.length) {
        const written = kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(next), deps.configRoot);
        if (isFailure(written)) throw new IpcHandlerError(written.code, written.message);
        await deps.onUnreadChanged?.();
      }
      return { unreadSessionIds: next };
    },
    'session:list-archived': () => sessions.listArchivedSessions(),
    'session:search': context => {
      const value = payload(context);
      const query = requiredString(value, 'query');
      if (query.trim().length > 512) throw new IpcHandlerError('BAD_REQUEST', 'query exceeds maximum length');
      const limit = value.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 1 || limit > 50)) {
        throw new IpcHandlerError('BAD_REQUEST', 'limit must be a number between 1 and 50');
      }
      const cursor = value.cursor;
      if (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 512)) {
        throw new IpcHandlerError('BAD_REQUEST', 'cursor must be a bounded string');
      }
      const archiveScope = value.archiveScope;
      if (archiveScope !== undefined && archiveScope !== 'active' && archiveScope !== 'all' && archiveScope !== 'archived') {
        throw new IpcHandlerError('BAD_REQUEST', 'archiveScope must be active, all, or archived');
      }
      const workspaceId = value.workspaceId;
      if (workspaceId !== undefined && workspaceId !== null && (typeof workspaceId !== 'string' || workspaceId.length > 512)) {
        throw new IpcHandlerError('BAD_REQUEST', 'workspaceId must be a bounded string');
      }
      const projectRoot = value.projectRoot;
      if (projectRoot !== undefined && projectRoot !== null && (typeof projectRoot !== 'string' || projectRoot.length > 4096)) {
        throw new IpcHandlerError('BAD_REQUEST', 'projectRoot must be a bounded string');
      }
      const workdir = value.workdir;
      if (workdir !== undefined && workdir !== null && (typeof workdir !== 'string' || workdir.length > 4096)) {
        throw new IpcHandlerError('BAD_REQUEST', 'workdir must be a bounded string');
      }
      const workspacePaths = value.workspacePaths;
      if (workspacePaths !== undefined) {
        if (!Array.isArray(workspacePaths) || workspacePaths.length > 64 || workspacePaths.some(p => typeof p !== 'string' || p.length > 4096)) {
          throw new IpcHandlerError('BAD_REQUEST', 'workspacePaths must be a bounded array of strings');
        }
      }
      const roles = value.roles;
      const allowedRoles = new Set(['title', 'user', 'assistant', 'tool_result', 'tool', 'summary', 'thinking', 'tool_use', 'subagent']);
      if (roles !== undefined) {
        if (!Array.isArray(roles) || roles.length > 16 || roles.some(r => typeof r !== 'string' || !allowedRoles.has(r))) {
          throw new IpcHandlerError('BAD_REQUEST', 'roles contains an unknown search role');
        }
      }
      const sinceMs = value.sinceMs;
      if (sinceMs !== undefined && (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs) || sinceMs < 0)) {
        throw new IpcHandlerError('BAD_REQUEST', 'sinceMs must be a non-negative number');
      }
      const untilMs = value.untilMs;
      if (untilMs !== undefined && (typeof untilMs !== 'number' || !Number.isFinite(untilMs) || untilMs < 0)) {
        throw new IpcHandlerError('BAD_REQUEST', 'untilMs must be a non-negative number');
      }
      const maxHitsPerSession = value.maxHitsPerSession;
      if (maxHitsPerSession !== undefined && (typeof maxHitsPerSession !== 'number' || !Number.isFinite(maxHitsPerSession) || maxHitsPerSession < 1 || maxHitsPerSession > 3)) {
        throw new IpcHandlerError('BAD_REQUEST', 'maxHitsPerSession must be between 1 and 3');
      }
      const budgetMs = value.budgetMs;
      if (budgetMs !== undefined && (typeof budgetMs !== 'number' || !Number.isFinite(budgetMs) || budgetMs < 50 || budgetMs > 5000)) {
        throw new IpcHandlerError('BAD_REQUEST', 'budgetMs must be between 50 and 5000');
      }
      const operationId = value.operationId;
      if (operationId !== undefined && (typeof operationId !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(operationId))) {
        throw new IpcHandlerError('BAD_REQUEST', 'operationId must be a valid operation token');
      }
      return sessions.searchSessions({
        query,
        ...(typeof limit === 'number' ? { limit } : {}),
        ...(typeof cursor === 'string' && cursor ? { cursor } : {}),
        ...(archiveScope !== undefined ? { archiveScope } : {}),
        ...(typeof workspaceId === 'string' && workspaceId ? { workspaceId } : {}),
        ...(typeof projectRoot === 'string' && projectRoot ? { projectRoot } : {}),
        ...(typeof workdir === 'string' && workdir ? { workdir } : {}),
        ...(Array.isArray(workspacePaths) && workspacePaths.length > 0 ? { workspacePaths: workspacePaths as string[] } : {}),
        ...(Array.isArray(roles) && roles.length > 0 ? { roles: roles as import('../../../contracts/session-search').SessionSearchHitRole[] } : {}),
        ...(typeof sinceMs === 'number' ? { sinceMs } : {}),
        ...(typeof untilMs === 'number' ? { untilMs } : {}),
        ...(typeof maxHitsPerSession === 'number' ? { maxHitsPerSession } : {}),
        ...(typeof budgetMs === 'number' ? { budgetMs } : {}),
        ...(typeof operationId === 'string' ? { operationId } : {}),
      }) as unknown as Promise<Json>;
    },
    'session:search-index-status': () => sessions.searchIndexStatus() as unknown as Promise<Json>,
    'session:cancel-search': context => {
      const operationId = requiredString(payload(context), 'operationId');
      if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(operationId)) {
        throw new IpcHandlerError('BAD_REQUEST', 'operationId must be a valid operation token');
      }
      return sessions.cancelSessionSearch(operationId) as unknown as Promise<Json>;
    },
    'session:scan-missing': () => sessions.scanMissingSessions() as unknown as Promise<Json>,
    'session:recovery-state': () => (deps.recoveryState?.() ?? emptyInterruptedRecoverySnapshot()) as unknown as Json,
    'session:recovery-resolve': async context => {
      const value = payload(context);
      const action = value.action === 'resume' ? 'resume' : value.action === 'pause-all' ? 'pause-all' : null;
      if (!action) throw new IpcHandlerError('BAD_REQUEST', 'action must be resume or pause-all');
      const rawIds = value.resumeIds;
      if (rawIds !== undefined && (!Array.isArray(rawIds) || rawIds.length > 200
        || rawIds.some(id => typeof id !== 'string' || !id || id.length > 512))) {
        throw new IpcHandlerError('BAD_REQUEST', 'resumeIds must be a bounded list of conversation identities');
      }
      if (!deps.recoveryResolve) {
        const snapshot = deps.recoveryState?.() ?? emptyInterruptedRecoverySnapshot();
        return { ok: true, resumedIds: [], pausedIds: [], failed: [], snapshot } as unknown as Json;
      }
      return await deps.recoveryResolve({
        action,
        ...(rawIds ? { resumeIds: rawIds as string[] } : {}),
      }) as unknown as Json;
    },
    'session:view-retain': context => {
      context.assertCurrent?.();
      const value = payload(context), id = requiredString(value, 'sessionId'), viewId = requiredString(value, 'viewId');
      if (!/^[a-zA-Z0-9_-]{1,256}$/.test(viewId)) throw new IpcHandlerError('BAD_REQUEST', 'Invalid conversation view token');
      return sessions.retainView(context.senderId, id, viewId);
    },
    'session:view-release': context => {
      context.assertCurrent?.();
      const value = payload(context), id = requiredString(value, 'sessionId'), viewId = requiredString(value, 'viewId');
      if (!/^[a-zA-Z0-9_-]{1,256}$/.test(viewId)) throw new IpcHandlerError('BAD_REQUEST', 'Invalid conversation view token');
      return sessions.releaseView(context.senderId, id, viewId);
    },
    'side-task:list': context => sessions.listSideTasks(requiredString(payload(context), 'parentSessionId')),
    'side-task:create': context => {
      const value = payload(context);
      return sessions.createSideTask(requiredString(value, 'parentSessionId'), value.initialTitleIndex);
    },
    'side-task:touch': context => sessions.touchSideTask(requiredString(payload(context), 'sessionId')),
    'side-task:close': context => sessions.closeSideTask(requiredString(payload(context), 'sessionId')),
    'session:rename': context => {
      const value = payload(context); return sessions.rename(requiredString(value, 'sessionId'), requiredString(value, 'title'));
    },
    'session:set-pinned': context => {
      const value = payload(context);
      if (typeof value.pinned !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'pinned must be a boolean');
      return sessions.setPinned(requiredString(value, 'sessionId'), value.pinned);
    },
    'session:archive': context => {
      const value = payload(context); return sessions.setArchived(requiredString(value, 'sessionId'), true, typeof value.displayTitle === 'string' ? value.displayTitle : undefined);
    },
    'session:unarchive': context => sessions.setArchived(requiredString(payload(context), 'sessionId'), false),
    'session:history': context => sessions.history(requiredString(payload(context), 'sessionId')),
    'session:history-page': context => {
      const value = payload(context);
      const cursor = typeof value.cursor === 'string' ? value.cursor : undefined;
      const aroundTurnId = typeof value.aroundTurnId === 'string' ? value.aroundTurnId : undefined;
      if (cursor && aroundTurnId) {
        throw new IpcHandlerError('BAD_REQUEST', 'cursor and aroundTurnId cannot be combined');
      }
      return sessions.historyPage(requiredString(value, 'sessionId'), {
        ...(cursor ? { cursor } : {}),
        ...(aroundTurnId ? { aroundTurnId } : {}),
        ...(typeof value.limit === 'number' ? { limit: value.limit } : {}),
        ...(typeof value.itemsView === 'string' ? { itemsView: value.itemsView } : {}),
        ...(typeof value.sortDirection === 'string' ? { sortDirection: value.sortDirection } : {}),
      });
    },
    'session:history-items': context => {
      const value = payload(context);
      return sessions.historyItems(requiredString(value, 'sessionId'), {
        turnId: requiredString(value, 'turnId'),
        ...(typeof value.beforeItemId === 'string' ? { beforeItemId: value.beforeItemId } : {}),
        ...(typeof value.cursor === 'string' ? { cursor: value.cursor } : {}),
        ...(typeof value.limit === 'number' ? { limit: value.limit } : {}),
        ...(typeof value.sortDirection === 'string' ? { sortDirection: value.sortDirection } : {}),
      });
    },
    'session:fork': context => {
      const value = payload(context);
      for (const field of ['beforeMessageUuid', 'afterMessageUuid', 'lastTurnId', 'beforeTurnId'] as const) {
        if (value[field] != null && typeof value[field] !== 'string') {
          throw new IpcHandlerError('BAD_REQUEST', `${field} must be a string`);
        }
      }
      if (value.inheritGoal !== undefined && typeof value.inheritGoal !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'inheritGoal must be a boolean');
      return sessions.forkSession(requiredString(value, 'sessionId'), {
        ...(typeof value.beforeMessageUuid === 'string' ? { beforeMessageUuid: value.beforeMessageUuid } : {}),
        ...(typeof value.afterMessageUuid === 'string' ? { afterMessageUuid: value.afterMessageUuid } : {}),
        ...(typeof value.lastTurnId === 'string' ? { lastTurnId: value.lastTurnId } : {}),
        ...(typeof value.beforeTurnId === 'string' ? { beforeTurnId: value.beforeTurnId } : {}),
        inheritGoal: value.inheritGoal === true,
      });
    },
    'session:export': context => {
      const id = requiredString(payload(context), 'sessionId');
      return exportThread({ read: () => sessions.exportMessages(id), assertCurrent: context.assertCurrent,
        choosePath: context.role === 'mobile' ? async defaultPath => {
          context.assertCurrent?.();
          const directory = join(deps.configRoot, 'exports', randomUUID());
          await mkdir(directory, { recursive: true, mode: 0o700 }); context.assertCurrent?.();
          return join(directory, basename(defaultPath));
        } : deps.chooseExportPath,
        directory: async () => { const path = await sessions.directory(id); return path.startsWith('ssh://') ? localScratchDir(id, deps.configRoot) : path; } });
    },
    'chat:rewind-preview': context => {
      const value = payload(context);
      if (value.messageUuid != null && typeof value.messageUuid !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'messageUuid must be a string');
      if (value.turnId != null && typeof value.turnId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'turnId must be a string');
      return sessions.rewind(requiredString(value, 'sessionId'), typeof value.messageUuid === 'string' ? value.messageUuid : '', 'both', true, typeof value.turnId === 'string' ? value.turnId : '');
    },
    'chat:rewind-from': context => {
      const value = payload(context);
      if (value.messageUuid != null && typeof value.messageUuid !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'messageUuid must be a string');
      if (value.turnId != null && typeof value.turnId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'turnId must be a string');
      const scope = value.scope === undefined ? 'conversation' : value.scope;
      if (scope !== 'conversation' && scope !== 'both') throw new IpcHandlerError('BAD_REQUEST', 'scope must be conversation or both');
      return sessions.rewind(requiredString(value, 'sessionId'), typeof value.messageUuid === 'string' ? value.messageUuid : '', scope, false, typeof value.turnId === 'string' ? value.turnId : '');
    },
    'chat:edit-prepare': context => {
      const value = payload(context);
      if (value.turnId != null && typeof value.turnId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'turnId must be a string');
      return sessions.editPrepare(requiredString(value, 'sessionId'), typeof value.messageUuid === 'string' ? value.messageUuid : '',
        typeof value.turnId === 'string' ? value.turnId : undefined);
    },
    'chat:edit-message': context => {
      const value = payload(context);
      if (value.text != null && typeof value.text !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'text must be a string');
      const text = typeof value.text === 'string' ? value.text : '';
      if (value.displayMetadata != null && (typeof value.displayMetadata !== 'object' || Array.isArray(value.displayMetadata))) {
        throw new IpcHandlerError('BAD_REQUEST', 'displayMetadata must be an object');
      }
      if (value.media != null && !Array.isArray(value.media)) throw new IpcHandlerError('BAD_REQUEST', 'media must be an array');
      if (value.turnId != null && typeof value.turnId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'turnId must be a string');
      return sessions.editMessage(requiredString(value, 'sessionId'), typeof value.messageUuid === 'string' ? value.messageUuid : '',
        text, value.displayMetadata as Json | undefined, Array.isArray(value.media) ? value.media as Json[] : undefined,
        typeof value.turnId === 'string' ? value.turnId : undefined, { frame: true });
    },
    'session:delete': context => {
      const value = payload(context);
      if (value.wipeWorkspace !== undefined && typeof value.wipeWorkspace !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'wipeWorkspace must be a boolean');
      return sessions.deleteSession(requiredString(value, 'sessionId'), value.wipeWorkspace === true);
    },
    'chat:send': context => {
      const value = payload(context);
      return sessions.send(
        requiredString(value, 'sessionId'),
        value,
        undefined,
        undefined,
        { frame: true, allowFriendDispatch: true },
      );
    },
    'chat:continue': context => sessions.continueTurn(requiredString(payload(context), 'sessionId')),
    'chat:side-question': async (context): Promise<Json> => {
      const value = payload(context);
      try {
        return { ok: true, ...await sessions.sideQuestion(requiredString(value, 'sessionId'), requiredString(value, 'question'),
          { ownerId: context.senderId, requestId: requiredString(value, 'requestId') }) };
      } catch (error) {
        if (error instanceof IpcHandlerError && error.code === 'ABORTED') return { ok: false, cancelled: true, error: error.message };
        throw error;
      }
    },
    'chat:side-question:cancel': context => sessions.cancelSideQuestion({ ownerId: context.senderId, requestId: requiredString(payload(context), 'requestId') }),
    'chat:follow-up': context => {
      const value = payload(context);
      return sessions.followUp(
        requiredString(value, 'sessionId'),
        value,
        { frame: true },
      );
    },
    'chat:interrupt': context => {
      const value = payload(context);
      if (value.origin !== undefined && value.origin !== 'user-stop' && value.origin !== 'targeted-turn') throw new IpcHandlerError('BAD_REQUEST', 'Invalid public interrupt origin');
      if (value.expectedTurnId != null && typeof value.expectedTurnId !== 'string') throw new IpcHandlerError('BAD_REQUEST', 'expectedTurnId must be a turn identity');
      const expected = value.origin === 'targeted-turn' ? requiredString(value, 'expectedTurnId') : typeof value.expectedTurnId === 'string' ? value.expectedTurnId : undefined;
      return sessions.interrupt(requiredString(value, 'sessionId'), expected, value.origin ?? 'user-stop');
    },
    'approval-review:approve': context => {
      const value = payload(context);
      if (!value.event || typeof value.event !== 'object' || Array.isArray(value.event)) throw new IpcHandlerError('BAD_REQUEST', 'A denied review event is required');
      context.assertCurrent?.();
      return sessions.requestSession(requiredString(value, 'sessionId'), 'session/approveApprovalReviewDenial', { event: value.event });
    },
    'permission:pending': context => state.pendingApprovalCards(requiredString(payload(context), 'sessionId')),
    'elicit:pending': context => state.pendingElicitCards(requiredString(payload(context), 'sessionId')),
    'permission:respond': async context => {
      const value = payload(context); const result = await events.respond(value, true, context.assertCurrent);
      deps.onAttentionResolved?.('permission', value); return result;
    },
    'elicit:respond': async context => {
      const value = payload(context); const result = await events.respond(value, false);
      deps.onAttentionResolved?.('elicit', value); return result;
    },
    'planning-input:pending': context => sessions.pendingPlanningInput(requiredString(payload(context), 'sessionId'), context.assertCurrent),
    'planning-input:answer': context => { const value = payload(context); return sessions.answerPlanningInput(requiredString(value, 'sessionId'), value, context.assertCurrent); },
    'question:pending': context => sessions.pendingQuestions(requiredString(payload(context), 'sessionId'), context.assertCurrent),
    'question:answer': context => {
      const value = payload(context);
      for (const key of ['requestId', 'turnId', 'clientResponseId']) requiredString(value, key);
      return sessions.answerQuestion(requiredString(value, 'sessionId'), value, context.assertCurrent);
    },
  }, 'sessions');
}
