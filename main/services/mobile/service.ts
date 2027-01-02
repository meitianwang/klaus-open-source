import { isFastModePreferenceKey } from '../../../shared/model-fast-mode';
import { parseSidebarUnreadSessions, serializeSidebarUnreadSessions, SIDEBAR_UNREAD_SESSIONS_KEY } from '../../../shared/sidebar-preferences';
import { kvGet, kvSet } from '../settings';
import { isKiroNativeEffort } from '../../../shared/kiro-model-catalog';
import { isTraeNativeEffort } from '../../../shared/trae-model-catalog';
import type { FriendMessage } from '../../../shared/friends';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket, { WebSocketServer } from 'ws';
import type { Json } from '../../ipc/contract';
import { object, SerialMutations, string, type JsonObject } from '../service-types';
import { modelSource, readSessionModel, THINKING_LEVELS } from '../session-store';
import { composerMenu, isBotInternalSessionRow, MobileProjection, projectRows } from './projection';
import { attachmentUpload, authMode, authorized, badRequest, elicitationResponse, extractMobileProviderCode, mainModel, mediaItems, messageText, MOBILE_BODY_LIMIT, MOBILE_FEATURES, MobileError, mobileError, mobileHttpStatusForErrorCode, nonempty, optionText, pathBase, permissionResponse, questionAnswer, required, sameOwner, short, slashName, stripMobileErrorEnvelope, thinking, title, workdir, workspaceId, type DesktopNativeTransport, type IncomingMedia, type MobileAccount, type MobileCall, type MobileCallContext, type MobileDispatch, type MobileEngineOwner } from './protocol';
import { MobileRelay } from './relay';
import { DirectDesktopServer } from './direct-server';
import { desktopLegacyFrameSafe, desktopResponseFrames } from './desktop-wire';
import { DESKTOP_REMOTE_CHANNELS, DESKTOP_REMOTE_CHUNK_BYTES, DESKTOP_REMOTE_FRAME_LIMIT, DESKTOP_REMOTE_PROTOCOL_VERSION, DESKTOP_REMOTE_REQUEST_LIMIT, desktopRemoteChannelAllowed, desktopRemoteEventAllowed, desktopRemoteJson } from '../../../contracts/desktop-remote';
import { DESKTOP_TRANSPORT_FEATURES, DesktopRetiredSequences, desktopOperationSequence, desktopRemotePolicy, desktopRemotePriority, desktopRemoteSubprocessHeavy, type DesktopRemotePolicy, type DesktopRemotePriority } from '../../../contracts/desktop-remote-policy';
import { hasForbiddenNotificationChars } from '../../../contracts/approval-display-escape';
import { sanitizeMobilePushLabel, sanitizeMobilePushPreviewText, type MobilePushKind, type MobilePushPermissionPreview } from './push';
import { mobileDeviceId, readDefaultMobileDeviceName, readMobileMachineIdentifier, relayURL, MobileSettingsStore, type MobileSettings } from './settings';
import { encodedSocketFrame, httpReply, MESSAGE_CHUNKING_LEVEL, MESSAGE_OUTBOUND_CAPACITY, MESSAGE_CLIENT_IDLE_TIMEOUT_MS, MESSAGE_IDLE_SWEEP_INTERVAL_MS, readRequest, ReliableDelivery, ReliableDeliveryStore, responseText, socketBytes, stopSocket, type ChunkingProfile } from './transport';
import { MobileTaskStreams, taskCursor } from './task-stream';
import { REMOTE_THREAD_OPERATIONS, type RemoteThreadOperation } from '../remote-thread-client';
import { MobileCatalog, catalogAccountKey, catalogCursor, type CatalogSourcePage } from './catalog';
import { MobileHydrationQueue } from './hydration-queue';
import { diagnosticMetadata, diagnosticRequest, diagnosticResponse, MobileLoadDiagnostics, type DiagnosticMetadata } from './load-diagnostics';
import { splitDynamicToolMedia } from '../tool-media';
import { activeFollowEvents, followQuestions } from './follow-snapshot';
import { INLINE_VIS_MAX_BYTES } from '../../../contracts/inline-visualization';
import { applyModelPreference, MobileModelConfigProjection, modelConfigSession, modelConfigUpdate, modelPreference, type MobileModelPreference } from './model-config';
import { mobileNewChatBranch, mobileNewChatContext, mobileNewChatRun, type MobileNewChatRun } from './new-chat';
import { FOLLOW_UP_MODE_KEY, followUpMode, followUpPayload, uploadFollowUpMedia, mobileFollowUpIntent, MobileFollowUpControls, payloadFingerprint, type MobileFollowUpIntent } from './follow-ups';
import { COMPOSER_PREDICTIONS_ACCEPTED_KEY, COMPOSER_PREDICTIONS_ENABLED_KEY, type ComposerPredictions } from '../composer-predictions';
import type { DraftPolishInput, DraftPolishService, DraftPolishTokenHint } from '../draft-polish';
import { NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY } from '../../../shared/notification-preferences';
import { compactMobileEngineEvent, compactMobileEngineFrames, compactMobileHistory, LiveCreatedThreadReconciler } from './transcript-compact';
import {
  compactMobileSessionSearchResponse,
  isSessionSearchUnsupportedError,
  parseMobileHistoryPageOptions,
  parseMobileSessionSearchCancelRequest,
  parseMobileSessionSearchRequest,
  translateMobileSearchError,
  type ParsedMobileHistoryPageOptions,
} from './session-search';

/** Loopback HTTP keep-alive stays well above undici's pooled reuse window to prevent 5s FIN races. */
export const MOBILE_LOOPBACK_KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** Strictly greater than keepAliveTimeout as required by Node's HTTP server timeout invariants. */
export const MOBILE_LOOPBACK_HEADERS_TIMEOUT_MS = 66_000;

export interface MobileThreadContext {
  accountId: string; localHostId: string; signal: AbortSignal; owner: MobileEngineOwner; assertCurrent(): void;
}

export interface MobileBridgeDeps {
  connectionChanged?: () => void;
  sessionInterestChanged?: (sessionId: string) => void;
  friendMessage?: (message: FriendMessage, signal: AbortSignal) => Promise<{ accepted: true; taskId: string; awaitingAuthorization: boolean; threadId?: string }>;
  friendRevoked?: (friendshipId: string) => Promise<void>;
  friendConnected?: () => void;
  friendDisconnected?: () => void;
  configRoot: string; serverURL?: string | (() => string); relayURL: string | (() => string); dispatch: MobileDispatch; desktopDispatch?: MobileDispatch; engineOwner(): MobileEngineOwner | undefined;
  ensureEngineOwner?: (signal: AbortSignal) => Promise<void>;
  account(): MobileAccount | undefined; env?: NodeJS.ProcessEnv; fetch?: typeof fetch; platform?: NodeJS.Platform;
  machineIdentifier?: () => Promise<string | undefined>; hostname?: string; appVersion?: string; heartbeatMs?: number; fullRegisterIntervalMs?: number; retryDelaysMs?: number[]; requestTimeoutMs?: number;
  authorizationExpired?: () => void;
  /**
   * Live relay reachability per device id. The cloud list derives status from
   * heartbeats, which stay fresh for two minutes after a desktop went away;
   * the relay connection is what actually decides whether a mention can be
   * delivered, so it wins when known.
   */
  deviceStatus?: () => Promise<Record<string, string>>;
  socketHeartbeatMs?: number; socketPongTimeoutMs?: number; composerRetryDelaysMs?: number[];
  log?: (event: string, fields: JsonObject) => void;
  diagnosticsEnabled?: () => boolean;
  followSession?: (sessionId: string, context: MobileCallContext & { onHistory?: (history: Json) => void; priority?: 'interactive' | 'background' }) => Promise<Json>;
  catalogPage?: (cursor: string | undefined, context: MobileCallContext) => Promise<CatalogSourcePage>;
  catalogRow?: (sessionId: string, context: MobileCallContext, priority?: 'interactive' | 'background') => Promise<JsonObject | null>;
  catalogVisible?: (sessionId: string) => boolean;
  /** True for active Bot group member coordinator sessions so mobile group turns can preview read-only media. */
  isGroupMemberSession?: (sessionId: string) => boolean;
  /** True for Bot coordinator conversations that always run in default mode and disallow plan mode. */
  isBotCoordinatorSession?: (sessionId: string) => boolean;
  threadRequest?: (name: RemoteThreadOperation, payload: JsonObject, context: MobileThreadContext) => Promise<JsonObject>;
  mediaPreview?: (sessionId: string, path: string, signal: AbortSignal, options?: { offset?: unknown; length?: unknown }) => Promise<JsonObject>;
  inlineVisualizationPreview?: (sessionId: string, path: string) => Promise<JsonObject>;
  desktopNative?: DesktopNativeTransport;
  desktopPeerLeaseMs?: number;
  desktopMediaResponse?: (payload: JsonObject, signal: AbortSignal) => Promise<JsonObject>;
  diagramPreview?: (sessionId: string, id: string) => JsonObject | Promise<JsonObject>;
  composerPredictions?: Pick<ComposerPredictions, 'allocateOwnerId' | 'availability' | 'source' | 'predict' | 'cancel' | 'detachOwner'>;
  draftPolish?: Pick<DraftPolishService, 'polish' | 'cancel'>;
  botsOverview?: () => JsonObject;
  botsBroadcastThrottleMs?: number;
  botsRequest?: (op: string, payload: JsonObject, context: MobileCallContext) => Promise<JsonObject>;
  unreadChanged?: () => void;
  isDesktopViewingSession?: (sessionId: string, remoteOrigin: boolean) => boolean;
  suppressPushNotice?: (sessionId: string, kind: MobilePushKind, options?: { authFailed?: boolean; channelDelivered?: boolean; turnId?: string }) => boolean;
  suppressSessionUnread?: (sessionId: string, options?: { turnId?: string }) => boolean;
  sessionTitle?: (sessionId: string) => string | undefined;
}
interface TaskFollowState { snapshotting: boolean; revision: number; pending: JsonObject[]; pendingBytes: number; generation: number }
/** Byte ceiling for one peer's write queue; the envelope count is the primary bound. */
const SEND_QUEUE_BYTES = 64 * 1024 * 1024;
interface DesktopWireJob { nativeEpoch?: string; bytes: number; frames: Iterator<string>; requestId?: string; policy?: DesktopRemotePolicy; priority: number; cancelled: boolean }
interface DesktopNativeEvent { frame: JsonObject; bytes: number; resolve(): void; reject(error: Error): void }
interface DesktopNativePeer {
  clientId: string; epoch: string; senderId: number; controller: AbortController; peer?: Peer; expiry?: NodeJS.Timeout;
  sequence: number; acked: number; bytes: number; events: Map<number, DesktopNativeEvent>;
}
interface DesktopSubprocessQueue {
  running: number;
  waiters: Array<{ priority: number; wake: () => void; cancel: () => void }>;
}
interface DesktopClient { customRetired: Map<string, { fingerprint: string }>; retired: DesktopRetiredSequences; touchedAt: number; subprocess: DesktopSubprocessQueue }
interface DesktopRequest { clientId: string; policy: DesktopRemotePolicy; operationSeq?: number; controller?: AbortController; completedRead?: boolean; nativeSenderId?: number; fingerprint: string; owner: MobileEngineOwner; createdAt: number; settled: boolean; result: Promise<JsonObject>; bytes: number }
interface Peer { admissions: Map<string, AbortController>; wireJobs: DesktopWireJob[]; wirePumping: boolean; desktopFeatures?: JsonObject; desktopNative?: DesktopNativePeer; desktopClientId?: string; desktopOnly?: boolean; desktopChunks: Map<string, { count: number; bytes: number; parts: Map<number, Buffer>; touchedAt: number }>; socket: WebSocket; predictionOwnerId: number; subscriptions: Set<string>; follows: Map<string, TaskFollowState>; followRequests: Map<string, AbortController>; searchRequests: Map<string, AbortController>; activeForegroundHydrations: number; foregroundIdleWaiters: Array<() => void>; controller: AbortController; tail: Promise<void>; queuedBytes: number; queuedMessages: number; sendTail: Promise<void>; sendQueuedBytes: number; sendQueuedMessages: number; ready: boolean; outbound: JsonObject[]; outboundBytes: number; clientId?: string; delivery?: ReliableDelivery; /** Framing this peer advertised; absent means the level 2 shape. */ chunking: ChunkingProfile; lastActivityAt: number; /** Frames are admitted in call order even across a full queue. */ admissionTail: Promise<void>; admissionPending: number; capacityWaiters: Array<() => void>; catalogSync: boolean; catalogRequest?: AbortController; composerRefresh?: Promise<void>; composerRetry?: NodeJS.Timeout; composerAttempt: number; diagnostics: MobileLoadDiagnostics }
interface DraftPromotion { createdAt: number; fingerprint: string; owner: MobileEngineOwner; task?: Promise<JsonObject>; settled: boolean; ownedSessionId?: string; ownedWorktreePath?: string; cleanupFailures?: JsonObject[] }
interface RecentSend { createdAt: number; requestId: string; fingerprint: string; completion: Promise<JsonObject>; settled: boolean }
interface PendingMobileMessage { sessionId: string; clientMessageId: string; clientSeq?: number }
interface Run { nativeResets: Map<string, Promise<void>>; desktopClients: Map<string, DesktopClient>; desktopNativePeers: Map<string, DesktopNativePeer>; desktopInstanceId: string; desktopRequests: Map<string, DesktopRequest>; desktopResultBytes: number; directServer?: DirectDesktopServer; server: Server; ws: WebSocketServer; controller: AbortController; sockets: Set<Socket>; peers: Set<Peer>; jobs: Set<Promise<unknown>>; config: MobileSettings; account?: MobileAccount; port: number; relay?: MobileRelay; recent: Map<string, RecentSend>; pendingSendBytes: number; pendingSendCount: number; promotions: Map<string, DraftPromotion>; followUps: MobileFollowUpControls; deliveries: ReliableDeliveryStore; catalog?: MobileCatalog; stateRefresh?: Promise<void>; stateRefreshAgain: boolean; idleSweep?: NodeJS.Timeout; stateIncludeSessions?: boolean; modelRefresh?: Promise<void>; modelRefreshAgain?: boolean; modelRevision?: number; livePredictionOwnerId: number }
interface PendingInteraction { owner: MobileEngineOwner; sessionId: string | null; toolName?: string | null; resolving?: boolean }
type InteractionKind = 'permission' | 'elicit';
const MAX_UNPROTECTED_FOLLOWS = 64;
const THREAD_TOOLS_PREFIX = '/api/mobile/thread-tools/';
export const MOBILE_DISPATCH_CHANNELS = [
  'session:list', 'projects:list', 'workspaces:list', 'settings:kv:get', 'engine:slashCommands', 'session:get-main-model', 'session:get-thinking-level', 'session:get-ultra-mode', 'session:get-orchestration-mode', 'session:get-fast-mode', 'session:get-spec-mode',
  'settings:output-styles:list', 'session:get-main-model-options', 'session:get-custom-main-model-options', 'session:new', 'projects:set-active',
  'session:history', 'session:set-workdir', 'session:clear-workdir', 'session:rename', 'session:set-pinned', 'session:archive', 'session:unarchive', 'session:delete', 'session:export', 'session:fork', 'feedback:submit',
  'chat:follow-up', 'chat:client-queue-snapshot', 'chat:client-queue-add', 'chat:client-queue-remove', 'chat:client-queue-restore', 'chat:client-queue-reorder', 'chat:client-queue-resume', 'chat:client-queue-deliver', 'chat:client-queue-clear',
  'chat:interrupt', 'chat:continue', 'permission:respond', 'session:set-main-model', 'session:set-thinking-level', 'session:set-ultra-mode', 'session:set-orchestration-mode', 'session:set-fast-mode', 'session:set-spec-mode', 'settings:kv:set', 'settings:output-styles:set', 'chat:send', 'chat:upload',
  'permission:pending', 'elicit:pending', 'elicit:respond', 'question:pending', 'question:answer', 'tasks:list', 'agents:snapshot', 'agents:history', 'artifacts:read',
  'session:background-processes', 'session:stop-background-process',
  'session:recovery-state', 'session:recovery-resolve',
  'auth:status', 'codex-auth:status', 'cursor-auth:status', 'qoder-auth:status', 'qwenwork-auth:status', 'workbuddy-auth:status', 'antigravity-auth:status', 'gemini-auth:status', 'trae-auth:status', 'kiro-auth:status', 'kimi-auth:status', 'bailian-auth:status', 'minimax-auth:status', 'zhipu-auth:status', 'ark-auth:status', 'settings:models:list', 'usage:subscriptions', 'profile:activity',
  'git:branches', 'git:uncommitted', 'git:checkout', 'git:commit-paths', 'worktree:create-from-workdir', 'worktree:remove',
  ...DESKTOP_REMOTE_CHANNELS,
] as const;

/** Owns only the mobile transport. All product actions use the existing named dispatcher. */
export class MobileBridgeService {
  private readonly settings: MobileSettingsStore;
  private readonly mutations = new SerialMutations();
  private readonly taskStreams: MobileTaskStreams;
  private readonly liveDirectiveReconciler = new LiveCreatedThreadReconciler();
  private readonly hydration = new MobileHydrationQueue();
  private run?: Run;
  private closed = false;
  private closing?: Promise<void>;
  private activeSession?: string;
  private readonly working = new Set<string>();
  /**
   * Sessions whose current turn was started from the phone. The locked-screen
   * Computer Use gate asks this so a locally started turn is unaffected.
   */
  private readonly remoteOriginSessions = new Set<string>();
  /// Sessions with an unanswered permission or elicitation: the phone's "waiting on you" badge
  /// and inbox are projections of this set, so a desktop turn blocked on approval is visible
  /// from any screen, not only from inside the blocked session.
  private readonly awaitingInteraction = new Set<string>();
  private readonly awaitingInput = new Set<string>();
  private readonly unread = new Set<string>();
  private suppressUnreadEcho = false;
  private readonly permissions = new Map<string, PendingInteraction>();
  private readonly elicitations = new Map<string, PendingInteraction>();
  private readonly questions = new Map<string, { owner: MobileEngineOwner; sessionId: string }>();
  private readonly knownTitles = new Map<string, string>();
  private readonly suppressedNotices = new Set<string>();
  private resolvedDeviceName?: string;
  private observedOwner?: MobileEngineOwner;
  private nextPredictionOwnerId = 2_000_000_000;
  constructor(private readonly deps: MobileBridgeDeps) {
    this.settings = new MobileSettingsStore(deps.configRoot, deps.relayURL, deps.env);
    this.taskStreams = new MobileTaskStreams((sessionId, frame) => this.broadcastTaskPatch(sessionId, frame), id => this.protectedFollow(id));
    this.reloadUnreadFromStore();
  }
  private allocatePredictionOwnerId(): number {
    return this.deps.composerPredictions?.allocateOwnerId() ?? ++this.nextPredictionOwnerId;
  }
  private parseDraftPolishInput(payload: JsonObject): DraftPolishInput {
    if (typeof payload.text !== 'string') throw badRequest('text must be a string');
    const sessionId = typeof payload.sessionId === 'string' && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : undefined;
    const operationId = typeof payload.operationId === 'string' && payload.operationId.trim()
      ? payload.operationId.trim()
      : undefined;
    let tokens: DraftPolishTokenHint[] | undefined;
    if (Array.isArray(payload.tokens)) {
      tokens = payload.tokens.slice(0, 32).map(raw => {
        const entry = object(raw);
        return { placeholder: string(entry.placeholder), label: string(entry.label) };
      }).filter(item => item.placeholder && item.label);
    }
    let attachments: string[] | undefined;
    if (Array.isArray(payload.attachments)) {
      attachments = payload.attachments
        .slice(0, 32)
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    }
    return {
      text: payload.text,
      ...(sessionId ? { sessionId } : {}),
      ...(operationId ? { operationId } : {}),
      ...(tokens?.length ? { tokens } : {}),
      ...(attachments?.length ? { attachments } : {}),
    };
  }
  private parseRecoveryResolvePayload(payload: JsonObject): JsonObject {
    const action = string(payload.action);
    if (action !== 'resume' && action !== 'pause-all') {
      throw badRequest('action must be resume or pause-all');
    }
    if (payload.resumeIds !== undefined) {
      if (!Array.isArray(payload.resumeIds) || payload.resumeIds.length > 200 || payload.resumeIds.some(v => typeof v !== 'string' || !v.trim())) {
        throw badRequest('resumeIds must be an array of session ids');
      }
      return { action, resumeIds: payload.resumeIds.map(v => String(v).trim()) };
    }
    return { action };
  }
  private peerReceivesSession(peer: Peer, sessionId: string): boolean {
    return !peer.controller.signal.aborted && (peer.follows.has(sessionId) || peer.subscriptions.has(sessionId) || (!peer.follows.size && !peer.subscriptions.size));
  }
  private reloadUnreadFromStore(): boolean {
    const raw = kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, this.deps.configRoot);
    const next = parseSidebarUnreadSessions(typeof raw === 'string' ? raw : null);
    if (next.length === this.unread.size && next.every(id => this.unread.has(id))) return false;
    this.unread.clear();
    for (const id of next) this.unread.add(id);
    return true;
  }
  private persistUnreadToStore(): void {
    kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(this.unread), this.deps.configRoot);
    this.suppressUnreadEcho = true;
    try { this.deps.unreadChanged?.(); }
    finally { this.suppressUnreadEcho = false; }
  }
  private addUnreadSession(sessionId: string): boolean {
    if (!sessionId || this.unread.has(sessionId)) return false;
    this.unread.add(sessionId);
    this.persistUnreadToStore();
    return true;
  }
  private clearUnreadSessions(sessionIds: Iterable<string> | 'all'): boolean {
    if (sessionIds === 'all') {
      if (!this.unread.size) return false;
      this.unread.clear();
      this.persistUnreadToStore();
      return true;
    }
    let changed = false;
    for (const id of sessionIds) {
      if (this.unread.delete(id)) changed = true;
    }
    if (changed) this.persistUnreadToStore();
    return changed;
  }
  private syncAwaitingSession(sessionId: string): boolean {
    const hasPermission = [...this.permissions.values()].some(row => row.sessionId === sessionId);
    const hasAskPermission = [...this.permissions.values()].some(row => row.sessionId === sessionId && row.toolName === 'AskUserQuestion');
    const hasElicit = [...this.elicitations.values()].some(row => row.sessionId === sessionId);
    const hasQuestion = [...this.questions.values()].some(row => row.sessionId === sessionId);
    const nextWaiting = hasPermission || hasElicit || hasQuestion;
    const nextInput = hasAskPermission || hasElicit || hasQuestion;
    const prevWaiting = this.awaitingInteraction.has(sessionId);
    const prevInput = this.awaitingInput.has(sessionId);
    if (nextWaiting) this.awaitingInteraction.add(sessionId); else this.awaitingInteraction.delete(sessionId);
    if (nextInput) this.awaitingInput.add(sessionId); else this.awaitingInput.delete(sessionId);
    return nextWaiting !== prevWaiting || nextInput !== prevInput;
  }
  hasSessionInterest(sessionId: string): boolean {
    const run = this.run;
    if (!run || run.controller.signal.aborted) return false;
    return [...run.peers].some(peer => !peer.controller.signal.aborted
      && (peer.follows.has(sessionId) || peer.followRequests.has(sessionId) || peer.subscriptions.has(sessionId)));
  }
  /**
   * A transport identity that has sent nothing for the idle window is dropped:
   * its queued frames and partial assemblies go away, while the durable inbound
   * cursor keeps its own longer retention.
   */
  private sweepIdlePeers(run: Run): void {
    if (this.run !== run || run.controller.signal.aborted) return;
    const now = Date.now();
    for (const peer of [...run.peers]) {
      if (now - peer.lastActivityAt < MESSAGE_CLIENT_IDLE_TIMEOUT_MS) continue;
      this.deps.log?.('peer_idle_expired', { clientId: peer.clientId ?? null });
      peer.delivery?.clientChunks.clear();
      peer.delivery?.resetReplay();
      peer.controller.abort();
      peer.socket.close(4000, 'idle transport expired');
    }
  }
  private peerInterestChanged(peer: Peer): void {
    for (const id of new Set([...peer.follows.keys(), ...peer.followRequests.keys(), ...peer.subscriptions])) {
      this.deps.sessionInterestChanged?.(id);
    }
  }
  startFromSettings(): Promise<Json> {
    return this.mutations.run(async () => {
      this.checkOpen();
      const config = this.settings.read();
      if ((config.enabled || this.deps.friendMessage) && this.deps.account() && !this.run) await this.start(config);
      return this.status(config);
    });
  }
  get(): Promise<Json> { return this.mutations.run(async () => { this.checkOpen(); return this.status(this.settings.read()); }); }
  ensureFriendTransport(): Promise<{ deviceId: string; connected: boolean }> {
    return this.mutations.run(async () => {
      this.checkOpen();
      const account = this.deps.account();
      if (!account?.token || !this.deps.friendMessage) throw new MobileError(403, 'friends_transport_unavailable', 'Sign in to start friends messaging');
      const readinessDeadline = AbortSignal.timeout(10_000);
      const config = this.settings.read();
      if (this.run && (this.run.account?.userId !== account.userId || this.run.account?.token !== account.token || this.run.config.enabled !== config.enabled)) await this.stop();
      if (!this.run) await this.start(config);
      const run = this.run!;
      if (!run.relay) throw new MobileError(503, 'friends_transport_unavailable', 'Friends relay is not available');
      try { return await run.relay.waitForFriendTransport(AbortSignal.any([run.controller.signal, readinessDeadline])); }
      catch (error) { throw new MobileError(503, 'friends_transport_unavailable', error instanceof Error ? error.message : 'Friends transport did not register within ten seconds'); }
    });
  }
  listDevices(): Promise<Json> {
    return this.mutations.run(async (): Promise<Json> => {
      this.checkOpen();
      const account = this.deps.account();
      if (!account) return { ok: true, accountLinked: false, devices: [] };
      try {
        const response = await this.cloud(this.settings.read(), '/api/mobile/devices', { method: 'GET' });
        if (response.status < 200 || response.status >= 300) {
          return { ok: false, error: string(response.body.error) || 'device_list_failed', status: response.status };
        }
        const rows = Array.isArray(response.body.devices) ? response.body.devices : [];
        const live = await (this.deps.deviceStatus?.() ?? Promise.resolve({} as Record<string, string>)).catch(() => ({} as Record<string, string>));
        const devices = rows.flatMap(value => {
          const row = object(value), id = string(row.id), name = string(row.name);
          if (!id || !name) return [];
          const relayStatus = typeof live[id] === 'string' ? live[id] : '';
          return [{
            id,
            name,
            platform: string(row.platform, 'desktop'),
            status: ['online', 'reconnecting', 'offline'].includes(relayStatus) ? relayStatus
              : ['online', 'reconnecting', 'offline'].includes(string(row.status)) ? string(row.status) : 'offline',
            lastSeenAt: typeof row.lastSeenAt === 'number' ? row.lastSeenAt : null,
            appVersion: typeof row.appVersion === 'string' ? row.appVersion : null,
            isCurrent: row.isCurrent === true,
          }];
        });
        return { ok: true, accountLinked: true, devices };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'device_list_failed' };
      }
    });
  }
  removeDevice(payload: JsonObject): Promise<Json> {
    return this.mutations.run(async (): Promise<Json> => {
      this.checkOpen();
      const deviceId = string(payload.deviceId).trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(deviceId)) return { ok: false, error: 'invalid_device' };
      if (!this.deps.account()) return { ok: false, error: 'account_required' };
      try {
        const response = await this.cloud(this.settings.read(), '/api/mobile/devices/' + encodeURIComponent(deviceId), { method: 'DELETE' });
        if (response.status >= 200 && response.status < 300) return { ok: true };
        return { ok: false, error: string(response.body.error) || 'device_remove_failed', status: response.status };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'device_remove_failed' };
      }
    });
  }
  renameDevice(payload: JsonObject): Promise<Json> {
    return this.mutations.run(async (): Promise<Json> => {
      this.checkOpen();
      const deviceId = string(payload.deviceId).trim();
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(deviceId)) return { ok: false, error: 'invalid_device' };
      if (typeof payload.name !== 'string') return { ok: false, error: 'invalid_name' };
      const name = payload.name.trim();
      if (name.length > 120) return { ok: false, error: 'invalid_name' };
      if (!this.deps.account()) return { ok: false, error: 'account_required' };
      try {
        const response = await this.cloud(this.settings.read(), '/api/mobile/devices/rename', {
          method: 'POST',
          body: JSON.stringify({ deviceId, name }),
        });
        if (response.status >= 200 && response.status < 300) {
          const device = object(response.body.device);
          const account = this.deps.account();
          const currentId = account ? await this.currentDeviceId(account).catch(() => '') : '';
          if (deviceId === currentId || device.isCurrent === true) {
            this.resolvedDeviceName = sanitizeMobilePushLabel(string(device.name), 80);
          }
          return { ok: true, device };
        }
        return { ok: false, error: string(response.body.error) || 'device_rename_failed', status: response.status };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : 'device_rename_failed' };
      }
    });
  }
  set(payload: JsonObject): Promise<Json> { return this.reconfigure(payload); }
  rotateToken(): Promise<Json> { return this.reconfigure(undefined, true); }
  restart(): Promise<Json> { return this.reconfigure(); }
  refreshAccount(): Promise<Json> {
    return this.mutations.run(async () => {
      this.checkOpen();
      const config = this.settings.read();
      await this.stop();
      if ((config.enabled || this.deps.friendMessage) && this.deps.account()) await this.start(config);
      return this.status(config);
    });
  }
  private reconfigure(payload?: JsonObject, rotate = false): Promise<Json> {
    return this.mutations.run(async () => {
      this.checkOpen();
      const previous = this.settings.read();
      if (payload?.enabled === false && previous.enabled && !this.deps.friendMessage) await this.unregisterCurrent(previous);
      const config = this.settings.read(payload, rotate);
      await this.stop();
      if (config.enabled || this.deps.friendMessage && this.deps.account()) await this.start(config);
      return this.status(config);
    });
  }
  close(): Promise<void> { this.closed = true; this.run?.controller.abort(); return this.closing ??= this.mutations.run(() => this.stop()); }
  private checkOpen(): void { if (this.closed) throw new MobileError(503, 'bridge_closed', 'Mobile bridge closed'); }
  private async currentDeviceId(account: MobileAccount): Promise<string> {
    const platform = this.deps.platform ?? process.platform;
    return mobileDeviceId(
      this.deps.configRoot,
      account.userId,
      platform,
      this.deps.machineIdentifier ?? (() => readMobileMachineIdentifier(platform)),
    );
  }
  private resolveControlServerURL(config: MobileSettings): string {
    if (config.relayOverride) return relayURL(config.relayOverride);
    if (this.deps.serverURL !== undefined) {
      return relayURL(typeof this.deps.serverURL === 'function' ? this.deps.serverURL() : this.deps.serverURL);
    }
    return config.relayURL;
  }
  private async cloud(config: MobileSettings, path: string, init: RequestInit): Promise<{ status: number; body: JsonObject }> {
    const account = this.deps.account();
    if (!account?.token) throw new Error('account_required');
    const headers = new Headers(init.headers);
    headers.set('authorization', 'Bearer ' + account.token);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    const response = await (this.deps.fetch ?? fetch)(this.resolveControlServerURL(config) + path, {
      ...init,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(this.deps.requestTimeoutMs ?? 30_000),
    });
    const text = await responseText(response, 512 * 1024);
    const current = this.deps.account();
    if (current?.userId !== account.userId || current.token !== account.token) throw new MobileError(409, 'account_changed', 'Account authorization changed');
    let body: JsonObject = {};
    if (text) {
      try { body = object(JSON.parse(text)); } catch { body = {}; }
    }
    if (response.status === 401) this.deps.authorizationExpired?.();
    return { status: response.status, body };
  }
  private async unregisterCurrent(config: MobileSettings): Promise<void> {
    const account = this.deps.account();
    if (!account) return;
    const deviceId = await this.currentDeviceId(account);
    const response = await this.cloud(config, '/api/mobile/devices/unregister', {
      method: 'POST',
      body: JSON.stringify({ deviceId }),
    });
    if ((response.status >= 200 && response.status < 300) || response.status === 404) return;
    throw new Error(string(response.body.error) || 'device_unregister_failed');
  }
  private status(config: MobileSettings): JsonObject {
    const relay = this.run?.relay?.status(), base = config.relayURL + '/api/mobile/relay/' + encodeURIComponent(config.relayId);
    return { ok: true, settings: { enabled: config.enabled, running: config.enabled && !!this.run, port: this.run?.port ?? config.port,
      friendTransportRunning: !!this.deps.friendMessage && !!this.run, friendTransportConnected: relay?.friendReady ?? false,
      baseUrl: base, relayEnabled: true, relayConnected: config.enabled && (relay?.connected ?? false),
      relayUrl: config.relayURL, relayUrlOverride: config.relayOverride, relayId: config.relayId, relayBaseUrl: base,
      relayError: relay?.error ?? null, accountLinked: !!this.deps.account(), token: config.token,
      allowLockedComputerUse: config.allowLockedComputerUse,
      allowDesktopRemoteExecution: config.allowDesktopRemoteExecution,
      directTransportRunning: !!this.run?.directServer?.advertisement(),
      directEndpoints: (this.run?.directServer?.advertisement()?.endpoints ?? []) as unknown as Json[],
      features: { ...MOBILE_FEATURES, desktopSessions: config.allowDesktopRemoteExecution ? 1 : 0 } } };
  }
  /** True while the session's current turn was started from the phone. */
  isRemoteOriginSession(sessionId: string): boolean { return this.remoteOriginSessions.has(sessionId); }
  private markRemoteOrigin(sessionId: string | undefined): void { if (sessionId) this.remoteOriginSessions.add(sessionId); }
  private clearRemoteOrigin(sessionId: string): void { this.remoteOriginSessions.delete(sessionId); }
  /** Whether remote work may still drive apps while the screen is locked. */
  allowLockedComputerUse(): boolean {
    return this.run?.config.allowLockedComputerUse ?? this.settings.read().allowLockedComputerUse;
  }
  /** Remote availability follows connection establishment and failed-enable suppression. */
  remoteControlKeepsAwake(): boolean {
    const run = this.run, account = this.deps.account(), status = run?.relay?.powerStatus();
    return !!run?.config.enabled && !!account && run.account?.userId === account.userId && run.account?.token === account.token
      && !!status && !status.enableFailed && (status.status === 'connecting' || status.status === 'connected');
  }
  private async start(config: MobileSettings): Promise<void> {
    const server = createServer({
      keepAliveTimeout: MOBILE_LOOPBACK_KEEP_ALIVE_TIMEOUT_MS,
      headersTimeout: MOBILE_LOOPBACK_HEADERS_TIMEOUT_MS,
      requestTimeout: Math.max(this.deps.requestTimeoutMs ?? 30_000, MOBILE_LOOPBACK_HEADERS_TIMEOUT_MS),
    }), ws = new WebSocketServer({ noServer: true, maxPayload: MOBILE_BODY_LIMIT, perMessageDeflate: false });
    const account = this.deps.account();
    const run: Run = { nativeResets: new Map(), desktopClients: new Map(), desktopNativePeers: new Map(), desktopInstanceId: randomUUID(), desktopRequests: new Map(), desktopResultBytes: 0, server, ws, controller: new AbortController(), sockets: new Set(), peers: new Set(), jobs: new Set(), config, account: account ? { ...account } : undefined, port: 0, recent: new Map(), pendingSendBytes: 0, pendingSendCount: 0, promotions: new Map(), followUps: new MobileFollowUpControls(this.deps.configRoot), deliveries: new ReliableDeliveryStore(join(this.deps.configRoot, 'mobile-transport-v1.json')), stateRefreshAgain: false, livePredictionOwnerId: this.allocatePredictionOwnerId() };
    server.maxConnections = 128;
    server.on('connection', socket => { run.sockets.add(socket); socket.on('close', () => run.sockets.delete(socket)); });
    server.on('request', (request, response) => this.track(run, this.http(run, request, response)));
    server.on('upgrade', (request, socket, head) => {
      const url = this.url(request);
      if (!config.enabled || !url || url.pathname !== '/api/mobile/ws' || run.controller.signal.aborted || !authorized(request.headers, url, config.token) || run.peers.size >= 64) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return;
      }
      ws.handleUpgrade(request, socket, head, client => this.peer(run, client, request.headers['x-klaus-mobile-catalog'] === '1' && !!this.deps.catalogPage));
    });
    const listen = (port: number): Promise<void> => new Promise((resolve, reject) => {
      const error = (cause: Error): void => { server.removeListener('listening', done); reject(cause); };
      const done = (): void => { server.removeListener('error', error); resolve(); };
      server.once('error', error); server.once('listening', done); server.listen(port, '127.0.0.1');
    });
    try { await run.deliveries.ready();
      try { await listen(config.port); } catch (error) { if (object(error).code === 'EADDRINUSE' && config.port !== 0) await listen(0); else throw error; }
      this.checkOpen(); const address = server.address(); if (!address || typeof address === 'string') throw new Error('Mobile listener address unavailable');
      run.port = address.port; this.run = run;
      if (config.enabled && config.allowDesktopRemoteExecution && this.deps.account()) {
        const directServer = new DirectDesktopServer({
          configRoot: this.deps.configRoot,
          enabled: () => !run.controller.signal.aborted && Boolean(config.enabled && config.allowDesktopRemoteExecution),
          account: this.deps.account,
          deviceId: () => run.account ? this.currentDeviceId(run.account) : Promise.resolve(undefined),
          canAcceptSocket: () => !run.controller.signal.aborted && run.peers.size < 64 && Boolean(config.allowDesktopRemoteExecution),
          onSocket: client => this.peer(run, client, false, true),
        });
        await directServer.start().catch(() => {});
        run.directServer = directServer;
      }
      if (this.deps.account()) {
        run.relay = new MobileRelay(
          { ...config, localBaseURL: 'http://127.0.0.1:' + run.port },
          {
            ...this.deps,
            directAdvertisement: () => (run.directServer?.advertisement() ?? null) as unknown as JsonObject | null,
            deviceNameResolved: name => {
              if (this.run !== run) return;
              const cleaned = sanitizeMobilePushLabel(name, 80);
              if (cleaned) this.resolvedDeviceName = cleaned;
            },
          },
        );
        run.relay.start();
      }
      run.idleSweep = setInterval(() => this.sweepIdlePeers(run), MESSAGE_IDLE_SWEEP_INTERVAL_MS);
      run.idleSweep.unref();
      this.deps.connectionChanged?.();
    } catch (error) { run.controller.abort(); await run.directServer?.close().catch(() => {}); server.close(); ws.close(); for (const socket of run.sockets) socket.destroy(); await run.deliveries.close().catch(() => {}); throw error; }
  }
  resetDiagnostics(): void {
    for (const peer of this.run?.peers ?? []) peer.diagnostics.reset();
    this.run?.relay?.resetDiagnostics();
  }
  /** Smoothly switch the active relay tunnel when the resolved relay origin changes. */
  refreshRelayEndpoint(): boolean {
    if (this.closed) return false;
    return this.run?.relay?.refreshRelayEndpoint() ?? false;
  }
  private async stop(): Promise<void> {
    if (this.pendingBotsBroadcast) {
      clearTimeout(this.pendingBotsBroadcast);
      this.pendingBotsBroadcast = undefined;
    }
    for (const entry of this.pendingGroupDeltas.values()) clearTimeout(entry.timer);
    this.pendingGroupDeltas.clear();
    const run = this.run; this.run = undefined; this.resolvedDeviceName = undefined; this.permissions.clear(); this.elicitations.clear(); this.working.clear(); this.observedOwner = undefined;
    this.deps.connectionChanged?.();
    if (!run) return;
    if (run.idleSweep) clearInterval(run.idleSweep);
    run.controller.abort();
    void this.deps.composerPredictions?.detachOwner(run.livePredictionOwnerId).catch(() => {});
    await Promise.allSettled([...run.desktopNativePeers.values()].map(owner => this.closeDesktopNative(run, owner)));
    await run.directServer?.close().catch(() => {});
    await run.relay?.close(); await run.catalog?.close();
    const peers = [...run.peers].map(peer => {
      void this.deps.composerPredictions?.detachOwner(peer.predictionOwnerId).catch(() => {});
      this.deps.draftPolish?.cancel(peer.predictionOwnerId);
      this.peerInterestChanged(peer);
      const followed = [...peer.follows.keys()]; peer.follows.clear();
      for (const sessionId of followed) this.taskStreams.unfollow(sessionId);
      peer.controller.abort(); return stopSocket(peer.socket);
    });
    const listener = new Promise<void>((resolve, reject) => { run.server.close(error => { if (error && object(error).code !== 'ERR_SERVER_NOT_RUNNING') reject(error); else resolve(); }); });
    for (const socket of run.sockets) socket.destroy();
    await Promise.all(peers); await listener;
    await new Promise<void>(resolve => run.ws.close(() => resolve()));
    while (run.jobs.size) await Promise.allSettled([...run.jobs]);
    run.recent.clear(); await run.deliveries.close(); this.taskStreams.reset(); this.liveDirectiveReconciler.clear();
  }
  private track(run: Run, promise: Promise<unknown>): void { run.jobs.add(promise); void promise.catch(() => {}).finally(() => run.jobs.delete(promise)); }
  private owner(): MobileEngineOwner {
    const owner = this.deps.engineOwner(); if (!owner) throw new MobileError(503, 'engine_unavailable', 'Desktop engine is unavailable');
    if (!sameOwner(this.observedOwner, owner)) {
      if (this.observedOwner) {
        this.taskStreams.reset(); this.liveDirectiveReconciler.clear(); this.run?.catalog?.invalidate();
        if (this.run) void this.deps.composerPredictions?.detachOwner(this.run.livePredictionOwnerId).catch(() => {});
        for (const peer of this.run?.peers ?? []) {
          void this.deps.composerPredictions?.detachOwner(peer.predictionOwnerId).catch(() => {});
          this.deps.draftPolish?.cancel(peer.predictionOwnerId);
          this.peerInterestChanged(peer);
          for (const request of peer.followRequests.values()) request.abort();
          peer.followRequests.clear();
          for (const request of peer.searchRequests.values()) request.abort();
          peer.searchRequests.clear();
          const followed = [...peer.follows.keys()]; peer.follows.clear();
          // A new engine owns a different stream epoch. Explicitly invalidate
          // every retained follower instead of leaving an apparently live but
          // permanently silent subscription attached to the old owner.
          for (const id of followed) this.sendPeer(peer, this.taskStreams.gap(id));
        }
      }
      this.working.clear(); this.permissions.clear(); this.elicitations.clear(); this.questions.clear(); this.awaitingInteraction.clear(); this.awaitingInput.clear(); this.observedOwner = owner;
      // The phone's working/awaiting badges are projections of these sets; without a state
      // refresh they would stay stale until the next terminal event.
      if (this.run) {
        this.scheduleState(this.run, owner, true);
        for (const peer of this.run.peers) if (peer.ready) this.scheduleComposer(this.run, peer);
      }
    }
    return owner;
  }
  private async acquireOwner(signal: AbortSignal): Promise<MobileEngineOwner> {
    signal.throwIfAborted();
    if (!this.deps.engineOwner()) await this.deps.ensureEngineOwner?.(signal);
    signal.throwIfAborted();
    return this.owner();
  }
  private call(run: Run, owner: MobileEngineOwner, signal = run.controller.signal, onHistory?: (history: Json) => void, priority: 'interactive' | 'background' = 'interactive'): MobileCall {
    return async (channel, payload) => {
      signal.throwIfAborted(); run.controller.signal.throwIfAborted();
      if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
      const account = this.deps.account();
      if (account?.userId !== run.account?.userId || account?.token !== run.account?.token) throw new MobileError(401, 'account_changed', 'Account authorization changed');
      let answer: Json;
      if (channel === 'session:summary' && this.deps.catalogRow) {
        answer = await this.deps.catalogRow(required(object(payload).sessionId, 'sessionId'), { signal, owner }, priority);
      } else if (channel === 'session:follow') {
        if (!this.deps.followSession) throw new MobileError(503, 'follow_unavailable', 'The desktop task stream is unavailable');
        answer = await this.deps.followSession(required(object(payload).sessionId, 'sessionId'), { signal, owner, onHistory, priority });
      } else {
        if (!(MOBILE_DISPATCH_CHANNELS as readonly string[]).includes(channel)) throw new Error('Mobile dispatcher channel is not allowed');
        answer = await this.deps.dispatch(channel, payload === undefined || payload === null ? [] : [payload], { signal, owner });
      }
      signal.throwIfAborted();
      const latestAccount = this.deps.account();
      if (latestAccount?.userId !== run.account?.userId || latestAccount?.token !== run.account?.token) throw new MobileError(401, 'account_changed', 'Account authorization changed');
      if (!sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
      const row = object(answer);
      if (row.ok === false && channel !== 'chat:follow-up' && channel !== 'chat:continue' && !channel.startsWith('chat:client-queue-')) {
        const rawError = string(row.error);
        const nestedError = object(row.error);
        const strippedError = stripMobileErrorEnvelope(rawError);
        const enveloped = Boolean(rawError) && strippedError !== rawError.trim();
        const providerCode = string(nestedError.providerCode) || extractMobileProviderCode(rawError) || extractMobileProviderCode(string(nestedError.message));
        const code = (enveloped ? (providerCode || 'desktop_error') : rawError) || string(nestedError.code) || 'desktop_error';
        const detail = string(nestedError.message) || (code === 'export_session_empty' ? 'This conversation has no messages to export.' : rawError);
        throw mobileError(new MobileError(mobileHttpStatusForErrorCode(code), code, detail || 'Desktop request failed', providerCode));
      }
      return answer;
    };
  }
  private projection(call: MobileCall, catalog?: MobileCatalog): MobileProjection {
    return new MobileProjection(
      call,
      () => this.activeSession,
      this.working,
      this.awaitingInteraction,
      catalog ? () => catalog.cached() : undefined,
      this.unread,
      this.awaitingInput,
      this.deps.configRoot,
      catalog ? async ids => {
        const visibleIds = ids.filter(id => this.deps.catalogVisible?.(id) ?? true);
        if (!visibleIds.length) return [];
        if (this.deps.catalogRow) return catalog.resolveMissing(visibleIds);
        const missing = new Set(visibleIds);
        const listed = await call('session:list').catch(() => []);
        return Array.isArray(listed) ? listed.map(object).filter(row => missing.has(string(row.id))) : [];
      } : undefined,
    );
  }
  private catalog(run: Run): MobileCatalog {
    return run.catalog ??= new MobileCatalog({
      page: async (cursor, signal) => {
        if (!this.deps.catalogPage) throw new MobileError(503, 'catalog_unavailable', 'Desktop catalog is unavailable');
        const combined = AbortSignal.any([signal, run.controller.signal]), owner = await this.acquireOwner(combined);
        combined.throwIfAborted();
        const result = await this.deps.catalogPage(cursor, { owner, signal: combined });
        combined.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Catalog belongs to a previous engine');
        return result;
      },
      row: async (id, signal) => {
        if (!this.deps.catalogRow) throw new MobileError(503, 'catalog_unavailable', 'Desktop catalog is unavailable');
        const combined = AbortSignal.any([signal, run.controller.signal]), owner = await this.acquireOwner(combined);
        const row = await this.deps.catalogRow(id, { owner, signal: combined });
        combined.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Catalog belongs to a previous engine');
        return row;
      },
      visible: id => this.deps.catalogVisible?.(id) ?? true,
    }, {
      path: join(this.deps.configRoot, 'mobile-catalog', catalogAccountKey(run.account?.userId ?? 'local') + '.jsonl'),
      active: () => this.run === run && [...run.peers].some(peer => peer.ready && peer.catalogSync),
      changed: () => {
        for (const peer of run.peers) if (peer.catalogSync && peer.ready) this.sendPeer(peer, { type: 'catalog_changed' });
        const owner = this.deps.engineOwner(); if (owner) this.scheduleState(run, owner);
      },
      error: () => this.deps.log?.('catalog_refresh_failed', {}),
    });
  }
  private url(request: IncomingMessage): URL | undefined {
    const raw = request.url ?? ''; if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return undefined;
    try { return new URL(raw, 'http://127.0.0.1'); } catch { return undefined; }
  }
  private async http(run: Run, request: IncomingMessage, response: ServerResponse): Promise<void> {
    const disconnected = new AbortController(), onClose = (): void => { if (!response.writableEnded) disconnected.abort(); };
    response.once('close', onClose);
    try {
      const url = this.url(request); if (!url) throw new MobileError(404, 'not_found', 'Not found');
      if (url.pathname === '/healthz' && request.method === 'GET') { httpReply(response, 200, { ok: true }); return; }
      if (url.pathname === '/favicon.ico' && request.method === 'GET') { response.writeHead(204, { 'cache-control': 'public, max-age=86400' }); response.end(); return; }
      if (!url.pathname.startsWith('/api/mobile/')) throw new MobileError(404, 'not_found', 'Not found');
      if (!run.config.enabled) throw new MobileError(403, 'remote_access_disabled', 'Remote access is disabled');
      if (request.method === 'OPTIONS') { httpReply(response, 204, null); return; }
      if (run.controller.signal.aborted || this.run !== run) throw new MobileError(503, 'bridge_stopped', 'Mobile bridge stopped');
      if (!authorized(request.headers, url, run.config.token)) throw new MobileError(401, 'unauthorized', 'Pairing token is invalid');
      if (run.jobs.size >= 128) throw new MobileError(503, 'bridge_busy', 'Mobile bridge is busy; retry later');
      const signal = AbortSignal.any([run.controller.signal, disconnected.signal]), owner = await this.acquireOwner(signal), call = this.call(run, owner, signal);
      const payload = await readRequest(request, signal);
      if (request.method === 'POST' && (!payload || typeof payload !== 'object' || Array.isArray(payload))) throw badRequest('Request body must be an object');
      const threadOperation = url.pathname.startsWith(THREAD_TOOLS_PREFIX) ? url.pathname.slice(THREAD_TOOLS_PREFIX.length) : '';
      if ((REMOTE_THREAD_OPERATIONS as readonly string[]).includes(threadOperation) && request.method === 'POST') {
        if (!this.deps.threadRequest) throw new MobileError(501, 'thread_communication_unavailable', 'Desktop does not support remote chat communication');
        const account = run.account;
        if (!account) throw new MobileError(401, 'account_required', 'Sign in to use remote chat communication');
        const assertCurrent = (): void => {
          signal.throwIfAborted();
          const latest = this.deps.account();
          if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
          if (latest?.userId !== account.userId || latest.token !== account.token) throw new MobileError(401, 'account_changed', 'Account authorization changed');
        };
        assertCurrent(); const localHostId = await this.currentDeviceId(account); assertCurrent();
        const result = await this.deps.threadRequest(threadOperation as RemoteThreadOperation, object(payload), { accountId: account.userId, localHostId, signal, owner, assertCurrent });
        assertCurrent(); httpReply(response, 200, result); return;
      }
      const result = await this.route(run, call, owner, request.method || '', url.pathname, object(payload), signal, url.searchParams);
      httpReply(response, result.status, result.body);
    } catch (error) {
      const failure = mobileError(error);
      if (failure.rawMessage && failure.rawMessage !== failure.message) {
        this.deps.log?.('http_request_rejected', {
          code: failure.code,
          ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
          rawError: failure.rawMessage,
        });
      }
      httpReply(response, failure.status, {
        error: {
          type: failure.code,
          message: failure.message,
          ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
        },
      });
    }
    finally { response.removeListener('close', onClose); }
  }
  private assertReadCurrent(run: Run, owner: MobileEngineOwner, signal: AbortSignal, account: MobileAccount | undefined): void {
    signal.throwIfAborted();
    if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
    const latest = this.deps.account();
    if (latest?.userId !== account?.userId || latest?.token !== account?.token) throw new MobileError(401, 'account_changed', 'Account authorization changed');
  }
  private async knownSessionSummary(call: MobileCall, id: string): Promise<JsonObject> {
    let row: JsonObject;
    if (this.deps.catalogRow) row = object(await call('session:summary', { sessionId: id }));
    else {
      const sessions = await call('session:list');
      row = object(Array.isArray(sessions) ? sessions.find(value => object(value).id === id) : null);
    }
    if (row.id !== id || row.archived === true) throw new MobileError(404, 'session_not_found', 'Session is not available on desktop');
    return { ...row, isWorking: this.working.has(id) };
  }
  private async knownSession(call: MobileCall, id: string): Promise<void> { await this.knownSessionSummary(call, id); }
  private async knownSessionAllowArchived(call: MobileCall, id: string): Promise<void> {
    try {
      await this.knownSessionSummary(call, id);
      return;
    } catch (error) {
      if (!(error instanceof MobileError) || error.code !== 'session_not_found') throw error;
    }
    const archivedRaw = await call('session:list-archived').catch(() => []);
    const row = object(Array.isArray(archivedRaw) ? archivedRaw.find(value => object(value).id === id) : null);
    if (
      row.id !== id
      || isBotInternalSessionRow(row, this.deps.configRoot)
      || (this.deps.catalogVisible && !this.deps.catalogVisible(id))
      || string(row.role).toLowerCase() === 'companion'
      || string(row.sessionRole).toLowerCase() === 'companion'
    ) {
      throw new MobileError(404, 'session_not_found', 'Session is not available on desktop');
    }
  }

  private async historyPageWithTurns(call: MobileCall, id: string, options: ParsedMobileHistoryPageOptions): Promise<JsonObject> {
    const params: JsonObject = {
      sessionId: id,
      ...(options.cursor ? { cursor: options.cursor } : {}),
      ...(options.aroundTurnId ? { aroundTurnId: options.aroundTurnId } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.itemsView ? { itemsView: options.itemsView } : {}),
      ...(options.sortDirection ? { sortDirection: options.sortDirection } : {}),
    };
    let pageRaw: Json;
    try {
      pageRaw = await call('session:history-page', params);
    } catch (error) {
      if (isSessionSearchUnsupportedError(error)) {
        throw new MobileError(501, 'history_page_unavailable', 'Targeted history pagination is not supported on this desktop');
      }
      throw error;
    }
    const page = object(pageRaw);
    if (!Array.isArray(page.messages)) throw new MobileError(500, 'invalid_history', 'Desktop returned an invalid conversation history');
    const compacted = compactMobileHistory({ ...page, sessionId: id });
    return {
      ...compacted,
      page: page.page ?? null,
      turns: Array.isArray(page.turns) ? page.turns : [],
      supportsItemAnchors: page.supportsItemAnchors === true,
    };
  }

  private async executeSessionSearch(run: Run, call: MobileCall, owner: MobileEngineOwner, payload: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    const parsed = parseMobileSessionSearchRequest(payload);
    const account = run.account;
    let settled = false;
    const cancelOnAbort = (): void => {
      if (settled) return;
      void this.call(run, owner)('session:cancel-search', { operationId: parsed.operationId }).catch(() => {});
    };
    signal.addEventListener('abort', cancelOnAbort, { once: true });
    try {
      const raw = object(await call('session:search', parsed.params));
      settled = true;
      this.assertReadCurrent(run, owner, signal, account);
      return compactMobileSessionSearchResponse(raw, {
        configRoot: this.deps.configRoot,
        isCatalogVisible: this.deps.catalogVisible,
        operationId: parsed.operationId,
      });
    } catch (error) {
      settled = true;
      translateMobileSearchError(error);
    } finally {
      settled = true;
      signal.removeEventListener('abort', cancelOnAbort);
    }
  }

  private async executeSessionSearchCancel(run: Run, call: MobileCall, payload: JsonObject): Promise<JsonObject> {
    const operationId = parseMobileSessionSearchCancelRequest(payload);
    for (const peer of run.peers) {
      const active = peer.searchRequests.get(operationId);
      if (active) {
        active.abort();
        peer.searchRequests.delete(operationId);
      }
    }
    try {
      const reply = object(await call('session:cancel-search', { operationId }));
      return { ok: true, cancelled: reply.cancelled === true, operationId };
    } catch (error) {
      translateMobileSearchError(error);
    }
  }

  private async executeSessionSearchStatus(run: Run, call: MobileCall, owner: MobileEngineOwner, signal: AbortSignal): Promise<JsonObject> {
    const account = run.account;
    try {
      const status = object(await call('session:search-index-status', {}));
      this.assertReadCurrent(run, owner, signal, account);
      return { ok: true, status };
    } catch (error) {
      translateMobileSearchError(error);
    }
  }

  private async history(call: MobileCall, id: string): Promise<Json[]> {
    const result = object(await call('session:history', { sessionId: id }));
    if (!Array.isArray(result.messages)) throw new MobileError(500, 'invalid_history', 'Desktop returned an invalid conversation history');
    return result.messages;
  }
  /**
   * The per-turn metadata the phone needs to fold a finished turn's process the way the desktop
   * does, and to keep an interrupted turn expanded. `session:history` returns these beside
   * `messages`; forwarding only the rows left the phone unable to tell a completed turn from a
   * stopped one, so it could not apply the desktop's collapse rule at all.
   */
  private async historyWithTurns(call: MobileCall, id: string): Promise<JsonObject> {
    const [resultRaw, taskSnapshotRaw] = await Promise.all([
      call('session:history', { sessionId: id }),
      call('tasks:list', { sessionId: id }).catch(() => ({})),
    ]);
    const result = object(resultRaw);
    if (!Array.isArray(result.messages)) throw new MobileError(500, 'invalid_history', 'Desktop returned an invalid conversation history');
    const compacted = compactMobileHistory({ ...result, sessionId: id });
    const taskSnapshot = object(taskSnapshotRaw);
    if (taskSnapshot.available !== false && Array.isArray(taskSnapshot.tasks) && taskSnapshot.tasks.length > 0) {
      compacted.taskList = taskSnapshot;
    }
    return compacted;
  }
  private async readSessionWorkModeFlags(call: MobileCall, id: string): Promise<{ spec: boolean; ultra: boolean; orchestrate: boolean }> {
    const [specRaw, ultraRaw, orchestrateRaw] = await Promise.all([
      call('session:get-spec-mode', { sessionId: id }).catch(() => ({ enabled: false })),
      call('session:get-ultra-mode', { sessionId: id }).catch(() => ({ enabled: false })),
      call('session:get-orchestration-mode', { sessionId: id }).catch(() => ({ enabled: false })),
    ]);
    return {
      spec: object(specRaw).enabled === true,
      ultra: object(ultraRaw).enabled === true,
      orchestrate: object(orchestrateRaw).enabled === true,
    };
  }
  private async hasStartedConversation(call: MobileCall, id: string): Promise<boolean> {
    return this.working.has(id) || (await this.history(call, id)).length > 0;
  }
  private async assertExecutionModeEditable(call: MobileCall, id: string): Promise<void> {
    if (await this.hasStartedConversation(call, id)) {
      throw new MobileError(409, 'session_has_messages', 'Execution mode can only be changed before the conversation has messages');
    }
  }
  private isBotCoordinatorSession(id: string, session?: JsonObject): boolean {
    if (this.deps.isBotCoordinatorSession?.(id) === true) return true;
    if (!session) return false;
    const threadSource = string(session.threadSource).trim().toLowerCase();
    if (threadSource === 'automation') return false;
    if (threadSource === 'bot') return true;
    return string(session.botRole).trim().length > 0;
  }
  private async readSessionWorkModeState(call: MobileCall, id: string, session?: JsonObject) {
    const { spec, ultra, orchestrate } = await this.readSessionWorkModeFlags(call, id);
    const executionMode = ultra ? 'parallel' : orchestrate ? 'orchestrate' : 'default';
    const planModeEditable = !this.isBotCoordinatorSession(id, session);
    return { workMode: spec ? 'plan' : executionMode, planMode: spec, executionMode, planModeEditable };
  }
  private async writeSessionPlanMode(call: MobileCall, id: string, enabled: boolean): Promise<void> {
    const { spec } = await this.readSessionWorkModeFlags(call, id);
    if (spec !== enabled) await call('session:set-spec-mode', { sessionId: id, enabled });
  }
  private async writeSessionExecutionMode(call: MobileCall, id: string, mode: 'default' | 'parallel' | 'orchestrate', updateDefaults = true): Promise<void> {
    if (mode === 'parallel') {
      await call('session:set-ultra-mode', { sessionId: id, enabled: true, updateDefaults });
    } else if (mode === 'orchestrate') {
      await call('session:set-orchestration-mode', { sessionId: id, enabled: true, updateDefaults });
    } else {
      const { ultra, orchestrate } = await this.readSessionWorkModeFlags(call, id);
      if (ultra) await call('session:set-ultra-mode', { sessionId: id, enabled: false, updateDefaults });
      if (orchestrate) await call('session:set-orchestration-mode', { sessionId: id, enabled: false, updateDefaults });
    }
  }
  private async knownWorkdir(call: MobileCall, path: string | null, workspaceId: string | null = null, catalog?: MobileCatalog): Promise<void> {
    if (workspaceId) {
      const groups = await this.projection(call).workspaceGroups();
      if (!groups.some(group => string(group.id) === workspaceId)) throw new MobileError(403, 'unknown_workspace', 'Workspace conversations can only be created under an existing desktop workspace');
      return;
    }
    if (!path) return;
    const workspace = await this.projection(call).workspace();
    // Fast-path registered project roots so opening a project draft does not wait on a full session scan.
    if (projectRows([], workspace, this.deps.configRoot).some(row => row.workdir === path)) return;
    if (catalog) {
      const cached = projectRows(await this.projection(call, catalog).sessions(), workspace, this.deps.configRoot);
      if (cached.some(row => row.workdir === path)) return;
    }
    const projects = projectRows(await this.projection(call).sessions(), workspace, this.deps.configRoot);
    if (!projects.some(row => row.workdir === path)) throw new MobileError(403, 'unknown_project_workdir', 'Project conversations can only be created under an existing mobile project');
  }
  private pendingGroupApprovalCountsForOverview(overview: JsonObject): Record<string, number> {
    const pendingGroupApprovalCounts: Record<string, number> = {};
    const rawGroups = Array.isArray(overview.groups)
      ? overview.groups
      : (Array.isArray(object(overview.groups).groups) ? (object(overview.groups).groups as Json[]) : []);
    for (const rawGroup of rawGroups) {
      const group = object(rawGroup);
      const groupId = nonempty(group.id);
      if (!groupId || !Array.isArray(group.members)) continue;
      const memberSessions = new Set<string>();
      for (const rawMember of group.members) {
        const sid = nonempty(object(rawMember).sessionId);
        if (sid) memberSessions.add(sid);
      }
      if (!memberSessions.size) continue;
      let count = 0;
      for (const entry of this.permissions.values()) if (entry.sessionId && memberSessions.has(entry.sessionId)) count++;
      for (const entry of this.elicitations.values()) if (entry.sessionId && memberSessions.has(entry.sessionId)) count++;
      for (const entry of this.questions.values()) if (entry.sessionId && memberSessions.has(entry.sessionId)) count++;
      if (count > 0) pendingGroupApprovalCounts[groupId] = count;
    }
    return pendingGroupApprovalCounts;
  }
  private async executeBotsOperation(run: Run, call: MobileCall, owner: MobileEngineOwner, op: string, args: JsonObject, signal: AbortSignal): Promise<JsonObject> {
    if (!this.deps.botsRequest && !(op === 'overview' && this.deps.botsOverview)) {
      throw new MobileError(501, 'bots_unavailable', 'Bots are unavailable on this desktop');
    }
    if (op === 'overview') {
      const overview = this.deps.botsOverview
        ? this.deps.botsOverview()
        : await this.deps.botsRequest!('overview', {}, { signal, owner });
      this.assertReadCurrent(run, owner, signal, run.account);
      const pendingGroupApprovalCounts = this.pendingGroupApprovalCountsForOverview(overview);
      return { ...overview, pendingGroupApprovalCounts };
    }
    const answer = await this.deps.botsRequest!(op, args, { signal, owner });
    signal.throwIfAborted();
    if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) {
      throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
    }
    if (op === 'group_room') {
      const room = object(answer.room ?? answer);
      const group = object(room.group);
      const memberInteractions: JsonObject[] = [];
      if (Array.isArray(group.members)) {
        for (const rawMember of group.members) {
          const sid = nonempty(object(rawMember).sessionId);
          if (!sid) continue;
          for (const kind of ['permission', 'elicit'] as const) {
            const cards = await call(kind + ':pending', { sessionId: sid }).catch(() => null);
            if (Array.isArray(cards)) {
              for (const card of cards) {
                const frame = this.pendingFrame(object(card), owner, kind);
                if (frame) memberInteractions.push(frame);
              }
            }
          }
          const pendingQuestions = await call('question:pending', { sessionId: sid }).catch(() => null);
          for (const frame of followQuestions(pendingQuestions, sid, []).interactions) {
            memberInteractions.push(frame);
          }
        }
      }
      return { ...answer, memberInteractions };
    }
    if (op === 'activity') {
      const activity = object(answer.activity ?? answer);
      const targetBotId = string(activity.botId) || string(args.id) || string(args.botId);
      const linkedIds = new Set<string>();
      if (Array.isArray(activity.items)) {
        for (const rawItem of activity.items) {
          const item = object(rawItem);
          if (Array.isArray(item.linkedSessionIds)) {
            for (const sid of item.linkedSessionIds) {
              if (typeof sid === 'string' && sid.trim()) linkedIds.add(sid.trim());
            }
          }
        }
      }
      const allSessions = await this.projection(call, run.catalog).sessions().catch(() => [] as JsonObject[]);
      const dispatchedSessions = allSessions
        .filter(row => {
          const sid = string(row.id);
          if (!sid || isBotInternalSessionRow(row, this.deps.configRoot)) return false;
          return (targetBotId && string(row.initiatedByBotId) === targetBotId) || linkedIds.has(sid);
        });
      const existingIds = new Set(dispatchedSessions.map(row => string(row.id)));
      if (Array.isArray(activity.trackedWorkers)) {
        for (const rawWorker of activity.trackedWorkers) {
          const worker = object(rawWorker);
          const hostId = string(worker.hostId);
          const threadId = string(worker.threadId);
          if (!hostId || hostId === 'local' || !threadId) continue;
          const mobileId = `${hostId}::${threadId}`;
          if (existingIds.has(mobileId)) continue;
          existingIds.add(mobileId);
          const status = string(worker.status);
          dispatchedSessions.push({
            id: mobileId,
            threadId,
            hostId,
            hostName: typeof worker.hostName === 'string' ? worker.hostName : null,
            remoteOffline: worker.remoteOffline === true,
            title: typeof worker.title === 'string' && worker.title.trim() ? worker.title.trim() : null,
            workdir: typeof worker.workdir === 'string' && worker.workdir.trim() ? worker.workdir.trim() : null,
            initiatedByBotId: targetBotId || null,
            isWorking: status === 'working',
            updatedAt: typeof worker.updatedAt === 'number' && Number.isFinite(worker.updatedAt) ? worker.updatedAt : 0,
          });
        }
      }
      dispatchedSessions.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
      return { activity: { ...activity, dispatchedSessions } };
    }
    if (op === 'ensure_home' || op === 'create' || op === 'suggestion_start') {
      const sessionId = nonempty(answer.sessionId) ?? nonempty(object(answer.bot).homeSessionId);
      if (sessionId) {
        run.catalog?.invalidate(sessionId);
        const session = await this.knownSessionSummary(call, sessionId).catch(() => null);
        if (session) return { ...answer, sessionId, session };
      }
    }
    if (op === 'delete') {
      run.catalog?.invalidate();
    }
    return answer;
  }
  private async route(run: Run, call: MobileCall, owner: MobileEngineOwner, method: string, path: string, payload: JsonObject, signal = run.controller.signal, query = new URLSearchParams()): Promise<{ status: number; body: Json }> {
    const projection = this.projection(call), result = (status: number, body: Json): { status: number; body: Json } => ({ status, body });
    if (method === 'GET' && path === '/api/mobile/model-config') {
      if (query.getAll('sessionId').length > 1 || query.getAll('source').length > 1) throw badRequest('Model configuration query parameters must be unique');
      const sessionId = modelConfigSession(query.has('sessionId') ? query.get('sessionId') : undefined);
      if (sessionId) await this.knownSession(call, sessionId);
      const modelConfig = await new MobileModelConfigProjection(call, () => run.modelRevision ?? 0).snapshot(sessionId, query.has('source') ? authMode(query.get('source')) : undefined);
      this.assertReadCurrent(run, owner, signal, run.account);
      return result(200, { modelConfig });
    }
    if (method === 'GET' && path === '/api/mobile/usage') {
      if (query.getAll('sessionId').length > 1 || query.getAll('force').length > 1) throw badRequest('Usage query parameters must be unique');
      const sessionId = modelConfigSession(query.has('sessionId') ? query.get('sessionId') : undefined);
      if (sessionId) await this.knownSession(call, sessionId);
      const rawForce = query.get('force');
      const force = rawForce === '1' || rawForce === 'true';
      const usagePayload: JsonObject = {};
      if (sessionId) usagePayload.sessionId = sessionId;
      if (force) usagePayload.force = true;
      const answer = await call('usage:subscriptions', usagePayload);
      this.assertReadCurrent(run, owner, signal, run.account);
      return result(200, answer);
    }
    if (method === 'GET' && path === '/api/mobile/profile-activity') {
      const activity = await call('profile:activity', {});
      this.assertReadCurrent(run, owner, signal, run.account);
      return result(200, { ok: true, activity });
    }
    if (method === 'GET' && path === '/api/mobile/bots') {
      const overview = await this.executeBotsOperation(run, call, owner, 'overview', {}, signal);
      return result(200, { ok: true, ...overview });
    }
    if (method === 'POST' && path === '/api/mobile/bots/action') {
      const op = required(payload.op, 'op').trim();
      const args = object(payload.payload);
      const answer = await this.executeBotsOperation(run, call, owner, op, args, signal);
      return result(200, { ok: true, ...answer });
    }
    if (method === 'POST' && path === '/api/mobile/polish') {
      if (!this.deps.draftPolish) throw new MobileError(501, 'draft_polish_unavailable', 'Draft polish is unavailable on this desktop');
      const polishInput = this.parseDraftPolishInput(payload);
      const account = run.account;
      const httpOwnerId = this.allocatePredictionOwnerId();
      const abort = () => { this.deps.draftPolish?.cancel(httpOwnerId, polishInput.operationId); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        const polished = await this.deps.draftPolish.polish(httpOwnerId, polishInput);
        this.assertReadCurrent(run, owner, signal, account);
        return result(200, polished as unknown as JsonObject);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
    if (method === 'POST' && path === '/api/mobile/polish/cancel') {
      return result(200, { ok: true });
    }
    if (method === 'GET' && path === '/api/mobile/recovery') {
      const account = run.account;
      const recovery = object(await call('session:recovery-state', {}));
      this.assertReadCurrent(run, owner, signal, account);
      return result(200, { ok: true, recovery });
    }
    if (method === 'POST' && path === '/api/mobile/recovery/resolve') {
      const request = this.parseRecoveryResolvePayload(payload);
      const resolved = object(await call('session:recovery-resolve', request));
      await this.broadcastState(run, call, true);
      return result(200, { ...resolved });
    }
    if (method === 'POST' && path === '/api/mobile/model-config') {
      let sourceHint: string | undefined;
      if (payload.source === undefined && payload.selection === undefined
        && (isTraeNativeEffort(payload.thinkingLevel) || isKiroNativeEffort(payload.thinkingLevel))
        && !(THINKING_LEVELS as readonly string[]).includes(payload.thinkingLevel)) {
        const sessionId = modelConfigSession(payload.sessionId, true);
        if (sessionId) await this.knownSession(call, sessionId);
        sourceHint = string(object(await call('session:get-main-model', { ...(sessionId ? { sessionId } : {}), resolve: false })).source);
      }
      const update = modelConfigUpdate(payload, sourceHint);
      // A confirmed edit owns its admission even if the waiting phone disconnects.
      const task = this.mutations.run(() => this.setModelConfig(run, this.call(run, owner), update));
      this.track(run, task); return result(202, { ok: true, ...await task });
    }
    if (method === 'GET' && path === '/api/mobile/bootstrap') return result(200, await projection.bootstrap());
    if (method === 'GET' && path === '/api/mobile/desktop-state') { const desktopState = await projection.desktopState(); return result(200, { desktopState, projects: desktopState.projects! }); }
    if (method === 'GET' && path === '/api/mobile/runtime-config') return result(200, { runtimeConfig: await projection.runtimeConfig() });
    if (method === 'POST' && path === '/api/mobile/runtime-config') return result(202, { ok: true, runtimeConfig: await this.setRuntime(run, call, payload) });
    if (method === 'POST' && path === '/api/mobile/questions/answer') {
      const answer = questionAnswer(payload), sessionId = string(answer.sessionId);
      await this.knownSession(call, sessionId);
      const answered = await call('question:answer', answer);
      const answerState = string(object(answered).state);
      const key = `${string(answer.turnId)}:${string(answer.requestId)}`;
      if (answerState !== 'pending' && this.questions.delete(key) && this.syncAwaitingSession(sessionId)) {
        this.scheduleState(run, owner, true);
      }
      return result(202, answered);
    }
    if (method === 'POST' && path === '/api/mobile/sessions/search') {
      return result(200, await this.executeSessionSearch(run, call, owner, payload, signal));
    }
    if (method === 'POST' && path === '/api/mobile/sessions/search/cancel') {
      return result(200, await this.executeSessionSearchCancel(run, call, payload));
    }
    if (method === 'GET' && path === '/api/mobile/sessions/search/status') {
      return result(200, await this.executeSessionSearchStatus(run, call, owner, signal));
    }
    if (method === 'POST' && path === '/api/mobile/sessions/read') {
      const markAll = payload.all === true;
      let ids: string[] = [];
      if (!markAll) {
        if (!Array.isArray(payload.sessionIds)) throw badRequest('sessionIds must be an array unless all is true');
        if (payload.sessionIds.length > 500) throw badRequest('Too many sessionIds');
        ids = payload.sessionIds.map(value => required(value, 'sessionId'));
        if (ids.some(id => id.length > 512 || id.includes('\0'))) throw badRequest('sessionId is invalid');
      }
      const changed = this.clearUnreadSessions(markAll ? 'all' : ids);
      if (changed) await this.broadcastState(run, call);
      return result(200, { ok: true, unreadSessionIds: [...this.unread] });
    }
    if (method === 'POST' && path === '/api/mobile/attachments') return result(201, await call('chat:upload', attachmentUpload(payload)));
    if (method === 'POST' && path === '/api/mobile/new-chat/context') {
      return result(200, await mobileNewChatContext(call, { workdir: workdir(payload.workdir), workspaceId: workspaceId(payload.workspaceId) }, (scope, dir, space) => this.knownWorkdir(scope, dir, space, run.catalog)));
    }
    if (method === 'POST' && path === '/api/mobile/new-chat/branch') {
      // A confirmed mutation owns its admission independently of the waiting HTTP connection.
      const task = mobileNewChatBranch(this.call(run, owner), { workdir: workdir(payload.workdir), workspaceId: workspaceId(payload.workspaceId) }, payload, (scope, dir, space) => this.knownWorkdir(scope, dir, space, run.catalog));
      this.track(run, task);
      return result(200, await task);
    }
    if (method === 'POST' && path === '/api/mobile/sessions') {
      if (payload.initialMessage === undefined) throw new MobileError(400, 'initial_message_required', 'A new mobile session requires its first message');
      const { workMode, executionMode, planMode } = payload;
      if (workMode !== undefined && workMode !== 'plan' && workMode !== 'default' && workMode !== 'parallel' && workMode !== 'orchestrate') throw badRequest('workMode is invalid');
      if (executionMode !== undefined && executionMode !== 'default' && executionMode !== 'parallel' && executionMode !== 'orchestrate') throw badRequest('executionMode is invalid');
      if (planMode !== undefined && typeof planMode !== 'boolean') throw badRequest('planMode must be a boolean');
      const promoted = await this.promoteDraft(run, this.call(run, owner), owner, required(payload.clientDraftId, 'clientDraftId'), workdir(payload.workdir), workspaceId(payload.workspaceId), mobileNewChatRun(payload), object(payload.initialMessage), modelPreference(payload.modelPreference), workMode, executionMode, planMode);
      // The first turn of a phone-created session is phone-originated.
      this.markRemoteOrigin(string(promoted.sessionId));
      return result(201, promoted);
    }
    if (method === 'POST' && path === '/api/mobile/active-workdir') {
      const dir = workdir(payload.workdir); await this.knownWorkdir(call, dir, null, run.catalog); await call('projects:set-active', { path: dir }); await this.broadcastState(run, call);
      return result(202, { ok: true, workdir: dir });
    }
    const responseKind = path === '/api/mobile/permissions/respond' ? 'permission' : path === '/api/mobile/elicitations/respond' ? 'elicit' : undefined;
    if (method === 'POST' && responseKind) {
      const id = required(payload.requestId, 'requestId');
      await this.respond(run, call, owner, id, responseKind === 'permission' ? permissionResponse(payload) : elicitationResponse(payload), responseKind);
      return result(202, { ok: true, requestId: id });
    }
    const childRoute = /^\/api\/mobile\/sessions\/([^/]+)\/(agents|diagrams)(?:\/([^/]+)(\/history)?)?$/u.exec(path);
    if (childRoute && method === 'GET') {
      const id = this.pathIdentity(childRoute[1]!); await this.knownSession(call, id);
      if (childRoute[2] === 'agents') {
        if (!childRoute[3]) {
          const snapshot = object(await call('agents:snapshot', { sessionId: id })), tasks = object(snapshot.tasks);
          const agents = Object.entries(tasks).map(([taskId, value]) => {
            const row = object(value), agentId = nonempty(row.agentId) || taskId;
            return { ...row, taskId, id: agentId, agentId, toolCallId: taskId };
          });
          return result(200, { sessionId: id, agents, tasks });
        }
        if (childRoute[4]) {
          const agentId = this.pathIdentity(childRoute[3]), history = object(await call('agents:history', { sessionId: id, agentId }));
          if (!Array.isArray(history.messages)) throw new MobileError(500, 'invalid_history', 'Desktop returned an invalid child conversation history');
          return result(200, compactMobileHistory({ ...history, sessionId: id, agentId }));
        }
      } else if (childRoute[3] && !childRoute[4]) {
        if (!this.deps.diagramPreview) throw new MobileError(501, 'diagram_preview_unavailable', 'Diagram preview is unavailable');
        return result(200, { ...await this.deps.diagramPreview(id, this.pathIdentity(childRoute[3])), sessionId: id });
      }
      throw new MobileError(404, 'not_found', 'Not found');
    }
    const queueRoute = /^\/api\/mobile\/sessions\/([^/]+)\/queue(?:\/(remove|restore|reorder|resume|deliver|clear)|\/([^/]+)\/draft)?$/u.exec(path);
    if (queueRoute) {
      const sessionId = this.pathIdentity(queueRoute[1]!);
      await this.knownSession(call, sessionId);
      this.assertReadCurrent(run, owner, signal, run.account);
      if (method === 'GET' && !queueRoute[2]) {
        const answer = queueRoute[3] ? await run.followUps.draft(call, sessionId, this.pathIdentity(queueRoute[3])) : await run.followUps.snapshot(call, sessionId);
        this.assertReadCurrent(run, owner, signal, run.account);
        return result(200, answer);
      }
      if (method === 'POST' && queueRoute[2]) {
        const ownedCall = this.call(run, owner);
        const task = run.followUps.mutate(ownedCall, sessionId, queueRoute[2], payload);
        this.track(run, task);
        return result(200, await task);
      }
      throw new MobileError(404, 'not_found', 'Not found');
    }
    const match = /^\/api\/mobile\/(sessions|permissions|elicitations)\/([^/]+)\/(history|history-page|summary|work-mode|goal|goal-set|goal-clear|messages|stop|continue|respond|rename|pin|archive|workdir|delete|export|fork|debug-report|media|file-preview|inline-visualization|background-processes|stop-background-process|prediction-source|prediction|prediction-cancel)$/u.exec(path);
    if (!match) throw new MobileError(404, 'not_found', 'Not found');
    const id = this.pathIdentity(match[2]!);
    const action = match[3]!;
    if (match[1] === 'permissions' && action === 'respond' && method === 'POST') { await this.respond(run, call, owner, id, permissionResponse(payload)); return result(202, { ok: true, requestId: id }); }
    if (match[1] === 'elicitations' && action === 'respond' && method === 'POST') { await this.respond(run, call, owner, id, elicitationResponse(payload), 'elicit'); return result(202, { ok: true, requestId: id }); }
    if (match[1] !== 'sessions') throw new MobileError(404, 'not_found', 'Not found');
    if (method === 'GET' && action === 'summary') {
      const account = run.account;
      const session = await this.knownSessionSummary(call, id);
      this.assertReadCurrent(run, owner, signal, account);
      return result(200, { session, sessionId: id });
    }
    if (method === 'GET' && action === 'history') {
      const options = parseMobileHistoryPageOptions(query);
      if (options.includeArchived) await this.knownSessionAllowArchived(call, id);
      else await this.knownSession(call, id);
      if (options.aroundTurnId || options.cursor) {
        try {
          return result(200, await this.historyPageWithTurns(call, id, options));
        } catch (error) {
          if (!(error instanceof MobileError) || error.code !== 'history_page_unavailable') throw error;
        }
      }
      return result(200, await this.historyWithTurns(call, id));
    }
    if (method === 'GET' && action === 'history-page') {
      const options = parseMobileHistoryPageOptions(query);
      if (options.includeArchived) await this.knownSessionAllowArchived(call, id);
      else await this.knownSession(call, id);
      return result(200, await this.historyPageWithTurns(call, id, options));
    }
    if (method === 'GET' && action === 'work-mode') {
      const account = run.account;
      const session = await this.knownSessionSummary(call, id);
      const state = await this.readSessionWorkModeState(call, id, session);
      this.assertReadCurrent(run, owner, signal, account);
      return result(200, { sessionId: id, ...state });
    }
    if (method === 'GET' && action === 'goal') {
      const account = run.account;
      await this.knownSession(call, id);
      const goalState = object(await call('goal:get', { sessionId: id }));
      this.assertReadCurrent(run, owner, signal, account);
      return result(200, { sessionId: id, ...goalState });
    }
    if (method !== 'POST' || action === 'history' || action === 'history-page' || action === 'summary' || action === 'goal' || action === 'respond') throw new MobileError(404, 'not_found', 'Not found');
    const allowHiddenGroupPreview = (action === 'media' || action === 'inline-visualization' || action === 'file-preview')
      && this.deps.isGroupMemberSession?.(id) === true;
    const sessionSummary = allowHiddenGroupPreview ? undefined : await this.knownSessionSummary(call, id);
    if (action === 'media') {
      if (!this.deps.mediaPreview) throw new MobileError(501, 'media_preview_unavailable', 'Media preview is unavailable');
      const options = payload.offset !== undefined || payload.length !== undefined
        ? { offset: payload.offset, length: payload.length }
        : undefined;
      const preview = await this.deps.mediaPreview(id, required(payload.path, 'path'), signal, options);
      signal.throwIfAborted();
      if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
      return result(200, preview);
    }
    if (action === 'inline-visualization') {
      if (!this.deps.inlineVisualizationPreview) throw new MobileError(501, 'inline_visualization_unavailable', 'Inline visualization is unavailable');
      const account = run.account;
      const preview = await this.deps.inlineVisualizationPreview(id, required(payload.path, 'path'));
      this.assertReadCurrent(run, owner, signal, account);
      if (preview.error || typeof preview.html !== 'string' || Buffer.byteLength(preview.html) > INLINE_VIS_MAX_BYTES) {
        throw new MobileError(403, 'inline_visualization_refused', string(preview.error) || 'Inline visualization is unavailable');
      }
      return result(200, { sessionId: id, html: preview.html });
    }
    if (action === 'file-preview') {
      const preview = object(await call('artifacts:read', { sessionId: id, filePath: required(payload.path, 'path') }));
      if (preview.error) throw new MobileError(403, 'file_preview_unavailable', string(preview.error));
      return result(200, { ...preview, sessionId: id });
    }
    if (action === 'messages') return result(202, this.acceptMessage(run, owner, id, payload));
    if (action === 'background-processes') {
      return result(200, { sessionId: id, ...object(await call('session:background-processes', { sessionId: id })) });
    }
    if (action === 'stop-background-process') {
      const body: JsonObject = { sessionId: id, shellId: required(payload.shellId, 'shellId') };
      if (payload.signal !== undefined) body.signal = required(payload.signal, 'signal');
      return result(202, { ok: true, ...(object(await call('session:stop-background-process', body))) });
    }
    if (action === 'prediction-source') {
      const account = run.account;
      const httpOwnerId = this.allocatePredictionOwnerId();
      const abort = () => { void this.deps.composerPredictions?.detachOwner(httpOwnerId).catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        const reply = this.deps.composerPredictions
          ? await this.deps.composerPredictions.source(id, httpOwnerId)
          : { turnId: null, reason: 'engine_unavailable' };
        this.assertReadCurrent(run, owner, signal, account);
        return result(200, { sessionId: id, turnId: reply.turnId, ...(reply.reason ? { reason: reply.reason } : {}) });
      } finally {
        signal.removeEventListener('abort', abort);
        abort();
      }
    }
    if (action === 'prediction') {
      const account = run.account;
      const turnId = required(payload.turnId, 'turnId');
      const rawTrigger = string(payload.trigger);
      if (rawTrigger !== 'live' && rawTrigger !== 'catch_up') throw badRequest('trigger must be live or catch_up');
      const httpOwnerId = this.allocatePredictionOwnerId();
      const abort = () => { void this.deps.composerPredictions?.detachOwner(httpOwnerId).catch(() => {}); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        const reply = this.deps.composerPredictions
          ? await this.deps.composerPredictions.predict(id, turnId, rawTrigger, httpOwnerId)
          : { suggestion: null, reason: 'engine_unavailable' };
        this.assertReadCurrent(run, owner, signal, account);
        return result(200, { sessionId: id, turnId, suggestion: reply.suggestion, ...(reply.reason ? { reason: reply.reason } : {}) });
      } finally {
        signal.removeEventListener('abort', abort);
        abort();
      }
    }
    if (action === 'prediction-cancel') {
      return result(200, { ok: true, sessionId: id });
    }
    const base: JsonObject = { ok: true, sessionId: id };
    switch (action) {
      case 'stop': {
        const expectedTurnId = payload.expectedTurnId === undefined ? undefined : required(payload.expectedTurnId, 'expectedTurnId');
        const interrupted = object(await call('chat:interrupt', { sessionId: id, ...(expectedTurnId === undefined ? {} : { expectedTurnId }) }));
        if (interrupted.accepted !== true) throw new MobileError(409, 'interrupt_rejected', 'Desktop did not accept this stop request');
        base.accepted = true;
        if (typeof interrupted.confirmed === 'boolean') base.confirmed = interrupted.confirmed;
        for (const field of ['interruptionError', 'goalPauseError'] as const) if (typeof interrupted[field] === 'string') base[field] = interrupted[field];
        if (interrupted.confirmed === false || interrupted.interruptionError || interrupted.goalPauseError) base.ok = false;
        await this.broadcastState(run, call); break;
      }
      case 'continue': {
        this.markRemoteOrigin(id);
        let continued: JsonObject;
        try {
          continued = object(await call('chat:continue', { sessionId: id }));
        } catch (error) {
          this.clearRemoteOrigin(id);
          throw error;
        }
        if (continued.ok === false) {
          this.clearRemoteOrigin(id);
          const message = string(continued.error) || string(object(continued.error).message) || 'Desktop did not accept this continue request';
          throw new MobileError(409, 'continue_rejected', message);
        }
        run.catalog?.invalidate(id);
        await this.broadcastState(run, call);
        return result(202, base);
      }
      case 'rename': base.title = title(payload.title); await call('session:rename', { sessionId: id, title: base.title }); run.catalog?.invalidate(id); await this.broadcastState(run, call, true); break;
      case 'pin': {
        if (typeof payload.pinned !== 'boolean') throw badRequest('pinned must be a boolean');
        await call('session:set-pinned', { sessionId: id, pinned: payload.pinned });
        base.pinned = payload.pinned;
        run.catalog?.invalidate(id);
        await this.broadcastState(run, call, true);
        break;
      }
      case 'archive': {
        if (typeof payload.archived !== 'boolean') throw badRequest('archived must be a boolean');
        if (payload.archived) {
          await call('session:archive', { sessionId: id });
          this.forgetSession(id);
          for (const [key, entry] of this.permissions) if (entry.sessionId === id) this.permissions.delete(key);
          for (const [key, entry] of this.elicitations) if (entry.sessionId === id) this.elicitations.delete(key);
        } else {
          await call('session:unarchive', { sessionId: id });
        }
        base.archived = payload.archived;
        run.catalog?.invalidate(id);
        await this.broadcastState(run, call, true);
        break;
      }
      case 'work-mode': {
        const { workMode, planMode } = payload;
        if (workMode !== undefined && workMode !== 'plan' && workMode !== 'default' && workMode !== 'parallel' && workMode !== 'orchestrate') throw badRequest('workMode is invalid');
        if (planMode !== undefined && typeof planMode !== 'boolean') throw badRequest('planMode must be a boolean');
        if (planMode !== undefined) {
          if (workMode !== undefined && planMode !== (workMode === 'plan')) throw badRequest('planMode conflicts with workMode');
          await this.writeSessionPlanMode(call, id, planMode);
        } else if (workMode === 'plan') {
          await this.writeSessionPlanMode(call, id, true);
        } else if (workMode === 'default' && (await this.readSessionWorkModeFlags(call, id)).spec) {
          await this.writeSessionPlanMode(call, id, false);
        } else {
          if (workMode === undefined) throw badRequest('workMode or planMode is required');
          await this.assertExecutionModeEditable(call, id);
          await this.writeSessionExecutionMode(call, id, workMode);
        }
        Object.assign(base, await this.readSessionWorkModeState(call, id, sessionSummary));
        run.modelRevision = (run.modelRevision ?? 0) + 1;
        this.scheduleModelConfigs(run, owner);
        await this.broadcastState(run, call);
        break;
      }
      case 'workdir': {
        const history = await this.history(call, id);
        if (history.length) throw new MobileError(409, 'session_has_messages', 'Project can only be changed before the desktop session has messages');
        const dir = workdir(payload.workdir); await this.knownWorkdir(call, dir, null, run.catalog);
        await call(dir ? 'session:set-workdir' : 'session:clear-workdir', { sessionId: id, ...(dir ? { dir } : {}) }); base.workdir = dir; run.catalog?.invalidate(id); await this.broadcastState(run, call, true); break;
      }
      case 'delete':
        await call('session:delete', { sessionId: id, wipeWorkspace: false });
        this.forgetSession(id);
        for (const [key, entry] of this.permissions) if (entry.sessionId === id) this.permissions.delete(key);
        for (const [key, entry] of this.elicitations) if (entry.sessionId === id) this.elicitations.delete(key);
        await this.broadcastState(run, call, true); break;
      case 'export': {
        const exported = object(await call('session:export', { sessionId: id })), file = required(exported.filePath, 'Export path');
        let content: string | undefined = typeof exported.content === 'string' ? exported.content : undefined;
        if (content === undefined) {
          try {
            const info = await stat(file);
            if (info.isFile() && info.size <= 8 * 1024 * 1024) content = await readFile(file, 'utf8');
          } catch { /* Isolated test fixtures may return virtual paths without writing a disk file. */ }
        }
        Object.assign(base, { filePath: file, fileName: pathBase(file), url: pathToFileURL(file).href, ...(content === undefined ? {} : { content }) }); break;
      }
      case 'fork': {
        const cutArgs: JsonObject = { sessionId: id };
        let cutCount = 0;
        for (const field of ['beforeMessageUuid', 'afterMessageUuid', 'lastTurnId', 'beforeTurnId'] as const) {
          if (payload[field] === undefined || payload[field] === null) continue;
          const cutValue = required(payload[field], field);
          cutArgs[field] = cutValue;
          cutCount += 1;
        }
        if (cutCount > 1) throw badRequest('At most one branch cut point may be specified');
        if (payload.inheritGoal !== undefined) {
          if (typeof payload.inheritGoal !== 'boolean') throw badRequest('inheritGoal must be a boolean');
          cutArgs.inheritGoal = payload.inheritGoal;
        }
        const forked = object(await call('session:fork', cutArgs));
        const forkedId = nonempty(forked.id);
        if (!forkedId) throw new MobileError(500, 'fork_failed', 'Desktop did not return the forked conversation');
        run.catalog?.invalidate(forkedId);
        await this.broadcastState(run, call, true);
        return result(201, { ok: true, sessionId: forkedId, sourceSessionId: id, session: forked });
      }
      case 'debug-report': {
        const report = object(await call('feedback:submit', { sessionId: id, description: short(payload.description) || 'Generated from Klaus iOS remote control.' }));
        Object.assign(base, { feedbackId: report.feedbackId ?? null, filePath: report.filePath ?? null, email: report.email ?? null }); break;
      }
      case 'goal-set': {
        const updated = object(await call('goal:set', { ...payload, sessionId: id }));
        Object.assign(base, updated);
        await this.broadcastState(run, call);
        break;
      }
      case 'goal-clear': {
        const cleared = object(await call('goal:clear', { ...payload, sessionId: id }));
        Object.assign(base, cleared);
        await this.broadcastState(run, call);
        break;
      }
      default: throw new MobileError(404, 'not_found', 'Not found');
    }
    return result(202, base);
  }
  /**
   * Promotes the phone's client-local draft into a real session only when its first message is
   * ready. The client draft id makes retries and rapid duplicate submits converge on one task; if
   * the first turn is rejected, the just-created placeholder is rolled back before the error is
   * returned so it cannot leak into either sidebar.
   */
  private async promoteDraft(run: Run, call: MobileCall, owner: MobileEngineOwner, draftId: string, dir: string | null, spaceId: string | null, mode: MobileNewChatRun, initial: JsonObject, preference?: MobileModelPreference, workMode?: 'default' | 'plan' | 'parallel' | 'orchestrate', executionMode?: 'default' | 'parallel' | 'orchestrate', planMode?: boolean): Promise<JsonObject> {
    if (Buffer.byteLength(draftId) > 128) throw badRequest('clientDraftId is too long');
    const media = mediaItems(initial.media, preference?.source ?? readSessionModel('', this.deps.configRoot).source), text = messageText(initial.text, !!media.length);
    const clientMessageId = short(initial.clientMessageId) || draftId;
    // Store only a bounded digest of the validated first turn, never another copy of its media.
    // The same id may retry this promotion, but cannot repurpose it for another computer target,
    // run mode, branch or message while an earlier request is pending or already accepted.
    const fingerprint = createHash('sha256').update(JSON.stringify({ dir, spaceId, mode, preference, workMode, executionMode, planMode, text, clientMessageId,
      media: media.map(item => ({ type: item.type, filename: item.filename, mimeType: item.mimeType, hash: createHash('sha256').update(item.bytes).digest('hex') })),
    })).digest('hex');
    const now = Date.now();
    for (const [key, entry] of run.promotions) if (entry.settled && now - entry.createdAt > 600_000) run.promotions.delete(key);
    const existing = run.promotions.get(draftId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new MobileError(409, 'draft_context_mismatch', 'This draft was already submitted with different content or a different run target');
      if (!sameOwner(existing.owner, owner)) throw new MobileError(409, 'engine_replaced', 'This draft belongs to a previous desktop engine; refresh its outcome before retrying');
      if (existing.task) return existing.task;
    }
    if (!existing && run.promotions.size >= 500) throw new MobileError(429, 'too_many_drafts', 'Too many mobile drafts are being promoted');
    const entry: DraftPromotion = { createdAt: now, fingerprint, owner, settled: false };
    const task = (async (): Promise<JsonObject> => {
      await this.knownWorkdir(call, spaceId ? null : dir, spaceId, run.catalog);
      if (preference) await new MobileModelConfigProjection(call).validate(preference);
      let ownedWorktree: string | undefined, sessionId: string | undefined;
      let created: JsonObject = {}, workModeState: JsonObject;
      try {
        let worktree: JsonObject | undefined;
        if (mode.mode === 'worktree') {
          const context = await mobileNewChatContext(call, { workdir: dir, workspaceId: spaceId }, (scope, path, space) => this.knownWorkdir(scope, path, space, run.catalog));
          if (!context.worktreeEnabled) throw new MobileError(409, 'worktree_unavailable', 'Worktree mode is unavailable for this run target');
          if (mode.baseRef && mode.baseRef !== context.current && !(context.branches as string[]).includes(mode.baseRef)) throw badRequest('baseRef is not a known local branch');
          worktree = object(await call('worktree:create-from-workdir', { workdir: dir, ...(mode.baseRef ? { baseRef: mode.baseRef } : {}), includeUncommitted: mode.includeUncommitted }));
          ownedWorktree = nonempty(worktree.path) ?? undefined;
          if (ownedWorktree) entry.ownedWorktreePath = ownedWorktree.slice(0, 4096);
          if (!ownedWorktree || !nonempty(worktree.repoRoot)) throw new MobileError(500, 'invalid_worktree', 'Desktop did not create a valid worktree');
        }
        created = object(await call('session:new', worktree ? { workdir: ownedWorktree!, projectRoot: worktree.repoRoot! } : spaceId ? { workspaceId: spaceId } : dir ? { workdir: dir } : {}));
        sessionId = nonempty(created.id) ?? undefined;
        if (sessionId) entry.ownedSessionId = sessionId.slice(0, 128);
        if (!sessionId) throw new MobileError(500, 'invalid_session', 'Desktop did not create a session');
        if (preference) await applyModelPreference(call, sessionId, preference, false);
        if (executionMode !== undefined || planMode !== undefined) {
          if (executionMode !== undefined) await this.writeSessionExecutionMode(call, sessionId, executionMode);
          if (planMode !== undefined) await this.writeSessionPlanMode(call, sessionId, planMode);
        } else if (workMode === 'plan') {
          await this.writeSessionPlanMode(call, sessionId, true);
        } else if (workMode !== undefined) {
          await this.writeSessionExecutionMode(call, sessionId, workMode);
        }
        workModeState = await this.readSessionWorkModeState(call, sessionId);
        // Install the subscription before send so synchronous first-turn events cannot be lost.
        for (const peer of run.peers) peer.subscriptions.add(sessionId);
        await this.sendMessage(run, call, sessionId, text, media, {}, clientMessageId);
      } catch (error) {
        // Only resources created by this promotion are eligible for rollback. Deleting the empty
        // session first releases its cwd lease; managed-worktree removal then drops copied edits
        // in the new directory while leaving the user's original checkout intact.
        if (sessionId) {
          for (const peer of run.peers) peer.subscriptions.delete(sessionId);
          try { await call('session:delete', { sessionId, wipeWorkspace: false }); delete entry.ownedSessionId; }
          catch (cleanup) {
            const failure = mobileError(cleanup), diagnostic = { resource: 'session', code: failure.code.slice(0, 128), message: failure.message.slice(0, 1024) };
            (entry.cleanupFailures ??= []).push(diagnostic);
            this.deps.log?.('mobile_draft_session_cleanup_failed', { sessionId: entry.ownedSessionId!, ...diagnostic });
          }
          run.catalog?.invalidate(sessionId);
        }
        if (ownedWorktree) {
          try { await call('worktree:remove', { path: ownedWorktree }); delete entry.ownedWorktreePath; }
          catch (cleanup) {
            const failure = mobileError(cleanup), diagnostic = { resource: 'worktree', code: failure.code.slice(0, 128), message: failure.message.slice(0, 1024) };
            (entry.cleanupFailures ??= []).push(diagnostic);
            this.deps.log?.('mobile_draft_worktree_cleanup_failed', { path: entry.ownedWorktreePath!, ...diagnostic });
          }
        }
        try { await this.broadcastState(run, call, true); } catch { /* Preserve the original promotion failure. */ }
        throw error;
      }
      run.catalog?.invalidate(sessionId!);
      // The first turn has been accepted. A later projection failure must not invalidate its
      // deduplication entry or make the phone retry it as another real conversation.
      try { await this.broadcastState(run, call, true); }
      catch (error) { this.deps.log?.('mobile_draft_state_refresh_failed', { sessionId: sessionId!, error: mobileError(error).message }); }
      return {
        id: sessionId!, title: nonempty(created.title) || 'New Chat',
        workdir: nonempty(created.workdir) || ownedWorktree || dir,
        workspaceId: nonempty(created.workspaceId) || spaceId,
        projectRoot: nonempty(created.projectRoot) || (ownedWorktree ? dir : null),
        createdAt: typeof created.createdAt === 'number' ? created.createdAt : Date.now(),
        updatedAt: Date.now(), isWorking: true, accepted: true, clientMessageId, ...workModeState,
      };
    })();
    entry.task = task;
    run.promotions.set(draftId, entry);
    this.track(run, task);
    try { return await task; }
    catch (error) {
      // An unresolved owned resource retains the failed outcome; retrying it must not allocate
      // another checkout. Diagnostics and the bounded outcome keep the orphan visible without
      // operating on its old session through a replacement engine.
      if (run.promotions.get(draftId) === entry && !entry.ownedSessionId && !entry.ownedWorktreePath) entry.task = undefined;
      throw error;
    }
    finally { entry.settled = true; }
  }
  private pathIdentity(segment: string): string {
    let id: string; try { id = decodeURIComponent(segment); } catch { throw badRequest('Invalid identity'); }
    required(id, 'id'); if (id.includes('/') || id.includes('\\')) throw badRequest('Invalid identity');
    return id;
  }
  private sanitizeCallerDisplayMetadata(raw: unknown): JsonObject | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const src = raw as JsonObject;
    const out: JsonObject = {};
    const origin = string(src.origin).trim();
    if (origin === 'bot-needs-you' || origin === 'bot-suggestion') {
      out.origin = origin;
    }
    if (typeof src.itemTitle === 'string' && src.itemTitle.trim()) {
      out.itemTitle = src.itemTitle.trim().slice(0, 240);
    }
    if (typeof src.displayText === 'string' && src.displayText.trim() && src.displayText.length <= 32_768) {
      out.displayText = src.displayText;
    }
    if (typeof src.composerAuthored === 'boolean') {
      out.composerAuthored = src.composerAuthored;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }
  private acceptMessage(run: Run, owner: MobileEngineOwner, sessionId: string, payload: JsonObject, peer?: Peer, clientSeq?: number): JsonObject {
    const media = mediaItems(payload.media, readSessionModel(sessionId, this.deps.configRoot).source), text = messageText(payload.text, !!media.length), clientMessageId = short(payload.clientMessageId);
    const callerDisplayMetadata = this.sanitizeCallerDisplayMetadata(payload.displayMetadata);
    const intent = mobileFollowUpIntent(payload);
    if (intent.mode && !clientMessageId) throw badRequest('A follow-up requires clientMessageId');
    const fingerprint = payloadFingerprint({ text, media: media.map(item => ({ type: item.type, mimeType: item.mimeType, filename: item.filename, digest: createHash('sha256').update(item.bytes).digest('hex') })), ...intent, ...(callerDisplayMetadata ? { displayMetadata: callerDisplayMetadata } : {}) });
    const now = Date.now(); for (const [key, entry] of run.recent) if (entry.settled && now - entry.createdAt > 600_000) run.recent.delete(key);
    const key = JSON.stringify([sessionId, clientMessageId]), previous = clientMessageId ? run.recent.get(key) : undefined;
    if (previous && previous.fingerprint !== fingerprint) throw new MobileError(409, 'message_identity_conflict', 'This message identity already belongs to a different request');
    const duplicate = !!previous, requestId = previous?.requestId ?? randomUUID();
    let entry = previous;
    if (!entry) {
      const bytes = Buffer.byteLength(text) + media.reduce((total, item) => total + item.bytes.length, 0);
      if (run.pendingSendCount >= 64 || run.pendingSendBytes + bytes > 64 * 1024 * 1024) throw new MobileError(429, 'too_many_pending_messages', 'Desktop message queue is full');
      while (run.recent.size >= 500) {
        const oldest = [...run.recent].find(([, value]) => value.settled);
        if (!oldest) throw new MobileError(429, 'too_many_pending_messages', 'Too many messages are awaiting desktop acceptance');
        run.recent.delete(oldest[0]);
      }
      entry = { createdAt: now, requestId, fingerprint, completion: Promise.resolve().then(() => this.sendMessage(run, this.call(run, owner), sessionId, text, media, intent, clientMessageId, callerDisplayMetadata)), settled: false };
      run.pendingSendBytes += bytes; run.pendingSendCount++;
      if (clientMessageId) run.recent.set(key, entry);
      const accepted = entry;
      this.track(run, entry.completion.finally(() => { accepted.settled = true; run.pendingSendBytes -= bytes; run.pendingSendCount--; }));
    }
    const correlation: JsonObject = { sessionId, ...(clientMessageId ? { clientMessageId } : {}), requestId, type: 'send_message' };
    this.track(run, entry.completion.then(metadata => {
      if (peer) this.sendPeer(peer, { type: 'message_accepted', sessionId, clientMessageId, requestId, ...metadata });
    }, error => {
      if (peer) { this.socketError(peer, error, correlation, clientSeq); return; }
      if (run.controller.signal.aborted || !sameOwner(owner, this.deps.engineOwner())) return;
      const failure = mobileError(error);
      this.deps.log?.('request_rejected', {
        code: failure.code,
        ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
        ...(failure.rawMessage && failure.rawMessage !== failure.message ? { rawError: failure.rawMessage } : {}),
        requestId, sessionId, ...(clientMessageId ? { clientMessageId } : {}), action: 'send_message',
      });
      const frame: JsonObject = {
        type: 'error',
        code: failure.code,
        ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
        message: failure.message,
        requestId,
        sessionId,
        ...(clientMessageId ? { clientMessageId } : {}),
        action: 'send_message',
      };
      this.broadcast(run, frame, sessionId); this.taskStreams.publish(sessionId, frame);
    }));
    return { ok: true, accepted: true, sessionId, clientMessageId, requestId, ...(duplicate ? { duplicate: true } : {}) };
  }
  private async sendMessage(run: Run, call: MobileCall, sessionId: string, text: string, media: IncomingMedia[], intent: MobileFollowUpIntent = {}, clientMessageId?: string | null, callerDisplayMetadata?: JsonObject): Promise<JsonObject> {
    await this.knownSession(call, sessionId);
    const name = slashName(text); if (name) {
      const commands = await this.projection(call).commands(sessionId);
      if (!commands.length) throw new MobileError(403, 'slash_commands_unavailable', 'Desktop slash commands are unavailable');
      if (!commands.some(row => row.name === name)) throw new MobileError(403, 'unknown_slash_command', 'Slash command is not available for remote control');
    }
    if (intent.mode === 'queue') {
      const anchors = { ...(intent.beforeId === undefined ? {} : { beforeId: intent.beforeId }), ...(intent.afterId === undefined ? {} : { afterId: intent.afterId }) };
      return run.followUps.enqueue(call, sessionId, required(clientMessageId, 'clientMessageId'), text, media, anchors, callerDisplayMetadata);
    }
    if (intent.mode === 'steer' && name) throw new MobileError(409, 'steer_slash_command', 'Slash commands must be queued for the next turn');
    const rawProjected = followUpPayload(text, await uploadFollowUpMedia(call, media), readSessionModel(sessionId, this.deps.configRoot).source);
    const projected: JsonObject = callerDisplayMetadata
      ? {
        ...rawProjected,
        ...(typeof callerDisplayMetadata.displayText === 'string' ? { displayText: callerDisplayMetadata.displayText } : {}),
        displayMetadata: { ...(rawProjected.displayMetadata ? object(rawProjected.displayMetadata) : {}), ...callerDisplayMetadata },
      }
      : rawProjected;
    if (intent.mode === 'steer') return run.followUps.steer(call, sessionId, projected, required(intent.expectedTurnId, 'expectedTurnId'), clientMessageId);
    const displayMetadata: JsonObject | undefined = clientMessageId
      ? { displayText: projected.displayText!, ...(projected.displayMetadata ? object(projected.displayMetadata) : {}), clientMessageId }
      : (projected.displayMetadata ? object(projected.displayMetadata) : undefined);
    await call('chat:send', { sessionId, text: projected.finalText!, media: projected.media!, ...(displayMetadata ? { displayMetadata } : {}) });
    return {};
  }
  private async setModelConfig(run: Run, call: MobileCall, update: ReturnType<typeof modelConfigUpdate>): Promise<JsonObject> {
    if (update.sessionId) {
      await this.knownSession(call, update.sessionId);
      if (update.orchestrationMode !== undefined || update.ultraMode !== undefined) {
        await this.assertExecutionModeEditable(call, update.sessionId);
      }
    }
    const projection = new MobileModelConfigProjection(call, () => run.modelRevision ?? 0), before = await projection.snapshot(update.sessionId);
    const source = update.source ?? (update.selection ? modelSource(update.selection) : undefined) ?? string(before.source);
    const selection = update.selection ?? (update.source !== undefined ? 'auto' : string(before.selection));
    const preference = { source, selection, thinkingLevel: update.thinkingLevel ?? string(before.thinkingLevel),
      ...(update.fastMode === undefined ? {} : { fastMode: update.fastMode }) };
    if (modelSource(selection) && modelSource(selection) !== source) throw badRequest('The model does not belong to this source');
    if (update.source !== undefined || update.selection !== undefined || update.thinkingLevel !== undefined && update.fastMode !== undefined) {
      const includeSource = !(update.source === undefined && update.selection === 'auto');
      await projection.validate(preference, update.thinkingLevel !== undefined);
      await applyModelPreference(call, update.sessionId, preference, true, update.thinkingLevel !== undefined, includeSource);
    } else if (update.thinkingLevel !== undefined) {
      const answer = object(await call('session:set-thinking-level', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), level: preference.thinkingLevel }));
      if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept the thinking level');
    }
    if (update.fastMode !== undefined && update.source === undefined && update.selection === undefined && update.thinkingLevel === undefined) {
      const answer = object(await call('session:set-fast-mode', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), enabled: update.fastMode }));
      if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept Fast mode');
    }
    if (update.orchestrationMode === true) {
      const answer = object(await call('session:set-orchestration-mode', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), enabled: true }));
      if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept Orchestration mode');
    } else if (update.ultraMode === true) {
      const answer = object(await call('session:set-ultra-mode', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), enabled: true }));
      if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept Ultra mode');
    } else {
      if (update.orchestrationMode === false) {
        const answer = object(await call('session:set-orchestration-mode', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), enabled: false }));
        if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept Orchestration mode');
      }
      if (update.ultraMode === false) {
        const answer = object(await call('session:set-ultra-mode', { ...(update.sessionId ? { sessionId: update.sessionId } : {}), enabled: false }));
        if (answer.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(answer.error) || 'Desktop did not accept Ultra mode');
      }
    }
    run.modelRevision = (run.modelRevision ?? 0) + 1;
    try {
      const snapshotProjection = new MobileModelConfigProjection(call, () => run.modelRevision ?? 0);
      const modelConfig = await snapshotProjection.snapshot(update.sessionId);
      this.broadcastModelConfig(run, modelConfig);
      if (update.sessionId) {
        try { this.broadcastModelConfig(run, await snapshotProjection.snapshot(null)); }
        catch { const current = this.deps.engineOwner(); if (current) this.scheduleModelConfigs(run, current); }
      }
      return { modelConfig };
    } catch (error) {
      // The save and engine capture fence have already been accepted. Discovery
      // failure must not turn that committed edit into a rejected mutation.
      this.deps.log?.('model_config_saved_refresh_failed', { sessionId: update.sessionId, code: mobileError(error).code });
      const current = this.deps.engineOwner(); if (current) this.scheduleModelConfigs(run, current);
      return { modelConfigRefreshNeeded: true };
    }
  }
  private broadcastModelConfig(run: Run, modelConfig: JsonObject): void {
    const id = nonempty(modelConfig.sessionId);
    this.broadcast(run, { type: 'model_config_changed', sessionId: modelConfig.sessionId ?? null, modelConfig }, undefined,
      peer => !id || peer.follows.has(id) || peer.subscriptions.has(id), true);
  }
  /** Preference payloads contain a key only; re-read every followed scope from the host. */
  notePreferencesChanged(key: string): void {
    if (key === SIDEBAR_UNREAD_SESSIONS_KEY) {
      if (this.suppressUnreadEcho) return;
      if (!this.reloadUnreadFromStore()) return;
      this.scheduleUnreadStateBroadcast();
      return;
    }
    if (key === FOLLOW_UP_MODE_KEY || key === COMPOSER_PREDICTIONS_ENABLED_KEY || key === COMPOSER_PREDICTIONS_ACCEPTED_KEY || key === NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY) {
      const run = this.run, owner = this.deps.engineOwner();
      if (run) {
        for (const peer of run.peers) if (peer.ready) this.scheduleComposer(run, peer);
        if (owner && run.peers.size) {
          this.track(run, this.projection(this.call(run, owner)).runtimeConfig(null).then(runtimeConfig => {
            if (this.run === run && !run.controller.signal.aborted) this.broadcast(run, { type: 'runtime_config_changed', runtimeConfig });
          }).catch(() => {}));
        }
      }
      return;
    }
    if (!['composer.main_model', 'composer.thinking_level', 'composer.ultra_mode', 'composer.orchestration_mode', 'modelProviders', 'auth_mode'].includes(key) && !isFastModePreferenceKey(key) && !key.startsWith('model_tiers:') && !key.startsWith('model_catalog:')) return;
    const run = this.run, owner = this.deps.engineOwner();
    if (run) run.modelRevision = (run.modelRevision ?? 0) + 1;
    if (run && owner) this.scheduleModelConfigs(run, owner);
  }
  private scheduleModelConfigs(run: Run, owner: MobileEngineOwner): void {
    if (this.run !== run || run.controller.signal.aborted || !run.peers.size) return;
    run.modelRefreshAgain = true;
    if (run.modelRefresh) return;
    const refresh = async (): Promise<void> => {
      do {
        run.modelRefreshAgain = false;
        const revision = run.modelRevision ?? 0;
        const call = this.call(run, owner), projection = new MobileModelConfigProjection(call, () => run.modelRevision ?? 0);
        const publish = async (id: string | null): Promise<void> => {
          const snapshot = await projection.snapshot(id);
          if (revision === (run.modelRevision ?? 0)) this.broadcastModelConfig(run, snapshot);
          else run.modelRefreshAgain = true;
        };
        try { await publish(null); }
        catch { this.deps.log?.('model_config_refresh_failed', { scope: 'default' }); }
        // Cache at most 64 identities per pass. Iterating peer subscriptions avoids
        // a second unbounded queue, and repeated edits coalesce into one latest pass.
        const completed = new Set<string>();
        for (const peer of run.peers) {
          if (peer.controller.signal.aborted) continue;
          for (const collection of [peer.follows.keys(), peer.subscriptions.values()]) for (const id of collection) {
            if (completed.has(id)) continue;
            if (completed.size >= 64) completed.clear();
            try { await this.knownSession(call, id); await publish(id); }
            catch { this.deps.log?.('model_config_refresh_failed', { scope: 'session' }); }
            completed.add(id);
          }
        }
      } while (run.modelRefreshAgain && this.run === run && !run.controller.signal.aborted && sameOwner(owner, this.deps.engineOwner()));
    };
    run.modelRefresh = Promise.resolve().then(refresh).finally(() => {
      run.modelRefresh = undefined;
      const current = this.deps.engineOwner();
      if (run.modelRefreshAgain && current) this.scheduleModelConfigs(run, current);
    });
    this.track(run, run.modelRefresh);
  }
  private async setRuntime(run: Run, call: MobileCall, payload: JsonObject): Promise<JsonObject> {
    // Validate the entire update before any setting changes.
    const model = payload.mainModel === undefined ? undefined : mainModel(payload.mainModel);
    const level = payload.thinkingLevel === undefined ? undefined : thinking(payload.thinkingLevel);
    const mode = payload.authMode === undefined ? undefined : authMode(payload.authMode);
    const style = payload.outputStyle === undefined ? undefined : optionText(payload.outputStyle);
    const followMode = payload.followUpMode === undefined ? undefined : followUpMode(payload.followUpMode);
    const predictionsEnabled = payload.composerPredictionsEnabled;
    const predictionsAccepted = payload.composerPredictionsAccepted;
    const botTaskNotificationsEnabled = payload.botTaskSessionNotificationsEnabled;
    if (payload.outputStyle !== undefined && !style) throw badRequest('outputStyle is invalid');
    if (predictionsEnabled !== undefined && typeof predictionsEnabled !== 'boolean') throw badRequest('composerPredictionsEnabled must be a boolean');
    if (predictionsAccepted !== undefined && typeof predictionsAccepted !== 'boolean') throw badRequest('composerPredictionsAccepted must be a boolean');
    if (botTaskNotificationsEnabled !== undefined && typeof botTaskNotificationsEnabled !== 'boolean') throw badRequest('botTaskSessionNotificationsEnabled must be a boolean');
    const changesModel = model !== undefined || level !== undefined;
    const sessionId = changesModel || Object.hasOwn(payload, 'sessionId') ? modelConfigSession(payload.sessionId, true) : null;
    if (sessionId) await this.knownSession(call, sessionId);
    // Compatibility writes must declare their scope; the renderer selection is not a phone target.
    const target: JsonObject = sessionId ? { sessionId } : {};
    if (model !== undefined) {
      const answer = object(await call('session:set-main-model', { mode: model, ...target }));
      if (answer.ok === false) throw new MobileError(409, 'runtime_configuration_rejected', string(answer.error) || 'Desktop did not accept the model');
    }
    if (level !== undefined) {
      const answer = object(await call('session:set-thinking-level', { level, ...target }));
      if (answer.ok === false) throw new MobileError(409, 'runtime_configuration_rejected', string(answer.error) || 'Desktop did not accept the thinking level');
    }
    if (mode !== undefined) await call('settings:kv:set', { key: 'auth_mode', value: mode });
    if (followMode !== undefined) {
      const saved = await call('settings:kv:set', { key: FOLLOW_UP_MODE_KEY, value: followMode });
      if (saved !== true && object(saved).ok !== true) throw new MobileError(409, 'runtime_configuration_rejected', 'Desktop did not accept the follow-up mode');
    }
    if (predictionsEnabled !== undefined) {
      const saved = await call('settings:kv:set', { key: COMPOSER_PREDICTIONS_ENABLED_KEY, value: predictionsEnabled ? 'on' : 'off' });
      if (saved !== true && object(saved).ok !== true) throw new MobileError(409, 'runtime_configuration_rejected', 'Desktop did not accept the prediction preference');
    }
    if (predictionsAccepted !== undefined) {
      const saved = await call('settings:kv:set', { key: COMPOSER_PREDICTIONS_ACCEPTED_KEY, value: predictionsAccepted ? 'on' : 'off' });
      if (saved !== true && object(saved).ok !== true) throw new MobileError(409, 'runtime_configuration_rejected', 'Desktop did not accept the prediction hint state');
    }
    if (botTaskNotificationsEnabled !== undefined) {
      const saved = await call('settings:kv:set', { key: NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, value: botTaskNotificationsEnabled ? 'on' : 'off' });
      if (saved !== true && object(saved).ok !== true) throw new MobileError(409, 'runtime_configuration_rejected', 'Desktop did not accept the Bot task notification preference');
    }
    if (style) {
      const answer = object(await call('settings:output-styles:set', { style }));
      if (answer.ok !== true) throw new MobileError(409, 'runtime_configuration_rejected', string(answer.error) || 'Desktop did not accept the output style');
    }
    const runtimeConfig = await this.projection(call).runtimeConfig(sessionId); this.broadcast(run, { type: 'runtime_config_changed', runtimeConfig });
    await this.broadcastState(run, call); return runtimeConfig;
  }
  private pending(kind: InteractionKind): Map<string, PendingInteraction> { return kind === 'permission' ? this.permissions : this.elicitations; }
  private async respond(run: Run, call: MobileCall, owner: MobileEngineOwner, id: string, response: JsonObject, kind: InteractionKind = 'permission'): Promise<void> {
    const entries = this.pending(kind), pending = entries.get(id);
    if (!pending || pending.resolving || !sameOwner(pending.owner, owner) || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, kind + '_expired', 'The request is no longer available');
    // Claim before dispatch so concurrent phones cannot resolve the same request twice.
    pending.resolving = true;
    try { await call(kind + ':respond', { requestId: id, ...response }); }
    catch (error) { if (entries.get(id) === pending) pending.resolving = false; throw error; }
    if (entries.get(id) !== pending) throw new MobileError(409, kind + '_expired', 'The request is no longer available');
    entries.delete(id);
    if (pending.sessionId) this.publishPushNotice(pending.sessionId, kind === 'permission' ? 'permission' : 'elicitation', id, true);
    if (pending.sessionId && this.syncAwaitingSession(pending.sessionId)) {
      this.scheduleState(run, owner, true);
    }
    const frame = { type: kind + '_resolved', sessionId: pending.sessionId, requestId: id, ...response };
    this.broadcast(run, frame, pending.sessionId ?? undefined, () => true, true);
    if (pending.sessionId) this.taskStreams.publish(pending.sessionId, frame);
  }
  private peer(run: Run, socket: WebSocket, catalogSync = false, desktopOnly = false): void {
    const peer: Peer = { admissions: new Map(), wireJobs: [], wirePumping: false, desktopOnly, desktopChunks: new Map(), socket, predictionOwnerId: this.allocatePredictionOwnerId(), subscriptions: new Set(), follows: new Map(), followRequests: new Map(), searchRequests: new Map(), activeForegroundHydrations: 0, foregroundIdleWaiters: [], controller: new AbortController(), tail: Promise.resolve(), queuedBytes: 0, queuedMessages: 0, sendTail: Promise.resolve(), sendQueuedBytes: 0, sendQueuedMessages: 0, ready: desktopOnly, outbound: [], outboundBytes: 0, chunking: 'legacy', lastActivityAt: Date.now(), admissionTail: Promise.resolve(), admissionPending: 0, capacityWaiters: [], catalogSync, composerAttempt: 0,
      diagnostics: new MobileLoadDiagnostics(event => this.deps.log?.('load_diagnostic', event), undefined,
        { enabled: () => this.deps.diagnosticsEnabled?.() === true }) }; run.peers.add(peer);
    const signal = AbortSignal.any([run.controller.signal, peer.controller.signal]);
    if (!desktopOnly) {
      peer.tail = (async () => {
        const owner = await this.acquireOwner(signal), call = this.call(run, owner, signal);
        if (peer.desktopClientId) return;
        const projection = this.projection(call, catalogSync ? this.catalog(run) : undefined);
        const hello = await projection.bootstrap(catalogSync, true);
        if (peer.desktopClientId) return;
        this.sendWire(peer, { type: 'hello', ...hello }); await peer.sendTail;
        signal.throwIfAborted(); peer.ready = true;
        if (peer.desktopClientId) { peer.outbound = []; peer.outboundBytes = 0; return; }
        for (const payload of peer.outbound) this.sendPeer(peer, payload);
        peer.outbound = []; peer.outboundBytes = 0;
        const waitingSessionIds = [...this.awaitingInteraction];
        if (waitingSessionIds.length > 0) {
          this.track(run, (async () => {
            for (const waitingId of waitingSessionIds) {
              if (signal.aborted || peer.desktopClientId) return;
              await this.sendActiveSessionInteractions(peer, waitingId, owner, call, () => !signal.aborted && !peer.desktopClientId);
            }
          })().catch(() => {}));
        }
        // Connection readiness does not depend on provider catalogs or command discovery.
        this.scheduleComposer(run, peer);
      })().catch(error => { peer.ready = true; peer.outbound = []; peer.outboundBytes = 0; if (!peer.desktopClientId) this.socketError(peer, error); });
      this.track(run, peer.tail);
    }
    socket.on('message', bytes => {
      if (signal.aborted) return;
      peer.lastActivityAt = Date.now();
      const buffer = socketBytes(bytes); let size = buffer.byteLength, payload: JsonObject | undefined, parseError: unknown;
      try {
        const value: unknown = JSON.parse(buffer.toString());
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MobileError(400, 'invalid_json', 'Invalid JSON');
        payload = object(value);
        if (payload.type === 'desktop_ping') {
          this.sendWire(peer, { type: 'desktop_pong', ts: payload.ts ?? Date.now() }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
          return;
        }
        if (payload.type === 'desktop_invoke_chunk') {
          payload = this.desktopChunk(peer, payload); if (!payload) return;
          size = Buffer.byteLength(JSON.stringify(payload));
        }
        if (this.desktopControl(peer, payload)) return;
        if (payload.type === 'desktop_connect' || payload.type === 'desktop_invoke' || payload.type === 'desktop_disconnect' || peer.desktopClientId || peer.desktopOnly) {
          this.dispatchDesktopPeerMessage(run, peer, payload, size, signal);
          return;
        }
        if (payload.type === 'client_message_chunk') {
          if (!peer.delivery) throw badRequest('Resume the transport before sending fragments');
          if (typeof payload.seq === 'number' && Number.isSafeInteger(payload.seq) && payload.seq > 0
            && peer.delivery.acceptClient(payload.seq) === 'duplicate') {
            this.sendWire(peer, { type: 'client_ack', seq: payload.seq }); return;
          }
          const fragment = payload;
          payload = peer.delivery.clientChunks.receive(fragment);
          this.sendWire(peer, { type: 'client_chunk_ack', seq: fragment.seq!, index: fragment.index!, count: fragment.count! });
          if (!payload) return;
          size = Buffer.byteLength(JSON.stringify(payload));
        }
        // Cumulative receipts are independent of slow engine actions. They must not
        // fill the business queue while a history snapshot is waiting on disk.
        if (peer.ready && this.socketControl(peer, payload)) return;
      } catch (error) { parseError = error instanceof MobileError ? error : new MobileError(400, 'invalid_json', 'Invalid JSON'); }
      if (parseError && (peer.desktopClientId || peer.desktopOnly)) {
        const failure = mobileError(parseError);
        this.sendWire(peer, { type: 'error', code: failure.code, message: failure.message }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
        return;
      }
      const diagnostic = peer.diagnostics.begin(payload);
      const queuedAt = diagnostic && peer.diagnostics.enabled() ? performance.now() : undefined;
      peer.queuedBytes += size; peer.queuedMessages++;
      if (peer.queuedBytes > MOBILE_BODY_LIMIT * 2 || peer.queuedMessages > 64) {
        this.deps.log?.('peer_queue_full', { bytes: peer.queuedBytes, messages: peer.queuedMessages });
        peer.controller.abort(); socket.close(1013, 'mobile request queue is full'); return;
      }
      peer.tail = peer.tail.then(async () => {
        signal.throwIfAborted(); if (parseError) throw parseError;
        peer.diagnostics.record(diagnostic, 'admission_started', { durationMs: queuedAt === undefined ? undefined : performance.now() - queuedAt });
        const ownerStartedAt = diagnostic && peer.diagnostics.enabled() ? performance.now() : undefined;
        peer.diagnostics.record(diagnostic, 'owner_acquire_started');
        const owner = await this.acquireOwner(signal), call = this.call(run, owner, signal);
        peer.diagnostics.record(diagnostic, 'owner_acquire_complete', { durationMs: ownerStartedAt === undefined ? undefined : performance.now() - ownerStartedAt });
        await this.socketMessage(run, peer, call, owner, payload!);
      }).catch(error => this.socketError(peer, error, payload)).finally(() => { peer.queuedBytes -= size; peer.queuedMessages--; });
      this.track(run, peer.tail);
    });
    socket.on('error', () => {}); socket.once('close', code => {
      this.deps.log?.('peer_closed', { code, reliable: !!peer.delivery, queuedMessages: peer.queuedMessages });
      peer.diagnostics.close();
      void this.deps.composerPredictions?.detachOwner(peer.predictionOwnerId).catch(() => {});
      this.deps.draftPolish?.cancel(peer.predictionOwnerId);
      this.peerInterestChanged(peer);
      const followed = [...peer.follows.keys()]; peer.follows.clear();
      for (const sessionId of followed) this.taskStreams.unfollow(sessionId);
      for (const request of peer.searchRequests.values()) request.abort();
      peer.searchRequests.clear();
      if (peer.composerRetry) clearTimeout(peer.composerRetry);
      peer.controller.abort(); run.peers.delete(peer);
      const native = peer.desktopNative;
      if (native?.peer === peer && !native.controller.signal.aborted) {
        native.peer = undefined;
        native.expiry = setTimeout(() => { this.track(run, this.closeDesktopNative(run, native)); }, this.deps.desktopPeerLeaseMs ?? 30_000);
        native.expiry.unref();
      }
    });
  }
  private scheduleComposer(run: Run, peer: Peer): void {
    if (peer.desktopClientId || peer.desktopOnly || peer.controller.signal.aborted || this.run !== run || peer.composerRefresh) return;
    if (peer.composerRetry) clearTimeout(peer.composerRetry);
    peer.composerRetry = undefined;
    const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
    const refresh = async (): Promise<void> => {
      const owner = await this.acquireOwner(signal), projection = this.projection(this.call(run, owner, signal), peer.catalogSync ? this.catalog(run) : undefined);
      const sessionId = projection.activeFor(await projection.sessions());
      const [commands, runtime] = await Promise.allSettled([projection.commands(sessionId), projection.runtimeConfig(sessionId)]);
      signal.throwIfAborted();
      const metadata: JsonObject = {};
      if (commands.status === 'fulfilled') metadata.slashCommands = commands.value;
      if (runtime.status === 'fulfilled') metadata.runtimeConfig = runtime.value;
      if (commands.status === 'fulfilled' && runtime.status === 'fulfilled') metadata.composerAddMenu = composerMenu(commands.value, runtime.value);
      if (Object.keys(metadata).length) {
        this.sendPeer(peer, { type: 'sessions_changed', ...await projection.bootstrap(peer.catalogSync, true), ...metadata });
      }
      if (commands.status === 'rejected' || runtime.status === 'rejected') throw new Error('Mobile composer discovery is temporarily unavailable');
      peer.composerAttempt = 0;
    };
    peer.composerRefresh = Promise.resolve().then(refresh).catch(error => {
      if (signal.aborted || this.run !== run) return;
      this.deps.log?.('composer_refresh_failed', { attempt: peer.composerAttempt, message: error instanceof Error ? error.message : 'Discovery failed' });
      const delays = this.deps.composerRetryDelaysMs ?? [1000, 2000, 4000, 8000, 16000, 32000, 60000];
      const delay = delays[Math.min(peer.composerAttempt++, delays.length - 1)] ?? 60000;
      peer.composerRetry = setTimeout(() => { peer.composerRetry = undefined; this.scheduleComposer(run, peer); }, delay);
      peer.composerRetry.unref();
    }).finally(() => { peer.composerRefresh = undefined; });
    this.track(run, peer.composerRefresh);
  }
  private socketError(peer: Peer, error: unknown, request: JsonObject = {}, clientSeq?: number): void {
    if (peer.controller.signal.aborted && !peer.delivery) return;
    const failure = mobileError(error), correlation: JsonObject = {};
    const innerRequest = request.type === 'client_message' && request.message && typeof request.message === 'object' && !Array.isArray(request.message)
      ? object(request.message)
      : request;
    const effectiveSeq = clientSeq ?? (request.type === 'client_message' && typeof request.seq === 'number' && Number.isSafeInteger(request.seq) ? request.seq : undefined);
    for (const key of ['sessionId', 'clientMessageId', 'requestId', 'transportRequestId'] as const) {
      const value = innerRequest[key];
      if (typeof value === 'string' && value.trim()) correlation[key] = value.trim();
    }
    if (typeof innerRequest.type === 'string' && innerRequest.type.trim()) correlation.action = innerRequest.type.trim();
    if (effectiveSeq !== undefined) correlation.clientSeq = effectiveSeq;
    this.deps.log?.('request_rejected', {
      code: failure.code,
      ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
      ...(failure.rawMessage && failure.rawMessage !== failure.message ? { rawError: failure.rawMessage } : {}),
      ...correlation,
    });
    this.sendPeer(peer, diagnosticResponse({
      type: 'error',
      code: failure.code,
      ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
      message: failure.message,
      ...correlation,
    }, diagnosticRequest(innerRequest)));
  }
  /**
   * A peer advertises its segmented framing on envelopes it already sends. The
   * field is additive, so a peer that never sends it keeps the older framing,
   * and the switch is applied per message once it is observed.
   */
  private observeChunking(peer: Peer, payload: JsonObject): void {
    const advertised = Number(payload.chunking);
    if (Number.isSafeInteger(advertised) && advertised >= MESSAGE_CHUNKING_LEVEL) peer.chunking = 'next';
  }
  private socketControl(peer: Peer, payload: JsonObject): boolean {
    this.observeChunking(peer, payload);
    if (payload.type === 'transport_ping') {
      // A stream-level keepalive: answer on the same socket and never replay
      // history for it. Without this answer a phone treats the stream as dead.
      this.sendWire(peer, { type: 'transport_pong' });
      return true;
    }
    if (payload.type === 'server_chunk_ack') {
      const { seq, index, count } = payload;
      if (typeof seq === 'number' && typeof index === 'number' && typeof count === 'number') peer.delivery?.acknowledgeChunk(seq, index, count);
      return true;
    }
    if (payload.type === 'server_ack') {
      const seq = payload.seq; if (peer.delivery && typeof seq === 'number') peer.delivery.acknowledge(seq);
      return true;
    }
    if (payload.type === 'task_ack') {
      const follow = peer.follows.get(string(payload.sessionId)), revision = payload.revision;
      if (follow && typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= follow.revision) follow.revision = revision;
      return true;
    }
    return false;
  }
  private pendingMessages(value: Json | undefined): PendingMobileMessage[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 128) throw badRequest('Invalid pending message receipts');
    const result: PendingMobileMessage[] = [], seen = new Set<string>();
    for (const row of value) {
      const request = object(row), sessionId = required(request.sessionId, 'sessionId'), clientMessageId = required(request.clientMessageId, 'clientMessageId');
      const seq = request.clientSeq, key = JSON.stringify([sessionId, clientMessageId]);
      if (sessionId.length > 256 || clientMessageId.length > 128 || seen.has(key)
        || (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1))) throw badRequest('Invalid pending message receipts');
      seen.add(key); result.push({ sessionId, clientMessageId, ...(typeof seq === 'number' ? { clientSeq: seq } : {}) });
    }
    return result;
  }
  private recoverPendingMessages(run: Run, peer: Peer, pending: PendingMobileMessage[]): void {
    if (!peer.delivery || peer.controller.signal.aborted) return;
    for (const request of pending) {
      if (request.clientSeq !== undefined && request.clientSeq > peer.delivery.committedClientSeq()) continue;
      const entry = run.recent.get(JSON.stringify([request.sessionId, request.clientMessageId]));
      // A live admission still owns its original completion, which sendPeer routes
      // to this replacement socket. Only settled receipts need another response.
      if (entry && !entry.settled) continue;
      const correlation: JsonObject = { ...request, type: 'send_message', ...(entry ? { requestId: entry.requestId } : {}) };
      // The recovered message is still phone-originated even on a new socket.
      this.markRemoteOrigin(request.sessionId);
      if (entry) {
        this.track(run, entry.completion.then(metadata => this.sendPeer(peer, {
          type: 'message_accepted', sessionId: request.sessionId, clientMessageId: request.clientMessageId, requestId: entry.requestId, ...metadata,
        }), error => this.socketError(peer, error, correlation, request.clientSeq)));
      } else {
        this.socketError(peer, new MobileError(409, 'outcome_unknown', 'The previous delivery result is unknown. Check the desktop conversation before retrying.'), correlation, request.clientSeq);
      }
    }
  }
  private async socketMessage(run: Run, peer: Peer, call: MobileCall, owner: MobileEngineOwner, payload: JsonObject, clientSeq?: number): Promise<void> {
    this.observeChunking(peer, payload);
    const type = string(payload.type), diagnostic = diagnosticRequest(payload);
    if (type === 'catalog_sync' || type === 'follow_task') peer.diagnostics.record(diagnostic, 'request_admitted');
    if (type === 'transport_resume') {
      const clientId = required(payload.clientId, 'clientId');
      const lastServerSeq = payload.lastServerSeq;
      if (!/^[A-Za-z0-9_-]{1,128}$/u.test(clientId) || typeof lastServerSeq !== 'number' || !Number.isSafeInteger(lastServerSeq) || lastServerSeq < 0) throw badRequest('Invalid transport cursor');
      const pending = this.pendingMessages(payload.pendingMessages);
      for (const previous of run.peers) {
        if (previous !== peer && previous.clientId === clientId) {
          previous.controller.abort(); previous.socket.close(4001, 'replaced by a newer transport');
        }
      }
      const delivery = run.deliveries.get(clientId);
      delivery.resumeChunkReceipts(payload.chunkAcknowledgements === true, payload.serverChunks);
      // A subscriber may name the exact watermark it retained; an empty cursor
      // keeps the sequence-based resume path.
      const subscribeCursor = typeof payload.subscribeCursor === 'string' ? payload.subscribeCursor.trim() : '';
      const afterSeq = /^\d+$/u.test(subscribeCursor) ? Number(subscribeCursor) : lastServerSeq;
      const replay = delivery.replay(afterSeq), clientChunks = delivery.clientChunks.receipts();
      peer.clientId = clientId; peer.delivery = delivery;
      if (replay.stale) {
        const latestSeq = delivery.resetReplay();
        this.sendWire(peer, { type: 'transport_reset', latestSeq });
        this.sendWire(peer, { type: 'transport_ready', latestSeq, lastClientSeq: replay.lastClientSeq, clientChunks });
      } else {
        this.sendWire(peer, { type: 'transport_ready', latestSeq: replay.latestSeq, lastClientSeq: replay.lastClientSeq, clientChunks });
        await this.sendReplay(peer, replay.frames);
        const replayedState = replay.frames.some(frame => {
          const msgType = string(object(frame.message).type);
          return msgType === 'desktop_state_changed' || msgType === 'sessions_changed' || frame.type === 'server_message_chunk';
        });
        if (replayedState) {
          const desktopState = await this.projection(call, peer.catalogSync ? this.catalog(run) : undefined).desktopState();
          this.broadcast(run, { type: 'desktop_state_changed', desktopState, projects: desktopState.projects! }, undefined, candidate => candidate === peer);
        }
      }
      this.recoverPendingMessages(run, peer, pending);
      return;
    }
    if (this.socketControl(peer, payload)) return;
    if (type === 'client_message') {
      const seq = payload.seq, message = object(payload.message);
      const delivery = peer.delivery;
      if (!delivery || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) throw badRequest('Invalid reliable client message');
      await delivery.processClient(async () => {
        const accepted = delivery.acceptClient(seq);
        if (accepted === 'gap') { this.sendWire(peer, { type: 'client_gap', expectedSeq: delivery.expectedClientSeq() }); return; }
        if (accepted === 'accept') {
          try {
            if (['client_message', 'client_message_chunk', 'transport_resume', 'server_ack'].includes(string(message.type))) throw badRequest('Transport envelopes cannot contain another transport envelope');
            await this.socketMessage(run, peer, call, owner, message, seq);
          } catch (error) { this.socketError(peer, error, message, seq); }
          // Rejection is also a processed request. Its correlated error is retained
          // for replay, and must not poison every later message's sequence.
          delivery.commitClient(seq);
        }
        this.sendWire(peer, { type: 'client_ack', seq });
      }); return;
    }
    if (type === 'mark_sessions_read') {
      const requestId = short(payload.requestId);
      const readResult = object((await this.route(run, call, owner, 'POST', '/api/mobile/sessions/read', payload, peer.controller.signal)).body);
      this.sendPeer(peer, { type: 'action_result', action: type, ok: true, ...(requestId ? { requestId } : {}), unreadSessionIds: readResult.unreadSessionIds ?? [] });
      return;
    }
    if (type === 'set_runtime_config') { await this.setRuntime(run, call, payload); this.sendPeer(peer, { type: 'action_result', action: type, ok: true }); return; }
    if (type === 'permission_respond') { const id = required(payload.requestId, 'requestId'); await this.respond(run, call, owner, id, permissionResponse(payload)); this.sendPeer(peer, { type: 'action_result', action: type, ok: true, requestId: id }); return; }
    if (type === 'elicit_respond') { const id = required(payload.requestId, 'requestId'); await this.respond(run, call, owner, id, elicitationResponse(payload), 'elicit'); this.sendPeer(peer, { type: 'action_result', action: type, ok: true, requestId: id }); return; }
    if (type === 'unfollow_task') {
      const id = required(payload.sessionId, 'sessionId');
      peer.followRequests.get(id)?.abort(); peer.followRequests.delete(id);
      if (peer.follows.delete(id)) this.taskStreams.unfollow(id);
      this.deps.sessionInterestChanged?.(id);
      return;
    }
    if (type === 'catalog_sync') {
      if (!peer.catalogSync) throw new MobileError(400, 'catalog_not_negotiated', 'Catalog synchronization was not negotiated');
      const requestId = required(payload.requestId, 'requestId'), cursor = catalogCursor(payload.cursor);
      if (requestId.length > 128) throw badRequest('Invalid catalog request identity');
      peer.catalogRequest?.abort(); const controller = new AbortController(); peer.catalogRequest = controller;
      const signal = AbortSignal.any([controller.signal, peer.controller.signal, run.controller.signal]);
      this.track(run, (async () => {
        for await (const page of this.catalog(run).pages(requestId, cursor, signal)) {
          signal.throwIfAborted();
          peer.diagnostics.record(diagnostic, 'catalog_page_prepared', { count: Array.isArray(page.sessions) ? page.sessions.length : 0 });
          this.sendPeer(peer, diagnosticResponse(page, diagnostic)); await peer.sendTail;
        }
        peer.diagnostics.finish(diagnostic);
      })().catch(error => {
        peer.diagnostics.finish(diagnostic, signal.aborted ? 'cancelled' : 'rejected');
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type: 'catalog_sync' }, clientSeq);
      })
        .finally(() => { if (peer.catalogRequest === controller) peer.catalogRequest = undefined; }));
      return;
    }
    if (type === 'follow_task') {
      const id = required(payload.sessionId, 'sessionId'), cursor = taskCursor(payload.cursor);
      const transportRequestId = nonempty(payload.transportRequestId);
      if (transportRequestId && transportRequestId.length > 128) throw badRequest('Invalid follow request identity');
      const retained = new Set([...peer.follows.keys(), ...peer.followRequests.keys()]);
      if (!retained.has(id) && !this.protectedFollow(id)
        && [...retained].filter(key => !this.protectedFollow(key)).length >= MAX_UNPROTECTED_FOLLOWS) {
        throw new MobileError(429, 'too_many_task_follows', 'Too many idle task subscriptions. Close an unused task and retry.');
      }
      peer.followRequests.get(id)?.abort(); const controller = new AbortController(); peer.followRequests.set(id, controller);
      this.deps.sessionInterestChanged?.(id);
      const signal = AbortSignal.any([controller.signal, peer.controller.signal, run.controller.signal]);
      const isForeground = payload.foreground === true;
      const priority = isForeground ? 'interactive' : 'background';
      const read = this.call(run, owner, signal, undefined, priority);
      const hydrationQueuedAt = diagnostic && peer.diagnostics.enabled() ? performance.now() : undefined;
      peer.diagnostics.record(diagnostic, 'hydration_queued');
      if (isForeground) peer.activeForegroundHydrations++;
      this.track(run, this.hydration.run(async () => {
        peer.diagnostics.record(diagnostic, 'hydration_started', { durationMs: hydrationQueuedAt === undefined ? undefined : performance.now() - hydrationQueuedAt });
        if (payload.includeArchived === true) await this.knownSessionAllowArchived(read, id);
        else await this.knownSession(read, id);
        await this.followTask(peer, read, owner, id, cursor, transportRequestId ?? undefined, payload.historyRead === true, signal, priority, diagnostic);
        if (diagnostic) void peer.sendTail.then(() => peer.diagnostics.finish(diagnostic));
      }, signal, isForeground).catch(error => {
        peer.diagnostics.finish(diagnostic, signal.aborted ? 'cancelled' : 'rejected');
        if (peer.followRequests.get(id) === controller && peer.follows.delete(id)) this.taskStreams.unfollow(id);
        if (!signal.aborted) this.socketError(peer, error, payload, clientSeq);
      })
        .finally(() => {
          if (isForeground) {
            peer.activeForegroundHydrations = Math.max(0, peer.activeForegroundHydrations - 1);
            if (peer.activeForegroundHydrations === 0) {
              for (const wake of peer.foregroundIdleWaiters.splice(0)) wake();
            }
          }
          if (peer.followRequests.get(id) === controller) { peer.followRequests.delete(id); this.deps.sessionInterestChanged?.(id); }
        }));
      return;
    }
    if (type === 'get_usage') {
      const sessionId = payload.sessionId === undefined || payload.sessionId === null ? undefined : modelConfigSession(payload.sessionId, true);
      const query = new URLSearchParams();
      if (sessionId) query.set('sessionId', sessionId);
      if (payload.force === true) query.set('force', '1');
      const response = await this.route(run, call, owner, 'GET', '/api/mobile/usage', {}, undefined, query);
      const requestId = nonempty(payload.requestId);
      const body = object(response.body);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: body.ok !== false,
        ...(sessionId ? { sessionId } : {}),
        ...(requestId ? { requestId } : {}),
        ...(body.snapshot !== undefined ? { snapshot: body.snapshot } : {}),
      });
      return;
    }
    if (type === 'get_profile_activity') {
      const response = await this.route(run, call, owner, 'GET', '/api/mobile/profile-activity', {});
      const requestId = nonempty(payload.requestId);
      const body = object(response.body);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: body.ok !== false,
        ...(requestId ? { requestId } : {}),
        ...(body.activity !== undefined ? { activity: body.activity } : {}),
      });
      return;
    }
    if (type === 'bots_request') {
      const op = required(payload.op, 'op').trim();
      const args = object(payload.payload);
      const requestId = nonempty(payload.requestId);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      const opCall = this.call(run, owner, signal);
      this.track(run, (async () => {
        const answer = await this.executeBotsOperation(run, opCall, owner, op, args, signal);
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) {
          throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        }
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          ...(requestId ? { requestId } : {}),
          result: { ok: true, ...answer },
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }));
      return;
    }
    if (type === 'composer_prediction_source') {
      const id = required(payload.sessionId, 'sessionId');
      const requestId = nonempty(payload.requestId);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      const readCall = this.call(run, owner, signal);
      this.track(run, (async () => {
        await this.knownSession(readCall, id);
        const predictionSource = this.deps.composerPredictions
          ? await this.deps.composerPredictions.source(id, peer.predictionOwnerId)
          : { turnId: null, reason: 'engine_unavailable' };
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          sessionId: id,
          ...(requestId ? { requestId } : {}),
          predictionSource: {
            turnId: predictionSource.turnId,
            ...(predictionSource.reason ? { reason: predictionSource.reason } : {}),
          },
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }));
      return;
    }
    if (type === 'composer_prediction') {
      const id = required(payload.sessionId, 'sessionId');
      const turnId = required(payload.turnId, 'turnId');
      const rawTrigger = string(payload.trigger);
      if (rawTrigger !== 'live' && rawTrigger !== 'catch_up') throw badRequest('trigger must be live or catch_up');
      const requestId = nonempty(payload.requestId);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      const readCall = this.call(run, owner, signal);
      this.track(run, (async () => {
        await this.knownSession(readCall, id);
        const prediction = this.deps.composerPredictions
          ? await this.deps.composerPredictions.predict(id, turnId, rawTrigger, peer.predictionOwnerId)
          : { suggestion: null, reason: 'engine_unavailable' };
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          sessionId: id,
          turnId,
          ...(requestId ? { requestId } : {}),
          prediction: {
            suggestion: prediction.suggestion,
            ...(prediction.reason ? { reason: prediction.reason } : {}),
          },
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }));
      return;
    }
    if (type === 'composer_prediction_cancel') {
      const id = required(payload.sessionId, 'sessionId');
      const requestId = nonempty(payload.requestId);
      this.track(run, Promise.resolve(this.deps.composerPredictions?.cancel(id, peer.predictionOwnerId)).then(() => {
        if (!peer.controller.signal.aborted && this.run === run) {
          this.sendPeer(peer, {
            type: 'action_result',
            action: type,
            ok: true,
            sessionId: id,
            ...(requestId ? { requestId } : {}),
          });
        }
      }).catch(() => {}));
      return;
    }
    if (type === 'draft_polish') {
      if (!this.deps.draftPolish) throw new MobileError(501, 'draft_polish_unavailable', 'Draft polish is unavailable on this desktop');
      const polishInput = this.parseDraftPolishInput(payload);
      const requestId = nonempty(payload.requestId);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      this.track(run, (async () => {
        const polished = await this.deps.draftPolish!.polish(peer.predictionOwnerId, polishInput);
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) {
          throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        }
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          ...(requestId ? { requestId } : {}),
          result: polished as unknown as JsonObject,
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }));
      return;
    }
    if (type === 'draft_polish_cancel') {
      const operationId = typeof payload.operationId === 'string' && payload.operationId.trim() ? payload.operationId.trim() : undefined;
      const requestId = nonempty(payload.requestId);
      const cancelled = this.deps.draftPolish?.cancel(peer.predictionOwnerId, operationId) ?? false;
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: true,
        cancelled,
        ...(requestId ? { requestId } : {}),
      });
      return;
    }
    if (type === 'session_recovery_state') {
      const requestId = nonempty(payload.requestId);
      const response = await this.route(run, call, owner, 'GET', '/api/mobile/recovery', {});
      const body = object(response.body);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: body.ok !== false,
        ...(requestId ? { requestId } : {}),
        recovery: body.recovery ?? null,
      });
      return;
    }
    if (type === 'session_recovery_resolve') {
      const requestId = nonempty(payload.requestId);
      const response = await this.route(run, call, owner, 'POST', '/api/mobile/recovery/resolve', payload);
      const body = object(response.body);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: body.ok !== false,
        ...(requestId ? { requestId } : {}),
        result: body,
      });
      return;
    }
    if (type === 'session_search') {
      const parsed = parseMobileSessionSearchRequest(payload);
      const requestId = nonempty(payload.requestId);
      peer.searchRequests.get(parsed.operationId)?.abort();
      const controller = new AbortController();
      peer.searchRequests.set(parsed.operationId, controller);
      const signal = AbortSignal.any([controller.signal, peer.controller.signal, run.controller.signal]);
      const searchCall = this.call(run, owner, signal, undefined, 'interactive');
      this.track(run, (async () => {
        const searchResult = await this.executeSessionSearch(run, searchCall, owner, { ...payload, operationId: parsed.operationId }, signal);
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) {
          throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        }
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          operationId: parsed.operationId,
          ...(requestId ? { requestId } : {}),
          result: searchResult,
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }).finally(() => {
        if (peer.searchRequests.get(parsed.operationId) === controller) peer.searchRequests.delete(parsed.operationId);
      }));
      return;
    }
    if (type === 'session_search_cancel') {
      const requestId = nonempty(payload.requestId);
      const cancelResult = await this.executeSessionSearchCancel(run, call, payload);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: true,
        operationId: string(cancelResult.operationId),
        cancelled: cancelResult.cancelled === true,
        ...(requestId ? { requestId } : {}),
      });
      return;
    }
    if (type === 'session_search_status') {
      const requestId = nonempty(payload.requestId);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      const statusResult = await this.executeSessionSearchStatus(run, call, owner, signal);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: true,
        ...(requestId ? { requestId } : {}),
        status: statusResult.status ?? null,
      });
      return;
    }
    if (type === 'session_history_page') {
      const id = required(payload.sessionId, 'sessionId');
      const requestId = nonempty(payload.requestId);
      const options = parseMobileHistoryPageOptions(payload);
      const signal = AbortSignal.any([peer.controller.signal, run.controller.signal]);
      const readCall = this.call(run, owner, signal, undefined, 'interactive');
      this.track(run, (async () => {
        if (options.includeArchived) await this.knownSessionAllowArchived(readCall, id);
        else await this.knownSession(readCall, id);
        const pageResult = await this.historyPageWithTurns(readCall, id, options);
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) {
          throw new MobileError(409, 'engine_replaced', 'Desktop engine changed; retry the request');
        }
        this.sendPeer(peer, {
          type: 'action_result',
          action: type,
          ok: true,
          sessionId: id,
          ...(requestId ? { requestId } : {}),
          result: pageResult,
        });
      })().catch(error => {
        if (!signal.aborted) this.socketError(peer, error, { ...payload, type });
      }));
      return;
    }
    if (type === 'goal_get' || type === 'goal_set' || type === 'goal_clear') {
      const id = required(payload.sessionId, 'sessionId');
      const requestId = nonempty(payload.requestId);
      const routeAction = type === 'goal_get' ? 'goal' : type === 'goal_set' ? 'goal-set' : 'goal-clear';
      const routeMethod = type === 'goal_get' ? 'GET' : 'POST';
      const response = await this.route(run, call, owner, routeMethod, '/api/mobile/sessions/' + encodeURIComponent(id) + '/' + routeAction, payload);
      const body = object(response.body);
      this.sendPeer(peer, {
        type: 'action_result',
        action: type,
        ok: body.ok !== false,
        sessionId: id,
        ...(requestId ? { requestId } : {}),
        result: body,
      });
      return;
    }
    if (!['subscribe', 'send_message', 'stop_generation', 'continue_generation', 'rename_session', 'delete_session', 'fork_session'].includes(type)) throw new MobileError(400, 'unknown_message_type', 'Unknown message type');
    const id = required(payload.sessionId, 'sessionId');
    if (type === 'send_message') {
      await this.knownSession(call, id);
      // The turn this message starts belongs to the phone.
      this.markRemoteOrigin(id);
      peer.subscriptions.add(id); this.deps.sessionInterestChanged?.(id);
      this.acceptMessage(run, owner, id, payload, peer, clientSeq); return;
    }
    await this.knownSession(call, id);
    if (type === 'subscribe') {
      peer.subscriptions.add(id); this.deps.sessionInterestChanged?.(id);
      this.sendPeer(peer, { type: 'history', ...await this.historyWithTurns(call, id) });
      for (const kind of ['permission', 'elicit'] as const) {
        const cards = await call(kind + ':pending', { sessionId: id });
        if (Array.isArray(cards)) for (const card of cards) {
          const frame = this.pendingFrame(object(card), owner, kind);
          if (frame) this.sendPeer(peer, frame);
        }
      }
      for (const frame of followQuestions(await call('question:pending', { sessionId: id }), id, []).interactions) this.sendPeer(peer, frame);
      const goalSnap = object(await call('goal:get', { sessionId: id }).catch(() => ({})));
      if (goalSnap.goal && typeof goalSnap.goal === 'object') {
        this.sendPeer(peer, { type: 'engine_event', event: { ...goalSnap, type: 'goal_updated', sessionId: id, suppressNotification: true } });
      }
      return;
    }
    if (type === 'continue_generation') {
      peer.subscriptions.add(id); this.deps.sessionInterestChanged?.(id);
    }
    const action = type === 'stop_generation' ? 'stop' : type === 'continue_generation' ? 'continue' : type === 'rename_session' ? 'rename' : type === 'fork_session' ? 'fork' : 'delete';
    const response = await this.route(run, call, owner, 'POST', '/api/mobile/sessions/' + encodeURIComponent(id) + '/' + action, payload);
    const requestId = nonempty(payload.requestId);
    const body = object(response.body);
    this.sendPeer(peer, {
      type: 'action_result',
      action: type,
      ok: true,
      sessionId: id,
      ...(requestId ? { requestId } : {}),
      ...(action === 'stop' ? body : {}),
      ...(action === 'fork' ? { forkedSessionId: body.sessionId ?? null, session: body.session ?? null } : {}),
    });
  }
  private protectedFollow(sessionId: string): boolean {
    if (this.working.has(sessionId)) return true;
    for (const pending of this.permissions.values()) if (pending.sessionId === sessionId) return true;
    for (const pending of this.elicitations.values()) if (pending.sessionId === sessionId) return true;
    for (const pending of this.questions.values()) if (pending.sessionId === sessionId) return true;
    return false;
  }
  private async yieldBackgroundSnapshotToForeground(peer: Peer, signal?: AbortSignal): Promise<void> {
    if (peer.activeForegroundHydrations <= 0 || signal?.aborted || peer.controller.signal.aborted) return;
    await new Promise<void>(resolve => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        peer.controller.signal.removeEventListener('abort', finish);
        const index = peer.foregroundIdleWaiters.indexOf(finish);
        if (index >= 0) peer.foregroundIdleWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, 5_000);
      timer.unref();
      peer.foregroundIdleWaiters.push(finish);
      signal?.addEventListener('abort', finish, { once: true });
      peer.controller.signal.addEventListener('abort', finish, { once: true });
    });
  }
  private async followTask(peer: Peer, call: MobileCall, owner: MobileEngineOwner, sessionId: string, cursor?: { streamId: string; revision: number }, transportRequestId?: string, historyRead = false, signal?: AbortSignal, priority: 'interactive' | 'background' = 'background', diagnostic?: DiagnosticMetadata): Promise<void> {
    let follow = peer.follows.get(sessionId);
    if (!follow) {
      follow = { snapshotting: true, revision: cursor?.revision ?? 0, pending: [], pendingBytes: 0, generation: 0 };
      peer.follows.set(sessionId, follow); this.taskStreams.follow(sessionId);
      this.deps.sessionInterestChanged?.(sessionId);
    } else {
      follow.snapshotting = true; follow.pending = []; follow.pendingBytes = 0;
    }
    const generation = ++follow.generation;
    const correlation: JsonObject = transportRequestId ? { transportRequestId } : {};
    const current = (): boolean => peer.follows.get(sessionId) === follow && follow.generation === generation && !signal?.aborted;
    if (cursor) {
      if (priority === 'background' && peer.activeForegroundHydrations > 0) {
        await this.yieldBackgroundSnapshotToForeground(peer, signal);
        if (!current()) return;
      }
      const replay = this.taskStreams.replay(sessionId, cursor);
      if (peer.follows.get(sessionId) !== follow || follow.generation !== generation) return;
      if (replay) {
        for (const frame of replay) this.sendPeer(peer, frame);
        await this.sendActiveSessionInteractions(peer, sessionId, owner, call, current);
        if (!current()) return;
        follow.snapshotting = false;
        follow.revision = replay.length ? Number(replay.at(-1)!.revision) : cursor.revision;
        follow.pending = []; follow.pendingBytes = 0;
        if (peer.catalogSync) this.sendPeer(peer, diagnosticResponse({ type: 'task_follow_ready', sessionId, streamId: cursor.streamId, revision: follow.revision, mode: 'replay', ...correlation }, diagnostic));
        return;
      }
      this.sendPeer(peer, { ...this.taskStreams.gap(sessionId, cursor), ...correlation });
    }
    const followCall = historyRead ? this.call(this.run!, owner, signal, history => {
      if (current() && !(priority === 'background' && peer.activeForegroundHydrations > 0)) {
        peer.diagnostics.record(diagnostic, 'history_prepared', { count: Array.isArray(object(history).messages) ? (object(history).messages as Json[]).length : 0 });
        this.sendPeer(peer, diagnosticResponse({ type: 'task_history', sessionId, history: compactMobileHistory({ ...object(history), sessionId }), ...correlation }, diagnostic));
      }
    }, priority) : call;
    const snapshot = object(await followCall('session:follow', { sessionId }));
    if (peer.follows.get(sessionId) !== follow || follow.generation !== generation) return;
    if (snapshot.mode !== 'snapshot' || typeof snapshot.streamId !== 'string' || typeof snapshot.revision !== 'number') {
      throw new MobileError(500, 'invalid_follow_snapshot', 'Desktop returned an invalid task snapshot');
    }
    peer.diagnostics.record(diagnostic, 'snapshot_prepared', { count: Array.isArray(snapshot.messages) ? snapshot.messages.length : 0 });
    const interactions: JsonObject[] = [];
    for (const kind of ['permission', 'elicit'] as const) {
      const cards = await call(kind + ':pending', { sessionId });
      if (Array.isArray(cards)) for (const card of cards) {
        const frame = this.pendingFrame(object(card), owner, kind);
        if (frame) interactions.push(frame);
      }
    }
    const pendingQuestions = await call('question:pending', { sessionId });
    const taskSnapshot = object(await call('tasks:list', { sessionId }).catch(() => ({})));
    if (peer.follows.get(sessionId) !== follow || follow.generation !== generation) return;
    // Yield before taking the stream cut or assigning reliable transport sequences so an in-flight
    // foreground session claims earlier sequence numbers without violating per-client FIFO delivery.
    if (priority === 'background' && peer.activeForegroundHydrations > 0) {
      await this.yieldBackgroundSnapshotToForeground(peer, signal);
      if (!current()) return;
    }
    const cut = this.taskStreams.snapshotCut(sessionId, follow.pending, snapshot.streamId, snapshot.revision);
    if (peer.follows.get(sessionId) !== follow || follow.generation !== generation) return;
    const questionSnapshot = followQuestions(pendingQuestions, sessionId, cut.liveEvents);
    interactions.push(...questionSnapshot.interactions);
    for (const item of questionSnapshot.questions) {
      const row = object(item), requestId = nonempty(row.requestId), turnId = nonempty(row.turnId);
      if (requestId) this.questions.set(`${turnId ?? ''}:${requestId}`, { owner, sessionId });
    }
    if (questionSnapshot.questions.length && this.syncAwaitingSession(sessionId) && this.run) this.scheduleState(this.run, owner, true);
    const hasLiveTaskList = cut.liveEvents.some(frame => {
      const inner = frame.type === 'engine_event' ? object(frame.event) : frame;
      return inner.type === 'task_list';
    });
    const recoveredTaskEvents = !hasLiveTaskList && taskSnapshot.available !== false && Array.isArray(taskSnapshot.tasks) && taskSnapshot.tasks.length > 0
      ? [{ type: 'engine_event', event: { ...taskSnapshot, type: 'task_list', sessionId } }]
      : [];
    const liveInteractions = new Set(cut.liveEvents.flatMap(event => {
      const requestId = nonempty(event.requestId), type = nonempty(event.type);
      return requestId && type ? [type + ':' + requestId] : [];
    }));
    this.sendPeer(peer, {
      type: 'task_snapshot', sessionId, streamId: cut.streamId, ...correlation,
      ...(diagnostic ? { ...diagnostic, diagnosticMessage: 'task_snapshot' } : {}),
      // `session:follow` projects the engine history WITHOUT a `sessionId`, but the phone's
      // history envelope requires it: the missing key made the phone throw away the whole
      // snapshot frame and spin on an empty transcript.
      revision: cut.revision, history: compactMobileHistory({ ...snapshot, sessionId }), liveEvents: compactMobileEngineFrames(cut.liveEvents),
      activeEvents: compactMobileEngineFrames([
        ...recoveredTaskEvents,
        ...activeFollowEvents(snapshot, sessionId, result => splitDynamicToolMedia(result, this.deps.configRoot)),
      ]),
      coveredMessageIds: snapshot.coveredMessageIds ?? [],
      coveredToolResults: snapshot.coveredToolResults ?? [],
      working: this.working.has(sessionId), questions: questionSnapshot.questions, interactions: interactions.filter(frame => {
        const requestId = nonempty(frame.requestId), type = nonempty(frame.type);
        return !requestId || !type || !liveInteractions.has(type + ':' + requestId);
      }),
    });
    follow.snapshotting = false; follow.revision = cut.revision;
    const queued = follow.pending.splice(0).filter(frame => Number(frame.revision) > cut.revision);
    follow.pendingBytes = 0;
    for (const frame of queued) this.sendPeer(peer, frame);
    if (peer.catalogSync) this.sendPeer(peer, diagnosticResponse({ type: 'task_follow_ready', sessionId, streamId: cut.streamId,
      revision: queued.length ? Number(queued.at(-1)!.revision) : cut.revision, mode: 'snapshot', ...correlation }, diagnostic));
  }
  private broadcastTaskPatch(sessionId: string, frame: JsonObject): void {
    const run = this.run; if (!run || run.controller.signal.aborted) return;
    let bytes: number | undefined;
    for (const peer of run.peers) {
      const follow = peer.follows.get(sessionId); if (!follow) continue;
      if (follow.snapshotting) {
        bytes ??= Buffer.byteLength(JSON.stringify(frame));
        if (follow.pending.length >= 1024 || follow.pendingBytes + bytes > 8 * 1024 * 1024) {
          peer.followRequests.get(sessionId)?.abort(); peer.followRequests.delete(sessionId);
          peer.follows.delete(sessionId); this.taskStreams.unfollow(sessionId);
          this.deps.sessionInterestChanged?.(sessionId);
          this.socketError(peer, new MobileError(409, 'history_changed_too_quickly', 'The conversation changed too quickly while loading. Reopen the task to retry.'), { type: 'follow_task', sessionId });
          continue;
        }
        follow.pending.push(frame); follow.pendingBytes += bytes;
      }
      else this.sendPeer(peer, frame);
    }
  }
  private sendPeer(peer: Peer, payload: JsonObject): void {
    if (!peer.delivery) { this.sendWire(peer, payload); return; }
    const target = [...this.run?.peers ?? []].find(candidate => candidate.delivery === peer.delivery
      && !candidate.controller.signal.aborted && candidate.socket.readyState === WebSocket.OPEN) ?? peer;
    for (const frame of peer.delivery.enqueue(payload, peer.chunking)) this.sendWire(target, frame, 150 * 1024);
  }
  private sendReplay(peer: Peer, frames: JsonObject[]): Promise<void> {
    // Replay already belongs to the bounded journal. Queue one streaming writer
    // job, not up to thousands of physical frames ahead of the first socket send.
    // Live messages join after this job so their sequence cannot overtake replay.
    peer.sendQueuedMessages++;
    peer.sendTail = peer.sendTail.then(async () => {
      for (const frame of frames) {
        if (peer.controller.signal.aborted || peer.socket.readyState !== WebSocket.OPEN) return;
        const { text, bytes } = encodedSocketFrame(frame);
        if (bytes > 150 * 1024) throw new Error('Invalid replay frame size');
        await new Promise<void>((resolve, reject) => {
          peer.socket.send(text, error => error ? reject(error) : resolve());
        });
      }
    }).catch(() => {
      if (!peer.controller.signal.aborted) { peer.controller.abort(); peer.socket.terminate(); }
    }).finally(() => { peer.sendQueuedMessages--; });
    return peer.sendTail;
  }
  private sendWire(peer: Peer, payload: JsonObject, limit = MOBILE_BODY_LIMIT, policy?: DesktopRemotePolicy): void {
    if (peer.controller.signal.aborted || peer.socket.readyState !== WebSocket.OPEN) return;
    if (peer.desktopClientId || peer.desktopOnly) {
      const { text, bytes } = encodedSocketFrame(payload);
      if (peer.desktopClientId && peer.desktopFeatures?.responseChunks !== 1 && !desktopLegacyFrameSafe(text)) {
        if (payload.type === 'desktop_result') {
          this.sendWire(peer, {
            type: 'desktop_result',
            requestId: payload.requestId!,
            operationSeq: payload.operationSeq ?? null,
            ok: false,
            error: { code: 'desktop_response_requires_update', message: 'Update the receiving computer to transfer this large response' },
          }, limit, 'control');
        } else {
          peer.socket.close(1009, 'Update this computer to receive segmented desktop events');
        }
        return;
      }
      if (bytes > limit || peer.sendQueuedMessages >= 1_024 || peer.sendQueuedBytes + bytes > SEND_QUEUE_BYTES) {
        peer.controller.abort(); peer.socket.close(1013, 'desktop client is not draining'); return;
      }
      peer.sendQueuedBytes += bytes; peer.sendQueuedMessages++;
      const priority = ['desktop_ready', 'desktop_pong', 'desktop_native_ready', 'desktop_native_released'].includes(string(payload.type)) ? 4
        : policy === 'control' || payload.type === 'desktop_native_event'
          || (payload.type === 'desktop_event' && ['permission:request', 'elicit:request', 'question:requested'].includes(string(payload.channel))) ? 3
        : payload.type === 'desktop_result' ? 2
        : 1;
      peer.wireJobs.push({
        nativeEpoch: typeof payload.nativeEpoch === 'string' ? payload.nativeEpoch : undefined,
        bytes,
        frames: desktopResponseFrames(text, peer.desktopFeatures?.responseChunks === 1, typeof payload.requestId === 'string' ? payload.requestId : undefined),
        requestId: typeof payload.requestId === 'string' ? payload.requestId : undefined,
        policy,
        priority,
        cancelled: false,
      });
      this.drainDesktopWire(peer);
      return;
    }
    // Fast path: with room in the queue the frame is written in call order without
    // deferring to a microtask, so existing write ordering and diagnostics hold.
    if (peer.admissionPending === 0 && !this.queueIsFull(peer, payload, limit)) { this.writeAdmitted(peer, payload, limit); return; }
    peer.admissionPending++;
    // A full queue makes the writer wait: frames are neither dropped nor
    // overwritten, and the connection stays open until the peer drains it.
    peer.admissionTail = peer.admissionTail.then(async () => {
      while (!peer.controller.signal.aborted && peer.socket.readyState === WebSocket.OPEN
        && this.queueIsFull(peer, payload, limit)) {
        await new Promise<void>(resolve => peer.capacityWaiters.push(resolve));
      }
      if (!peer.controller.signal.aborted && peer.socket.readyState === WebSocket.OPEN) this.writeAdmitted(peer, payload, limit);
    }).catch(() => {}).finally(() => { peer.admissionPending--; });
  }
  private queueIsFull(peer: Peer, payload: JsonObject, limit: number): boolean {
    const { bytes } = encodedSocketFrame(payload);
    return bytes <= limit && (peer.sendQueuedMessages >= MESSAGE_OUTBOUND_CAPACITY || peer.sendQueuedBytes + bytes > SEND_QUEUE_BYTES);
  }
  private writeAdmitted(peer: Peer, payload: JsonObject, limit: number): void {
    if (peer.controller.signal.aborted || peer.socket.readyState !== WebSocket.OPEN) return;
    const { text, bytes } = encodedSocketFrame(payload), diagnostic = diagnosticMetadata(payload);
    if (bytes > limit) {
      peer.diagnostics.finish(diagnostic, 'limit');
      peer.controller.abort(); peer.socket.close(1013, 'frame exceeds the transport limit'); return;
    }
    const queuedAt = performance.now(), first = payload.type !== 'server_message_chunk' || payload.index === 0;
    const last = payload.type !== 'server_message_chunk' || payload.index === Number(payload.count) - 1;
    const fields = { bytes, sequence: payload.seq, index: payload.index, chunkCount: payload.count };
    if (first) peer.diagnostics.record(diagnostic, 'send_queued', { ...fields, queueBytes: peer.sendQueuedBytes });
    peer.sendQueuedBytes += bytes; peer.sendQueuedMessages++;
    peer.sendTail = peer.sendTail.then(() => new Promise<void>((resolve, reject) => {
      if (peer.controller.signal.aborted || peer.socket.readyState !== WebSocket.OPEN) { resolve(); return; }
      if (first) peer.diagnostics.record(diagnostic, 'write_started', { ...fields, durationMs: performance.now() - queuedAt });
      try { peer.socket.send(text, error => {
        if (error) { peer.diagnostics.finish(diagnostic, 'send_failed'); reject(error); return; }
        const wireBytes = peer.diagnostics.wrote(diagnostic, bytes);
        if (last) peer.diagnostics.record(diagnostic, 'write_complete', { ...fields, wireBytes });
        resolve();
      }); }
      catch (error) { peer.diagnostics.finish(diagnostic, 'send_failed'); reject(error); }
    })).catch(() => {
      if (!peer.controller.signal.aborted) { peer.controller.abort(); peer.socket.terminate(); }
    }).finally(() => {
      peer.sendQueuedBytes -= bytes; peer.sendQueuedMessages--;
      // Wake exactly one waiting admission; it re-checks the threshold itself.
      peer.capacityWaiters.shift()?.();
    });
  }
  private drainDesktopWire(peer: Peer): void {
    if (peer.wirePumping) return;
    peer.wirePumping = true;
    const remove = (job: DesktopWireJob): void => {
      const index = peer.wireJobs.indexOf(job);
      if (index >= 0) {
        peer.wireJobs.splice(index, 1);
        peer.sendQueuedBytes -= job.bytes;
        peer.sendQueuedMessages--;
      }
    };
    peer.sendTail = peer.sendTail.then(async () => {
      while (!peer.controller.signal.aborted && peer.socket.readyState === WebSocket.OPEN) {
        for (const job of [...peer.wireJobs]) if (job.cancelled) remove(job);
        let job: DesktopWireJob | undefined;
        for (const candidate of peer.wireJobs) if (!job || candidate.priority > job.priority) job = candidate;
        if (!job) break;
        const frame = job.frames.next();
        if (frame.done) { remove(job); continue; }
        await new Promise<void>((resolve, reject) => {
          try { peer.socket.send(frame.value, error => (error ? reject(error) : resolve())); }
          catch (error) { reject(error); }
        });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }).catch(() => {
      if (!peer.controller.signal.aborted) { peer.controller.abort(); peer.socket.terminate(); }
    }).finally(() => {
      peer.wirePumping = false;
      if (peer.controller.signal.aborted || peer.socket.readyState !== WebSocket.OPEN) {
        for (const job of [...peer.wireJobs]) remove(job);
      } else if (peer.wireJobs.length) {
        this.drainDesktopWire(peer);
      }
    });
  }
  private desktopControl(peer: Peer, payload: JsonObject): boolean {
    if (payload.type === 'desktop_native_reset' && peer.desktopClientId && peer.desktopFeatures?.nativeReset === 1) {
      const run = this.run!, clientId = peer.desktopClientId, native = peer.desktopNative;
      if (native && payload.nativeEpoch !== undefined && payload.nativeEpoch !== native.epoch) {
        this.sendWire(peer, { type: 'desktop_native_ready', nativeEpoch: native.epoch, instanceId: run.desktopInstanceId }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
        return true;
      }
      if (native) void this.releaseDesktopNative(run, peer, native);
      const barrier = run.nativeResets.get(clientId) ?? Promise.resolve();
      this.track(run, barrier.then(() => {
        if (this.run === run && !peer.desktopNative) {
          this.sendWire(peer, { type: 'desktop_native_released' }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
        }
      }));
      return true;
    }
    if (payload.type === 'desktop_cancel' && peer.desktopClientId) {
      const requestId = payload.requestId;
      if (typeof requestId !== 'string') throw badRequest('Invalid desktop cancellation');
      peer.admissions.get(requestId)?.abort(new Error('The remote request was cancelled before admission'));
      peer.desktopChunks.delete(requestId);
      for (const job of peer.wireJobs) if (job.requestId === requestId && job.policy === 'read') job.cancelled = true;
      const entry = this.run?.desktopRequests.get(peer.desktopClientId + ':' + requestId);
      if (entry?.policy === 'read') entry.controller?.abort(new Error('The remote read was cancelled'));
      this.deps.log?.('desktop_cancelled', { requestId });
      return true;
    }
    if (payload.type === 'desktop_result_ack' && peer.desktopClientId && peer.desktopFeatures?.resultReceipts === 1) {
      this.ackDesktopResult(this.run!, peer.desktopClientId, payload);
      return true;
    }
    if (payload.type === 'desktop_disconnect' && peer.desktopClientId) {
      const run = this.run;
      if (run?.peers.has(peer) && peer.desktopNative) void this.releaseDesktopNative(run, peer, peer.desktopNative);
      peer.controller.abort();
      peer.socket.close(1000, 'desktop disconnected');
      return true;
    }
    if (payload.type === 'desktop_native_ack') {
      if (!peer.desktopNative || peer.desktopNative.peer !== peer) throw badRequest('No remote native owner');
      this.ackDesktopNative(peer.desktopNative, payload.sequence);
      return true;
    }
    return false;
  }
  private dispatchDesktopPeerMessage(run: Run, peer: Peer, payload: JsonObject, size: number, signal: AbortSignal): void {
    peer.queuedBytes += size; peer.queuedMessages++;
    if (peer.queuedBytes > DESKTOP_REMOTE_REQUEST_LIMIT * 2 || peer.queuedMessages > 64) {
      this.deps.log?.('desktop_peer_queue_full', { bytes: peer.queuedBytes, messages: peer.queuedMessages });
      peer.controller.abort(); peer.socket.close(1013, 'desktop request queue is full'); return;
    }
    const admissionId = payload.type === 'desktop_invoke' && peer.desktopClientId && typeof payload.requestId === 'string'
      ? payload.requestId
      : undefined;
    const admission = admissionId ? peer.admissions.get(admissionId) ?? new AbortController() : undefined;
    if (admissionId && admission) peer.admissions.set(admissionId, admission);
    const requestSignal = admission ? AbortSignal.any([signal, admission.signal]) : signal;

    const job = (async () => {
      requestSignal.throwIfAborted();
      const type = string(payload.type);
      if (type === 'desktop_connect') {
        if (!run.config.allowDesktopRemoteExecution) {
          throw new MobileError(403, 'remote_desktop_disabled', 'Remote desktop execution is disabled on this computer');
        }
        const clientId = required(payload.clientId, 'clientId');
        if (!/^[A-Za-z0-9_-]{1,128}$/u.test(clientId) || payload.protocolVersion !== DESKTOP_REMOTE_PROTOCOL_VERSION) {
          throw badRequest('Invalid desktop transport negotiation');
        }
        for (const old of run.peers) {
          if (old !== peer && old.desktopClientId === clientId) {
            if (old.desktopNative?.peer === old) old.desktopNative.peer = peer;
            old.controller.abort();
            old.socket.close(4001, 'replaced by a newer desktop transport');
          }
        }
        peer.desktopClientId = clientId;
        peer.ready = true;
        peer.outbound = [];
        peer.outboundBytes = 0;
        peer.desktopFeatures = Object.fromEntries(
          Object.entries(DESKTOP_TRANSPORT_FEATURES).filter(([key, value]) => object(payload.transportFeatures)[key] === value),
        );
        const now = Date.now();
        for (const [id, ledger] of run.desktopClients) {
          if (now - ledger.touchedAt > 10 * 60_000 && ![...run.peers].some(row => row.desktopClientId === id)) {
            run.desktopClients.delete(id);
          }
        }
        if (!run.desktopClients.has(clientId)) {
          if (run.desktopClients.size >= 128) throw new MobileError(429, 'desktop_clients_full', 'Too many recent remote desktop clients');
          run.desktopClients.set(clientId, {
            customRetired: new Map(),
            retired: new DesktopRetiredSequences(),
            touchedAt: now,
            subprocess: { running: 0, waiters: [] },
          });
        }
        if (peer.desktopFeatures.resultReceipts === 1 && Array.isArray(payload.resultAcks) && payload.resultAcks.length <= 512) {
          for (const ack of payload.resultAcks) this.ackDesktopResult(run, clientId, object(ack));
        }
        await run.nativeResets.get(clientId);
        this.attachDesktopNative(run, peer);
        if (peer.desktopNative && payload.nativeEpoch === peer.desktopNative.epoch && payload.nativeSequence !== undefined) {
          this.ackDesktopNative(peer.desktopNative, payload.nativeSequence);
        }
        if (peer.composerRetry) { clearTimeout(peer.composerRetry); peer.composerRetry = undefined; }
        const directAd = run.directServer?.advertisement() ?? null;
        this.sendWire(peer, {
          type: 'desktop_ready',
          protocolVersion: DESKTOP_REMOTE_PROTOCOL_VERSION,
          instanceId: run.desktopInstanceId,
          clientId,
          nativeEpoch: peer.desktopNative?.epoch ?? null,
          transportFeatures: peer.desktopFeatures,
          ...(directAd ? { directEndpoints: directAd as unknown as JsonObject } : {}),
        }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
        if (peer.desktopNative) {
          for (const event of peer.desktopNative.events.values()) {
            this.sendWire(peer, event.frame, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
          }
        }
        return;
      }
      if (type === 'desktop_disconnect' && peer.desktopClientId) {
        if (peer.desktopNative) await this.releaseDesktopNative(run, peer, peer.desktopNative);
        peer.socket.close(1000, 'desktop disconnected');
        return;
      }
      if (type === 'desktop_invoke') {
        if (!peer.desktopClientId) throw badRequest('Negotiate desktop_connect before invoking channels');
        const channel = string(payload.channel);
        if (channel.startsWith('terminal:') || channel.startsWith('engine:workspaceFileSearch')) {
          await run.nativeResets.get(peer.desktopClientId);
        }
        requestSignal.throwIfAborted();
        const owner = await this.acquireOwner(requestSignal);
        requestSignal.throwIfAborted();
        this.desktopInvoke(run, peer, owner, payload);
        return;
      }
      throw badRequest('Desktop transports accept only named desktop invocations');
    })().catch(error => {
      if (peer.controller.signal.aborted) return;
      const failure = mobileError(error);
      const correlation: JsonObject = typeof payload.requestId === 'string' ? { requestId: payload.requestId } : {};
      this.sendWire(peer, { type: 'error', code: failure.code, message: failure.message, ...correlation }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
    }).finally(() => {
      peer.queuedBytes -= size; peer.queuedMessages--;
      if (admissionId && peer.admissions.get(admissionId) === admission) peer.admissions.delete(admissionId);
    });
    this.track(run, job);
  }
  private desktopChunk(peer: Peer, frame: JsonObject): JsonObject | undefined {
    const { requestId, index, count, data } = frame;
    if (!peer.desktopClientId || typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId)
      || !Number.isSafeInteger(index) || !Number.isSafeInteger(count) || Number(count) < 1 || Number(count) > Math.ceil(DESKTOP_REMOTE_REQUEST_LIMIT / DESKTOP_REMOTE_CHUNK_BYTES)
      || Number(index) < 0 || Number(index) >= Number(count) || typeof data !== 'string' || data.length > Math.ceil(DESKTOP_REMOTE_CHUNK_BYTES / 3) * 4) {
      throw badRequest('Invalid desktop invocation fragment');
    }
    const part = Buffer.from(data, 'base64');
    if (!part.length || part.toString('base64') !== data) throw badRequest('Invalid desktop invocation fragment encoding');
    const now = Date.now();
    for (const [id, row] of peer.desktopChunks) if (now - row.touchedAt > 60_000) peer.desktopChunks.delete(id);
    let entry = peer.desktopChunks.get(requestId);
    if (!entry) {
      if (peer.desktopChunks.size >= 4) throw new MobileError(429, 'desktop_fragments_full', 'Too many unfinished desktop requests');
      entry = { count: Number(count), bytes: 0, parts: new Map(), touchedAt: now }; peer.desktopChunks.set(requestId, entry);
    }
    const previous = entry.parts.get(Number(index));
    if (entry.count !== Number(count) || (previous && !previous.equals(part))) {
      peer.desktopChunks.delete(requestId);
      throw badRequest('Desktop invocation fragments disagree');
    }
    if (!previous) { entry.parts.set(Number(index), part); entry.bytes += part.length; }
    entry.touchedAt = now;
    if (entry.bytes > DESKTOP_REMOTE_REQUEST_LIMIT || [...peer.desktopChunks.values()].reduce((sum, row) => sum + row.bytes, 0) > DESKTOP_REMOTE_REQUEST_LIMIT * 2) {
      peer.desktopChunks.delete(requestId);
      throw new MobileError(413, 'desktop_request_too_large', 'The fragmented desktop request is too large');
    }
    if (entry.parts.size !== entry.count) return;
    peer.desktopChunks.delete(requestId);
    const encoded = Buffer.concat(Array.from({ length: entry.count }, (_, offset) => entry!.parts.get(offset)!));
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(encoded)); }
    catch { throw badRequest('Invalid fragmented desktop invocation'); }
    const payload = object(value);
    if (payload.type !== 'desktop_invoke' || payload.requestId !== requestId) {
      throw badRequest('Desktop fragments must contain their named invocation');
    }
    return payload;
  }
  private async withSubprocessSlot<T>(ledger: DesktopClient | undefined, priority: DesktopRemotePriority, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (!ledger) return work();
    const queue = ledger.subprocess;
    const rank = priority === 'critical' ? 0 : priority === 'interactive' ? 1 : 2;
    if (queue.running >= 4) {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          priority: rank,
          wake: () => { signal.removeEventListener('abort', onAbort); resolve(); },
          cancel: () => reject(signal.reason ?? new Error('Subprocess slot cancelled')),
        };
        const onAbort = (): void => {
          const idx = queue.waiters.indexOf(entry);
          if (idx >= 0) queue.waiters.splice(idx, 1);
          entry.cancel();
        };
        signal.addEventListener('abort', onAbort, { once: true });
        queue.waiters.push(entry);
        queue.waiters.sort((a, b) => a.priority - b.priority);
        if (signal.aborted) onAbort();
      });
    }
    queue.running++;
    try {
      return await work();
    } finally {
      queue.running--;
      queue.waiters.shift()?.wake();
    }
  }
  private releaseDesktopNative(run: Run, peer: Peer, native: DesktopNativePeer): Promise<void> {
    const clientId = native.clientId;
    peer.desktopNative = undefined;
    for (const job of peer.wireJobs) if (job.nativeEpoch === native.epoch) job.cancelled = true;
    const previous = run.nativeResets.get(clientId) ?? Promise.resolve();
    const releasing = previous.then(() => this.closeDesktopNative(run, native)).finally(() => {
      if (run.nativeResets.get(clientId) === releasing) run.nativeResets.delete(clientId);
    });
    run.nativeResets.set(clientId, releasing); this.track(run, releasing); return releasing;
  }
  private attachDesktopNative(run: Run, peer: Peer): void {
    if (!this.deps.desktopNative || !peer.desktopClientId) return;
    let native = run.desktopNativePeers.get(peer.desktopClientId);
    if (!native || native.controller.signal.aborted) {
      let identity!: DesktopNativePeer;
      const senderId = this.deps.desktopNative.attach((channel, value) => this.desktopNativeEvent(run, identity, channel, value));
      native = identity = { clientId: peer.desktopClientId, epoch: randomUUID(), senderId, controller: new AbortController(), sequence: 0, acked: 0, bytes: 0, events: new Map() };
      run.desktopNativePeers.set(peer.desktopClientId, native);
    }
    if (native.expiry) { clearTimeout(native.expiry); native.expiry = undefined; }
    native.peer = peer; peer.desktopNative = native;
  }
  private ackDesktopResult(run: Run, clientId: string, payload: JsonObject): void {
    const id = payload.requestId, sequence = payload.operationSeq;
    if (typeof id !== 'string' || typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 1) {
      throw badRequest('Invalid desktop result receipt');
    }
    const key = clientId + ':' + id, entry = run.desktopRequests.get(key);
    if (!entry || !entry.settled) return;
    if (entry.operationSeq !== sequence) throw badRequest('Desktop result receipt does not match its operation');
    run.desktopRequests.delete(key); if (entry.policy !== 'control') run.desktopResultBytes -= entry.bytes;
    const ledger = run.desktopClients.get(clientId);
    if (ledger) {
      ledger.retired.add(sequence); ledger.touchedAt = Date.now();
      if (desktopOperationSequence(clientId, id) === undefined) ledger.customRetired.set(id, { fingerprint: entry.fingerprint });
    }
  }
  private desktopInvoke(run: Run, peer: Peer, owner: MobileEngineOwner, payload: JsonObject): void {
    const clientId = peer.desktopClientId, requestId = required(payload.requestId, 'requestId'), channel = required(payload.channel, 'channel');
    if (!clientId || !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId) || !desktopRemoteChannelAllowed(channel)
      || !Array.isArray(payload.args) || payload.args.length > 16 || !desktopRemoteJson(payload.args)) {
      throw badRequest('Invalid remote desktop invocation');
    }
    const policy = desktopRemotePolicy(channel, payload.args);
    const explicitPriority = payload.priority === 'critical' || payload.priority === 'interactive' || payload.priority === 'background'
      ? payload.priority
      : undefined;
    const priority = desktopRemotePriority(channel, payload.args, explicitPriority);
    const sequenced = peer.desktopFeatures?.resultReceipts === 1;
    if (policy !== 'read' && (!sequenced || peer.desktopFeatures?.controlPriority !== 1)) {
      throw new MobileError(409, 'desktop_client_requires_update', 'Update this computer before starting or controlling remote conversations');
    }
    const operationSeq = sequenced ? payload.operationSeq : undefined;
    if (sequenced && (typeof operationSeq !== 'number' || !Number.isSafeInteger(operationSeq) || operationSeq < 1)) {
      throw badRequest('Invalid desktop operation sequence');
    }
    const embedded = desktopOperationSequence(clientId, requestId);
    if (sequenced && embedded !== undefined && embedded !== operationSeq) throw badRequest('The desktop operation ID and sequence disagree');
    const args = payload.args as Json[], text = JSON.stringify({ channel, args });
    if (Buffer.byteLength(text) > DESKTOP_REMOTE_REQUEST_LIMIT) throw new MobileError(413, 'desktop_request_too_large', 'The remote desktop request is too large');
    const key = clientId + ':' + requestId, fingerprint = createHash('sha256').update(text).digest('hex'), now = Date.now();
    for (const [id, row] of run.desktopRequests) {
      if (row.settled && now - row.createdAt > 10 * 60_000 && (row.policy === 'read' || row.operationSeq === undefined)) {
        run.desktopRequests.delete(id);
        if (row.policy !== 'control') run.desktopResultBytes -= row.bytes;
      }
    }
    let entry = run.desktopRequests.get(key), ledger = run.desktopClients.get(clientId);
    if (ledger) ledger.touchedAt = now;
    if (entry && (entry.fingerprint !== fingerprint || (sequenced && entry.operationSeq !== operationSeq))) {
      throw new MobileError(409, 'desktop_request_mismatch', 'This remote desktop request ID was already used with different arguments');
    }
    if (entry?.nativeSenderId !== undefined && entry.nativeSenderId !== peer.desktopNative?.senderId) {
      throw new MobileError(409, 'native_owner_replaced', 'The previous terminal or file picker belongs to an expired transport; reopen it before retrying');
    }
    if (entry && !sameOwner(entry.owner, owner)) {
      throw new MobileError(409, 'engine_replaced', 'The previous request belongs to an earlier engine; inspect the conversation before retrying');
    }
    const customRetired = sequenced && policy !== 'read' ? ledger?.customRetired.get(requestId) : undefined;
    if (customRetired) {
      throw new MobileError(409, customRetired.fingerprint === fingerprint ? 'desktop_operation_confirmed' : 'desktop_request_mismatch', 'This operation was already confirmed and cannot be submitted again');
    }
    if (!entry && policy !== 'read' && typeof operationSeq === 'number' && ledger?.retired.has(operationSeq)) {
      throw new MobileError(409, 'desktop_operation_confirmed', 'This operation was already confirmed; it cannot be executed again');
    }
    if (entry?.completedRead) entry = undefined;
    if (!entry) {
      if (sequenced && policy !== 'read' && embedded === undefined && (ledger?.customRetired.size ?? 0) >= 4096) {
        throw new MobileError(429, 'desktop_identity_capacity', 'The assigned operation identity ledger is full');
      }
      const records = [...run.desktopRequests.values()].filter(row => row.clientId === clientId);
      const active = records.filter(row => !row.settled);
      if (active.filter(row => (row.policy === 'control') === (policy === 'control')).length >= (policy === 'control' ? 16 : 64)) {
        throw new MobileError(429, 'desktop_requests_full', 'Too many active remote desktop requests');
      }
      if (policy !== 'read' && policy !== 'control' && (records.filter(row => row.policy !== 'control' && row.policy !== 'read').length >= (sequenced ? 128 : 512) || run.desktopResultBytes >= 32 * 1024 * 1024)) {
        throw new MobileError(429, 'desktop_requests_full', 'Resolve the unconfirmed remote operations before starting more work');
      }
      if (policy === 'control' && records.filter(row => row.policy === 'control').length >= (sequenced ? 64 : 512)) {
        throw new MobileError(429, 'desktop_controls_full', 'Too many unconfirmed control operations');
      }
      const nativeChannel = channel.startsWith('terminal:') || channel.startsWith('engine:workspaceFileSearch');
      if (nativeChannel && (!peer.desktopNative || peer.desktopNative.controller.signal.aborted)) {
        this.attachDesktopNative(run, peer);
        if (peer.desktopNative) this.sendWire(peer, { type: 'desktop_native_ready', nativeEpoch: peer.desktopNative.epoch, instanceId: run.desktopInstanceId }, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
      }
      const native = peer.desktopNative;
      if (nativeChannel && (!native || native.controller.signal.aborted)) throw new MobileError(503, 'native_unavailable', 'Remote native resources are unavailable');
      const controller = policy === 'read' ? new AbortController() : undefined;
      const signal = AbortSignal.any([run.controller.signal, ...(nativeChannel ? [native!.controller.signal] : []), ...(controller ? [controller.signal] : [])]);
      const created: DesktopRequest = {
        clientId,
        policy,
        operationSeq: typeof operationSeq === 'number' ? operationSeq : undefined,
        controller,
        ...(nativeChannel ? { nativeSenderId: native!.senderId } : {}),
        fingerprint,
        owner,
        createdAt: now,
        settled: false,
        bytes: 0,
        result: Promise.resolve({}),
      };
      const heavy = desktopRemoteSubprocessHeavy(channel);
      created.result = Promise.resolve().then(async (): Promise<JsonObject> => {
        const execute = async (): Promise<Json> => {
          const current = this.deps.account(); signal.throwIfAborted();
          if (this.run !== run || current?.token !== run.account?.token || current?.userId !== run.account?.userId || !sameOwner(owner, this.deps.engineOwner())) {
            throw new MobileError(409, 'account_changed', 'Remote desktop ownership changed');
          }
          const runDesktop = this.deps.desktopDispatch ?? this.deps.dispatch;
          return channel === 'artifacts:remote-resource'
            ? await this.deps.desktopMediaResponse?.(object(args[0]), signal) ?? { status: 501, headers: {}, data: '' }
            : await runDesktop(channel, args, { owner, signal, desktopClientId: clientId, ...(native ? { desktopSenderId: native.senderId } : {}) });
        };
        const value = heavy ? await this.withSubprocessSlot(ledger, priority, signal, execute) : await execute();
        signal.throwIfAborted();
        if (this.run !== run || !sameOwner(owner, this.deps.engineOwner())) throw new MobileError(409, 'engine_replaced', 'The desktop engine changed during the request');
        const result = JSON.parse(JSON.stringify({ type: 'desktop_result', requestId, ok: true, value: value ?? null, ...(operationSeq ? { operationSeq } : {}) })) as JsonObject;
        if (!desktopRemoteJson(result) || Buffer.byteLength(JSON.stringify(result)) > DESKTOP_REMOTE_FRAME_LIMIT) {
          throw new MobileError(413, 'desktop_response_too_large', 'The remote desktop result is too large');
        }
        if (peer.desktopFeatures?.responseChunks !== 1 && !desktopLegacyFrameSafe(JSON.stringify(result))) {
          throw new MobileError(413, 'desktop_response_requires_update', 'Update the receiving computer to transfer this large response');
        }
        return result;
      }).catch(error => {
        const failure = mobileError(error);
        return {
          type: 'desktop_result',
          requestId,
          ...(operationSeq ? { operationSeq } : {}),
          ok: false,
          error: {
            code: failure.code,
            message: failure.message,
            ...(failure.providerCode ? { providerCode: failure.providerCode } : {}),
          },
        };
      }).then(result => {
        created.settled = true;
        if (policy === 'read') {
          created.completedRead = true; created.result = Promise.resolve({});
          if (run.desktopRequests.get(key) === created) run.desktopRequests.delete(key);
          if (typeof operationSeq === 'number') ledger?.retired.add(operationSeq);
        } else {
          const bytes = Buffer.byteLength(JSON.stringify(result));
          const controlBytes = [...run.desktopRequests.values()].filter(row => row.clientId === clientId && row.policy === 'control').reduce((sum, row) => sum + row.bytes, 0);
          if (policy === 'control' ? controlBytes + bytes > 1024 * 1024 : run.desktopResultBytes + bytes > 32 * 1024 * 1024) {
            const receipt: JsonObject = {
              type: 'desktop_result',
              requestId,
              ...(operationSeq ? { operationSeq } : {}),
              ok: false,
              error: { code: 'desktop_result_not_retained', message: 'The operation completed, but its full result exceeded the recovery cache. Inspect the conversation before starting a fresh operation.' },
            };
            created.bytes = Buffer.byteLength(JSON.stringify(receipt));
            created.result = Promise.resolve(receipt);
          } else {
            created.bytes = bytes;
          }
          if (policy !== 'control') run.desktopResultBytes += created.bytes;
        }
        return result;
      });
      entry = created; run.desktopRequests.set(key, created); this.track(run, created.result);
    }
    const deliveryPolicy = entry.policy;
    this.track(run, entry.result.then(result => {
      if (this.run !== run) return;
      const target = [...run.peers].find(candidate => candidate.desktopClientId === clientId && !candidate.controller.signal.aborted);
      if (target) this.sendWire(target, result, DESKTOP_REMOTE_FRAME_LIMIT, deliveryPolicy);
    }));
  }
  private ackDesktopNative(native: DesktopNativePeer, sequence: Json | undefined): void {
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > native.sequence) {
      throw badRequest('Invalid remote native receipt');
    }
    if (sequence <= native.acked) return;
    native.acked = sequence;
    for (const [id, event] of native.events) {
      if (id <= sequence) { native.events.delete(id); native.bytes -= event.bytes; event.resolve(); }
    }
  }
  private desktopNativeEvent(run: Run, native: DesktopNativePeer, channel: string, value: Json): Promise<void> {
    if (this.run !== run || native.controller.signal.aborted || run.controller.signal.aborted || !['terminal:data', 'terminal:exit'].includes(channel)) {
      return Promise.reject(new Error('Remote native owner is no longer active'));
    }
    const sequence = native.sequence + 1;
    const frame: JsonObject = { type: 'desktop_native_event', nativeEpoch: native.epoch, sequence, channel, args: [value] };
    const bytes = Buffer.byteLength(JSON.stringify(frame));
    if (!desktopRemoteJson(frame) || bytes > DESKTOP_REMOTE_FRAME_LIMIT || native.events.size >= 1024 || native.bytes + bytes > 8 * 1024 * 1024) {
      this.track(run, this.closeDesktopNative(run, native));
      return Promise.reject(new Error('Remote terminal output exceeded its delivery bound'));
    }
    native.sequence = sequence; native.bytes += bytes;
    const receipt = new Promise<void>((resolve, reject) => native.events.set(sequence, { frame, bytes, resolve, reject }));
    if (native.peer) this.sendWire(native.peer, frame, DESKTOP_REMOTE_FRAME_LIMIT, 'control');
    return receipt;
  }
  private async closeDesktopNative(run: Run, native: DesktopNativePeer): Promise<void> {
    if (native.controller.signal.aborted) return;
    native.controller.abort();
    if (native.expiry) clearTimeout(native.expiry);
    if (run.desktopNativePeers.get(native.clientId) === native) run.desktopNativePeers.delete(native.clientId);
    for (const event of native.events.values()) event.reject(new Error('Remote terminal ownership was revoked'));
    native.events.clear(); native.bytes = 0;
    await this.deps.desktopNative?.detach(native.senderId);
  }
  /** Forward only renderer-facing event contracts to authenticated desktop peers. */
  acceptDesktopPush(channel: string, args: Json[]): void {
    const run = this.run;
    if (!run || !desktopRemoteEventAllowed(channel) || channel === 'terminal:data' || channel === 'terminal:exit') return;
    let frame: JsonObject;
    try { frame = JSON.parse(JSON.stringify({ type: 'desktop_event', channel, args })) as JsonObject; }
    catch { return; }
    if (!desktopRemoteJson(frame)) return;
    for (const peer of run.peers) {
      if (peer.desktopClientId) this.sendWire(peer, frame, DESKTOP_REMOTE_FRAME_LIMIT);
    }
  }
  private broadcast(run: Run, payload: JsonObject, sessionId?: string, include: (peer: Peer) => boolean = () => true, unconditional = false): void {
    if (this.run !== run || run.controller.signal.aborted) return;
    for (const peer of run.peers) if (!peer.desktopClientId && !peer.desktopOnly && include(peer) && (unconditional || !sessionId || (!peer.follows.size && (!peer.subscriptions.size || peer.subscriptions.has(sessionId))))) {
      if (peer.ready) this.sendPeer(peer, payload);
      else {
        peer.outboundBytes += Buffer.byteLength(JSON.stringify(payload));
        if (peer.outboundBytes > MOBILE_BODY_LIMIT) { peer.controller.abort(); peer.socket.terminate(); }
        else peer.outbound.push(payload);
      }
    }
  }
  private async broadcastState(run: Run, call: MobileCall, sessions = false): Promise<void> {
    if (!run.peers.size) return;
    try {
      for (const catalogSync of [false, true]) {
        if (![...run.peers].some(peer => peer.catalogSync === catalogSync)) continue;
        const projection = this.projection(call, catalogSync ? this.catalog(run) : undefined);
        const include = (peer: Peer): boolean => peer.catalogSync === catalogSync;
        // Legacy bootstrap already contains desktop state. Do not perform a
        // second catalog scan for the separate compatibility notification.
        const bootstrap = sessions && !catalogSync ? await projection.bootstrap(false, true) : undefined;
        if (bootstrap) this.broadcast(run, { type: 'sessions_changed', ...bootstrap }, undefined, include);
        const desktopState = bootstrap ? object(bootstrap.desktopState) : await projection.desktopState();
        this.broadcast(run, { type: 'desktop_state_changed', desktopState, projects: desktopState.projects! }, undefined, include);
      }
    } catch { /* A failed refresh must not turn an already committed action into a retry. */ }
  }
  private scheduleState(run: Run, owner: MobileEngineOwner, sessions = false): void {
    run.stateRefreshAgain = true; run.stateIncludeSessions ||= sessions;
    if (run.stateRefresh) return;
    const refresh = async (): Promise<void> => {
      do {
        const includeSessions = run.stateIncludeSessions; run.stateRefreshAgain = false; run.stateIncludeSessions = false;
        await this.broadcastState(run, this.call(run, owner), includeSessions);
      } while (run.stateRefreshAgain && this.run === run && !run.controller.signal.aborted);
    };
    run.stateRefresh = refresh().finally(() => { run.stateRefresh = undefined; });
    this.track(run, run.stateRefresh);
  }
  private scheduleUnreadStateBroadcast(): void {
    const run = this.run;
    if (!run || run.controller.signal.aborted) return;
    const hasMobilePeer = [...run.peers].some(peer => !peer.desktopClientId && !peer.desktopOnly && !peer.controller.signal.aborted);
    if (!hasMobilePeer) return;
    const owner = this.deps.engineOwner();
    if (owner) {
      this.scheduleState(run, owner);
      return;
    }
    this.track(run, this.acquireOwner(run.controller.signal).then(acquired => {
      if (this.run === run && !run.controller.signal.aborted) this.scheduleState(run, acquired);
    }).catch(() => {}));
  }
  noteRendererSession(args: Json[], channel?: string): void {
    const id = nonempty(object(args[0]).sessionId);
    if (id && this.activeSession !== id) {
      this.activeSession = id;
      const owner = this.deps.engineOwner(); if (this.run && owner) this.scheduleState(this.run, owner);
    }
    if (id && (channel === 'session:archive' || channel === 'session:delete') && this.clearUnreadSessions([id])) {
      this.scheduleUnreadStateBroadcast();
    }
    if (id && channel && ['session:rename', 'session:set-pinned', 'session:set-workdir', 'session:clear-workdir', 'session:archive', 'session:unarchive'].includes(channel)) this.noteSessionMetadata(id);
    const workspaceMutation = channel === 'workspaces:save' || channel === 'workspaces:delete';
    if (workspaceMutation) this.run?.catalog?.invalidate();
    if (channel?.startsWith('projects:') || workspaceMutation) {
      const owner = this.deps.engineOwner(); if (this.run && owner) this.scheduleState(this.run, owner);
    }
  }
  noteSessionMetadata(id: string): void { this.run?.catalog?.invalidate(id); }

  private readonly pendingGroupDeltas = new Map<string, { timer: NodeJS.Timeout; event: JsonObject }>();
  private pendingBotsBroadcast?: NodeJS.Timeout;

  notifyBotsChanged(): void {
    const run = this.run;
    if (!run || run.controller.signal.aborted || !this.deps.botsOverview) return;
    if (![...run.peers].some(peer => !peer.desktopClientId && !peer.desktopOnly && !peer.controller.signal.aborted)) return;
    if (this.pendingBotsBroadcast) return;
    const delayMs = this.deps.botsBroadcastThrottleMs ?? 120;
    const timer = setTimeout(() => {
      if (this.pendingBotsBroadcast === timer) this.pendingBotsBroadcast = undefined;
      if (this.run !== run || run.controller.signal.aborted || !this.deps.botsOverview) return;
      if (![...run.peers].some(peer => !peer.desktopClientId && !peer.desktopOnly && !peer.controller.signal.aborted)) return;
      try {
        const overview = this.deps.botsOverview();
        const pendingGroupApprovalCounts = this.pendingGroupApprovalCountsForOverview(overview);
        this.broadcast(run, { type: 'bots_changed', ...overview, pendingGroupApprovalCounts }, undefined, () => true, true);
      } catch (error) {
        this.deps.log?.('bots_broadcast_failed', { message: error instanceof Error ? error.message : String(error) });
      }
    }, delayMs);
    timer.unref();
    this.pendingBotsBroadcast = timer;
  }

  notifyBotGroupEvent(event: JsonObject): void {
    const run = this.run;
    if (!run || run.controller.signal.aborted) return;
    if (![...run.peers].some(peer => !peer.desktopClientId && !peer.desktopOnly && !peer.controller.signal.aborted)) return;
    const eventType = string(event.type);
    const groupId = string(event.groupId);
    if (eventType === 'turn-delta' && groupId) {
      const key = `${groupId}:${string(event.turnId)}`;
      const existing = this.pendingGroupDeltas.get(key);
      if (existing) {
        existing.event = event;
        return;
      }
      const timer = setTimeout(() => {
        const entry = this.pendingGroupDeltas.get(key);
        this.pendingGroupDeltas.delete(key);
        if (!entry || this.run !== run || run.controller.signal.aborted) return;
        this.broadcast(run, { type: 'bot_group_event', event: entry.event }, undefined, () => true, true);
      }, 60);
      timer.unref();
      this.pendingGroupDeltas.set(key, { timer, event });
      return;
    }
    if (groupId) {
      for (const [key, entry] of this.pendingGroupDeltas) {
        if (key.startsWith(`${groupId}:`)) {
          clearTimeout(entry.timer);
          this.pendingGroupDeltas.delete(key);
        }
      }
    }
    this.broadcast(run, { type: 'bot_group_event', event }, undefined, () => true, true);
  }
  /** A desktop answer must close the same card on connected phones. */
  noteRendererResponse(channel: string, args: Json[]): void {
    const kind = channel === 'permission:respond' ? 'permission' : channel === 'elicit:respond' ? 'elicit' : undefined;
    if (!kind) return;
    const payload = object(args[0]), id = string(payload.requestId), entries = this.pending(kind), pending = entries.get(id), run = this.run;
    if (!run || !pending || !sameOwner(pending.owner, this.deps.engineOwner())) return;
    entries.delete(id);
    if (pending.sessionId) this.publishPushNotice(pending.sessionId, kind === 'permission' ? 'permission' : 'elicitation', id, true);
    if (pending.sessionId && this.syncAwaitingSession(pending.sessionId)) {
      this.scheduleState(run, pending.owner, true);
    }
    const frame = { type: kind + '_resolved', sessionId: pending.sessionId, requestId: id,
      ...(kind === 'permission' ? { decision: payload.decision ?? null,
        ...(payload.updatedInput === undefined ? {} : { updatedInput: payload.updatedInput }),
        ...(payload.answers === undefined ? {} : { answers: payload.answers }) } : { response: payload.response ?? null }) };
    this.broadcast(run, frame, pending.sessionId ?? undefined, () => true, true);
    if (pending.sessionId) this.taskStreams.publish(pending.sessionId, frame);
  }
  forgetSession(id: string): void {
    this.run?.catalog?.invalidate(id);
    for (const peer of this.run?.peers ?? []) {
      peer.followRequests.get(id)?.abort(); peer.followRequests.delete(id);
      peer.follows.delete(id); peer.subscriptions.delete(id);
    }
    this.deps.sessionInterestChanged?.(id);
    if (this.activeSession === id) this.activeSession = undefined;
    this.working.delete(id);
    this.clearRemoteOrigin(id);
    this.taskStreams.forget(id);
    for (const [key, entry] of this.permissions) if (entry.sessionId === id) this.permissions.delete(key);
    for (const [key, entry] of this.elicitations) if (entry.sessionId === id) this.elicitations.delete(key);
    for (const [key, entry] of this.questions) if (entry.sessionId === id) this.questions.delete(key);
    this.syncAwaitingSession(id);
    if (this.clearUnreadSessions([id])) this.scheduleUnreadStateBroadcast();
  }
  publishTaskNotice(sessionId: string, turnId: string, failed: boolean, options?: { title?: string; previewText?: string; authFailed?: boolean; channelDelivered?: boolean }): void {
    this.publishPushNotice(sessionId, failed ? 'failed' : 'done', turnId, false, { ...options, ...(turnId ? { turnId } : {}) });
  }
  private rememberTitle(sessionId: string, rawTitle: unknown): void {
    const cleaned = sanitizeMobilePushLabel(rawTitle, 120);
    if (!sessionId || !cleaned) return;
    this.knownTitles.delete(sessionId);
    this.knownTitles.set(sessionId, cleaned);
    if (this.knownTitles.size > 1024) this.knownTitles.delete(this.knownTitles.keys().next().value!);
  }
  private pushMetadata(sessionId: string, titleOverride?: string): { deviceName?: string; sessionTitle?: string } {
    const deviceName = sanitizeMobilePushLabel(
      this.resolvedDeviceName ?? this.deps.hostname ?? readDefaultMobileDeviceName(this.deps.platform ?? process.platform),
      80,
    );
    const sessionTitle = sanitizeMobilePushLabel(titleOverride ?? this.knownTitles.get(sessionId) ?? this.deps.sessionTitle?.(sessionId), 120);
    return {
      ...(deviceName ? { deviceName } : {}),
      ...(sessionTitle ? { sessionTitle } : {}),
    };
  }
  private rememberSuppressedNotice(eventId: string): void {
    this.suppressedNotices.delete(eventId);
    this.suppressedNotices.add(eventId);
    if (this.suppressedNotices.size > 512) {
      this.suppressedNotices.delete(this.suppressedNotices.values().next().value!);
    }
  }
  private shouldSuppressPushNotice(
    sessionId: string,
    kind: MobilePushKind,
    options?: { title?: string; authFailed?: boolean; channelDelivered?: boolean; turnId?: string },
  ): boolean {
    return this.deps.isDesktopViewingSession?.(sessionId, true) === true
      || this.deps.suppressPushNotice?.(sessionId, kind, options) === true;
  }
  private publishPushNotice(
    sessionId: string,
    kind: MobilePushKind,
    key: string,
    resolved = false,
    options?: {
      title?: string;
      previewText?: string;
      permissionPreview?: MobilePushPermissionPreview;
      authFailed?: boolean;
      channelDelivered?: boolean;
      turnId?: string;
    },
  ): void {
    const run = this.run, current = this.deps.account();
    if (!run?.relay || !run.config.enabled || !run.account || run.account.userId !== current?.userId || run.account.token !== current.token
      || !sessionId || !key || this.deps.catalogVisible?.(sessionId) === false) return;
    const eventId = `${kind}:${sessionId}:${key}`;
    const suppressed = !resolved && this.shouldSuppressPushNotice(sessionId, kind, options);
    if (suppressed) this.rememberSuppressedNotice(eventId);
    const previewText = !(resolved || suppressed) && (kind === 'done' || kind === 'failed')
      ? sanitizeMobilePushPreviewText(options?.previewText, 240)
      : undefined;
    const turnId = !(resolved || suppressed) && typeof options?.turnId === 'string' && options.turnId.length > 0 && options.turnId.length <= 256 && !/[\u0000-\u001f\u007f]/.test(options.turnId)
      ? options.turnId
      : undefined;
    const permissionPreview = !(resolved || suppressed) && kind === 'permission'
      ? options?.permissionPreview
      : undefined;
    // When desktop suppresses a notice (for example a Bot-managed Worker turn or an
    // actively focused desktop chat), send a `resolved: true` fence instead of dropping
    // it silently. Otherwise connected phones receiving the WebSocket `engine_event`
    // call `/api/mobile/push/authorize-local`, see no owner row, and fire a local alert.
    run.relay.publishNotice({
      sessionId,
      kind,
      eventId,
      occurredAt: Date.now(),
      ...(resolved || suppressed
        ? { resolved: true }
        : {
            ...this.pushMetadata(sessionId, options?.title),
            ...(turnId ? { turnId } : {}),
            ...(previewText ? { previewText } : {}),
            ...(permissionPreview ? { permissionPreview } : {}),
          }),
    });
  }
  publishEngineEvent(event: JsonObject, owner: MobileEngineOwner): void {
    if (!sameOwner(owner, this.deps.engineOwner())) return; this.owner();
    const type = string(event.type), id = nonempty(event.sessionId);
    if (id && this.deps.catalogVisible?.(id) === false) return;
    if (id && type === 'session_title_updated') this.rememberTitle(id, event.title);
    // `stream_mode` precedes EVERY delta (`ipc/project.ts:955-959`), and its modes include
    // `responding`, `thinking`, `tool-use` and `idle`. Adding on any of them re-lit a session that
    // had already settled — including `idle`, which is the opposite of working — so only the
    // frame that opens a turn counts. `session_runtime_status` (`status === 'active'` with
    // `source !== 'session'`) fires immediately upon turn admission before MCP initialization and
    // before `stream_mode: requesting`.
    const turnAdmitted = (type === 'stream_mode' && event.mode === 'requesting')
      || (type === 'session_runtime_status' && event.source !== 'session' && event.status === 'active');
    const started = Boolean(id && turnAdmitted && !this.working.has(id));
    if (started && id) { this.working.add(id); this.clearUnreadSessions([id]); }
    // `api_error` ends a turn ONLY when it is terminal (`contracts/vectors/turn-termination-vectors.json`:
    // `apiErrorIsTerminal`). A non-terminal one is a follow-up or compaction notice, and clearing
    // here published a `desktop_state_changed` that told the phone the turn was over while the
    // desktop was still running it.
    const settled = type === 'done' || type === 'interrupted' || (type === 'api_error' && event.terminal === true);
    const completedUnreadCandidate = type === 'done' || (type === 'api_error' && event.terminal === true);
    if (id && settled) {
      const wasRemote = this.isRemoteOriginSession(id);
      const turnId = nonempty(event.turnId) ?? undefined;
      const suppressUnread = event.suppressNotification === true
        || this.deps.suppressSessionUnread?.(id, turnId ? { turnId } : undefined) === true;
      this.working.delete(id);
      this.clearRemoteOrigin(id);
      for (const [key, entry] of this.questions) if (entry.sessionId === id) this.questions.delete(key);
      this.syncAwaitingSession(id);
      if (completedUnreadCandidate && !suppressUnread && this.deps.catalogVisible?.(id) !== false && !this.deps.isDesktopViewingSession?.(id, wasRemote)) {
        this.addUnreadSession(id);
      }
    }
    const run = this.run; if (!run) return;
    const resolvedEvents = this.liveDirectiveReconciler.observe(event);
    for (const resolvedEvent of resolvedEvents) {
      const resolvedType = string(resolvedEvent.type);
      const compactedEvent = compactMobileEngineEvent(resolvedEvent);
      if (!compactedEvent) continue;
      let broadcastEvent = compactedEvent;
      if (id && (resolvedType === 'done' || (resolvedType === 'api_error' && resolvedEvent.terminal === true) || resolvedType === 'auth_required')) {
        const noticeKind: MobilePushKind = resolvedType === 'done' ? 'done' : 'failed';
        const turnId = nonempty(resolvedEvent.turnId);
        const eventId = turnId ? `${noticeKind}:${id}:${turnId}` : undefined;
        const suppressNotification = (resolvedType !== 'auth_required' && resolvedEvent.suppressNotification === true)
          || (eventId !== undefined && this.suppressedNotices.has(eventId))
          || this.shouldSuppressPushNotice(id, noticeKind, { authFailed: resolvedType === 'auth_required', ...(turnId ? { turnId } : {}) });
        if (suppressNotification) {
          broadcastEvent = { ...compactedEvent, suppressNotification: true };
        }
      }
      const engineFrame = { type: 'engine_event', event: broadcastEvent };
      this.broadcast(run, engineFrame, id ?? undefined);
      if (id) this.taskStreams.publish(id, engineFrame);
    }
    if (type === 'permission_resolved' || type === 'elicit_resolved') {
      const kind = type === 'permission_resolved' ? 'permission' : 'elicit';
      const requestId = string(event.requestId), entries = this.pending(kind), pending = entries.get(requestId);
      if (pending && !pending.resolving) {
        entries.delete(requestId);
        if (id) this.publishPushNotice(id, kind === 'permission' ? 'permission' : 'elicitation', requestId, true);
        if (id && this.syncAwaitingSession(id)) this.scheduleState(run, owner, true);
        const frame = { type, sessionId: id, requestId,
          ...(kind === 'permission' ? { decision: event.decision ?? null,
            ...(event.updatedInput === undefined ? {} : { updatedInput: event.updatedInput }) } : { response: event.response ?? null }),
          ...(event.answeredBy === undefined ? {} : { answeredBy: event.answeredBy }) };
        this.broadcast(run, frame, id ?? undefined, () => true, true);
        if (id) this.taskStreams.publish(id, frame);
      }
    }
    if (type === 'permission_cancelled' || type === 'elicit_cancelled') {
      const requestId = string(event.requestId); this.pending(type === 'permission_cancelled' ? 'permission' : 'elicit').delete(requestId);
      if (id) this.publishPushNotice(id, type === 'permission_cancelled' ? 'permission' : 'elicitation', requestId, true);
      if (id && this.syncAwaitingSession(id)) {
        this.scheduleState(run, owner, true);
      }
      const frame = { type, sessionId: id, requestId };
      this.broadcast(run, frame, id ?? undefined, () => true, true);
      if (id) this.taskStreams.publish(id, frame);
    }
    if (id && (started || settled || type === 'session_title_updated')) run.catalog?.invalidate(id);
    if (started || settled || type === 'session_title_updated') this.scheduleState(run, owner, !started);
    if (id && settled && this.deps.composerPredictions) {
      const turnId = nonempty(event.turnId);
      if (turnId && [...run.peers].some(peer => this.peerReceivesSession(peer, id))) {
        const predictions = this.deps.composerPredictions;
        this.track(run, predictions.predict(id, turnId, 'live', run.livePredictionOwnerId).then(reply => {
          if (this.run !== run || run.controller.signal.aborted || !sameOwner(owner, this.deps.engineOwner())) return;
          if (reply.reason === 'cancelled' || reply.reason === 'closed') return;
          this.broadcast(
            run,
            {
              type: 'composer_prediction',
              sessionId: id,
              turnId,
              suggestion: reply.suggestion,
              ...(reply.reason ? { reason: reply.reason } : {}),
            },
            id,
            peer => this.peerReceivesSession(peer, id),
            true,
          );
        }).catch(() => {}));
      }
    }
  }
  publishPermissionRequest(card: JsonObject, owner: MobileEngineOwner): void {
    this.publishInteraction(card, owner, 'permission');
  }
  publishElicitationRequest(card: JsonObject, owner: MobileEngineOwner): void {
    this.publishInteraction(card, owner, 'elicit');
  }
  /// Independent desktop channels (`goal:updated`, `background-process:changed`,
  /// `engine:status`) never ride the chat event stream, so the phone had no goal, no
  /// background-process state and no engine reconnect signal at all. They are folded into the
  /// same `engine_event` envelope the phone already decodes, broadcast unconditionally: none of
  /// them belongs to one followed session.
  publishDesktopStateEvent(type: string, payload: JsonObject, owner: MobileEngineOwner): void {
    if (!sameOwner(owner, this.deps.engineOwner())) return;
    const run = this.run; if (!run) return;
    const sessionId = nonempty(payload.sessionId);
    if (sessionId && this.deps.catalogVisible?.(sessionId) === false) return;
    let suppressNotification = false;
    if ((type === 'question_requested' || type === 'question_resolved' && ['answered', 'expired', 'cancelled'].includes(string(payload.state))
      || type === 'planning_input_requested' || type === 'planning_input_resolved' && ['answered', 'skipped', 'expired', 'cancelled'].includes(string(payload.status))) && sessionId) {
      const requestId = nonempty(payload.requestId), turnId = nonempty(payload.turnId);
      const resolved = type === 'question_resolved' || type === 'planning_input_resolved';
      if (requestId) {
        const key = `${turnId ?? ''}:${requestId}`;
        if (resolved) this.questions.delete(key);
        else this.questions.set(key, { owner, sessionId });
        if (this.syncAwaitingSession(sessionId)) this.scheduleState(run, owner, true);
      }
      if (!resolved) suppressNotification = this.shouldSuppressPushNotice(sessionId, 'question');
      if (requestId && turnId) this.publishPushNotice(sessionId, 'question', `${turnId}:${requestId}`, resolved);
    }
    const frame = { type: 'engine_event', event: { ...payload, type, ...(suppressNotification ? { suppressNotification: true } : {}) } };
    this.broadcast(run, frame, sessionId ?? undefined);
    if (sessionId) this.taskStreams.publish(sessionId, frame);
  }
  private pendingFrame(card: JsonObject, owner: MobileEngineOwner, kind: InteractionKind): JsonObject | undefined {
    if (!sameOwner(owner, this.deps.engineOwner())) return; this.owner();
    const requestId = nonempty(card.requestId); if (!requestId) return;
    const sessionId = nonempty(card.sessionId), entries = this.pending(kind);
    const toolName = kind === 'permission' ? nonempty(card.toolName) : null;
    if (!entries.has(requestId)) {
      entries.set(requestId, { owner, sessionId, toolName });
      const run = this.run;
      if (sessionId && run && this.syncAwaitingSession(sessionId)) this.scheduleState(run, owner, true);
    }
    return { ...(kind === 'permission' ? { toolName: null, message: null } : {}), ...card, ...(kind === 'elicit' && card.type ? { elicitationType: card.type } : {}),
      type: kind + '_pending', sessionId, requestId, responseChannel: kind };
  }
  private permissionPushPreview(frame: JsonObject): MobilePushPermissionPreview | undefined {
    const rawTool = string(frame.toolName).trim();
    if (!rawTool || ['AskUserQuestion', 'ask_user', 'ask_user_async', 'request_user_input'].includes(rawTool)) {
      return undefined;
    }
    const requestId = nonempty(frame.requestId);
    const toolName = sanitizeMobilePushLabel(rawTool, 80);
    if (!requestId || requestId.length > 256 || hasForbiddenNotificationChars(requestId, { allowNewlines: false }) || !toolName) return undefined;
    const input = object(frame.toolInput);
    const rawTarget = input.command ?? input.file_path ?? input.path ?? input.url ?? input.query ?? input.description;
    const target = sanitizeMobilePushLabel(rawTarget, 180);
    const message = sanitizeMobilePushLabel(frame.message, 160);
    const rawToolCallId = nonempty(frame.toolCallId);
    const toolCallId = rawToolCallId && rawToolCallId.length <= 256 && !hasForbiddenNotificationChars(rawToolCallId, { allowNewlines: false })
      ? rawToolCallId
      : undefined;
    return {
      requestId,
      toolName,
      ...(message ? { message } : {}),
      ...(target ? { target } : {}),
      ...(toolCallId ? { toolCallId } : {}),
    };
  }
  private async sendActiveSessionInteractions(
    peer: Peer,
    sessionId: string,
    owner: MobileEngineOwner,
    call: (channel: typeof MOBILE_DISPATCH_CHANNELS[number], payload: Json) => Promise<Json>,
    current: () => boolean,
  ): Promise<void> {
    if (this.deps.catalogVisible?.(sessionId) === false) return;
    for (const kind of ['permission', 'elicit'] as const) {
      const cards = await call((kind + ':pending') as 'permission:pending' | 'elicit:pending', { sessionId }).catch(() => []);
      if (!current()) return;
      if (Array.isArray(cards)) {
        for (const card of cards) {
          const frame = this.pendingFrame(object(card), owner, kind);
          if (frame) this.sendPeer(peer, { ...frame, suppressNotification: true });
        }
      }
    }
    const pendingQuestions = await call('question:pending', { sessionId }).catch(() => []);
    if (!current()) return;
    const questionSnapshot = followQuestions(pendingQuestions, sessionId, []);
    for (const interaction of questionSnapshot.interactions) {
      this.sendPeer(peer, { ...interaction, suppressNotification: true });
    }
    for (const item of questionSnapshot.questions) {
      const row = object(item), requestId = nonempty(row.requestId), turnId = nonempty(row.turnId);
      if (requestId) this.questions.set(`${turnId ?? ''}:${requestId}`, { owner, sessionId });
      this.sendPeer(peer, { type: 'engine_event', event: { ...row, type: 'question_requested', sessionId, suppressNotification: true } });
    }
    const goalSnap = object(await call('goal:get', { sessionId }).catch(() => ({})));
    if (!current()) return;
    if (goalSnap.goal && typeof goalSnap.goal === 'object') {
      this.sendPeer(peer, { type: 'engine_event', event: { ...goalSnap, type: 'goal_updated', sessionId, suppressNotification: true } });
    }
  }
  private publishInteraction(card: JsonObject, owner: MobileEngineOwner, kind: InteractionKind): void {
    const run = this.run; if (!run) return;
    const cardSessionId = nonempty(card.sessionId);
    if (cardSessionId && this.deps.catalogVisible?.(cardSessionId) === false) return;
    const frame = this.pendingFrame(card, owner, kind); if (!frame) return;
    const sessionId = nonempty(frame.sessionId);
    const pushKind: MobilePushKind = kind === 'permission' ? 'permission' : 'elicitation';
    const suppressNotification = Boolean(sessionId && this.shouldSuppressPushNotice(sessionId, pushKind));
    const outgoing = suppressNotification ? { ...frame, suppressNotification: true } : frame;
    // Unconditional: a peer following another session must still see this session's approval
    // request, or the desktop turn waits on an answer no phone screen can show. The phone
    // deduplicates by requestId, so a later follow replay cannot double the card.
    this.broadcast(run, outgoing, sessionId ?? undefined, () => true, true);
    if (sessionId) {
      this.taskStreams.publish(sessionId, outgoing);
      const permissionPreview = kind === 'permission' ? this.permissionPushPreview(frame) : undefined;
      this.publishPushNotice(sessionId, pushKind, string(frame.requestId), false, permissionPreview ? { permissionPreview } : undefined);
    }
  }
}
