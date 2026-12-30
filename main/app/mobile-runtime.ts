import type { FriendMessage, FriendReceiveReceipt } from '../../shared/friends';
import type { IpcRouter } from '../ipc/router';
import type { ChannelRegistry } from '../ipc/registry';
import { IpcHandlerError } from '../ipc/registry';
import { registerMobileBridgeHandlers } from '../ipc/handlers/mobile-bridge';
import type { SessionService } from '../sessions/service';
import { MobileBridgeService } from '../services/mobile/service';
import type { MobileAccount, MobileCallContext, MobileEngineOwner, DesktopNativeTransport } from '../services/mobile/protocol';
import type { ThreadToolsService } from '../services/thread-tools';
import type { MediaFiles } from '../services/media-files';
import type { FileService } from '../services/files';
import type { DigramService } from '../digram/service';
import type { ComposerPredictions } from '../services/composer-predictions';
import type { DraftPolishService } from '../services/draft-polish';
import type { BotsService } from '../services/bots';
import { mobileDesktopResource, mobileMediaPreview } from '../services/mobile/previews';
import type { MobilePushKind } from '../services/mobile/push';
import { badRequest, mediaItems } from '../services/mobile/protocol';
import { object, string, type JsonObject } from '../services/service-types';

export interface MobileBotsRequestExtras {
  cronRunNow?: (id: string) => Promise<JsonObject>;
  uploadAttachment?: (payload: JsonObject) => Promise<JsonObject>;
}

export async function executeMobileBotsRequest(
  bots: BotsService,
  op: string,
  payload: JsonObject,
  extras?: MobileBotsRequestExtras,
): Promise<JsonObject> {
  switch (op) {
    case 'overview':
      return bots.mobileOverview() as unknown as JsonObject;
    case 'create':
      return await bots.create(payload) as unknown as JsonObject;
    case 'update':
      return await bots.update(payload) as unknown as JsonObject;
    case 'delete': {
      const snapshot = await bots.delete(payload);
      return { deleted: true, snapshot } as unknown as JsonObject;
    }
    case 'reorder': {
      const snapshot = bots.reorder(payload);
      return { snapshot } as unknown as JsonObject;
    }
    case 'ensure_home': {
      const id = string(payload.id) || string(payload.botId);
      if (!id.trim()) throw badRequest('Bot id is required');
      return await bots.ensureHomeSession(id.trim()) as unknown as JsonObject;
    }
    case 'activity': {
      const id = string(payload.id) || string(payload.botId);
      if (!id.trim()) throw badRequest('Bot id is required');
      const activity = await bots.activity({ id: id.trim() });
      return { activity } as unknown as JsonObject;
    }
    case 'read_memory': {
      const id = string(payload.id) || string(payload.botId);
      if (!id.trim()) throw badRequest('Bot id is required');
      const memory = bots.readMemory({ id: id.trim() });
      return { memory } as unknown as JsonObject;
    }
    case 'write_memory': {
      const memory = await bots.writeMemory(payload);
      return { memory } as unknown as JsonObject;
    }
    case 'item_upsert':
      return bots.upsertItem(payload) as unknown as JsonObject;
    case 'item_delete':
      return bots.deleteItem(payload) as unknown as JsonObject;
    case 'look_now': {
      const upNext = await bots.lookNow(payload);
      return { upNext } as unknown as JsonObject;
    }
    case 'look_stop': {
      const upNext = await bots.stopLook(payload);
      return { upNext } as unknown as JsonObject;
    }
    case 'up_next_seen': {
      const upNext = bots.markUpNextSeen(payload);
      return { upNext } as unknown as JsonObject;
    }
    case 'suggestion_start':
      return await bots.startSuggestion(payload) as unknown as JsonObject;
    case 'suggestion_dismiss': {
      const upNext = bots.dismissSuggestion(payload);
      return { upNext } as unknown as JsonObject;
    }
    case 'followup_check_cancel':
      return await bots.cancelFollowupCheck(payload) as unknown as JsonObject;
    case 'automation_run_now': {
      const automationId = (string(payload.automationId) || string(payload.taskId) || string(payload.id)).trim();
      if (!automationId) throw badRequest('Automation id is required');
      if (!extras?.cronRunNow) throw badRequest('Automation scheduler is unavailable');
      const outcome = object(await extras.cronRunNow(automationId));
      if (outcome.ok === false) {
        throw new IpcHandlerError('AUTOMATION_RUN_FAILED', string(outcome.error) || 'Failed to run automation');
      }
      return outcome;
    }
    case 'group_room': {
      const room = bots.getGroupRoom(payload);
      return { room } as unknown as JsonObject;
    }
    case 'group_create':
      return await bots.createGroup(payload) as unknown as JsonObject;
    case 'group_update':
      return await bots.updateGroup(payload) as unknown as JsonObject;
    case 'group_delete': {
      const snapshot = await bots.deleteGroup(payload);
      return { deleted: true, snapshot } as unknown as JsonObject;
    }
    case 'group_reorder': {
      const snapshot = bots.reorderGroups(payload);
      return { snapshot } as unknown as JsonObject;
    }
    case 'group_mark_read': {
      const snapshot = bots.markGroupRead(payload);
      return { snapshot } as unknown as JsonObject;
    }
    case 'group_send': {
      let forwardPayload = payload;
      if (payload.media !== undefined && payload.media !== null) {
        const parsedMedia = mediaItems(payload.media);
        if (parsedMedia.length > 0) {
          if (!extras?.uploadAttachment) {
            throw badRequest('Attachment upload is unavailable');
          }
          const stagedPaths: string[] = [];
          for (const item of parsedMedia) {
            const uploaded = object(await extras.uploadAttachment({
              name: item.filename,
              type: item.mimeType,
              buffer: item.bytes.toString('base64'),
            }));
            const path = string(uploaded.path).trim();
            if (!path) throw new IpcHandlerError('UPLOAD_FAILED', 'Desktop did not confirm the group attachment');
            stagedPaths.push(path);
          }
          const existing = Array.isArray(payload.attachments)
            ? payload.attachments.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
            : [];
          const { media: _rawMedia, ...rest } = payload;
          forwardPayload = { ...rest, attachments: [...existing, ...stagedPaths] };
        }
      }
      const sent = await bots.sendGroupMessage(forwardPayload);
      const groupId = typeof forwardPayload.groupId === 'string' ? forwardPayload.groupId.trim() : '';
      let room: unknown;
      if (groupId) {
        try { room = bots.getGroupRoom({ id: groupId }); } catch { /* group summary in sent remains sufficient */ }
      }
      return { ...sent, ...(room ? { room } : {}) } as unknown as JsonObject;
    }
    case 'group_stop': {
      const stopped = await bots.stopGroup(payload);
      const groupId = typeof payload.groupId === 'string' ? payload.groupId.trim() : '';
      let room: unknown;
      if (groupId) {
        try { room = bots.getGroupRoom({ id: groupId }); } catch { /* group summary in stopped remains sufficient */ }
      }
      return { ...stopped, ...(room ? { room } : {}) } as unknown as JsonObject;
    }
    default:
      throw badRequest(`Unsupported Bot operation: ${op}`);
  }
}

export function mobileEngineOwner(sessions: SessionService): MobileEngineOwner | undefined {
  const current = sessions.engine();
  return current && !current.client.isClosed() ? { engine: current.client, generation: current.generation } : undefined;
}

/** The phone uses the ordinary named handlers with a pinned engine and a distinct caller identity. */
export function createMobileRuntime(deps: {
  connectionChanged?: () => void;
  friendMessage?: (message: FriendMessage, signal: AbortSignal) => Promise<FriendReceiveReceipt>;
  friendRevoked?: (friendshipId: string) => Promise<void>;
  friendConnected?: () => void;
  friendDisconnected?: () => void;
  registry: ChannelRegistry; router: IpcRouter; sessions: SessionService; configRoot: string;
  serverURL?: string | (() => string); relayURL: string | (() => string); account(): MobileAccount | undefined; isClosing(): boolean; authorizationExpired?(): void;
  hostname?: string;
  appVersion?: string;
  log?: (event: string, fields: JsonObject) => void;
  diagnosticsEnabled?: () => boolean;
  threadTools?: Pick<ThreadToolsService, 'receiveRemote'>;
  media?: Pick<MediaFiles, 'grant' | 'respond'>;
  files?: Pick<FileService, 'inlineVisualizationContent'>;
  digram?: Pick<DigramService, 'store' | 'icon'>;
  composerPredictions?: Pick<ComposerPredictions, 'allocateOwnerId' | 'availability' | 'source' | 'predict' | 'cancel' | 'detachOwner'>;
  draftPolish?: Pick<DraftPolishService, 'polish' | 'cancel'>;
  bots?: BotsService;
  cronRunNow?: (id: string) => Promise<JsonObject>;
  deviceStatus?: () => Promise<Record<string, string>>;
  desktopNative?: DesktopNativeTransport;
  desktopExecution?: Pick<import('../services/remote-execution-host').RemoteExecutionHost, 'attach' | 'detach' | 'invoke'>;
  unreadChanged?: () => void;
  isDesktopViewingSession?: (sessionId: string, remoteOrigin: boolean) => boolean;
  suppressPushNotice?: (sessionId: string, kind: MobilePushKind, options?: { authFailed?: boolean; channelDelivered?: boolean; turnId?: string }) => boolean;
  suppressSessionUnread?: (sessionId: string, options?: { turnId?: string }) => boolean;
  sessionTitle?: (sessionId: string) => string | undefined;
}): MobileBridgeService {
  const withCatalogOwner = async <T>(context: MobileCallContext, operation: () => Promise<T>): Promise<T> => {
    const current = deps.sessions.engine();
    const assertCurrent = (): void => {
      context.signal.throwIfAborted();
      if (deps.isClosing()) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
      const latest = deps.sessions.engine();
      if (!current || current.client.isClosed() || current.client !== context.owner.engine
        || current.generation !== context.owner.generation || latest?.client !== current.client || latest.generation !== current.generation) {
        throw new IpcHandlerError('ENGINE_DISCONNECTED', 'The mobile catalog request belongs to a previous engine connection');
      }
    };
    assertCurrent();
    const result = await deps.sessions.withEngineOwner(current!, context.signal, operation);
    assertCurrent(); return result;
  };
  const service = new MobileBridgeService({
    connectionChanged: deps.connectionChanged,
    sessionInterestChanged: id => deps.sessions.sessionInterestChanged(id),
    friendMessage: deps.friendMessage,
    friendRevoked: deps.friendRevoked, friendConnected: deps.friendConnected, friendDisconnected: deps.friendDisconnected,
    configRoot: deps.configRoot, serverURL: deps.serverURL, relayURL: deps.relayURL, account: deps.account,
    hostname: deps.hostname,
    appVersion: deps.appVersion,
    authorizationExpired: deps.authorizationExpired,
    deviceStatus: deps.deviceStatus,
    desktopNative: deps.desktopExecution ?? deps.desktopNative,
    unreadChanged: deps.unreadChanged,
    isDesktopViewingSession: deps.isDesktopViewingSession,
    suppressPushNotice: deps.suppressPushNotice,
    suppressSessionUnread: deps.suppressSessionUnread,
    sessionTitle: deps.sessionTitle,
    log: deps.log,
    diagnosticsEnabled: deps.diagnosticsEnabled,
    engineOwner: () => mobileEngineOwner(deps.sessions),
    ensureEngineOwner: async signal => {
      signal.throwIfAborted();
      const previous = deps.sessions.engine();
      try { await deps.sessions.client(); }
      catch (error) {
        // A closed slot is retired by client(); only connection acquisition may retry it.
        if (!previous?.client.isClosed() || deps.sessions.engine() || deps.isClosing()
          || !(error instanceof IpcHandlerError) || error.code !== 'ENGINE_DISCONNECTED') throw error;
        signal.throwIfAborted(); await deps.sessions.client();
      }
      signal.throwIfAborted();
    },
    catalogPage: (cursor, context) => withCatalogOwner(context, async () => {
      const page = await deps.sessions.catalogPage({ cursor, limit: 100, signal: context.signal });
      const filtered = page.rows.map(object).filter(row => {
        const id = string(row.id);
        const role = string(row.botRole);
        if (role === 'look-around' || role === 'tidy-up' || role === 'group-member' || role === 'followup-check' || role === 'proactive-watch') return false;
        if (id && deps.bots?.isCatalogHiddenSession(id)) return false;
        return true;
      });
      return { ...page, rows: filtered };
    }),
    catalogRow: (id, context, priority) => withCatalogOwner(context, async () => {
      if (deps.bots?.isCatalogHiddenSession(id)) return null;
      const row = await deps.sessions.catalogRow(id, { signal: context.signal, priority });
      if (!row) return null;
      const role = string(object(row).botRole);
      if (role === 'look-around' || role === 'tidy-up' || role === 'group-member' || role === 'followup-check' || role === 'proactive-watch') return null;
      return row;
    }),
    catalogVisible: id => deps.sessions.isCatalogVisible(id) && !deps.bots?.isCatalogHiddenSession(id),
    isGroupMemberSession: id => deps.bots?.isGroupMemberSession(id) === true,
    isBotCoordinatorSession: id => deps.sessions.isBotCoordinatorSession(id),
    followSession: async (sessionId, { signal, owner, onHistory, priority }) => {
      const current = deps.sessions.engine();
      const assertCurrent = (): void => {
        signal.throwIfAborted();
        if (deps.isClosing()) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
        const latest = deps.sessions.engine();
        if (!current || current.client.isClosed() || latest?.client !== current.client || latest.generation !== owner.generation || current.client !== owner.engine) {
          throw new IpcHandlerError('ENGINE_DISCONNECTED', 'The mobile follow request belongs to a previous engine connection');
        }
      };
      assertCurrent();
      return deps.sessions.withEngineOwner(current!, signal, () => deps.sessions.followHistory(sessionId, undefined, { priority, source: 'thread', signal }, onHistory));
    },
    desktopMediaResponse: deps.media ? (payload, signal) => mobileDesktopResource(deps.media!, payload, signal) : undefined,
    mediaPreview: deps.media ? (sessionId, path, signal, options) => mobileMediaPreview(deps.media!, sessionId, path, signal, options) : undefined,
    inlineVisualizationPreview: deps.files ? async (sessionId, path) => object(await deps.files!.inlineVisualizationContent({ sessionId, filePath: path })) : undefined,
    diagramPreview: deps.digram ? async (sessionId, id) => {
      const document = deps.digram!.store.load(id, sessionId), icons: JsonObject = {};
      for (const page of document.pages) for (const node of page.nodes) {
        const key = string(node.icon); if (!key || Object.hasOwn(icons, key)) continue;
        const path = await deps.digram!.icon(key); if (path !== undefined) icons[key] = path;
      }
      return { document, icons };
    } : undefined,
    composerPredictions: deps.composerPredictions,
    draftPolish: deps.draftPolish,
    botsOverview: deps.bots ? () => deps.bots!.mobileOverview() as unknown as JsonObject : undefined,
    botsRequest: deps.bots
      ? (op, payload, context) => withCatalogOwner(context, () => executeMobileBotsRequest(deps.bots!, op, payload, {
        cronRunNow: deps.cronRunNow,
        uploadAttachment: async uploadPayload => {
          const res = await deps.router.routeHost('mobile', 'chat:upload', [uploadPayload], () => context.signal.throwIfAborted(), context.signal);
          if (!res.ok) throw new IpcHandlerError(res.error.error.code, res.error.error.message);
          return object(res.value);
        },
      }))
      : undefined,
    threadRequest: deps.threadTools ? async (name, payload, context) => {
      const current = deps.sessions.engine();
      const assertCurrent = (): void => {
        context.assertCurrent();
        if (deps.isClosing()) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
        if (!current || current.client.isClosed() || current.client !== context.owner.engine || current.generation !== context.owner.generation) {
          throw new IpcHandlerError('ENGINE_DISCONNECTED', 'The remote chat request belongs to a previous engine connection');
        }
      };
      assertCurrent();
      return deps.sessions.withEngineOwner(current!, context.signal, () => deps.threadTools!.receiveRemote(name, payload, { ...context, assertCurrent }));
    } : undefined,
    dispatch: async (channel, args, { signal, owner, desktopSenderId }) => {
      const current = deps.sessions.engine();
      const assertCurrent = (): void => {
        signal.throwIfAborted();
        if (deps.isClosing()) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
        const latest = deps.sessions.engine();
        if (!current || current.client.isClosed() || latest?.client !== current.client || latest.generation !== owner.generation || current.client !== owner.engine) {
          throw new IpcHandlerError('ENGINE_DISCONNECTED', 'The mobile request belongs to a previous engine connection');
        }
      };
      assertCurrent();
      return deps.sessions.withEngineOwner(current!, signal, async () => {
        const result = await deps.router.routeHost('mobile', channel, args, assertCurrent, signal, desktopSenderId);
        if (!result.ok) throw new IpcHandlerError(result.error.error.code, result.error.error.message);
        return result.value;
      });
    },
    desktopDispatch: deps.desktopExecution ? async (channel, args, { signal, owner, desktopSenderId, desktopClientId }) => {
      const current = deps.sessions.engine();
      const assertCurrent = (): void => {
        signal.throwIfAborted();
        if (deps.isClosing()) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
        const latest = deps.sessions.engine();
        if (!current || current.client.isClosed() || latest?.client !== current.client || latest.generation !== owner.generation || current.client !== owner.engine) {
          throw new IpcHandlerError('ENGINE_DISCONNECTED', 'The remote desktop request belongs to a previous engine connection');
        }
      };
      assertCurrent();
      return deps.sessions.withEngineOwner(current!, signal, () =>
        deps.desktopExecution!.invoke(channel, args, {
          signal,
          owner,
          desktopSenderId,
          desktopClientId,
          assertCurrent,
        }),
      );
    } : undefined,
  });
  registerMobileBridgeHandlers(deps.registry, service);
  deps.registry.register('artifacts:remote-resource', async context => {
    if (!deps.media) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'Media previews are unavailable');
    return await mobileDesktopResource(deps.media, object(context.args[0]), context.signal ?? new AbortController().signal);
  }, 'artifacts');
  return service;
}
