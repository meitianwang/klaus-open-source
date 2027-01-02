import { requireInterruptConfirmation } from '../sessions/turn-interrupt';
import { autoUpdater, BrowserWindow, clipboard, ClipboardItem, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, protocol, safeStorage, screen, session, shell, systemPreferences, Tray, webContents, type App, type WebContents } from 'electron';
import { VoiceChatPresentationRuntime } from './voice-chat-presentation';
import {
  CompanionFallbackSpeechCoordinator,
  applyCompanionVoiceSettingsToTargets,
  isCompanionVoiceReplyEnabled,
  toggleCompanionVoiceReplyFromOverlay,
} from './companion-voice-sync';
import { shouldSuppressCompanionNativeReplyText } from './companion-guide-layers';
import { createPowerSaveRuntime } from './power-save-runtime';
import { createDisplayMetricsCoordinator } from './display-metrics';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createSystemPathOpener } from './system-path-opener.js';
import { setTimeout as delay } from 'node:timers/promises';
import { AppshotRuntime, appshotCaptureApplication, registerAppshotHandlers } from './appshot-runtime';
import { appshotContextText } from '../../contracts/appshot-context';
import { allowsEmptyApiKeyForCustomEndpoint } from '../../contracts/network-proxy-settings';
import { affectsDiffSummary } from '../../contracts/git-changes';
import type { PetAppshotContext } from '../../contracts/desktop-pet-composer';
import { PetActivityStore } from '../pets/activity-store';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, resolve } from 'node:path';
import { configRootFrom } from '../services/config-root';
import { CloudRegionStore } from '../services/cloud-region';
import { systemRegionLocaleSignals } from '../../shared/cloud-region';
import { currentDesktopEdition, desktopEngineEnvironment, publicDesktopDistribution } from '../services/desktop-edition';
import { migrateLegacyInternationalKeychain } from './legacy-international-migration';
import { ImageActions } from '../services/image-actions';
import { registerImageHandlers } from '../ipc/handlers/images';
import { SHOW_WIDGET_TOOL_SPEC, WidgetService } from '../services/widgets';
import { isSpecialLocalPath } from '../services/windows-file-target';
import { string, type JsonObject } from '../services/service-types';
import { readLastTurnChanges, readLastTurnFromHistory } from '../services/last-turn-changes';
import { EngineManager } from '../engine/manager';
import { SessionService } from '../sessions/service';
import { createDesktopUpdater } from '../updater/runtime';
import { PendingUpdateInstallConfirmations } from '../updater/confirm-requests';
import {
  armProcessExitWatchdog,
  DEFAULT_FORCED_EXIT_MS,
  DEFAULT_UPDATE_CRON_GRACE_MS,
  DEFAULT_UPDATE_DRAIN_DEADLINE_MS,
  DEFAULT_UPDATE_EDITOR_FLUSH_MS,
  runOrderedUpdateDrain,
  stopWindowsGitFsMonitors,
  UpdateQuitState,
  waitForCronBeforeUpdate,
  withShutdownDeadline,
} from '../updater/quit-state';
import type { UpdateStatus } from '../updater/service';
import { UPDATER_AUTO_DOWNLOAD_KEY, isUpdaterAutoDownloadEnabled } from '../../shared/updater-preferences';
import {
  NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY,
  isBotTaskSessionDuplicateNotificationEnabled,
  shouldSuppressBotRoutedSessionCompletion,
} from '../../shared/notification-preferences';
import { ActiveTurnRecoveryStore } from '../sessions/active-turn-store';
import { ResumeLedger } from '../sessions/resume-ledger';
import { StartupRecoveryCoordinator } from '../sessions/resume-recovery';
import { registerUpdaterHandlers } from '../ipc/handlers/updater';
import { RetiredPrivateSessions } from '../services/retired-private-sessions';
import { registerThreadTools, ThreadToolsService, withThreadToolsGate, type ThreadToolContext } from '../services/thread-tools';
import { createSidebarOrganizationController } from '../services/sidebar-organization';
import { RemoteThreadClient } from '../services/remote-thread-client';
import { resolveTrustedRelayOrigin } from '../services/relay-endpoint';
import { conversationContextBlock } from '../services/conversation-mention';
import { deviceContextBlock } from '../services/device-mention';
import { ensureProfileScopedDeviceSeed, MobileSettingsStore, readDefaultMobileDeviceName } from '../services/mobile/settings';
import { createThreadWaitSignals } from '../services/thread-wait-signals';
import {
  buildCompanionRealtimeInstructions,
  buildCompanionScreenSessionContext,
  CompanionScreenRollingMemory,
  companionClockContext,
  companionThinkingLevelForSpeed,
  resolveSessionAuth,
  threadToolsEnabled,
} from '../services/session-init';
import { shouldCaptureCompanionFirstFrame } from '../services/computer-use/connector';
import { WorkspaceDependenciesManager } from '../services/workspace-dependencies';
import { createWorkspaceDependencySettingsService } from '../services/workspace-dependency-settings';
import { WORKSPACE_DEPENDENCIES_ENABLED_KEY } from '../../contracts/workspace-dependency-settings';
import { registerWorkspaceDependencyTool, workspaceDependencyNote } from '../services/workspace-dependency-tools';
import { ModelFeatureSettings } from '../services/model-features';
import { MediaGenerationService, registerMediaGenerationTools } from '../services/media-generation/service';
import { ImageFailureLog } from '../services/media-generation/image-failures';
import { createWorkbuddyMediaFacade, createQwenworkNativeMediaFacade, createAntigravityMediaFacade, createTraeMediaFacade } from '../services/media-generation/native-facade';
import { createCursorMediaFacade } from '../services/media-generation/cursor-facade';
import { createQoderMediaFacade } from '../services/media-generation/qoder-facade';
import { createMinimaxMediaFacade } from '../services/media-generation/minimax-facade';
import { createBailianMediaFacade } from '../services/media-generation/bailian-facade';
import { isBotNotificationPolicy } from '../../shared/bots';
import { KLAUS_CONTROL_CHANNELS, KlausControlService, productContextNote, registerKlausControlTools } from '../services/klaus-control';
import { registerChannelHandlers } from '../ipc/handlers/channels';
import { registerWechatPairingHandlers } from '../ipc/handlers/wechat-pairing';
import { registerWhatsAppPairingHandlers } from '../ipc/handlers/whatsapp-pairing';
import { NativeWhatsAppTransport, type WhatsAppNativeFactory } from '../native/whatsapp';
import { registerDiscordAccessHandlers } from '../ipc/handlers/discord-access';
import { registerPermissionRuleHandlers } from '../ipc/handlers/permission-rules';
import { ChannelTurns } from '../services/channels/turns';
import { wechatAdapter } from '../services/channels/wechat';
import { telegramAdapter } from '../services/channels/telegram';
import { wecomAdapter } from '../services/channels/wecom';
import { qqAdapter } from '../services/channels/qq';
import { dingtalkAdapter } from '../services/channels/dingtalk';
import { feishuAdapter } from '../services/channels/feishu';
import { discordAdapter, type DiscordTransportOptions } from '../services/channels/discord';
import type { ChannelService } from '../services/channels/service';
import type { ChannelAdapterFactory, ChannelId } from '../services/channels/types';
import { combineHostCapabilities, refreshIdleHostCapabilities, type HostCapabilityBinding } from '../sessions/host-capabilities';
import { registerMcpConfigurationHandlers } from '../ipc/handlers/mcp-configuration';
import type { McpConfigurationService } from '../services/mcp/configuration';
import { registerMcpBuiltinHandlers } from '../ipc/handlers/mcp-builtins';
import { McpBuiltinService } from '../services/mcp/builtins';
import { McpDiagnosticsService } from '../services/mcp/diagnostics';
import { registerMcpDeviceHandlers } from '../ipc/handlers/mcp-device';
import { McpDeviceService, resolveMcpDeviceClientId } from '../services/mcp/device';
import { registerDreamHandlers } from '../ipc/handlers/dream';
import { DreamService } from '../services/dream';
import { MemorySnapshotService } from '../services/memory-snapshots';
import { registerUsageHandlers } from '../ipc/handlers/usage';
import { createMobileRuntime, mobileEngineOwner } from './mobile-runtime';
import { RemoteExecutionHost } from '../services/remote-execution-host';
import { SIDEBAR_UNREAD_SESSIONS_KEY, parseSidebarUnreadSessions, serializeSidebarUnreadSessions } from '../../shared/sidebar-preferences';
import { CompanionTurnDslStream, stripCompanionActionDsl } from '../services/computer-use/companion-stream-dsl';
import { CompanionTurnLatencyTracker } from '../services/computer-use/companion-turn-latency';
import { createConnectorsRuntime } from './connectors-runtime';
import { MOBILE_DISPATCH_CHANNELS, type MobileBridgeService } from '../services/mobile/service';
import { claudeUsageCacheKey, readAntigravityUsageCacheKey, UsageService } from '../services/usage';
import {
  applySessionOrchestrationSelection,
  applySessionRuntimePolicy,
  applySessionThinkingSelection,
  applySessionUltraSelection,
  bindSessionWorkdir,
  pinSessionModel,
  modelSource,
  readSessionModel,
  setSessionModel,
  storedSessionSource,
} from '../services/session-store';
import {
  resolveModelVisionCapability,
  type CustomModelCapabilityRow,
  type SameSourceCatalogModel,
} from '../services/computer-use/fast-track';
import { EngineSettings } from '../services/engine-settings';
import { resolveExplicitModelSelectionWithThinking } from '../services/model-tier-catalog';
import { registerTeamCollaborationHandlers } from '../ipc/handlers/team-collaboration';
import { FeatureGatesService } from '../services/feature-gates';
import { registerFeatureGateHandlers } from '../ipc/handlers/feature-gates';
import { OnboardingGuideService } from '../services/onboarding-guide';
import { registerOnboardingGuideHandlers } from '../ipc/handlers/onboarding-guide';
import type { TeamCollaborationService } from '../services/team-collaboration';
import { bindCollaborationModel } from '../services/team-collaboration/model';
import { registerExternalAgentImportHandlers } from '../ipc/handlers/external-agent-import';
import { ExternalAgentImportService } from '../external-agent-import/service';
import { registerFeedbackHandlers } from '../ipc/handlers/feedback';
import { FeedbackService } from '../feedback/service';
import { createFeedbackWindowAdapter } from '../feedback/window';
import { HostState } from '../services/host-state';
import { ChatEventForwarder, SessionEventPump } from '../sessions/events';
import { RoleTable, type Json } from '../ipc/contract';
import { ChannelRegistry, IpcHandlerError } from '../ipc/registry';
import { IpcRouter } from '../ipc/router';
import { PushBroadcaster, RendererReadyLatch, pushEventName, pushPayload } from '../ipc/push';
import { HOST_CHANNELS, WindowRoleRegistry, WebContentsPushTransport, handleWindowOp, attributeCaller, type WindowOp } from '../ipc/binding';
import { acquireRuntimeInvoke } from '../ipc/runtime-dispatcher';
import { FriendsService, FRIEND_TOOL_SPECS, FRIEND_TASK_ONLY_TOOL_NAMES, FRIEND_OWNER_WAIT_MS, withFriendToolsGate } from '../services/friends';
import { friendSessionScope, forgetFriendSession, friendsEnabled } from '../services/friend-session-scope';
import { registerFriendsHandlers } from '../ipc/handlers/friends';
import { BOT_MANAGE_ITEM_TOOL_SPEC, BotsService, SEND_MESSAGE_TO_BOT_TOOL_SPEC, withBotToolsGate } from '../services/bots';
import { BOT_SUGGEST_NEXT_STEP_TOOL_SPEC } from '../services/bot-look-around';
import { BOT_FOLLOWUP_CHECK_TOOL_SPEC, BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC } from '../services/bots/followup-checks';
import {
  BOT_MUTE_PROACTIVE_WATCH_TOOL_SPEC,
  BOT_REPORT_PROACTIVE_WATCH_TOOL_SPEC,
} from '../services/bots/proactive-watch';
import { registerBotsHandlers } from '../ipc/handlers/bots';
import { registerSessionHandlers } from '../ipc/handlers/sessions';
import { registerSessionQueryHandlers } from '../ipc/handlers/session-queries';
import { registerAgentTaskHandlers } from '../ipc/handlers/agent-tasks';
import { AgentTaskService } from '../services/agent-tasks';
import { registerSettingsHandlers } from '../ipc/handlers/settings';
import { registerRuntimeWindowsSandboxHandlers } from '../ipc/handlers/runtime-windows-sandbox';
import { WindowsSandboxSetup } from '../services/windows-sandbox-setup';
import { registerKeymapHandlers } from '../ipc/handlers/keymap';
import { KeymapService, keymapFilePath } from '../services/keymap-service';
import { KeybindingRegistry, platformOf, menuAccelerators, effectiveKeybindings, findHandoffCommand } from '../../contracts/keybindings';
import { SIDEBAR_PROJECT_ORDER_CHANGED_KEY } from '../../contracts/sidebar-collapse';
import { KLAUS_COMMANDS, FIND_COMMAND_ID } from '../../contracts/keybindings-commands';
import { nativeMenuLabels, nativeMenuUsesChinese } from './native-menu-labels';
import { applicationMenuTemplate } from './application-menu';
import { INITIAL_NATIVE_MENU_STATE, parseNativeMenuState, type NativeMenuState } from '../../contracts/native-menu-state';
import { DesktopMenuDiagnostics } from './menu-diagnostics';
import { NativeContentFind } from './native-content-find';
import { registerComposerHandlers } from '../ipc/handlers/composer';
import { storedPermissionMode, finishPermissionDefaultMigration } from '../services/runtime-policy';
import { WindowsRuntimePolicyProjection, isNativeLocalWindows } from '../services/windows-runtime-policy';
import { registerComposerPredictionHandlers } from '../ipc/handlers/composer-predictions';
import { ComposerPredictions, COMPOSER_PREDICTIONS_ENABLED_KEY } from '../services/composer-predictions';
import { registerDraftPolishHandlers } from '../ipc/handlers/draft-polish';
import { DraftPolishService } from '../services/draft-polish';
import { registerAuthHandlers } from '../ipc/handlers/auth';
import { readStoredGeminiApiKey } from '../services/gemini-api-key-store';
import { SessionConfiguration } from '../sessions/configuration';
import { AcknowledgedPush } from '../ipc/delivery';
import { RendererSubscriptions } from '../ipc/subscriptions';
import { object, payload, requiredString } from '../ipc/arguments';
import { computerUseHelperPath, engineBinDir, manualPath, pipProducerPath, recordingHelperPath, resourceRoot } from '../paths';
import { resolveFixtureEngineBinary } from '../engine/fixture-binary';
import { appUrl, serveFrontend } from './protocol';
import { createArtifactWindow, createMainWindow, createQuickInputWindow, createRecorderWindow, createPetWindow, createVoiceChatWindow } from './windows';
import { ClosedWindowStore, WindowRestoreCoordinator } from './window-restore';
import {
  sanitizeWindowRendererStateReport,
  type ClosedWindowSnapshot,
  type ReopenClosedActionResult,
} from '../../contracts/window-restore';
import { DesktopPetRuntime } from './desktop-pet';
import { ScreenRtc } from './screen-rtc';
import {
  createEngineGeminiLiveTransport,
  hasLocalVertexAdcOrOAuth,
  ScreenGeminiLive,
} from './screen-gemini-live';
import { ScreenQwenOmni } from './screen-qwen-omni';
import type { ScreenRealtimeSession } from './screen-realtime-session';
import type { CompanionVoiceSpeakerTarget } from './companion-voice-sync';
import { VoiceReview } from './screen-voice-review';
import { NativeCompanionVoice, NATIVE_VOICE_OWNER } from './native-companion-voice';
import { DesktopPetRealtime, registerCompanionRealtimeHandlers, registerPetRealtimeHandlers, shouldPreemptDelegatedVoiceTurn, type ActiveDelegatedVoiceTurn } from '../pets/realtime';
import { registerVoiceChatHandlers } from '../ipc/handlers/voice-chat';
import { type PetRealtimeOptions } from '../../contracts/desktop-pet-voice';
import {
  petVoiceTarget,
  petRealtimeSourceOptions,
  resolveSameSourceRealtimeProvider,
  resolveScreenRealtimeTier0Route,
  type ScreenRealtimeCustomProviderSnapshot,
  type ScreenRealtimeGeminiSourceSnapshot,
  type ScreenRealtimeTier0Protocol,
  type ScreenRealtimeTier0Route,
} from '../pets/realtime-source';
import { PetVoiceOwners } from '../pets/voice-owners';
import { DesktopPetActivity } from '../pets/activity';
import { RUNNING_SUMMARY_TOOL_SPEC, runningSummaryAvailable, runningSummaryContextNote, runningSummaryResult, withRunningSummaryGate } from '../pets/tools';
import { registerDesktopPetHandlers } from '../ipc/handlers/desktop-pet';
import { beginNativePetWindowDrag, observeNativePetOutsideClicks, observePetOutsideClicks } from './pet-pointer';
import { PetComposer, PetComposerPreparationError, registerPetComposerHandlers } from '../pets/composer';
import { DesktopPetResponder } from '../pets/respond';
import { BUILT_IN_PETS } from '../../contracts/desktop-pet-builtins';
import { QuickInputRuntime, type QuickInputPositionOffset } from './quick-input';
import { QuickInputDelivery, type QuickInputSubmission } from './quick-input-delivery';
import { DesktopShortcuts, borrowConflictingShortcut, restoreBorrowedShortcuts, type ShortcutState } from './shortcuts';
import { PermissionCompanionOverlay, resolveMacTccBundleId } from './permission-companion-overlay';
import { ClipboardFiles, type FileClipboardItem } from '../services/clipboard-files';
import { SystemPermissions } from '../services/system-permissions';
import {
  buildTccRelaunchArgs,
  consumeTccRestartState,
  hasAfterTccRestartFlag,
  saveTccRestartState,
} from '../services/tcc-restart-recovery';
import { nativeSystemPermissionProbes } from '../native/system-permissions';
import { registerAuxiliaryHandlers } from '../ipc/handlers/auxiliary';
import { DesktopLog, monitorHostResponsiveness } from './log';
import { MobileDiagnosticLog, MobileDiagnosticsSwitch } from '../services/mobile/diagnostic-log';
import { NativeNotifications, NotificationAuthorization } from './notifications';
import { DesktopNotifications, type DesktopNotice } from '../services/notifications';
import { StartupResources } from './startup-resources';
import { configureSystemTrust } from './system-trust';
import { configureSystemProxy } from './system-proxy';
import { NetworkProxyService } from '../services/network-proxy';
import { stageLegacyUiState } from './legacy-ui-state';
import { parseDeepLink } from './deep-links';
import { isTrustedAppUrl } from './trusted-origin';
import { cameraLeaseHeld, dropCameraLease, grantCameraLease, releaseCameraLease } from './camera-lease';
import { createNativeRuntime } from './native-runtime';
import { createSshRuntime, type SshIdentity } from './ssh-runtime';
import { SshFileService } from '../services/ssh-files';
import { registerRemoteWorkspaceTools } from '../services/remote-tools';
import { createMcpRuntime } from './mcp-runtime';
import { initializeModelTierMapping } from '../services/model-tier-settings';
import { createVoiceRuntime, voiceModelAccess } from './voice-runtime';
import { createPipRuntime } from './pip-runtime';
import { createComputerUseRuntime } from './computer-use-runtime';
import { ComputerHistoryService } from '../services/computer-history/service';
import { COMPUTER_HISTORY_TOOL_SPEC, executeReadComputerHistory, withComputerHistoryToolGate } from '../services/computer-history/tools';
import { registerComputerHistorySettingsHandlers } from '../ipc/handlers/computer-history';
import { ManagedComputerUsePolicyReader } from '../services/computer-use/managed-policy';
import { lockedScreenRefusal } from '../services/computer-use/locked-screen-gate';
import { discoverFriendApps } from '../services/friend-apps';
import type { RecordingCommand } from '../services/recording/helper';
import { PIP_PREFERENCES_KEY } from '../services/pip';
import type { VoiceOptions } from '../services/voice/service';
import { NativeSubscriptionCredentials } from '../native/credentials';
import { BrowserManager } from '../browser/manager';
import { PendingBrowserPermissions } from '../browser/permission-requests';
import { PendingBrowserSecretFills } from '../browser/secret-fill';
import { BrowserAccessController } from '../browser/access';
import { AnnotationSessionManager } from '../browser/annotation-session';
import { RunPreview, RUN_PREVIEW_TOOL_SPEC } from '../browser/run-preview';
import { SiteOpener } from '../browser/site-open';
import { BrowserMcpServer } from '../browser/mcp';
import { registerBrowserHandlers } from '../ipc/handlers/browser';
import { BrowserDataManagement } from '../browser/data-management';
import { BrowserTabMentionService } from '../browser/tab-mentions';
import { BrowserPreferences } from '../services/browser-preferences';
import { registerCronSettingsHandlers } from '../ipc/handlers/cron';
import { registerWorkspaceHandlers } from '../ipc/handlers/workspaces';
import { registerFileHandlers } from '../ipc/handlers/files';
import { registerEndResourceHandlers } from '../ipc/handlers/end-resources';
import { EndResourceOpener } from '../services/end-resource-open';
import { registerDocumentHandlers } from '../ipc/handlers/documents';
import { pathInside, WorkspaceStore } from '../services/workspaces';
import type { FileService } from '../services/files';
import { MediaFiles, MEDIA_SCHEME } from '../services/media-files';
import { createConversationMediaLifecycle, createConversationMediaScope } from '../services/media-scope';
import { registerGitHandlers } from '../ipc/handlers/git';
import { registerDeviceProjectHandlers } from '../ipc/handlers/device-projects';
import { registerWorktreeHandlers } from '../ipc/handlers/worktrees';
import { registerStorageHandlers } from '../ipc/handlers/storage';
import { WorktreeStorageService } from '../services/worktree-storage';
import type { StorageChatsChanged } from '../../contracts/storage-settings';
import { DeviceStorageService, type SessionStorageMeta } from '../services/device-storage';
import { CronStore } from '../services/cron-store';
import { deleteCronTaskWithSessions, type CronCleanupDeps } from '../services/cron-cleanup';
import { CronRuntime } from '../services/cron-runtime';
import { CRON_TOOL_SPECS, executeCronTool } from '../services/cron-tools';
import { backfillCronAutomationSessionMetadata } from '../services/cron-metadata';
import { DynamicTools, HOST_DEFERRED_TOOL_NAMESPACES } from '../sessions/dynamic-tools';
import type { WindowsProfileResult } from './windows-profile';
import { registerFileExtensionHandlers } from '../ipc/handlers/extensions';
import { FileExtensionService } from '../services/extensions/management';
import { SkillWatcher, type SkillWatchSubscription } from '../services/extensions/skill-watcher';
import { registerSkillHandlers } from '../ipc/handlers/skills';
import { registerSkillMarketHandlers } from '../ipc/handlers/skills-market';
import { SkillMarketService, resolveSkillMarketEndpoint } from '../skills-market/service';
import { registerAgentMarketHandlers } from '../ipc/handlers/agents-market';
import { AgentMarketService } from '../agents-market/service';
import { registerPluginMarketplaceHandlers } from '../ipc/handlers/plugin-marketplaces';
import { PluginMarketplaceService } from '../services/extensions/marketplaces';
import { OfficialPluginsService } from '../services/extensions/official-plugins';
import { registerHookStyleHandlers } from '../ipc/handlers/hooks-styles';
import { registerInstructionsHandlers } from '../ipc/handlers/instructions';
import { HooksTrustState } from '../services/extensions/hooks-state';
import type { HookStyleService } from '../services/extensions/hooks-styles';
import { registerPluginHandlers, registerRuntimeViewHandlers } from '../ipc/handlers/plugins';
import type { PluginProgressEvent, PluginService } from '../services/extensions/plugins';
import { requestAcknowledged } from '../engine/acknowledged';
import { AttachmentService } from '../services/attachments';
import { PastedTextService } from '../services/pasted-text';
import { registerAttachmentHandlers } from '../ipc/handlers/attachments';
import { CanvasService } from '../canvas/service';
import { PrototypeService } from '../prototype/service';
import { VideoEditingService } from '../video-editing/service';
import { PptService } from '../ppt/service';
import { DesignService } from '../design/service';
import { PhotoEditingService } from '../photo-editing/service';
import { MotionGraphicsService } from '../motion-graphics/service';
import { EquityResearchService } from '../equity-research/service';
import { NovelStudioService } from '../novel-studio/service';
import { ComposerEditCommands } from './composer-edit-commands';
import { createOwnedEditMenu } from './owned-edit-menu';
import { installTextContextMenu } from './text-context-menu';
import { ImageZoomCommands, type ImageZoomCommand, type ImageZoomTarget } from './image-zoom-commands';
import { CursorDiagnostics } from '../services/cursor-diagnostics';
import { SessionArtifactPaths, recordArtifactPathsFromChatEvent, recordArtifactPathsFromHistory, recordUserAttachmentPaths } from '../services/artifact-paths';
import { DigramService } from '../digram/service';
import { restoreLegacyDiagramCards } from '../digram/history';
import { Model3DService } from '../model3d/service';
import { registerModel3DHandlers } from '../ipc/handlers/model3d';
import { registerCanvasHandlers } from '../ipc/handlers/canvas';
import { registerPrototypeHandlers } from '../ipc/handlers/prototype';
import { registerVideoEditingHandlers } from '../ipc/handlers/video-editing';
import { registerPptHandlers } from '../ipc/handlers/ppt';
import { registerDesignHandlers } from '../ipc/handlers/design';
import { registerPhotoEditingHandlers } from '../ipc/handlers/photo-editing';
import { registerMotionGraphicsHandlers } from '../ipc/handlers/motion-graphics';
import { registerEquityResearchHandlers } from '../ipc/handlers/equity-research';
import { registerNovelStudioHandlers } from '../ipc/handlers/novel-studio';
import { registerDigramHandlers } from '../ipc/handlers/digram';
import { isFailure, kvGet, kvSet, kvSnapshot } from '../services/settings';
import { klausAuthStatus, readStoredAuth } from '../services/auth';
import { RemoteDesktopClient } from '../services/remote-desktop-client';
import { registerRemoteDesktopHandlers } from '../ipc/handlers/remote-desktop';
import { attachRemoteNativeLifecycle } from './remote-native-lifecycle';

export interface DesktopRuntime {
  window: BrowserWindow;
  registry: ChannelRegistry;
  sessions: SessionService;
  engine: EngineManager;
  deliver(senderId: number, channel: string, value: Json): Promise<void>;
  nativeCounts(): { searches: number; ptys: number };
  browser: BrowserManager;
  canvas: CanvasService;
  prototype: PrototypeService;
  videoEditing: VideoEditingService;
  ppt: PptService;
  design: DesignService;
  photoEditing: PhotoEditingService;
  motionGraphics: MotionGraphicsService;
  equityResearch: EquityResearchService;
  novelStudio: NovelStudioService;
  digram: DigramService;
  model3d: Model3DService;
  show(): void;
  openMainWindow(): Promise<BrowserWindow>;
  reopenClosedTarget(options?: { senderId?: number; preferBrowserTab?: boolean; conversationId?: string }): Promise<ReopenClosedActionResult>;
  closedWindowStore: ClosedWindowStore;
  focusedMainWindow(): BrowserWindow;
  runMainWindowCommand(commandId: string): void;
  showQuickInput(): Promise<{ ok: boolean; error?: string }>;
  openDeepLink(url: string): void;
  openSystemPaths(paths: readonly string[]): void;
  prepareUpdate(): Promise<void>;
  shutdown(options?: { deferUpdaterDispose?: boolean }): Promise<void>;
  finishDeferredUpdaterQuit(options?: { install?: boolean }): Promise<void>;
}

import { buildLoginItemSettings, shouldStartHidden } from './login-item';
export { buildLoginItemSettings, shouldStartHidden };

/** Compose one application. The production entry and GUI integration tests share this. */
export async function createDesktopRuntime(app: App, options: { show?: boolean; tray?: boolean; quitState?: UpdateQuitState; beforeUpdateHandoff?: () => Promise<void>; nativeFixtureAddonPath?: string; engineFixtureBinary?: string; notificationFixture?: { show(notice: DesktopNotice): void; focused?: () => boolean }; windowsProfile?: WindowsProfileResult; sshIdentity?: SshIdentity; externalImportHome?: string; browserImportRoots?: readonly import('../../contracts/browser-import').BrowserSourceRoot[]; browserSecretCipher?: import('../../contracts/browser-credentials').BrowserSecretCipher; externalAuthHomeDir?: string; chooseWorkdir?: () => Promise<string | null>; mcpDeviceBaseUrl?: string; restartAfterWipeLocal?: () => void; chooseSessionExportPath?: (defaultPath: string) => Promise<string | undefined>; chooseSpecExportPath?: (name: string) => Promise<string | undefined>; openMcpAuthorizationUrl?: (url: string) => Promise<void>; voiceFixture?: Pick<VoiceOptions, 'speechCommand' | 'micPermission'>; recordingFixtureCommand?: RecordingCommand; readClipboardFiles?: () => Promise<readonly FileClipboardItem[]>; channelTransports?: Partial<Record<ChannelId, ChannelAdapterFactory>>; wechatPairingFetch?: typeof fetch; whatsappNativeFactory?: WhatsAppNativeFactory; discordTransport?: Omit<DiscordTransportOptions, 'access'> } = {}): Promise<DesktopRuntime> {
  const quitState = options.quitState ?? new UpdateQuitState();
  const invokeLease = acquireRuntimeInvoke(ipcMain);
  const early = new StartupResources();
  early.add(() => invokeLease.dispose());
  let fullShutdown: (() => Promise<void>) | undefined;
  try {
  const served = serveFrontend();
  early.add(() => served.close());
  if (served.missing) throw new Error(`Frontend is not built: ${served.root}`);
  const edition = currentDesktopEdition();
  const configRoot = configRootFrom();
  // Isolated development launches share this machine with the installed application.
  // The machine-derived device identity would let both instances register one server
  // device row and overwrite each other's authorization token on every relay
  // registration, failing friend requests of whichever instance did not register
  // last. Seed a profile-scoped device identity before any friend or relay call
  // derives one. instance-identity.ts already rejected invalid fixture combinations
  // before this runtime was constructed, so the environment marks a validated launch.
  const profileScopedDevice = !app.isPackaged && process.env.KLAUS_TEST === '1'
    && /^ai\.klaus\.instance-fixture\.[a-zA-Z0-9_-]{1,40}$/.test(process.env.KLAUS_INSTANCE_FIXTURE_ID ?? '')
    ? ensureProfileScopedDeviceSeed(configRoot) : false;
  const engineExecutable = resolveFixtureEngineBinary({
    stagedBinary: join(engineBinDir(), process.platform === 'win32' ? 'klaus-agent-stdio.exe' : 'klaus-agent-stdio'),
    fixtureBinary: options.engineFixtureBinary, testMode: process.env.KLAUS_TEST === '1', packaged: app.isPackaged,
  });
  const nativeMenuStates = new Map<number, NativeMenuState>();
  let menusInitialized = false;
  const log = new DesktopLog(configRoot);
  early.add(() => log.close());
  const cursorLog = new DesktopLog(configRoot, 'cursor-diagnostics.log');
  const cursorDiagnostics = new CursorDiagnostics(cursorLog);
  early.add(() => cursorLog.close());
  void cursorDiagnostics.captureBuild(resourceRoot(), engineExecutable, app.getVersion());
  const stopResponsivenessMonitor = monitorHostResponsiveness(log, { powerMonitor });
  early.add(stopResponsivenessMonitor);
  try { log.write('system-trust', JSON.stringify({ additionalIssuers: configureSystemTrust() })); }
  catch { log.write('system-trust', 'System certificate lookup failed; retaining the existing certificate authorities'); }
  void configureSystemProxy(process.platform, line => log.write('system-proxy', line))
    .then(result => { if (!result.applied) log.write('system-proxy', 'no system proxy applied'); })
    .catch(error => log.write('system-proxy', error instanceof Error ? error.message : String(error)));
  let networkProxy: NetworkProxyService | undefined;
  let accountReady = false;
  const subscriptionFetch = (url: string, init: RequestInit): Promise<Response> =>
    networkProxy
      ? networkProxy.subscriptionFetch(url, init)
      : session.defaultSession.fetch(url, { ...init, credentials: 'omit' });
  const workspaceSkillRoot = join(resourceRoot(), 'workspace-skills');
  const workspaceDependencies = new WorkspaceDependenciesManager({
    rootDir: join(configRoot, 'workspace-runtime'), resourcesDir: join(resourceRoot(), 'workspace-runtime'),
    logPath: join(configRoot, 'workspace-runtime.log'),
    fetch: (input, init) => session.defaultSession.fetch(String(input), { ...init, credentials: 'omit' }),
  });
  early.add(() => workspaceDependencies.close());
  const workspaceDependencySettings = createWorkspaceDependencySettingsService(workspaceDependencies, {
    configRoot,
    notify: () => emit('app:preferences-changed', { key: WORKSPACE_DEPENDENCIES_ENABLED_KEY }),
  });
  if (options.windowsProfile) {
    const { status, keyError, backupDirectory, warning } = options.windowsProfile;
    log.write('windows-profile', JSON.stringify({ status, keyError, backupDirectory, warning }));
  }
  const roles = RoleTable.load();
  const windows = new WindowRoleRegistry();
  const subscriptions = new RendererSubscriptions();
  early.add(() => subscriptions.close());
  const delivery = new AcknowledgedPush({
    send: (id, packet) => {
      const contents = webContents.fromId(id), role = windows.roleOf(id);
      if (!contents || contents.isDestroyed() || !role || !isTrustedAppUrl(contents.mainFrame.url)
        || !roles.mayListen(role, packet.event.slice(4))) return false;
      contents.send(HOST_CHANNELS.delivery, packet);
      return true;
    },
  });
  early.add(() => delivery.close());
  const acknowledge = (event: Electron.IpcMainEvent, raw: unknown): void => {
    const caller = attributeCaller(event, windows.resolver()), value = object(raw);
    if (caller.ok && typeof value?.deliveryId === 'string' && typeof value.ok === 'boolean') {
      delivery.acknowledge(caller.identity.senderId, value.deliveryId, value.ok);
    }
  };
  ipcMain.on(HOST_CHANNELS.deliveryAck, acknowledge);
  early.add(() => { ipcMain.removeListener(HOST_CHANNELS.deliveryAck, acknowledge); });
  let onListenerStateChanged: ((senderId: number, role: string, channel: string, active: boolean) => void) | undefined;
  const listenerState = (event: Electron.IpcMainEvent, raw: unknown): void => {
    const caller = attributeCaller(event, windows.resolver()), value = object(raw);
    if (caller.ok && typeof value?.channel === 'string' && typeof value.active === 'boolean'
      && roles.mayListen(caller.identity.role, value.channel)) {
      subscriptions.set(caller.identity.senderId, value.channel, value.active);
      onListenerStateChanged?.(caller.identity.senderId, caller.identity.role, value.channel, value.active);
    }
  };
  ipcMain.on(HOST_CHANNELS.listenerState, listenerState);
  early.add(() => { ipcMain.removeListener(HOST_CHANNELS.listenerState, listenerState); });
  const broadcaster = new PushBroadcaster(
    new WebContentsPushTransport(id => webContents.fromId(id) ?? undefined),
    new RendererReadyLatch(), (role, channel) => roles.mayListen(role, channel),
    new Set(roles.coldStartDeferred()),
  );
  const emit = (channel: string, value: Json): void => {
    if (channel === 'app:preferences-changed') {
      const key = object(value)?.key;
      if (key === 'power' || key === 'cron' || key === 'cron.keep_awake' || typeof key === 'string' && key.startsWith('power.')) powerRuntime?.changed();
    }
    broadcaster.emit(channel, value);
    mobile?.acceptDesktopPush(channel, [value]);
    notifications?.input(channel, value);
    petActivity?.input(channel, value);
    bots?.observePushChannel(channel, value);
    if (mobile && channel === 'app:preferences-changed') mobile.notePreferencesChanged(string(object(value)?.key));
    if (channel === 'app:preferences-changed' && object(value)?.key === SIDEBAR_UNREAD_SESSIONS_KEY) {
      const unreadRaw = kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, configRoot);
      const unreadSessionIds = !isFailure(unreadRaw) ? parseSidebarUnreadSessions(unreadRaw) : [];
      emit('session:unread-changed', { unreadSessionIds });
    }
    if (mobile && channel === 'permission:request') {
      const owner = mobileEngineOwner(sessions); if (owner) mobile.publishPermissionRequest(object(value) ?? {}, owner);
    }
    if (mobile && channel === 'elicit:request') {
      const owner = mobileEngineOwner(sessions); if (owner) mobile.publishElicitationRequest(object(value) ?? {}, owner);
    }
    // Independent channels the chat event stream never carries; the phone needs them to show
    // goal state, background processes and the engine reconnect badge.
    if (mobile && (channel === 'goal:updated' || channel === 'background-process:changed' || channel === 'engine:status'
      || channel === 'question:requested' || channel === 'question:resolved' || channel === 'planning:updated'
      || channel === 'planning-input:requested' || channel === 'planning-input:resolved' || channel === 'session:recovery-changed')) {
      const owner = mobileEngineOwner(sessions);
      const type = channel === 'goal:updated' ? 'goal_updated' : channel === 'background-process:changed' ? 'background_process_changed'
        : channel === 'question:requested' ? 'question_requested' : channel === 'question:resolved' ? 'question_resolved'
        : channel === 'planning:updated' ? 'planning_updated' : channel === 'planning-input:requested' ? 'planning_input_requested'
        : channel === 'planning-input:resolved' ? 'planning_input_resolved'
        : channel === 'session:recovery-changed' ? 'recovery_changed' : 'engine_status';
      if (owner) mobile.publishDesktopStateEvent(type, object(value) ?? {}, owner);
    }
  };
  let mobile: MobileBridgeService | undefined;
  let remoteDesktop: RemoteDesktopClient | undefined;
  let powerRuntime: ReturnType<typeof createPowerSaveRuntime> | undefined;
  const powerSuppressedConversations = new Set<string>();
  let notifications: DesktopNotifications | undefined;
  let desktopPet: DesktopPetRuntime | undefined;
  let petActivity: DesktopPetActivity | undefined;
  let petLanguage: string = edition.defaultLanguage || 'en';
  let petComposer: PetComposer | undefined;
  let petRealtime: DesktopPetRealtime | undefined;
  let chatRealtime: DesktopPetRealtime | undefined;
  let companionRealtime: DesktopPetRealtime | undefined;
  let nativeVoice: NativeCompanionVoice | undefined;
  let screenRtc: ScreenRtc | undefined;
  let screenGeminiLive: ScreenGeminiLive | undefined;
  let screenQwenOmni: ScreenQwenOmni | undefined;
  const screenRealtimeSessions = new Map<ScreenRealtimeTier0Protocol, ScreenRealtimeSession>();
  const anyScreenRealtimeActive = (): boolean => {
    for (const session of screenRealtimeSessions.values()) {
      if (session.active) return true;
    }
    return false;
  };
  const anyScreenRealtimeBusy = (): boolean => {
    for (const session of screenRealtimeSessions.values()) {
      if (session.busy) return true;
    }
    return false;
  };
  let screenGeneration = 0;
  let lastCompanionHotkeyHandledAtMs = 0;
  // 0x100bdac64: shutdown invalidates the slot, ordinary stop does not.
  const stopScreenRtc = () => {
    ++screenGeneration;
    companionFallbackSpeech.stop();
    for (const session of screenRealtimeSessions.values()) session.stop();
    computerUse?.clearCompanionGuides();
  };
  const stopActiveScreenCall = () => {
    ++screenGeneration;
    companionFallbackSpeech.stop();
    for (const session of screenRealtimeSessions.values()) session.stopActive();
  };
  let voicePresentation: VoiceChatPresentationRuntime | undefined;
  let chatVoiceOwnerId: number | undefined;
  let chatVoiceRequestId: string | undefined;
  let chatVoiceTargetSessionId: string | undefined;
  let chatVoiceReservedGeneration = 0;
  let chatVoiceBackgroundThrottling = true;
  let petForegroundApplication: string | undefined;
  let appshotRuntime: AppshotRuntime | undefined;
  const petMainConversations = new Map<number, string>();
  let petRealtimeProviderId: string | undefined;
  let invalidateCompanionRealtimeOptions = (): void => {};
  let reconnectActiveCompanionRealtimeForVoiceChange = async (): Promise<void> => {};
  let refreshCustomModelCacheRef: (() => void) | undefined;
  let notificationAuthorization: NotificationAuthorization | undefined;
  let cronRuntime: CronRuntime | undefined;
  let channelTurns: ChannelTurns | undefined;
  let teamCollaboration: TeamCollaborationService | undefined;
  let featureGates: FeatureGatesService | undefined;
  let onboardingGuide: OnboardingGuideService | undefined;
  let cronMetadataBackfill: Promise<void> = Promise.resolve();
  let pip: ReturnType<typeof createPipRuntime> | undefined;
  let computerUse: Awaited<ReturnType<typeof createComputerUseRuntime>> | undefined;
  let computerHistory: ComputerHistoryService | undefined;
  let connectors: ReturnType<typeof createConnectorsRuntime> | undefined;
  let dynamicTools: DynamicTools | undefined;
  let friends: FriendsService | undefined;
  let bots: BotsService | undefined;
  let dream: DreamService | undefined;
  let memorySnapshots: MemorySnapshotService | undefined;
  const cronStore = new CronStore(configRoot);
  const pendingSelfArchives = new Set<string>();
  // Paths this conversation touched or the user selected, so the viewer can SHOW
  // them even when they sit outside the session's roots. Filled from the engine's
  // own events here and re-filled from a projected history on reopen; consulted
  // by the media scope and the artifact preview. See services/artifact-paths.ts.
  // The media channel re-checks scope with the REAL path, so a record must carry
  // both spellings or a file under a symlinked directory (/tmp on macOS) would be
  // admitted at grant time and refused at serve time — a blank image with no error.
  const artifactPaths = new SessionArtifactPaths({
    canonicalize: path => realpathSync(path), publishedImageRoot: join(configRoot, 'artifacts'), configRoot,
  });
  const hydratedPreviewSessions = new Set<string>();
  const rawBotDuplicateNotificationPref = (): string | undefined => {
    const rawSetting = kvGet(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, configRoot);
    return isFailure(rawSetting) ? undefined : (rawSetting ?? undefined);
  };
  const shouldSuppressBotRoutedCompletion = (
    sessionId: string,
    turnId?: string | null,
    failed = false,
  ): boolean => {
    const dupPref = rawBotDuplicateNotificationPref();
    if (bots) {
      return bots.shouldSuppressDesktopOutcome(sessionId, turnId, failed, dupPref);
    }
    return shouldSuppressBotRoutedSessionCompletion(false, dupPref);
  };
  const companionAssistantReplyBuffer = new Map<string, string>();
  const COMPANION_REPLY_BUFFER_MAX_CHARS = 4000;
  const companionScreenMemory = new CompanionScreenRollingMemory();
  const companionLatencyTracker = new CompanionTurnLatencyTracker(configRoot);
  const formatLocalClockMinute = (now: Date): string => {
    const pad = (n: number) => String(n).padStart(2, '0');
    const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const offsetMin = -now.getTimezoneOffset();
    const sign = offsetMin >= 0 ? '+' : '-';
    const absOff = Math.abs(offsetMin);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || `UTC${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`;
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} (${weekdays[now.getDay()]}) ${pad(now.getHours())}:${pad(now.getMinutes())} (${tz})`;
  };
  const companionDslStreams = new Map<string, { turnKey: string; stream: CompanionTurnDslStream }>();
  const drainingCompanionResponses = new Map<string, string>();
  const applyCompanionReplyText = (text: string, sid?: string): void => {
    const isCompanionSession = Boolean(
      sid && (sessions?.isScreenCompanion(sid) || computerUse?.isCompanionSession(sid)),
    );
    const companionActive = isCompanionSession
      || anyScreenRealtimeActive()
      || computerUse?.controlState().mode === 'control-companion';
    if (shouldSuppressCompanionNativeReplyText({ text, isCompanionSession, companionActive })) {
      quickInputRef?.setNativeReplyText('');
      return;
    }
    quickInputRef?.setNativeReplyText(text);
  };
  const companionFallbackSpeech = new CompanionFallbackSpeechCoordinator({
    isScreenRealtimeActive: () => anyScreenRealtimeActive(),
    isCloudRealtimeActive: () => Boolean(companionRealtime?.reserved() || nativeVoice?.hasActiveRealtimeCall()),
  });
  const cancelCompanionResponse = (sid: string): void => {
    const response = companionDslStreams.get(sid);
    const key = response?.turnKey ?? drainingCompanionResponses.get(sid);
    response?.stream.cancel();
    if (key) computerUse?.streamingDslExecutor.cancelResponse(key, 'turn_replaced');
    companionDslStreams.delete(sid);
    drainingCompanionResponses.delete(sid);
    companionAssistantReplyBuffer.delete(sid);
    companionFallbackSpeech.onTurnInterrupted(sid);
  };
  const ensureCompanionDslStream = (sid: string, turnId?: string): { turnKey: string; stream: CompanionTurnDslStream } => {
    const existing = companionDslStreams.get(sid);
    if (existing) return existing;
    const turnKey = turnId || `companion-turn-${Date.now()}`;
    const stream = new CompanionTurnDslStream({
      onProseDelta: delta => {
        if (!delta) return;
        const prev = companionAssistantReplyBuffer.get(sid) ?? '';
        const next = prev.length >= COMPANION_REPLY_BUFFER_MAX_CHARS
          ? prev
          : `${prev}${delta}`.slice(0, COMPANION_REPLY_BUFFER_MAX_CHARS);
        companionAssistantReplyBuffer.set(sid, next);
        applyCompanionReplyText(next, sid);
      },
      onDslLine: line => {
        computerUse?.handleRealtimeDslEvent(sid, {
          type: 'response.output_text.delta',
          responseId: turnKey,
          delta: `${line}\n`,
        });
      },
      onDslComplete: () => {
        computerUse?.handleRealtimeDslEvent(sid, {
          type: 'response.completed',
          responseId: turnKey,
        });
      },
    });
    const entry = { turnKey, stream };
    companionDslStreams.set(sid, entry);
    return entry;
  };
  let summaryCache: ReturnType<typeof registerGitHandlers> | undefined;
  const chat = new ChatEventForwarder(emit, events => {
    const isCompanionEvent = (event: unknown): boolean => {
      const sid = object(event)?.sessionId;
      return typeof sid === 'string' && Boolean(sessions?.isScreenCompanion(sid));
    };
    const nonCompanionEvents = events.filter(event => !isCompanionEvent(event));
    const deferredTerminals = new Set<string>();
    for (const event of events) {
      recordArtifactPathsFromChatEvent(artifactPaths, event);
      if (!isCompanionEvent(event) || !quickInputRef) continue;
      const value = object(event);
      const sid = typeof value?.sessionId === 'string' ? value.sessionId : '';
      if (!sid) continue;
      const turnId = typeof value?.turnId === 'string' && value.turnId ? value.turnId : undefined;
      const started = value?.type === 'turn_started' || (value?.type === 'session_runtime_status' && value.status === 'active');
      if (value?.type === 'user_message' || started) {
        if (!turnId || companionDslStreams.get(sid)?.turnKey !== turnId) cancelCompanionResponse(sid);
        companionFallbackSpeech.onTurnStarted(sid);
        quickInputRef.setNativeReplyText('');
        if (started) {
          ensureCompanionDslStream(sid, turnId);
        }
      } else if (value?.type === 'text_delta' && typeof value.text === 'string' && value.text.length > 0) {
        ensureCompanionDslStream(sid, turnId).stream.pushDelta(value.text);
      } else if (value?.type === 'message_complete') {
        const text = typeof value.text === 'string' ? stripCompanionActionDsl(value.text).trim() : '';
        if (text) {
          const bounded = text.slice(0, COMPANION_REPLY_BUFFER_MAX_CHARS);
          companionAssistantReplyBuffer.set(sid, bounded);
          applyCompanionReplyText(bounded, sid);
          companionFallbackSpeech.onAssistantReply(sid, bounded, false);
        }
      } else if (value?.type === 'api_error' && typeof value.message === 'string' && value.message.trim()) {
        applyCompanionReplyText(value.message.trim(), sid);
        if (value.terminal === true) {
          const activeStream = companionDslStreams.get(sid);
          if (activeStream) {
            activeStream.stream.cancel();
            companionDslStreams.delete(sid);
            computerUse?.preemptPendingActions(sid, activeStream.turnKey, { notifyEngine: false });
          }
          companionAssistantReplyBuffer.delete(sid);
          companionFallbackSpeech.onTurnInterrupted(sid);
          companionLatencyTracker.finishTurn(sid, 'error');
        }
      } else if (value?.type === 'done' || value?.type === 'interrupted') {
        const activeStream = companionDslStreams.get(sid);
        if (value.type === 'done') {
          const summary = activeStream?.stream.complete();
          companionDslStreams.delete(sid);
          if (computerUse && activeStream && summary?.dslLineCount) {
            // Keep the owning session, Esc watcher and quota guard until the last
            // confirmed native operation settles, even when the model ends first.
            const key = activeStream.turnKey;
            const pending = computerUse.streamingDslExecutor.waitForResponse(key);
            drainingCompanionResponses.set(sid, key);
            deferredTerminals.add(sid);
            void companionLatencyTracker.modelCompleted(sid, pending);
            void pending.then(metrics => {
              if (drainingCompanionResponses.get(sid) !== key) return;
              drainingCompanionResponses.delete(sid);
              if (metrics.records.some(r => r.status === 'error' || r.status === 'denied')) {
                applyCompanionReplyText((setting('language') || app.getLocale()).startsWith('zh')
                  ? '操作未完成，请检查当前窗口或确认请求。' : 'Action not completed. Check the active window or confirmation request.', sid);
              }
              computerUse?.observe([event]);
            });
          } else {
            void companionLatencyTracker.modelCompleted(sid);
          }
        } else {
          cancelCompanionResponse(sid);
          companionLatencyTracker.finishTurn(sid, 'cancelled');
        }
        const finalText = stripCompanionActionDsl(companionAssistantReplyBuffer.get(sid) ?? '').trim();
        companionAssistantReplyBuffer.delete(sid);
        if (finalText) {
          companionScreenMemory.recordAssistantReply(sid, finalText);
          applyCompanionReplyText(finalText, sid);
          if (value.type === 'done') {
            companionFallbackSpeech.onAssistantReply(sid, finalText, true);
          }
        } else if (value.type === 'done') {
          companionFallbackSpeech.onAssistantReply(sid, '', true);
        }
      }
    }
    for (const event of nonCompanionEvents) {
      const value = object(event);
      if (typeof value?.sessionId === 'string' && affectsDiffSummary(value)) {
        const paths: string[] = [];
        if (Array.isArray(value.events)) for (const change of value.events) {
          const path = object(change)?.path;
          if (typeof path === 'string') paths.push(path);
        }
        summaryCache?.invalidateSummary(value.sessionId, paths);
      }
      const terminal = value?.type === 'done' || value?.type === 'interrupted' || value?.type === 'api_error' && value.terminal === true;
      if (terminal && typeof value?.sessionId === 'string' && typeof value.turnId === 'string') {
        // The owner prepares live predictions even when another chat is visible.
        const targetWindow = sessionMainWindow(value.sessionId);
        if (!targetWindow.isDestroyed() && !targetWindow.webContents.isDestroyed()) {
          void composerPredictions?.predict(value.sessionId, value.turnId, 'live', targetWindow.webContents.id).catch(error => log.write('prediction-live', String(error)));
        }
      }
    }
    if (nonCompanionEvents.length > 0) {
      notifications?.observeChat(nonCompanionEvents);
      petActivity?.observeChat(nonCompanionEvents);
      petComposer?.observeChat(nonCompanionEvents);
      cronRuntime?.observeChat(nonCompanionEvents);
      dream?.observeChat(nonCompanionEvents);
      bots?.observeChatEvents(nonCompanionEvents);
    }
    const selfArchivingDoneSessions = new Set<string>();
    if (pendingSelfArchives.size > 0) {
      for (const event of events) {
        const value = object(event);
        const sid = typeof value?.sessionId === 'string' ? value.sessionId : '';
        if (!sid || !pendingSelfArchives.has(sid)) continue;
        const terminal = value?.type === 'done' || value?.type === 'interrupted' || (value?.type === 'api_error' && value.terminal === true);
        if (!terminal) continue;
        pendingSelfArchives.delete(sid);
        if (value?.type === 'done') {
          selfArchivingDoneSessions.add(sid);
          setImmediate(() => {
            void sessions.setArchived(sid, true).then(res => {
              if (object(res)?.ok === true) emitStorageChatsChanged({ kind: 'archived', sessionIds: [sid] });
            }).catch(error => log.write('self-archive', String(error)));
          });
        }
      }
    }
    const projectedEvents = events.map(event => {
      const value = object(event);
      if (!value) return event;
      const isCompletionOutcome = value.type === 'done' || (value.type === 'api_error' && value.terminal === true);
      if (!isCompletionOutcome || typeof value.sessionId !== 'string' || !value.sessionId) return event;
      const turnId = typeof value.turnId === 'string' ? value.turnId : undefined;
      const failed = value.type === 'api_error';
      if (
        !cronRuntime?.suppressCompletion(value.sessionId, failed, turnId)
        && !sessions?.isScreenCompanion(value.sessionId)
        && !bots?.isCatalogHiddenSession(value.sessionId)
        && !(bots
          ? bots.shouldStampEventSuppressNotification(value.sessionId, turnId, failed, rawBotDuplicateNotificationPref())
          : shouldSuppressBotRoutedCompletion(value.sessionId, turnId, failed))
        && !(value.type === 'done' && selfArchivingDoneSessions.has(value.sessionId))
      ) return event;
      return { ...value, suppressNotification: true };
    });
    const nonCompanionProjected = projectedEvents.filter(event => !isCompanionEvent(event));
    if (mobile && nonCompanionProjected.length > 0) { const owner = mobileEngineOwner(sessions); if (owner) for (const event of nonCompanionProjected) mobile.publishEngineEvent(object(event) ?? {}, owner); }
    computerUse?.observe(projectedEvents.filter(event => {
      const row = object(event);
      return !(row?.type === 'done' && typeof row.sessionId === 'string' && deferredTerminals.has(row.sessionId));
    }));
    try { if (nonCompanionProjected.length > 0) pip?.observe(nonCompanionProjected); } catch (error) { log.write('pip-events', String(error)); }
    return nonCompanionProjected;
  });
  const push = (channel: string, value?: Json): void => {
    if (channel === 'chat:event' && value !== undefined) chat.enqueue([value]);
    else { broadcaster.emit(channel, value); mobile?.acceptDesktopPush(channel, [value ?? null]); }
  };
  early.add(() => chat.close());
  // Menu items live outside the status payload, so the application menu rebuilds
  // when the Check-for-Updates item changes label or enabled state. Transfer
  // progress arrives several times a second and never changes either, so only a
  // state transition rebuilds the menu; every push still reaches the renderer.
  const updaterStatusForMenu: UpdateStatus[] = [];
  let updaterMenuState = '';
  const readAutoDownloadUpdates = (): boolean => {
    const value = kvGet(UPDATER_AUTO_DOWNLOAD_KEY, configRoot);
    return isUpdaterAutoDownloadEnabled(!isFailure(value) ? value : undefined);
  };
  let confirmBeforeInstall: ((version: string, signal: AbortSignal) => Promise<boolean>) | undefined;
  let clearAbortedInstallState: (() => void) | undefined;
  const initialRegionStore = new CloudRegionStore({
    configRoot,
    edition,
    localeSignals: () => ({ ...systemRegionLocaleSignals(), locale: app.getLocale() }),
  });
  const updater = await createDesktopUpdater({ app, autoUpdater, resourcesRoot: resourceRoot(), configRoot, edition,
    initialRegion: initialRegionStore.region(),
    autoDownload: readAutoDownloadUpdates,
    confirmInstall: (version, signal) => confirmBeforeInstall ? confirmBeforeInstall(version, signal) : Promise.resolve(true),
    emit: status => {
      updaterStatusForMenu[0] = status;
      const menuState = `${status.supported ? '1' : '0'}:${status.state}`;
      if (menuState !== updaterMenuState) { updaterMenuState = menuState; refreshMenus(); }
      push('updater:status', { ...status });
    },
    log: message => log.write('updater', message),
    prepareToQuit: () => prepareUpdate(),
    installationFailedAfterPrepare: (error, staged) => {
      log.write('updater-handoff-failed', String(error));
      const reason = error instanceof Error ? error.message : String(error);
      if (!closing) {
        clearAbortedInstallState?.();
        setImmediate(() => {
          show();
          dialog.showErrorBox('Klaus could not finish updating', staged
            ? `${reason}\n\nThe update is staged and will finish the next time Klaus quits.`
            : reason);
        });
        return;
      }
      dialog.showErrorBox('Klaus could not finish updating', staged
        ? 'The update is staged, but Klaus could not finish closing all work. Reopen Klaus to finish updating.'
        : 'The update could not start. Reopen Klaus and try again.');
      setImmediate(() => app.quit());
    } });
  early.add(() => updater.dispose());
  const engine = new EngineManager(app.getVersion());
  early.add(() => engine.shutdownAll());
  const skillWatches = new Map<string, SkillWatchSubscription>();
  const state = new HostState({ log: (kind, detail) => log.write(kind, detail), onDrop: id => {
    const registration = skillWatches.get(id);
    skillWatches.delete(id);
    void registration?.dispose().catch(error => log.write('skill-watch-release', String(error)));
  } });
  const isReportTurn = (id: string) => state.runningSubmissionId(id)?.startsWith('delegation-report-') === true;
  const unattended = (id: string) => isReportTurn(id) || cronRuntime?.isRunSession(id) === true || bots?.isFollowupCheckSession(id) === true || bots?.isProactiveWatchSession(id) === true || bots?.isTidyUpSession(id) === true;
  // Scheduled reports recover from their run receipts. A generic continuation
  // would restart the Bot chat without its per-turn tool restriction.
  const resumableSessions = () => state.runningSessions().filter(id => !isReportTurn(id) && !bots?.isTidyUpSession(id) && !state.inInterruptWindow(id));
  // Restart recovery: SQLite `active_chat_turns` + `updater.resume_state_v1`
  // survive update restarts, normal quits, abrupt watchdog exits, and crashes,
  // while `ResumeLedger` keeps unconfirmed recovery candidates durable until
  // the user chooses which sessions to resume or keep paused.
  const activeTurnStore = new ActiveTurnRecoveryStore(configRoot, {
    log: message => log.write('active-turn-store', message),
  });
  const startupTurnCandidates = activeTurnStore.takeStartupCandidates();
  const resumeLedger = new ResumeLedger(ResumeLedger.path(configRoot), message => log.write('resume-ledger', message));
  await resumeLedger.initialize();
  if (startupTurnCandidates.allIds.length > 0) {
    await resumeLedger.seedStartupIds(startupTurnCandidates.allIds);
  }
  state.onTurnRunningChange = () => {
    for (const id of state.runningSessions()) {
      if (!state.inInterruptWindow(id)) activeTurnStore.clearUserStopped(id);
    }
    const running = resumableSessions();
    activeTurnStore.syncRunningSessions(running);
    resumeLedger.set(running);
    powerRuntime?.changed();
  };
  early.add(() => resumeLedger.flush());
  const resourceDirs = [resourceRoot()];
  let sessions: SessionService;
  let composer: ReturnType<typeof registerComposerHandlers> | undefined;
  let composerPredictions: ComposerPredictions | undefined;
  const predictionRunningSessions = new Set<string>();
  let channels: ChannelService;
  let browserMcp: BrowserMcpServer;
  let runPreview: RunPreview | undefined;
  let digram: DigramService;
  let model3d: Model3DService;
  let prototype: PrototypeService;
  let videoEditing: VideoEditingService;
  let ppt: PptService;
  let design: DesignService;
  let photoEditing: PhotoEditingService;
  let motionGraphics: MotionGraphicsService;
  let equityResearch: EquityResearchService;
  let novelStudio: NovelStudioService;
  let digramEnabled = false;
  let mcp: McpConfigurationService;
  let mcpRuntime: ReturnType<typeof createMcpRuntime> | undefined;
  let agentTasks: AgentTaskService | undefined;
  let mediaGeneration: MediaGenerationService | undefined;
  let mcpRevision = 0;
  const readHostConfiguration = async (): Promise<Record<string, Json>> => {
    const values = object(object(await sessions.request('config/read', {}))?.values);
    if (!values) throw new IpcHandlerError('INVALID_ENGINE_RESPONSE', 'The engine returned no host configuration');
    return values;
  };
  // Installed digram plugin directory, whichever record owns it: the official
  // marketplace install after migration, the bundled record on older profiles.
  let digramPluginPath: string | undefined;
  // model3d ships only through the official marketplace and is NOT default-on:
  // the user installs the plugin to get the 3D tools and panel. Unlike the
  // Blender version this replaced there is no runtime download — the WASM kernel
  // ships in the package — so enablement is the only gate.
  let model3dPluginPath: string | undefined;
  let model3dEnabled = false;
  let prototypePluginPath: string | undefined;
  let prototypeEnabled = false;
  let videoEditingPluginPath: string | undefined;
  let videoEditingEnabled = false;
  let pptPluginPath: string | undefined;
  let pptEnabled = false;
  let designPluginPath: string | undefined;
  let designEnabled = false;
  let photoEditingPluginPath: string | undefined;
  let photoEditingEnabled = false;
  let motionGraphicsPluginPath: string | undefined;
  let equityResearchPluginPath: string | undefined;
  let novelStudioPluginPath: string | undefined;
  let motionGraphicsEnabled = false;
  let equityResearchEnabled = false;
  let novelStudioEnabled = false;
  const refreshDigramEnabled = async (snapshot?: Record<string, Json>): Promise<void> => {
    const values = snapshot ?? await readHostConfiguration();
    const plugins = object(values?.plugins) ?? {};
    const installed = object(plugins['digram@klaus-official']) ?? {};
    const legacy = object(plugins['digram@builtin']) ?? {};
    const active = Object.keys(installed).length ? installed : legacy;
    digramPluginPath = typeof active.installPath === 'string' ? active.installPath : undefined;
    digramEnabled = digramPluginPath !== undefined && active.enabled !== false;
    const model3d = object(plugins['model3d@klaus-official']) ?? {};
    model3dPluginPath = typeof model3d.installPath === 'string' ? model3d.installPath : undefined;
    model3dEnabled = model3dPluginPath !== undefined && model3d.enabled !== false;
    const prototype = object(plugins['prototype-studio@klaus-official']) ?? {};
    prototypePluginPath = typeof prototype.installPath === 'string' ? prototype.installPath : undefined;
    prototypeEnabled = prototypePluginPath !== undefined && prototype.enabled !== false
      && existsSync(join(prototypePluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
    const video = object(plugins['video-editing@klaus-official']) ?? {};
    videoEditingPluginPath = typeof video.installPath === 'string' ? video.installPath : undefined;
    videoEditingEnabled = videoEditingPluginPath !== undefined && video.enabled !== false
      && existsSync(join(videoEditingPluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
    const ppt = object(plugins['ppt@klaus-official']) ?? {};
    pptPluginPath = typeof ppt.installPath === 'string' ? ppt.installPath : undefined;
    pptEnabled = pptPluginPath !== undefined && ppt.enabled !== false
      && existsSync(join(pptPluginPath, 'runtime', 'runtime-manifest.json'));
    const des = object(plugins['design@klaus-official']) ?? {};
    designPluginPath = typeof des.installPath === 'string' ? des.installPath : undefined;
    designEnabled = designPluginPath !== undefined && des.enabled !== false
      && existsSync(join(designPluginPath, 'runtime', 'runtime-manifest.json'));
    const photo = object(plugins['photo-editing@klaus-official']) ?? {};
    photoEditingPluginPath = typeof photo.installPath === 'string' ? photo.installPath : undefined;
    photoEditingEnabled = photoEditingPluginPath !== undefined && photo.enabled !== false
      && existsSync(join(photoEditingPluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
    const motion = object(plugins['motion-graphics@klaus-official']) ?? {};
    motionGraphicsPluginPath = typeof motion.installPath === 'string' ? motion.installPath : undefined;
    motionGraphicsEnabled = motionGraphicsPluginPath !== undefined && motion.enabled !== false
      && existsSync(join(motionGraphicsPluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
    const equity = object(plugins['equity-research@klaus-official']) ?? {};
    equityResearchPluginPath = typeof equity.installPath === 'string' ? equity.installPath : undefined;
    equityResearchEnabled = equityResearchPluginPath !== undefined && equity.enabled !== false
      && existsSync(join(equityResearchPluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
    const novel = object(plugins['novel-studio@klaus-official']) ?? {};
    novelStudioPluginPath = typeof novel.installPath === 'string' ? novel.installPath : undefined;
    novelStudioEnabled = novelStudioPluginPath !== undefined && novel.enabled !== false
      && existsSync(join(novelStudioPluginPath, 'runtime', 'dist', 'runtime-manifest.json'));
  };
  let hooksStyles: HookStyleService;
  let plugins: PluginService;
  let pluginRestartRequired = false;
  const runtimePolicyProjection = new WindowsRuntimePolicyProjection({
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    isNativeLocal: id => isNativeLocalWindows(process.platform, id, sessionId => workspaces.remoteBinding(sessionId)),
    log: (kind, detail) => log.write(kind, detail),
  });
  const modelSourceStatus = async (source: string) => source === 'subscription' ? account.subscriptions.claudeStatus()
    : source === 'codex' ? account.codexStatus()
      : source === 'gemini' ? account.subscriptions.geminiStatus()
        : request(`${source}/status`, {});
  networkProxy = new NetworkProxyService({
    configRoot,
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    sourceStatus: modelSourceStatus,
    browserSessions: () => (browser ? [browser.getSession()] : []),
    log: (kind, detail) => log.write(kind, detail),
  });
  const configuration = new SessionConfiguration({
    modelSourceStatus,
    state, configRoot, runtimePolicyProjection, request: (method, params) => sessions.request(method, params),
    publishInference: (id, origin) => sessions.publishInferenceChanges(id, origin),
    updateRuntimeConfig: (id, update) => sessions.updateRuntimeConfig(id, update),
    settleBypassedApprovals: id => sessions.settleBypassedApprovals(id),
    log: (kind, detail) => log.write(kind, detail),
    isUnattended: unattended,
    refreshModelTiers: () => sessions.refreshModelTiers(),
  });
  let files: FileService | undefined;
  let worktreeStorage: WorktreeStorageService | undefined;
  const worktreeRestores = new Map<string, Promise<void>>();
  const storageArchived = new Set<string>();
  const emitStorageChatsChanged = (event: StorageChatsChanged): void => emit('storage:chats-changed', { kind: event.kind, sessionIds: event.sessionIds });
  function scheduleWorktreeCleanup(): void {
    if (!worktreeStorage) return;
    try { void worktreeStorage.scheduleCleanup().catch(error => log.write('worktree-storage', String(error))); }
    catch (error) { log.write('worktree-storage', String(error)); }
  }
  async function restoreStorageWorkdir(path: string): Promise<void> {
    if (!worktreeStorage) return;
    const pending = [...worktreeRestores].find(([root]) => pathInside(path, root));
    if (pending) { await pending[1]; return; }
    if (existsSync(path)) return;
    for (let candidate = resolve(path); dirname(candidate) !== candidate; candidate = dirname(candidate)) {
      if (!(await worktreeStorage.hasSnapshot(candidate))) continue;
      const existing = worktreeRestores.get(candidate);
      if (existing) { await existing; return; }
      const restoring = worktreeStorage.restore(candidate).then(() => {});
      worktreeRestores.set(candidate, restoring);
      try { await restoring; } finally { worktreeRestores.delete(candidate); }
      return;
    }
  }
  const workspaces = new WorkspaceStore({
    configRoot, push, restoreStorageWorkdir,
    isSessionKnown: id => state.liveSession(id) !== undefined,
    onSessionWorkdirChanged: id => { configuration.markChanged(id); mediaLifecycle.onSessionWorkdirChanged(id); mobile?.noteSessionMetadata(id); },
    pickDirectory: async () => {
      if (options.chooseWorkdir) return options.chooseWorkdir();
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
    pickDirectories: async () => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory', 'createDirectory', 'multiSelections'] });
      return result.canceled ? [] : result.filePaths;
    },
  });
  const hooksTrust = new HooksTrustState(configRoot);
  const extensions = new FileExtensionService({
    workspaces, configRoot, hookTrust: hooksTrust, trashPath: path => shell.trashItem(path),
    bundledSkillRoots: [workspaceSkillRoot],
    pluginCommandSources: () => plugins.catalog.commandSources(),
    resolveCommandSession: async id => { await sessions.threadRow(id); return workspaces.resolveSessionDirectory(id); },
    commandPromptRows: (id, cwd) => resolve(workspaces.resolveSessionDirectory(id)) === resolve(cwd) ? mcpRuntime?.service.promptRows(id) ?? [] : [],
    prepareCommandRefresh: async () => { await sessions.client(); },
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    onChanged: async kind => { configuration.markChanged(); emit('app:preferences-changed', { key: kind }); },
    diagnostic: (path, error) => log.write('extensions', `${path}: ${String(error)}`),
  });
  early.add(() => extensions.close());
  const publishSkillCatalogChange = (): void => {
    emit('skills:changed', {});
    // Session lanes can be busy; filesystem notifications must keep advancing.
    void sessions?.publishSkillChanges().catch(error => log.write('skill-catalog-publication', String(error)));
  };
  const invalidateSkillCatalog = async (): Promise<void> => {
    extensions.discovery.invalidateSkills();
    // A managed write can hold a directory mutation lease. Publication joins
    // the session lane asynchronously; turn admission also awaits this catalog.
    publishSkillCatalogChange();
  };
  const skillWatcher = new SkillWatcher({ configRoot,
    invalidate: () => extensions.discovery.invalidateSkills(),
    onChanged: publishSkillCatalogChange,
    diagnostic: (path, error) => log.write('skill-watch', `${path}: ${String(error)}`),
  });
  await skillWatcher.subscribe([]);
  early.add(() => skillWatcher.close());
  const widgets = new WidgetService(configRoot, id => workspaces.resolveSessionDirectory(id));
  const mediaScope = createConversationMediaScope({
    configRoot,
    prepareSessionMedia: id => sessions.prepareSessionMedia(id),
    resolveSessionDirectory: id => workspaces.resolveSessionDirectory(id),
    extraRoots: id => workspaces.extraRoots(id),
    producedBySession: (path, id) => artifactPaths.has(id, path),
    associatedSessions: id => bots?.associatedMediaSessions(id) ?? [],
  });
  const media = new MediaFiles(mediaScope);
  const mediaLifecycle = createConversationMediaLifecycle(media, {
    dependentSessions: id => bots?.coordinatorSessionsForAssociatedMedia(id) ?? [],
  });
  protocol.handle(MEDIA_SCHEME, async request => await remoteDesktop?.mediaResponse(request) ?? media.respond(request));
  early.add(() => { media.close(); protocol.unhandle(MEDIA_SCHEME); });
  const attachments = new AttachmentService(workspaces);
  early.add(() => attachments.close());
  const pastedText = new PastedTextService(workspaces);
  // Finish deletions a previous run marked but did not complete.
  void pastedText.sweep();
  // Wake signals for `wait_threads`: engine activity nudges every active wait to
  // look again, and human input into the CALLER ends its own wait immediately.
  // See thread-wait-signals.ts for why these are two separate signal kinds.
  const threadWaitSignals = createThreadWaitSignals();
  // Assigned once the account service exists (it owns the official store's
  // decryption); the pump fires it when a qwenwork turn dies on auth.
  let qwenworkReadopt: (() => Promise<boolean>) | null = null;
  // The same late binding for WorkBuddy, whose only recovery is also a re-read of
  // the other client's store.
  let workbuddyReadopt: (() => Promise<boolean>) | null = null;
  let cursorReadopt: (() => Promise<boolean>) | null = null;
  const windowsSandboxSetup = new WindowsSandboxSetup({
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    currentGeneration: () => { const current = sessions.engine(); return current && !current.client.isClosed() ? current.generation : undefined; },
    push: emit,
  });
  const events = new SessionEventPump({
    recordAssistantCwd: (id, messageId, cwd) => workspaces.recordAssistantCwd(id, messageId, cwd),
    state, forwarder: chat, emit, configRoot,
    isPrivateThread: id => retiredPrivateSessions.isPrivateThread(id),
    isUnattended: unattended,
    answerAttachments: groups => attachments.answerAttachments(groups),
    currentGeneration: () => sessions.engine()?.generation,
    log: (kind, detail) => log.write(kind, detail),
    onQwenWorkAuthFailed: () => qwenworkReadopt?.(),
    onWorkBuddyAuthFailed: () => workbuddyReadopt?.(),
    onCursorAuthFailed: () => cursorReadopt?.(),
    // Capability reloads defer while a turn runs; settle them when the session
    // goes idle so credentials installed mid-turn reach the live engine without
    // waiting for the next session activation.
    onTurnSettled: async rendererSessionId => {
      const bindings = state.bindings().filter(binding => binding.rendererId === rendererSessionId);
      if (!bindings.length) return;
      await refreshBoundHostCapabilities('turn-settled', bindings);
      emit('mcp:status:updated', { cwd: null });
    },
    resolveMcpElicitation: async (engineId, generation, requestId, response) => {
      const current = sessions.engine();
      if (!current || current.generation !== generation || current.client.isClosed()) throw new Error('The MCP elicitation engine connection changed');
      const terminal = object(await requestAcknowledged(current.client, 'session/resolveMcpElicitation', { sessionId: engineId, requestId, response }, 'mcpElicitationResolved'));
      if (terminal?.requestId !== requestId || terminal.action !== response.action) throw new Error('The engine did not confirm the requested MCP elicitation response');
    },
    observe: (event, generation) => {
      try {
        bots?.observeReportEvent(event, id => state.bindings().find(binding => binding.engineId === id)?.rendererId);
      } catch (error) {
        log.write('scheduled-report', String(error));
      }
      if (event.type === 'productEvent' && event.method === 'turn/started') {
        const params = object(event.params);
        const detail = object(params?.detail);
        const rendererId = state.bindings().find(binding => binding.engineId === string(params?.sessionId))?.rendererId;
        if (rendererId) {
          channelTurns?.noteDirectTurnStarted(rendererId);
          const aliases = [params?.submissionId, params?.turnId, detail?.turnId]
            .filter((value): value is string => typeof value === 'string' && value.trim().length > 0);
          bots?.noteEngineTurnStarted(rendererId, aliases);
        }
      }
      notifications?.observeEngine(event); petActivity?.observeEngine(event); petRealtime?.observeEngine(event); chatRealtime?.observeEngine(event); companionRealtime?.observeEngine(event); screenGeminiLive?.observeEngine(event); screenQwenOmni?.observeEngine(event); cronRuntime?.observeEngine(event); teamCollaboration?.observeEngine(event); dream?.observeEngine(event); memorySnapshots?.receive(event); dynamicTools?.receive(event, generation); threadWaitSignals.engineChanged(event);
    },
  });
  sessions = new SessionService({
    modelSourceStatus,
    manager: engine, state, configRoot, workspaces, extensions: extensions.discovery, clientVersion: app.getVersion(), runtimePolicyProjection,
    onGoalSnapshot: (id, snapshot) => events.publishGoalSnapshot(id, snapshot, true),
    adaptiveTitlesEnabled: () => featureGates?.enabled('adaptiveThreadTitles') ?? false,
    beforeUnarchive: async id => {
      const snapshot = await worktreeStorage?.snapshotForSession(id);
      if (!snapshot) return;
      await restoreStorageWorkdir(snapshot.path);
      if (!workspaces.customWorkdir(id)) {
        const row = await sessions.threadRow(id);
        const workdir = typeof row.workdir === 'string' && pathInside(row.workdir, snapshot.path) ? row.workdir : snapshot.path;
        workspaces.bindSession(id, { workdir, projectRoot: snapshot.repoRoot });
      }
    },
    onActivated: async id => {
      const catalog = state.skillCatalog(id), engineId = state.liveSession(id);
      if (!catalog || !engineId) return;
      const registration = await skillWatcher.subscribe([catalog.cwd, ...workspaces.extraRoots(id)]);
      if (state.liveSession(id) !== engineId) { await registration.dispose(); return; }
      // Close the gap between the startup scan and registration of its watches.
      extensions.discovery.invalidateSkills();
      const previous = skillWatches.get(id);
      skillWatches.set(id, registration);
      await previous?.dispose();
    },
    log: (kind, message) => log.write(kind, message),
    sessionStyles: (cwd, extraRoots, configValues) => hooksStyles.sessionExtensions(cwd, configValues, extraRoots ?? []),
    messageInput: (text, media, types) => attachments.input(text, media, types),
    mediaInputMimeTypes: sessionId => composer ? composer.mediaInputMimeTypes(sessionId) : Promise.resolve([]),
    answerAttachments: groups => attachments.answerAttachments(groups),
    onUserAttachments: (id, metadata) => recordUserAttachmentPaths(artifactPaths, id, metadata),
    deviceContext: async (addresses) => {
      const discovered = await remoteThreads?.discover(AbortSignal.timeout(10_000)).catch(() => null) ?? null;
      if (!discovered) return '';
      return deviceContextBlock(addresses, discovered);
    },
    conversationContext: async (references, currentSessionId) => conversationContextBlock(references, currentSessionId),
    botContext: (references, currentSessionId) => bots ? bots.botReferenceContextBlock(references, currentSessionId) : '',
    botTurnContext: (text, metadata, sessionId) => bots ? bots.resolveTurnRoutingContextForSession(text, metadata, sessionId) : '',
    friendContext: (text, metadata, sessionId) => friends ? friends.composerContext(text, metadata, sessionId) : Promise.resolve(''),
    friendDispatch: (text, metadata, sessionId) => friends ? friends.dispatchComposer(text, metadata, sessionId) : Promise.resolve(false),
    friendAccountId: () => {
      const userId = communicationAccount()?.userId;
      if (!userId) return undefined;
      return accountReady ? account.scopeAccountId(userId) : initialRegionStore.scopeAccountId(userId);
    },
    resolveBotHomeSession: (sessionId, cwd) => bots ? bots.resolveHomeSession(sessionId, cwd) : null,
    isBotCoordinatorSession: sessionId => Boolean(bots?.coordinatorBotForSession(sessionId) || bots?.isLookAroundSession(sessionId) || bots?.isTidyUpSession(sessionId)),
    onReplyCompleted: (sessionId, completedAt) => { bots?.onSessionReplyCompleted(sessionId, completedAt); },
    browserTabContext: (references, currentSessionId) => new BrowserTabMentionService(browserMcp.manager, browserMcp.chrome).context(references, currentSessionId),
    dynamicTools: async (configValues, rendererId) => {
      const definitions = dynamicTools?.definitions() ?? [];
      // Read per session init, not once at startup, so flipping the switch takes
      // effect for the NEXT conversation without restarting the app. Already-open
      // conversations keep the specs they were given — that is what the
      // preference's own "applies the next time the feature runs" wording means,
      // and it is why ThreadToolsService ALSO guards at execution time.
      const isBotCoordinator = Boolean(rendererId && bots?.coordinatorBotForSession(rendererId));
      const isBotAutomation = Boolean(rendererId && bots?.automationBotForSession(rendererId));
      const isBotLookAround = Boolean(rendererId && bots?.isLookAroundSession(rendererId));
      const isBotTidyUp = Boolean(rendererId && bots?.isTidyUpSession(rendererId));
      const isBotFollowupCheck = Boolean(rendererId && bots?.isFollowupCheckSession(rendererId));
      const isBotProactiveWatch = Boolean(rendererId && bots?.isProactiveWatchSession(rendererId));
      if (isBotTidyUp) return [];
      const filtered = withThreadToolsGate(definitions, (threadToolsEnabled(configRoot) || isBotCoordinator || isBotAutomation) && !isBotLookAround && !isBotFollowupCheck && !isBotProactiveWatch);
      // The summary text has exactly one consumer: the pet surface on screen.
      // While that surface is hidden the tool stays out of the session, so no
      // call can be produced for a display nobody sees. Read per session init,
      // like the thread-tools gate above: opening or closing the pet takes
      // effect for the next conversation, and open ones keep their specs.
      const gated = withRunningSummaryGate(filtered, runningSummaryAvailable(desktopPet?.snapshot()));
      // Remote-workspace sessions get only the remote_* tools and local sessions
      // never see them: the same tool name must not mean two filesystems.
      const remoteScoped = rendererId ? workspaces.remoteBinding(rendererId) : null;
      const scoped = gated.filter(spec => string(object(spec)?.name).startsWith('remote_') === (remoteScoped !== null));
      // Friend conversations use the ordinary host tool catalog. Only their
      // task-only reply and access-request tools are added to it. The friends
      // feature switch withdraws the whole family from every catalog; like the
      // gates above it is read per session init, and FriendsService also guards
      // at execution time for conversations already open.
      const isFriendTask = Boolean(rendererId && friendSessionScope(configRoot, rendererId));
      const friendScoped = isFriendTask
        ? scoped
        : scoped.filter(spec => !FRIEND_TASK_ONLY_TOOL_NAMES.has(string(object(spec)?.name)));
      const historyAllowed = remoteScoped === null && !isFriendTask
        && Boolean(computerHistory ? computerHistory.getSettings().enabled : false);
      const botAllowed = remoteScoped === null && !isFriendTask;
      const hasPeerBots = Boolean(bots?.hasTargetablePeerBotForSession(rendererId));
      const gatedCatalog = withBotToolsGate(
        withComputerHistoryToolGate(withFriendToolsGate(friendScoped, friendsEnabled(configRoot)), historyAllowed),
        botAllowed,
        isBotCoordinator,
        isBotLookAround,
        hasPeerBots,
        isBotFollowupCheck,
        isBotProactiveWatch,
      );
      return dynamicTools
        ? dynamicTools.packDefinitions(gatedCatalog, { directNamespaces: isBotCoordinator ? ['threads'] : [] })
        : gatedCatalog;
    },
    productContextNote: rendererId => [productContextNote(), runningSummaryContextNote(runningSummaryAvailable(desktopPet?.snapshot())),
      !workspaces.remoteBinding(rendererId) ? workspaceDependencyNote() : '',
      bots?.contextNoteForSession(rendererId) ?? '',
    ].filter(Boolean).join('\n\n'),
    sessionCommandHooks: rendererId => [
      ...(bots?.coordinatorCommandHooksForSession(rendererId) ?? []),
      ...(bots?.standingRuleCommandHooksForSession(rendererId) ?? []),
    ],
    spawnOptions: () => ({
      command: engineExecutable,
      args: [], env: desktopEngineEnvironment(configRoot),
    }),
    onEvent: (event, generation) => {
      windowsSandboxSetup.receive(event, generation);
      mcpRuntime?.receive(event, generation);
      const current = sessions.engine();
      if (current && !current.client.isClosed() && current.generation === generation && composer?.receiveEngineEvent(event)) {
        const changedSource = composer.changedCatalogSource(event);
        setImmediate(() => {
          if (closing) return;
          void configuration.refreshSubagentModelCatalog().catch(error => log.write('subagent-model-catalog', String(error)));
          if (changedSource) {
            void sessions.retryCatalogModelUpdates(changedSource).catch(error => log.write('catalog-model-update-retry', String(error)));
            bots?.retryFailedWakeups('catalog-changed');
          }
        });
      }
      if (event.type === 'streamClosed') {
        stopScreenRtc();
        computerUse?.connectionLost();
        void nativeVoice?.stop();
        void companionRealtime?.releaseActive().catch(error => log.write('companion-realtime-stream-closed', String(error)));
        void connectors?.connectionLost().catch(error => log.write('connector-disconnected', String(error)));
      }
      events.receive(event, generation);
      for (const binding of state.bindings()) {
        if (state.isWorking(binding.rendererId)) {
          if (!predictionRunningSessions.has(binding.rendererId)) void composerPredictions?.invalidateSession(binding.rendererId);
          predictionRunningSessions.add(binding.rendererId);
        } else predictionRunningSessions.delete(binding.rendererId);
      }
    },
    onAttached: async () => {
      await retiredPrivateSessions.recover().catch(error => log.write('retired-private-session-recovery', String(error)));
      notifications?.resetEngine(); petActivity?.resetEngine();
      // The ONLY clear-event for the titlebar engine badge: a real, handshaken
      // engine connection is what retires a reconnecting/error state, never a
      // timer or a turn boundary.
      emit('engine:status', { status: 'ok' });
      bots?.retryFailedWakeups('engine-attached');
      setImmediate(scheduleWorktreeCleanup);
      setImmediate(() => {
        if (!closing && accountReady) {
          void networkProxy?.syncToEngine().catch(error => log.write('network-proxy', String(error)));
          void account.subscriptions.hydrateGeminiApiKey().catch(error => log.write('gemini-auth', String(error)));
        }
      });
      if (!pluginRestartRequired) return;
      pluginRestartRequired = false;
      emit('app:preferences-changed', { key: 'plugins' });
    },
    onDisconnected: () => {
      predictionRunningSessions.clear();
      void composerPredictions?.invalidateAll();
      stopScreenRtc();
      void nativeVoice?.stop();
      void companionRealtime?.releaseActive().catch(error => log.write('companion-realtime-disconnected', String(error)));
      if (!closing) emit('engine:process-crashed', { detail: 'The engine connection closed unexpectedly. Retry to resume the conversation.' });
    },
    onInterrupted: (id, origin) => {
      notifications?.interrupted(id);
      petActivity?.interrupted(id);
      if (origin === 'user-stop') {
        activeTurnStore.markUserStopped(id);
        resumeLedger.set(resumableSessions());
      }
    },
    isPrivateThread: id => retiredPrivateSessions.isPrivateThread(id),
    isSessionRetirementProtected: id => (chatVoiceRequestId !== undefined && chatVoiceTargetSessionId === id) || mobile?.hasSessionInterest(id) === true,
    onThreadRow: row => {
      notifications?.remember(row); petActivity?.remember(row);
      bots?.invalidateLocalSessionsCache();
      const id = typeof row.id === 'string' ? row.id : '';
      if (id && row.archived === true && !storageArchived.has(id)) { storageArchived.add(id); setImmediate(scheduleWorktreeCleanup); }
      else if (id && row.archived === false) storageArchived.delete(id);
      if (id && row.archived === true) bots?.onSessionArchived(id);
      if (id && row.archived === true && chatVoiceTargetSessionId === id) void stopChatVoiceSession(id).catch(error => log.write('voice-chat-archive', String(error)));
      if (id && typeof row.archived === 'boolean') {
        const previous = powerSuppressedConversations.has(id);
        if (row.archived) powerSuppressedConversations.add(id); else powerSuppressedConversations.delete(id);
        if (previous !== row.archived) powerRuntime?.changed();
      }
    },
    onInput: id => {
      bots?.noteDirectUserTurnStarted(id);
      threadWaitSignals.input(id);
    },
    onTurnContinued: (id, turnAliases) => {
      bots?.noteWorkerContinued(id, { turnAliases });
    },
    pushChatEvents: list => chat.enqueue(list),
    pendingMcpAuthorizations: id => mcpRuntime?.service.listPendingAuthorizations(id) ?? [],
    pendingBotRestrictedRequests: id => bots?.pendingRestrictedRequestsForThread(id) ?? [],
    hostCapabilitiesRevision: () => mcpRevision,
    hostCapabilities: async (id, cwd, configValues, options) => {
      if (bots?.isTidyUpSession(id)) {
        return combineHostCapabilities([], []);
      }
      if (options?.screenCompanion || computerUse?.isCompanionSession(id)) {
        return combineHostCapabilities([], [await computerUse!.hostCapabilities(id, { alwaysLoad: true })]);
      }
      const values = configValues ?? await readHostConfiguration();
      const declarations = await mcp.resolvedServerSet(cwd, values, workspaces.extraRoots(id));
      await refreshDigramEnabled(values);
      for (const skipped of declarations.skipped) if (skipped.reason !== 'disabled') log.write('mcp-declaration', `${skipped.scope}/${skipped.name}: ${skipped.reason}`);
      const connectorCaps = await connectors!.hostCapabilities(id);
      await permissionRules.ensureDefaultConnectorAskRules([
        ...declarations.servers.map(s => string(object(s)?.name)),
        ...(Array.isArray(connectorCaps.mcpServers) ? connectorCaps.mcpServers.map(s => string(object(s)?.name)) : []),
      ]);
      return combineHostCapabilities(declarations.servers, [...await Promise.all([browserMcp.hostCapabilities(id), digram.hostCapabilities(id), model3d.hostCapabilities(id), prototype.hostCapabilities(id), videoEditing.hostCapabilities(id), ppt.hostCapabilities(id), design.hostCapabilities(id), photoEditing.hostCapabilities(id), motionGraphics.hostCapabilities(id), equityResearch.hostCapabilities(id), novelStudio.hostCapabilities(id), computerUse!.hostCapabilities(id)]), connectorCaps]);
    },
    projectHistory: (history, id, scope) => {
      workspaces.restoreAssistantCwds(id, history);
      // Reopening a conversation must not blank images that rendered fine before
      // the reload: the ledger is in-memory, so refill it from the projected
      // history before anything asks the media channel for one of its paths.
      recordArtifactPathsFromHistory(artifactPaths, id, history);
      return restoreLegacyDiagramCards(friends?.projectHistory(history, id, scope) ?? history, id, digram.store);
    },
    providers: {},
    beforeRemoveWorkspace: path => quiesceResources(path),
    onWorkspaceRemoved: path => forgetDirectory(path),
    onDeleted: async (id, options) => {
      cancelCompanionResponse(id);
      companionLatencyTracker.finishTurn(id, 'cancelled');
      workspaces.forgetAssistantCwds(id);
      await chatRealtime?.releaseSession(id);
      await petRealtime?.releaseSession(id);
      await companionRealtime?.releaseSession(id);
      await composerPredictions?.invalidateSession(id);
      if (!options?.preserveFriendScope) { forgetFriendSession(configRoot, id); friends?.forgetConversation(id); }
      notifications?.forget(id); petActivity?.forget(id);
      cronStore.clearBoundSession(id);
      bots?.unregisterAutomationSession(id);
      bots?.onSessionDeleted(id);
      mobile?.forgetSession(id);
      dream?.forget(id); memorySnapshots?.forget(id);
      pip?.service.removeSession(id, true);
      await computerUse?.releaseSession(id);
      await connectors?.releaseSession(id);
      await mediaGeneration?.releaseSession(id);
      events.agentTasks.forget(id);
      files?.stopWatching(id); mediaLifecycle.onSessionDeleted(id); workspaces.forgetSession(id);
      artifactPaths.forget(id);
      hydratedPreviewSessions.delete(id);
      digram.releaseSession(id);
      model3d.releaseSession(id);
      await prototype.releaseSession(id, { deleted: true });
      await videoEditing.releaseSession(id, { deleted: true });
      await ppt.releaseSession(id, { deleted: true });
      await design.releaseSession(id, { deleted: true });
      await photoEditing.releaseSession(id, { deleted: true });
      await motionGraphics.releaseSession(id, { deleted: true });
      await equityResearch.releaseSession(id, { deleted: true });
      await novelStudio.releaseSession(id, { deleted: true });
      runPreview?.releaseSession(id);
      widgets.releaseSession(id);
      await browserMcp.releaseSession(id);
      await agentTasks?.remove(id);
    },
    onLastViewReleased: id => files?.stopWatching(id),
    onClosed: async id => {
      cancelCompanionResponse(id);
      companionLatencyTracker.finishTurn(id, 'cancelled');
      await prototype.releaseSession(id); await videoEditing.releaseSession(id); await ppt.releaseSession(id); await design.releaseSession(id); await photoEditing.releaseSession(id); await motionGraphics.releaseSession(id); await equityResearch.releaseSession(id); await novelStudio.releaseSession(id); dream?.forget(id); memorySnapshots?.forget(id); pip?.service.removeSession(id, false); await computerUse?.releaseSession(id); await connectors?.releaseSession(id); await mediaGeneration?.releaseSession(id); events.agentTasks.forget(id); files?.stopWatching(id); mediaLifecycle.onSessionClosed(id); digram.releaseSession(id); model3d.releaseSession(id); runPreview?.releaseSession(id); widgets.releaseSession(id); await browserMcp.releaseSession(id); },
    browserTurnStarted: (id, turnId) => browserMcp.chrome.turnStarted(id, turnId),
    browserTurnEnded: id => browserMcp.chrome.turnEnded(id),
    onClosing: async (id, engineId, generation) => { state.markModelChanged(id); await Promise.all([mcpRuntime?.retire(id, engineId, generation), computerUse?.releaseSession(id), connectors?.releaseSession(id), mediaGeneration?.releaseSession(id)]); },
    beginClosing: async (id, engineId, generation) => {
      await chatRealtime?.releaseSession(id);
      await composerPredictions?.invalidateSession(id);
      const release = await mcpRuntime?.beginClosing(id, engineId, generation) ?? (() => {});
      try { await Promise.all([computerUse?.releaseSession(id), connectors?.releaseSession(id), mediaGeneration?.releaseSession(id)]); return release; } catch (error) { release(); throw error; }
    },
  });
  const refreshBoundHostCapabilities = async (reason: string, bindings: HostCapabilityBinding[]): Promise<void> => {
    const outcomes = await refreshIdleHostCapabilities(
      bindings,
      id => state.isWorking(id),
      id => sessions.reloadHostCapabilities(id),
    );
    for (const outcome of outcomes) {
      if (outcome.status !== 'failed') continue;
      const detail = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      log.write('host-capability-reload', `${reason}/${outcome.rendererId}: ${detail}`);
    }
  };
  const retiredPrivateSessions = new RetiredPrivateSessions({ configRoot, engine: () => sessions.engine() });
  dynamicTools = new DynamicTools({
    request: (method, params) => {
      const current = sessions.engine();
      if (!current || current.client.isClosed()) return Promise.reject(new Error('The engine connection closed'));
      return current.client.requestWithTimeout(method, params, 15_000);
    },
    knownSession: id => state.bindings().some(binding => binding.engineId === id),
    reportOnly: (id, turnId) => turnId.startsWith('delegation-report-')
      || state.bindings().some(binding => binding.engineId === id && isReportTurn(binding.rendererId)),
    log: message => log.write('dynamic-tools', message),
  });
  const hostToolContext = (engineId: string, signal: AbortSignal): ThreadToolContext => {
    const owner = state.bindings().find(binding => binding.engineId === engineId && state.bindingUsable(binding));
    const endpoint = sessions.engine();
    if (!owner || !endpoint || endpoint.client.isClosed()) throw new IpcHandlerError('SESSION_UNAVAILABLE', 'The calling task is no longer active');
    const assertCurrent = (): void => {
      signal.throwIfAborted();
      const current = sessions.engine();
      // `bindingUsable` keeps a binding that a durable settings write marked stale while
      // this turn runs: the write came from the turn's own tool call, and rebuilding the
      // binding under a running turn is exactly what `resolveLiveSession` refuses to do.
      if (closing || sessions.isSessionClosing(owner.rendererId) || !current || current.client !== endpoint.client || current.generation !== endpoint.generation || current.client.isClosed()
        || !state.bindingUsable({ rendererId: owner.rendererId, engineId })
        || retiredPrivateSessions.isPrivateThread(owner.rendererId)) throw new IpcHandlerError('SESSION_UNAVAILABLE', 'The calling task is no longer active');
    };
    assertCurrent();
    return { sessionId: owner.rendererId, signal, assertCurrent, unattended: unattended(owner.rendererId) };
  };
  dynamicTools.register(RUNNING_SUMMARY_TOOL_SPEC, (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!state.isWorking(context.sessionId)) throw new Error('The calling task is no longer running.');
    return runningSummaryResult(args);
  });
  dynamicTools.register(SHOW_WIDGET_TOOL_SPEC, async (args, engineId, signal, callId) => {
    const context = hostToolContext(engineId, signal);
    const result = await widgets.run(args, context.sessionId, callId);
    context.assertCurrent();
    return result;
  }, { namespace: HOST_DEFERRED_TOOL_NAMESPACES.visuals, deferLoading: true });
  dynamicTools.register(COMPUTER_HISTORY_TOOL_SPEC, (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    const forbiddenReason = friendSessionScope(configRoot, context.sessionId)
      ? 'Computer History is private to the device owner and unavailable in friend task conversations.'
      : workspaces.remoteBinding(context.sessionId)
        ? 'Computer History observes the local Mac only and is unavailable in remote workspace conversations.'
        : undefined;
    return executeReadComputerHistory(computerHistory, args, { forbiddenReason });
  });
  dynamicTools.register(SEND_MESSAGE_TO_BOT_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeSendMessageToBot(args, context.sessionId, () => context.assertCurrent(), {
      unattended: context.unattended,
    });
  });
  dynamicTools.register(BOT_MANAGE_ITEM_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeManageItemTool(args, context.sessionId, () => context.assertCurrent());
  });
  dynamicTools.register(BOT_SUGGEST_NEXT_STEP_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeSuggestTool(args, context.sessionId, () => context.assertCurrent());
  });
  dynamicTools.register(BOT_FOLLOWUP_CHECK_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeFollowupCheckTool(args, context.sessionId, () => context.assertCurrent(), {
      unattended: context.unattended,
    });
  });
  dynamicTools.register(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeReportFollowupCheckTool(args, context.sessionId, () => context.assertCurrent());
  });
  dynamicTools.register(BOT_REPORT_PROACTIVE_WATCH_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeReportProactiveWatchTool(args, context.sessionId, () => context.assertCurrent());
  });
  dynamicTools.register(BOT_MUTE_PROACTIVE_WATCH_TOOL_SPEC, async (args, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    context.assertCurrent();
    if (!bots) throw new Error('Bots service is unavailable.');
    return bots.executeMuteProactiveWatchTool(args, context.sessionId, () => context.assertCurrent(), {
      unattended: context.unattended,
    });
  });
  let remoteThreads: RemoteThreadClient | undefined;
  let deviceStatusCache: { at: number; status: Record<string, string> } | null = null;
  const sidebarOrganization = createSidebarOrganizationController({
    configRoot,
    workspaces,
    sessions,
    onPreferencesChanged: key => emit('app:preferences-changed', { key }),
  });
  const threadTools = new ThreadToolsService({
    sessions,
    sidebarOrganization,
    workspaceGroups: () => {
      const listed = object(workspaces.list());
      const groups = Array.isArray(listed?.workspaces) ? listed.workspaces : [];
      return groups.map(entry => {
        const rec = object(entry);
        return {
          id: string(rec?.id),
          name: string(rec?.name),
          roots: Array.isArray(rec?.roots) ? rec.roots.map(String) : [],
        };
      }).filter(item => item.id.length > 0);
    },
    isPrivateThread: id => retiredPrivateSessions.isPrivateThread(id),
    isHiddenTargetThread: id => Boolean(bots?.isInternalThread(id)),
    deferSelfArchive: (id, archived) => {
      if (cronRuntime?.requestSelfArchive(id, archived)) return true;
      if (state.isWorking(id)) {
        if (archived) pendingSelfArchives.add(id);
        else pendingSelfArchives.delete(id);
        return true;
      }
      return false;
    },
    onThreadArchived: (id, archived) => {
      if (archived) emitStorageChatsChanged({ kind: 'archived', sessionIds: [id] });
    },
    botAttribution: callerId => bots?.attributionForCaller(callerId) ?? null,
    botStandingRulesProvenanceLines: botId => bots?.standingRulesProvenanceLinesForBot(botId) ?? [],
    onBeforeBotWorkerInit: (botId, threadId, title) => bots?.registerPendingWorkerSession(botId, threadId, title),
    authorizeBotModelOverride: info => bots?.authorizeWorkerModelOverride(info),
    resolveCreateThreadModel: (requestedModel, callerSessionId, fallbackSessionId, thinkingLevel) => {
      const preferredSource = callerSessionId
        ? storedSessionSource(callerSessionId, configRoot, fallbackSessionId)
        : undefined;
      return resolveExplicitModelSelectionWithThinking(requestedModel, thinkingLevel, {
        configRoot,
        request,
        engine: new EngineSettings(request),
        sourceStatus: modelSourceStatus,
        log: (kind, detail) => log.write(kind, detail),
      }, preferredSource);
    },
    onBotThreadDispatched: (botId, info) => bots?.recordDispatchedThread(botId, info),
    onBotThreadFollowUp: (botId, info) => bots?.recordWorkerFollowUp(botId, info) ?? false,
    onBotThreadQuestionAnswered: (botId, info) => bots?.recordWorkerQuestionAnswered(botId, info) ?? false,
    onBotThreadContinued: (botId, info) => bots?.recordWorkerContinued(botId, info) ?? false,
    isChineseLocale: () => nativeMenuUsesChinese(kvGet('language', configRoot), edition.defaultLanguage, app.getLocale()),
    authorizeBotUnattendedFollowUp: (botId, callerId, targetId) =>
      bots ? bots.authorizeUnattendedWorkerFollowUp(botId, callerId, targetId) : { allowed: false },
    remote: {
      discover: signal => {
        if (!remoteThreads) throw new IpcHandlerError('APP_STARTING', 'Remote chat communication is starting');
        return remoteThreads.discover(signal);
      },
      uploadAttachment: (hostId, file, signal) => {
        if (!remoteThreads) throw new IpcHandlerError('APP_STARTING', 'Remote chat communication is starting');
        return remoteThreads.uploadAttachment(hostId, file, signal);
      },
      request: (hostId, name, args, callerId, signal, requestId) => {
        if (!remoteThreads) throw new IpcHandlerError('APP_STARTING', 'Remote chat communication is starting');
        return remoteThreads.request(hostId, name, args, callerId, signal, requestId);
      },
    },
    stageAttachment: (rawPath, baseDir) => attachments.stageDelegatedFile(rawPath, baseDir),
    verifyRemoteAttachment: (rawPath, name, mimeType) => attachments.verifyUploadedAttachment(rawPath, name, mimeType),
    projectRoots: () => {
      const roots = object(workspaces.projectsList())?.roots;
      if (!Array.isArray(roots)) return [];
      return roots.flatMap(entry => {
        const path = object(entry)?.path;
        return typeof path === 'string' && path.trim() ? [path] : [];
      });
    },
    // `worktrees` is constructed further down this function, so read it lazily:
    // the closure runs only when a fork/create actually asks for a worktree,
    // long after the temporal dead zone has passed.
    createWorktree: (payload, assertCurrent, signal) => worktrees.create(payload, assertCurrent, signal),
    removeWorktree: payload => worktrees.remove(payload),
    log: (kind, detail) => log.write(kind, detail),
    // `list_projects` needs to say whether each saved folder is a repository, and
    // `git` is constructed below this point, so read both lazily — the closure runs
    // only when the tool is actually called. `isGitRepository` uses the same
    // `findRoot` the worktree service resolves a repository with, so a project that
    // reports "worktree-able" here is one the worktree path will also accept.
    projects: async () => {
      const unified = workspaces.listUnifiedProjects();
      return Promise.all(unified.map(async item => {
        const primaryPath = item.roots[0] ?? '';
        return {
          key: item.id,
          path: primaryPath,
          roots: item.roots,
          ...(item.name ? { label: item.name } : {}),
          isGitRepository: primaryPath ? Boolean(await git.findRoot(primaryPath)) : false,
        };
      }));
    },
    // Directory rebinding is workspace state, so it goes to the workspace store
    // rather than through the session service.
    setWorkdir: payload => workspaces.setWorkdir(payload),
    // Event-driven wakeups for `wait_threads`, wired to the same signal hub the
    // engine pump and the composer input path feed.
    wait: {
      onChange: listener => threadWaitSignals.onChange(listener),
      onInput: (threadId, listener) => threadWaitSignals.onInput(threadId, listener),
    },
    // Second gate behind the spec filter above: a conversation that already had
    // the specs when the flag was on must not execute them after the user turns
    // it off. Same settings row, read per call.
    enabled: () => threadToolsEnabled(configRoot),
    // `list_hosts` describes this computer to a model, so it reports the same
    // platform string the account device list uses and the same version the rest
    // of the app reports. Read per call: the version cannot change under a running
    // app, but a test can.
    localHostInfo: () => ({
      platform: process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform,
      appVersion: app.getVersion(),
    }),
  });
  registerThreadTools(dynamicTools, threadTools, hostToolContext);
  for (const spec of FRIEND_TOOL_SPECS) dynamicTools.register(spec, async (args, engineId, signal, callId, turnId) => {
    if (!friends) throw new IpcHandlerError('APP_STARTING', 'Friends messaging is starting');
    const context = hostToolContext(engineId, signal);
    bots?.authorizeDynamicToolCall(string(spec.name), context.sessionId, context.unattended);
    const identity = JSON.stringify([turnId || state.runningSubmissionId(context.sessionId) || randomUUID(), callId]);
    return friends.execute(string(spec.name), object(args) ?? {}, { ...context, toolCallId: callId }, identity);
    // A drafted message or directory request waits on the owner, who may be away;
    // the call must outlive that wait rather than end as an unanswered timeout.
  }, { timeoutMs: FRIEND_OWNER_WAIT_MS });
  registerWorkspaceDependencyTool(dynamicTools, workspaceDependencySettings, workspaceSkillRoot, (engineId, signal) => {
    const owner = hostToolContext(engineId, signal);
    return { assertCurrent: owner.assertCurrent, local: workspaces.remoteBinding(owner.sessionId) === null };
  });
  early.add(() => threadTools.close());
  let cronCleanupClosing = false;
  const pendingCronCleanups = new Set<Promise<void>>();
  const drainPendingCronCleanups = async (): Promise<void> => {
    cronCleanupClosing = true;
    if (!pendingCronCleanups.size) return;
    await Promise.race([
      Promise.allSettled([...pendingCronCleanups]),
      new Promise<void>(resolve => { const timer = setTimeout(resolve, 2000); timer.unref(); }),
    ]);
  };
  early.add(drainPendingCronCleanups);
  const cronCleanup: CronCleanupDeps = {
    cancelTask: async id => await cronRuntime?.cancelTask(id) ?? null,
    cachedAutomationThreadIds: id => sessions.cachedAutomationThreadIds(id),
    automationThreadIds: id => sessions.automationThreadIds(id),
    hideSessions: ids => sessions.markDeletingSessions(ids),
    deleteSession: id => sessions.deleteSession(id, existsSync(join(configRoot, 'sessions', id))),
    onSessionsDeleted: sessionIds => {
      emitStorageChatsChanged({ kind: 'deleted', sessionIds });
      scheduleWorktreeCleanup();
    },
    onChanged: () => { powerRuntime?.changed(); emit('app:preferences-changed', { key: 'cron' }); },
    log: message => log.write('cron', message),
    backgroundSessionCleanup: true,
    isClosing: () => cronCleanupClosing || closing,
    trackCleanup: promise => {
      pendingCronCleanups.add(promise);
      void promise.finally(() => pendingCronCleanups.delete(promise));
    },
  };
  for (const spec of CRON_TOOL_SPECS) dynamicTools.register(spec, (args, engineId, signal) => {
    const callerSessionId = state.bindings().find(binding => binding.engineId === engineId)?.rendererId;
    signal.throwIfAborted();
    const callerBot = callerSessionId
      ? (bots?.coordinatorBotForSession(callerSessionId) ?? bots?.automationBotForSession(callerSessionId))
      : null;
    const name = String(object(spec)?.name);
    if (name === 'CronDelete') {
      if (callerSessionId) {
        const callerCtx = hostToolContext(engineId, signal);
        bots?.authorizeDynamicToolCall('CronDelete', callerSessionId, callerCtx.unattended);
      }
      return executeCronTool(cronStore, name, args, async id =>
        (await deleteCronTaskWithSessions(cronStore, id, 'tool', cronCleanup)).deleted);
    }
    const result = executeCronTool(cronStore, name, args, undefined, callerBot ? { botId: callerBot.id } : undefined);
    emit('app:preferences-changed', { key: 'cron' });
    if (callerBot) bots?.notifyChanged();
    return result;
  }, { namespace: HOST_DEFERRED_TOOL_NAMESPACES.cron, deferLoading: true });
  early.add(() => dynamicTools?.close());
  cronRuntime = new CronRuntime({
    store: cronStore,
    powerMonitor,
    newSession: options => {
      const automation = object(options.hostMetadata?.automation) ?? {};
      const model = string(automation.model), thinking = string(automation.thinking);
      const ownerBotId = string(automation.botId || options.hostMetadata?.initiatedByBotId);
      return sessions.newSession({
        ...options,
        orchestrationModeOverride: options.orchestrationModeOverride,
        ultraModeOverride: options.ultraModeOverride,
        ...(typeof options.workdir === 'string' && options.workdir ? { workdir: options.workdir } : {}),
        ...(model ? { modelOverride: model } : {}),
        ...(thinking ? { thinkingOverride: thinking } : {}),
        ...(ownerBotId ? {
          beforeInit: rendererId => {
            bots?.registerAutomationSession(rendererId, ownerBotId);
            return () => {
              bots?.unregisterAutomationSession(rendererId);
            };
          },
        } : {}),
      });
    },
    resolveReusableSession: async id => {
      try {
        const row = await sessions.threadRow(id);
        return row.archived === true ? 'archived' : 'available';
      } catch (error) {
        if (error instanceof IpcHandlerError && error.code === 'SESSION_NOT_FOUND') return 'missing';
        throw error;
      }
    },
    isSessionBusy: id => state.isWorking(id),
    prepareReusedSession: (id, config) => {
      applySessionRuntimePolicy(id, { policy: { ...config.runtimePolicyOverride } }, configRoot);
      if (config.model) pinSessionModel(configRoot, id, config.model);
      if (config.thinking) applySessionThinkingSelection(id, config.thinking, configRoot, undefined, { updateDefaults: false });
      if (config.ownerBotId) {
        bots?.registerAutomationSession(id, config.ownerBotId);
      } else {
        bots?.unregisterAutomationSession(id);
      }
      applySessionOrchestrationSelection(id, config.orchestrationModeOverride, configRoot, undefined, { updateDefaults: false });
      readSessionModel(id, configRoot);
      applySessionUltraSelection(id, config.ultraModeOverride, configRoot, undefined, { updateDefaults: false });
      configuration.markChanged(id);
    },
    send: (id, prompt, displayMetadata) => sessions.send(id, { text: prompt, ...(displayMetadata ? { displayMetadata } : {}) }, undefined, undefined, { frame: true }), interrupt: id => sessions.interrupt(id, undefined, 'system'),
    rendererId: id => state.bindings().find(binding => binding.engineId === id)?.rendererId,
    finished: id => configuration.markChanged(id),
    notifyOutcome: value => notifications?.cronOutcome(value),
    duplicateBotNotifications: () => isBotTaskSessionDuplicateNotificationEnabled(kvGet(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, configRoot)),
    archiveSession: async id => {
      const result = await sessions.setArchived(id, true);
      if (object(result)?.ok === true) emitStorageChatsChanged({ kind: 'archived', sessionIds: [id] });
    },
    deliver: async (binding, text) => { if (!await channels.deliverToBinding(object(binding) ?? {}, text)) throw new Error('The messaging channel did not confirm scheduled delivery'); },
    resolveBot: botId => {
      const found = bots?.get(botId);
      return found ? { id: found.id, name: found.name, tone: found.tone, glyph: found.glyph, paused: found.paused, botDir: found.botDir } : null;
    },
    onBotRunStarted: (botId, run) => bots?.onAutomationRunStarted(botId, run),
    onBotRunSettled: (botId, outcome) => bots?.onAutomationRunSettled(botId, outcome),
    push, log: message => log.write('cron', message),
  });
  early.add(() => cronRuntime?.close());
  engine.on('requestDiagnostic', record => { log.write('engine-request', JSON.stringify(record)); cursorDiagnostics.scheduler(record); });
  engine.on('cursorWireDiagnostic', record => cursorDiagnostics.record('wire', record.phase, record));
  engine.on('stderr', ({ chunk, generation }: { chunk: Buffer; generation: number }) => {
    log.write('engine-stderr', `[${generation}] ${chunk.toString('utf8')}`);
    cursorDiagnostics.stderr(chunk, generation);
  });
  // The exit code/signal is the only evidence of HOW an engine died (a binary
  // overwritten on disk presents as a signal kill); without this line the host
  // log shows the fallout but never the cause.
  engine.on('exit', ({ generation, key, code, signal }: { generation: number; key: string; code: number | null; signal: string | null }) => {
    log.write('engine-exit', `[${generation}] ${key} exited (code=${code} signal=${signal})`);
    cursorDiagnostics.exit(generation, code, signal);
  });
  const registry = new ChannelRegistry();
  const discordAccess = registerDiscordAccessHandlers(registry, { configRoot, onChanged: () => emit('app:preferences-changed', { key: 'channels' }) });
  early.add(() => discordAccess.close());
  channelTurns = new ChannelTurns({ sessions,
    changed: row => { chat.enqueue([{ type: 'session_title_updated', sessionId: String(row.id), title: String(row.title ?? '') }]); },
    resolveBot: channelId => {
      const found = bots?.botByBoundChannel(channelId);
      return found ? { id: found.id, name: found.name, tone: found.tone, glyph: found.glyph, paused: found.paused, botDir: found.botDir } : null;
    },
    ensureBotHomeSession: async botId => {
      if (!bots) throw new IpcHandlerError('SERVICE_UNAVAILABLE', 'The Bots service is unavailable');
      return (await bots.ensureHomeSession(botId)).sessionId;
    },
    onBotSessionBound: (sessionId, botId) => bots?.registerCoordinatorSession(sessionId, botId),
    onBotSessionUnbound: sessionId => bots?.unregisterCoordinatorSession(sessionId),
    onTurnSettled: listener => threadWaitSignals.onChange(listener),
    pausedReply: botName => {
      const lang = kvGet('language', configRoot);
      return !isFailure(lang) && lang === 'en'
        ? `[${botName}] Automatic responses are currently paused.`
        : `[${botName}] 当前已暂停自动响应。`;
    },
  });
  early.add(() => channelTurns.close());
  const whatsappPairing = registerWhatsAppPairingHandlers(registry, {
    nativeFactory: options.whatsappNativeFactory ?? ((opts, deliver) => new NativeWhatsAppTransport({ ...opts, addonPath: native.addonPath }, deliver)),
    enable: async signal => {
      const result = await channels.connect({ id: 'whatsapp', config: {} }, signal);
      if (result.ok !== true) throw new Error(typeof result.error === 'string' ? result.error : 'WhatsApp could not start');
    },
  });
  early.add(() => whatsappPairing.close());
  channels = registerChannelHandlers(registry, { configRoot, factories: { wechat: wechatAdapter(), whatsapp: whatsappPairing.factory, telegram: telegramAdapter({ fetch: networkProxy.externalChannelFetch }), wecom: wecomAdapter(), qq: qqAdapter(), dingtalk: dingtalkAdapter(), feishu: feishuAdapter(), discord: discordAdapter({ ...options.discordTransport, access: discordAccess, fetch: options.discordTransport?.fetch ?? networkProxy.externalChannelFetch, wsAgent: options.discordTransport?.wsAgent ?? networkProxy.externalChannelWsAgent }), ...options.channelTransports },
    runTurn: (input, signal) => channelTurns.run(input, signal),
    beforeDisconnect: id => { if (id === 'wechat') wechatPairing.cancel(); if (id === 'whatsapp') whatsappPairing.cancel(); },
    onChanged: () => emit('app:preferences-changed', { key: 'channels' }),
    onFailure: (channelId, label, error) => { log.write('channel-failed', `${channelId}: ${error}`); push('channel:failed', { label, error }); notifications?.channelFailure(label, error); },
  });
  early.add(() => channels.close());
  const wechatPairing = registerWechatPairingHandlers(registry, { configRoot, fetch: options.wechatPairingFetch, onPaired: (_id, signal) => channels.restart('wechat', signal) });
  early.add(() => wechatPairing.close());
  const permissionRules = registerPermissionRuleHandlers(registry, {
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    onChanged: async () => {
      try { await sessions.reloadPermissionRules(); }
      catch (error) { log.write('permission-rules', `Saved rules could not refresh every live conversation: ${String(error)}`); }
      emit('app:preferences-changed', { key: 'permission-rules' });
    },
  });
  early.add(() => permissionRules.close());
  const updateInstallConfirmations = new PendingUpdateInstallConfirmations(requestId => {
    emit('updater:confirm-install-cancelled', { requestId });
  });
  early.add(() => updateInstallConfirmations.clear());
  registerUpdaterHandlers(registry, updater, updateInstallConfirmations);
  registerAttachmentHandlers(registry, attachments, pastedText);
  registerFileExtensionHandlers(registry, { extensions, workspaces, configRoot, trashPath: path => shell.trashItem(path), onChanged: async () => configuration.markChanged() });
  hooksStyles = registerHookStyleHandlers(registry, {
    workspaces, hookTrust: hooksTrust, request: (method, params) => sessions.request(method, object(params) ?? {}),
    onChanged: async kind => { configuration.markChanged(); emit('app:preferences-changed', { key: kind }); },
    diagnostic: (path, error) => log.write('hooks-styles', `${path}: ${String(error)}`),
  });
  early.add(() => hooksStyles.close());
  const instructionsService = registerInstructionsHandlers(registry, {
    workspaces,
    onChanged: async () => { configuration.markChanged(); emit('app:preferences-changed', { key: 'instructions' }); },
    diagnostic: (path, error) => log.write('instructions', `${path}: ${String(error)}`),
  });
  early.add(() => instructionsService.close());
  mcp = registerMcpConfigurationHandlers(registry, {
    resourcesRoot: resourceRoot(), configRoot, marketBaseUrl: () => account.serverUrl,
    workspaces, request: (method, params) => sessions.request(method, object(params) ?? {}),
    resolveCwd: async id => { await sessions.threadRow(id); return workspaces.resolveSessionDirectory(id); },
    onBuiltinInstalled: id => permissionRules.ensureDefaultConnectorAskRules([id]),
    onChanged: async cwd => {
      mcpRevision++;
      const bindings = state.bindings().filter(binding => cwd === undefined || resolve(workspaces.resolveSessionDirectory(binding.rendererId)) === resolve(cwd));
      await refreshBoundHostCapabilities('mcp-configuration', bindings);
      emit('mcp:status:updated', { cwd: cwd ?? null });
    },
    diagnostic: (path, error) => log.write('mcp-configuration', `${path}: ${String(error)}`),
  });
  early.add(() => mcp.close());
  // Assigned below, once the official marketplace service exists. Plugin
  // packages are fetched on demand, and the install path needs the service that
  // can fetch them — but that service is constructed after this deps object, so
  // the hook closes over a holder rather than the instance.
  let officialPluginPackages: { ensureDownloaded: OfficialPluginsService['ensureDownloaded'] } | undefined;
  let pluginUpdateCheck: (() => Record<string, Json>) | undefined;
  let syncBrowserPluginState: (() => Promise<void>) | undefined;
  const pluginDeps = {
    configRoot,
    request: (method: string, params: Json) => sessions.request(method, object(params) ?? {}),
    requestAcknowledged: async (method: string, params: Record<string, Json>, field: string) => requestAcknowledged(await sessions.client(), method, params, field),
    binding: (id: string) => {
      const engineId = state.liveSession(id);
      return engineId ? { engineId, stale: state.isStale(id) } : undefined;
    },
    resolveSession: async (id: string) => { await sessions.threadRow(id); return sessions.resolveLiveSession(id); },
    endpointRestartRequired: () => pluginRestartRequired,
    updateCheck: () => pluginUpdateCheck?.() ?? { checking: false },
    // Fetch an official plugin's package if the manifest names one that is not on
    // disk yet. Returning false leaves the install to fail with its own message
    // rather than silently staging an empty directory.
    ensurePackage: (name: string, signal: AbortSignal, onProgress?: Parameters<OfficialPluginsService['ensureDownloaded']>[2]) =>
      officialPluginPackages?.ensureDownloaded(name, signal, onProgress) ?? Promise.resolve(false),
    onProgress: (progress: PluginProgressEvent) => { push('plugins:progress', { ...progress }); },
    onChanged: async ({ id, mutation }: { id: string; mutation: Record<string, Json> }) => {
      if (mutation.restartRequired === true || mutation.activationScope === 'endpoint_restart') pluginRestartRequired = true;
      configuration.markChanged();
      emit('app:preferences-changed', { key: 'plugins' });
      await refreshDigramEnabled();
      if (id === 'browser@builtin') await syncBrowserPluginState?.();
    },
    diagnostic: (message: string) => log.write('plugins', message),
    // One bounded record per failed plugin mutation, addressed by the failure
    // receipt so a diagnosing conversation can read exactly this failure.
    failureLog: (info: Record<string, unknown>) => {
      try {
        const dir = join(configRoot, 'plugin-failures');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const stamp = String(info.at || new Date().toISOString()).replace(/[:.]/g, '-');
        const safe = String(info.id || 'plugin').replace(/[^A-Za-z0-9.@_-]/g, '_');
        const path = join(dir, `${stamp}-${String(info.action || 'change')}-${safe}.log`);
        writeFileSync(path, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
        return path;
      } catch (error) { log.write('plugins', `plugin failure log write failed: ${String(error)}`); return undefined; }
    },
  };
  plugins = registerPluginHandlers(registry, pluginDeps);
  registerRuntimeViewHandlers(registry, { ...pluginDeps, runtime: plugins.runtime });
  early.add(() => plugins.close());
  // Constructed before the marketplace service: its refresh is wired into the
  // UI refresh button so newly published official plugins appear without a
  // restart (the marketplace refresh runs ours first, then reads the catalog).
  const officialPlugins = new OfficialPluginsService({ configRoot,
    request: (method, params) => sessions.request(method, object(params) ?? {}),
    endpoint: () => { const token = object(readStoredAuth(configRoot))?.token;
      return resolveSkillMarketEndpoint({ serverUrl: account.serverUrl, token: typeof token === 'string' ? token : undefined, environment: process.env }); },
    onChanged: async () => { pluginRestartRequired = true; configuration.markChanged(); emit('app:preferences-changed', { key: 'plugins' }); await refreshDigramEnabled(); },
    diagnostic: message => log.write('official-plugins', message),
  });
  early.add(() => officialPlugins.close());
  officialPluginPackages = officialPlugins;
  const pluginMarketplaces = new PluginMarketplaceService({ workspaces, plugins, request: pluginDeps.request,
    klausOfficial: officialPlugins,
    onChanged: async () => { configuration.markChanged(); emit('app:preferences-changed', { key: 'plugins' }); },
    onCheckChanged: () => emit('app:preferences-changed', { key: 'plugins' }),
    diagnostic: message => log.write('plugin-marketplaces', message),
  });
  pluginUpdateCheck = () => pluginMarketplaces.updateCheck();
  const checkPluginUpdates = (): void => { void pluginMarketplaces.refresh({ ifStale: true }).catch(error => log.write('plugin-marketplaces', 'Background check failed: ' + String(error))); };
  registerPluginMarketplaceHandlers(registry, pluginMarketplaces);
  early.add(() => pluginMarketplaces.close());
  early.add(() => { app.removeListener('browser-window-focus', checkPluginUpdates); });
  let recoveryCoordinator: StartupRecoveryCoordinator | undefined;
  registerSessionHandlers(registry, { sessions, state, events, configRoot,
    onAttentionResolved: (kind, value) => petActivity?.input(`${kind}:resolved`, value),
    onUnreadChanged: () => emit('app:preferences-changed', { key: SIDEBAR_UNREAD_SESSIONS_KEY }),
    recoveryState: () => recoveryCoordinator?.snapshot() ?? { visible: false, scanning: false, busy: false, items: [], lastError: null },
    recoveryResolve: async request => {
      if (!recoveryCoordinator) {
        return { ok: true, resumedIds: [], pausedIds: [], failed: [], snapshot: { visible: false, scanning: false, busy: false, items: [], lastError: null } };
      }
      return recoveryCoordinator.resolve(request);
    },
    chooseExportPath: options.chooseSessionExportPath ?? (async defaultPath => {
      const result = await dialog.showSaveDialog(window, { defaultPath, filters: [{ name: 'Text', extensions: ['txt'] }] });
      return result.canceled ? undefined : result.filePath;
    }),
  });
  const storageMetaRow = (row: Record<string, unknown>): SessionStorageMeta => ({
    id: String(row.id),
    archived: row.archived === true,
    running: sessions.isStorageBusy(String(row.id)),
    pinned: row.pinned === true || Number(row.sidebarPinnedAt) > 0,
    updatedAt: Number(row.updatedAt || row.createdAt || 0) || 0,
    workdir: typeof row.workdir === 'string' ? row.workdir : undefined,
    parentSessionId: typeof row.parentSessionId === 'string' ? row.parentSessionId : undefined,
    ephemeral: row.ephemeral === true,
    row,
  });
  const deviceStorage = new DeviceStorageService({
    configRoot,
    cachePath: join(configRoot, 'cache', 'device-storage.json'),
    sessionMeta: async (): Promise<SessionStorageMeta[]> => {
      const rows = await sessions.storageCatalog() as Array<Record<string, unknown>>;
      return rows.map(storageMetaRow);
    },
    sessionRow: async (id): Promise<SessionStorageMeta | null> => {
      const row = await sessions.storageCatalogRow(id) as Record<string, unknown> | null;
      return row ? storageMetaRow(row) : null;
    },
    beforeDelete: id => sessions.holdIdleStorageDeletion(id),
    deleteSession: id => sessions.deleteSession(id, false),
    onDeleted: sessionIds => { emitStorageChatsChanged({ kind: 'deleted', sessionIds }); scheduleWorktreeCleanup(); },
    diagnostic: (kind, detail) => log.write(kind, detail),
  });
  registerStorageHandlers(registry, deviceStorage);
  const queries = registerSessionQueryHandlers(registry, { sessions, state, configRoot, profileActivityLog: detail => log.write('profile-activity', detail) });
  agentTasks = new AgentTaskService({ configRoot, agents: id => queries.agents(id),
    presentation: id => events.agentTasks.presentation(id),
    onSnapshot: (id, tasks) => events.agentTasks.reconcile(id, tasks),
    withFiles: work => workspaces.withDirectoryOperation(async () => [join(configRoot, 'agent-tasks')], work),
  });
  registerAgentTaskHandlers(registry, agentTasks);
  early.add(() => agentTasks?.close());
  const router = new IpcRouter({ registry, roles, broadcaster, hostRoles: { mobile: MOBILE_DISPATCH_CHANNELS }, onRoute: entry => {
    // `entry.result` is `Err(CODE)` for every refused call, including handler-level
    // `IpcHandlerError`s whose `refusal` is undefined and whose elapsed time is
    // usually milliseconds. Gating on `refusal` alone made turn-control refusals
    // (`chat:continue` → TURN_IN_PROGRESS, …) invisible in this log.
    if (entry.refusal || entry.result.startsWith('Err(') || entry.elapsedMs > 1000) log.write('ipc', JSON.stringify(entry));
  } });
  const window = createMainWindow(edition.productName);
  const mainWindows = new Map<number, BrowserWindow>([[window.webContents.id, window]]);
  const composerCommandsByWindow = new Map<number, ComposerEditCommands>();
  const imageZoomByWindow = new Map<number, ImageZoomCommands>();
  const canvasByWindow = new Map<number, CanvasService>();
  const canvasOwnerByRenderer = new Map<number, number>();
  const conversationOwners = new Map<string, number>();
  let lastMainWindow = window;
  function focusedMainWindow(): BrowserWindow {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && mainWindows.get(focused.webContents.id) === focused) return focused;
    if (!lastMainWindow.isDestroyed()) return lastMainWindow;
    return window;
  }
  const sendToMainWindow = (owner: BrowserWindow, channel: string, value?: Json): void => {
    if (owner.isDestroyed() || owner.webContents.isDestroyed() || !roles.mayListen('main', channel)) return;
    owner.webContents.send(pushEventName(channel), pushPayload(value));
  };
  const emitMainWindowFocused = (owner: BrowserWindow): void => {
    if (owner.isDestroyed()) return;
    sendToMainWindow(owner, 'app:window-focused', {
      focused: owner.isVisible() && !owner.isMinimized() && owner.isFocused(),
    });
  };
  onListenerStateChanged = (senderId, role, channel, active) => {
    if (!active || role !== 'main' || channel !== 'app:window-focused') return;
    const owner = mainWindows.get(senderId);
    if (owner) emitMainWindowFocused(owner);
  };
  const deliverToFocusedMain = async (channel: string, value: Json, signal?: AbortSignal): Promise<void> => {
    const owner = focusedMainWindow(), targetId = owner.webContents.id;
    if (owner.isMinimized()) owner.restore(); owner.show(); owner.focus();
    await subscriptions.wait(targetId, channel, signal);
    signal?.throwIfAborted(); await delivery.deliver(targetId, channel, value, signal);
  };
  const closedWindowStore = new ClosedWindowStore({ configRoot, log: detail => log.write('window-restore', detail) });
  const windowRestore = new WindowRestoreCoordinator(closedWindowStore);
  const sessionMainWindow = (id: string): BrowserWindow => mainWindows.get(conversationOwners.get(id) ?? -1) ?? focusedMainWindow();
  function runMainWindowCommand(commandId: string): void {
    if (commandId === 'newWindow') {
      void openMainWindow().catch(error => log.write('menu-command', `newWindow: ${String(error)}`));
      return;
    }
    if (commandId === 'reopenClosedWindow') {
      void (async () => {
        const focused = BrowserWindow.getFocusedWindow();
        const focusedMain = focused && mainWindows.get(focused.webContents.id) === focused ? focused : undefined;
        let preferBrowserTab = focusedMain ? browser.isBrowserViewFocused(focusedMain.webContents.id) : false;
        if (
          !preferBrowserTab &&
          focusedMain &&
          focusedMain.isVisible() &&
          !focusedMain.webContents.isDestroyed() &&
          browser.windowId === focusedMain.webContents.id &&
          browser.state().visible
        ) {
          try {
            preferBrowserTab = Boolean(
              await focusedMain.webContents.executeJavaScript('Boolean(window.klausIsBrowserSurfaceFocused?.())', true),
            );
          } catch {
            preferBrowserTab = false;
          }
        }
        await reopenClosedTarget({ senderId: focusedMain?.webContents.id, preferBrowserTab });
      })().catch(error => log.write('menu-command', `reopenClosedWindow: ${String(error)}`));
      return;
    }
    void deliverToFocusedMain('keymap:run-command', { commandId })
      .catch(error => log.write('menu-command', `${commandId}: ${String(error)}`));
  }

  early.add(() => { if (!window.isDestroyed()) window.destroy(); });
  const textContextMenusByWindow = new Map<number, () => void>();
  early.add(() => { for (const close of textContextMenusByWindow.values()) close(); textContextMenusByWindow.clear(); });
  // The composer keeps its own undo history because the app rewrites its value
  // programmatically, which Chromium's native undo stack cannot see. Routing the
  // platform's undo/redo into it requires the host, which is the only side that
  // can suppress the keystroke before the menu accelerator answers it. Scoped to
  // the main window's own contents: the embedded browser and the canvas are
  // separate WebContentsViews and keep their native editing behaviour.
  const createComposerCommands = (owner: BrowserWindow): ComposerEditCommands => {
    const commands = new ComposerEditCommands({
      onBeforeInput: listener => {
        owner.webContents.on('before-input-event', listener);
        return () => { if (!owner.isDestroyed()) owner.webContents.removeListener('before-input-event', listener); };
      },
      evaluate: script => owner.isDestroyed() || owner.webContents.isDestroyed() ? Promise.resolve(null) : owner.webContents.executeJavaScript(script, true),
      undo: () => { if (!owner.isDestroyed()) owner.webContents.undo(); },
      redo: () => { if (!owner.isDestroyed()) owner.webContents.redo(); },
    }, { platform: process.platform, log: message => log.write('composer-edit', message) });
    commands.start(); composerCommandsByWindow.set(owner.webContents.id, commands); return commands;
  };
  const composerEditCommands = createComposerCommands(window);
  function mainWindowEditCommands(owner: BrowserWindow): ComposerEditCommands {
    const commands = composerCommandsByWindow.get(owner.webContents.id);
    if (!commands) throw new IpcHandlerError('WINDOW_CLOSED', 'The composer window is unavailable');
    return commands;
  }
  early.add(() => { for (const commands of composerCommandsByWindow.values()) commands.close(); });
  const imageZoomTarget = (contents: WebContents): ImageZoomTarget => ({
    evaluate: script => contents.isDestroyed() ? Promise.resolve(null) : contents.executeJavaScript(script, true),
    nativeZoom: command => {
      if (!contents.isDestroyed()) contents.setZoomLevel(command === 'fit' ? 0 : contents.getZoomLevel() + (command === 'in' ? .5 : -.5));
    },
  });
  const createImageZoomCommands = (owner: BrowserWindow): ImageZoomCommands => {
    const commands = new ImageZoomCommands({
      ...imageZoomTarget(owner.webContents),
      onBeforeInput: listener => {
        owner.webContents.on('before-input-event', listener);
        return () => { if (!owner.isDestroyed()) owner.webContents.removeListener('before-input-event', listener); };
      },
    }, process.platform, message => log.write('image-zoom', message));
    commands.start(); imageZoomByWindow.set(owner.webContents.id, commands); return commands;
  };
  createImageZoomCommands(window);
  const dispatchImageMenuZoom = (command: ImageZoomCommand) => {
    const contents = webContents.getFocusedWebContents() || focusedMainWindow().webContents;
    const commands = imageZoomByWindow.get(focusedMainWindow().webContents.id);
    if (contents && commands) void commands.dispatch(command, imageZoomTarget(contents));
  };
  early.add(() => { for (const commands of imageZoomByWindow.values()) commands.close(); });
  const createCanvas = (owner: BrowserWindow): CanvasService => {
    const ownerId = owner.webContents.id;
    const service = new CanvasService({
      configRoot, resourcesRoot: resourceDirs[0]!, window: owner, emit: (channel, value) => sendToMainWindow(owner, channel, value),
      registerRenderer: (id, role) => { windows.register(id, role); canvasOwnerByRenderer.set(id, ownerId); },
      unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); canvasOwnerByRenderer.delete(id); },
      theme: () => { const value = kvGet('theme', configRoot); return value === 'light' || value === 'dark' ? value : 'system'; },
      locale: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : app.getLocale(); },
    });
    service.provision(); canvasByWindow.set(ownerId, service); return service;
  };
  const canvas = createCanvas(window);
  early.add(async () => { await Promise.all([...canvasByWindow.values()].map(service => service.dispose())); });
  registerCanvasHandlers(registry, { service: canvas, serviceFor: context => {
    const owner = context.role === 'canvas' ? canvasOwnerByRenderer.get(context.senderId) : context.senderId;
    const service = owner === undefined ? undefined : canvasByWindow.get(owner);
    if (!service) throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'This window does not own a Canvas surface');
    return service;
  } });
  prototype = new PrototypeService({
    configRoot, window, emit, enabled: () => prototypeEnabled, pluginRoot: () => prototypePluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    readLegacy: path => canvas.documents.get(path),
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => prototype.dispose());
  registerPrototypeHandlers(registry, { service: prototype });
  videoEditing = new VideoEditingService({
    configRoot, window, emit, enabled: () => videoEditingEnabled, pluginRoot: () => videoEditingPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => videoEditing.dispose());
  registerVideoEditingHandlers(registry, { service: videoEditing });
  ppt = new PptService({
    configRoot, window, enabled: () => pptEnabled, pluginRoot: () => pptPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => ppt.dispose());
  registerPptHandlers(registry, { service: ppt });
  design = new DesignService({
    configRoot, window, enabled: () => designEnabled, pluginRoot: () => designPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => design.dispose());
  registerDesignHandlers(registry, { service: design });
  photoEditing = new PhotoEditingService({
    configRoot, window, enabled: () => photoEditingEnabled, pluginRoot: () => photoEditingPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    writeRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id)],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => photoEditing.dispose());
  registerPhotoEditingHandlers(registry, { service: photoEditing });
  motionGraphics = new MotionGraphicsService({
    configRoot, window, enabled: () => motionGraphicsEnabled, pluginRoot: () => motionGraphicsPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    writeRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id)],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => motionGraphics.dispose());
  registerMotionGraphicsHandlers(registry, { service: motionGraphics });
  equityResearch = new EquityResearchService({
    configRoot, window, enabled: () => equityResearchEnabled, pluginRoot: () => equityResearchPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    writeRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id)],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => equityResearch.dispose());
  registerEquityResearchHandlers(registry, { service: equityResearch });
  novelStudio = new NovelStudioService({
    configRoot, window, enabled: () => novelStudioEnabled, pluginRoot: () => novelStudioPluginPath,
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    theme: () => { const value = kvGet('theme', configRoot); return value === 'dark' ? 'dark' : value === 'light' ? 'light' : (nativeTheme.shouldUseDarkColors ? 'dark' : 'light'); },
    windowForOwner: id => sessionMainWindow(id), windowForSender: id => mainWindows.get(id),
    emit: (channel, payload, windowId) => { const target = mainWindows.get(windowId ?? window.webContents.id); if (target && !target.isDestroyed()) sendToMainWindow(target, channel, payload); },
    readRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id), join(configRoot, 'uploads')],
    writeRoots: id => [workspaces.resolveSessionDirectory(id), ...workspaces.extraRoots(id)],
    registerRenderer: (id, role) => windows.register(id, role),
    unregisterRenderer: id => { subscriptions.clearOwner(id); windows.unregister(id); },
    log: (event, data) => log.write(event, JSON.stringify(data)),
  });
  early.add(() => novelStudio.dispose());
  registerNovelStudioHandlers(registry, { service: novelStudio });
  const publishAuthoringActivity = () => {
    const running = state.runningSessions();
    ppt.setAuthoringActivity(running);
    design.setAuthoringActivity(running);
  };
  const onTurnRunning = state.onTurnRunningChange;
  state.onTurnRunningChange = () => { onTurnRunning?.(); publishAuthoringActivity(); };
  publishAuthoringActivity();
  dynamicTools.register(canvas.toolSpec(), (args, engineId) => {
    const id = state.bindings().find(binding => binding.engineId === engineId)?.rendererId;
    if (!id) throw new IpcHandlerError('SESSION_UNAVAILABLE', 'The Canvas task is no longer active');
    return canvasByWindow.get(sessionMainWindow(id).webContents.id)!.executeCheck(id, object(args) ?? {});
  }, { namespace: HOST_DEFERRED_TOOL_NAMESPACES.visuals, deferLoading: true });
  dynamicTools.register(canvas.documentToolSpec(), (args, engineId) => {
    const id = state.bindings().find(binding => binding.engineId === engineId)?.rendererId;
    if (!id) throw new IpcHandlerError('SESSION_UNAVAILABLE', 'The Canvas task is no longer active');
    return canvas.executeDocument(object(args) ?? {});
  }, { namespace: HOST_DEFERRED_TOOL_NAMESPACES.visuals, deferLoading: true });
  digram = new DigramService({
    configRoot, pluginRoot: () => digramPluginPath, windowId: window.webContents.id, ownsWindow: id => mainWindows.has(id), emit: (channel, value) => {
      if (channel === 'digram:render-request') sendToMainWindow(focusedMainWindow(), channel, value);
      else emit(channel, value);
    }, enabled: () => digramEnabled,
    chooseExportPath: async ({ defaultPath, format }) => {
      const result = await dialog.showSaveDialog(window, { defaultPath,
        filters: [{ name: format.toUpperCase(), extensions: format === 'jpg' ? ['jpg', 'jpeg'] : [format] }] });
      return result.canceled ? undefined : result.filePath;
    },
  });
  early.add(() => digram.shutdown());
  registerDigramHandlers(registry, { service: digram });
  // The 3D surface: one document per task backed by an in-process WASM kernel.
  // No child process and no runtime download, so constructing this is cheap and
  // safe to do unconditionally; the kernel loads lazily on first evaluation.
  model3d = new Model3DService({
    configRoot, windowId: window.webContents.id, ownsWindow: id => mainWindows.has(id),
    workspaces, emit: (channel, value) => {
      if (channel === 'model3d:render-request') sendToMainWindow(sessionMainWindow(string(object(value)?.sessionId)), channel, value);
      else emit(channel, value);
    }, enabled: () => model3dEnabled,
    onPublished: (sessionId, paths) => artifactPaths.recordMany(sessionId, paths),
  });
  early.add(() => model3d.shutdown());
  registerModel3DHandlers(registry, { service: model3d });
  let browserRuntimeAvailable = true;
  const browserPreferences = new BrowserPreferences({
    configRoot, request: (method, params) => sessions.request(method, object(params) ?? {}),
    resourceDirs,
    setPluginEnabled: async enabled => plugins.toggle({ id: 'browser@builtin', enabled }),
    changed: action => {
      configuration.markChanged();
      if (['set-origin-policy', 'remove-origin-policy', 'set-approval-mode', 'add-origin', 'remove-origin', 'set-site-permission'].includes(action ?? '')) {
        browserAccess.invalidate();
        browserPermissions.clear();
        browserSecretFills.clear();
        browser.refreshPermissions();
      }
      emit('settings:browser-use:changed', browserSnapshot());
      browser.publish();
    },
  });
  const browserSnapshot = (): Json => ({ ...browserPreferences.get(), browserAvailable: browserRuntimeAvailable });
  const withBrowserAvailability = (result: Json): Json => {
    const value = object(result);
    if (!value) return result;
    const settings = object(value.settings) ?? {};
    return Object.keys(settings).length
      ? { ...value, settings: { ...settings, browserAvailable: browserRuntimeAvailable } }
      : value;
  };
  // Browser pages ask for permissions through the product window's own dialog
  // rather than an operating-system box: park the question, push it to the
  // renderer and wait for its answer channel.
  const browserPermissions = new PendingBrowserPermissions(undefined, requestId => emit('browser-use:permission-cancelled', { requestId }));
  early.add(() => browserPermissions.clear());
  const browserSecretFills = new PendingBrowserSecretFills(undefined, (requestId, reason) => emit('browser-use:secret-fill-cancelled', { requestId, reason }));
  early.add(() => browserSecretFills.clear());
  const browserAccess = new BrowserAccessController({
    access: (url, resource) => browserPreferences.access(url, resource),
    request: async (sessionId, origin, resource, signal) => {
      const { requestId, answered } = browserPermissions.request({ sessionId, origin, pageUrl: origin, permission: `browser:${resource}` });
      const cancelled = (): void => { browserPermissions.answer(requestId, false); };
      signal?.addEventListener('abort', cancelled, { once: true });
      sendToMainWindow(sessionMainWindow(sessionId), 'browser-use:permission-request', { requestId, sessionId, origin, pageUrl: origin, permission: `browser:${resource}` });
      try { if (signal?.aborted) cancelled(); return await answered; }
      finally { signal?.removeEventListener('abort', cancelled); }
    },
  });
  const browser: BrowserManager = new BrowserManager({
    window, configRoot, managedWindows: true,
    emit: (channel, value) => sendToMainWindow(mainWindows.get(browser.windowId) ?? window, channel, value),
    enabled: () => browserPreferences.enabled(),
    available: () => browserRuntimeAvailable,
    navigationAllowed: url => browserPreferences.allowsNavigation(url),
    authorize: (sessionId, url, resource, signal) => browserAccess.authorize(sessionId, url, resource, signal),
    sitePermission: (origin, permission) => browserPreferences.sitePermission(origin, permission),
    sitePermissionDenials: permission => browserPreferences.permissionDenialOrigins(permission),
    downloadDirectory: () => String(browserPreferences.get().downloadDirectory ?? app.getPath('downloads')),
    promptForUserDownloads: () => browserPreferences.get().promptForDownloads === true,
    chooseDownloadPath: async request => {
      const result = await dialog.showSaveDialog(focusedMainWindow(), { defaultPath: request.defaultPath });
      return result.canceled ? undefined : result.filePath;
    },
    requestPermission: async request => {
      const { requestId, answered } = browserPermissions.request(request);
      sendToMainWindow(mainWindows.get(browser.windowId) ?? window, 'browser-use:permission-request', { requestId, ...request });
      return answered;
    },
    requestSecretFill: (prompt, inject) => {
      const ownerWindow = mainWindows.get(browser.windowId) ?? window;
      const parked = browserSecretFills.request({
        ...prompt,
        windowId: ownerWindow.webContents.id,
        inject,
      });
      sendToMainWindow(ownerWindow, 'browser-use:secret-fill-request', parked.request as unknown as Json);
      return { result: parked.result, cancel: parked.cancel };
    },
    onReopenClosedShortcut: conversationId => {
      void reopenClosedTarget({ preferBrowserTab: true, conversationId })
        .catch(error => log.write('window-restore-shortcut', String(error)));
    },
  });
  early.add(() => { browserRuntimeAvailable = false; browser.dispose(); });
  syncBrowserPluginState = async () => {
    await browserPreferences.refreshEnabled();
    browserAccess.invalidate();
    browserPermissions.clear();
    browserSecretFills.clear();
    browser.refreshPermissions();
    emit('settings:browser-use:changed', browserSnapshot());
    browser.publish();
  };
  if (app.isPackaged && options.browserSecretCipher) throw new Error('A packaged application cannot use fixture credential encryption.');
  const browserData = new BrowserDataManagement({ manager: browser, configRoot, resourceDirs, packaged: app.isPackaged, sourceRoots: options.browserImportRoots, fixtureCipher: options.browserSecretCipher,
    windowForOwner: id => mainWindows.get(id),
    emit: (id, snapshot) => { const owner = mainWindows.get(id); if (owner) sendToMainWindow(owner, 'settings:browser-use:import-progress', snapshot as unknown as Json); },
    chinese: () => nativeMenuUsesChinese(kvGet('language', configRoot), edition.defaultLanguage, app.getLocale()),
  });
  early.add(() => browserData.close());
  await browserData.start();
  const annotationStaging = new Map<string, string>();
  const browserAnnotations = new AnnotationSessionManager({ browser, persistence: {
    save: async input => {
      const stored = object(await attachments.upload({ name: 'browser-annotation.png', type: input.mimeType, buffer: input.bytes.toString('base64') }));
      const path = string(stored?.path);
      if (!path) throw new Error('The browser annotation attachment could not be saved.');
      annotationStaging.set(input.snapshotId, path);
      // Drafts can precede a saved conversation. Their preview contains only
      // the screenshot already captured for this owning renderer.
      return { path, name: 'browser-annotation.png', mimeType: input.mimeType, size: input.bytes.length,
        width: input.width, height: input.height, previewUrl: `data:image/png;base64,${input.bytes.toString('base64')}` };
    },
    commit: async input => { annotationStaging.delete(input.snapshotId); },
    discard: async (id, path) => {
      const staged = annotationStaging.get(id);
      if (!staged || path && path !== staged) return;
      annotationStaging.delete(id);
      await rm(staged, { force: true });
    },
  } });
  early.add(() => browserAnnotations.dispose());
  const nativeContentFind = new NativeContentFind({
    onClose: ownerId => { const owner = mainWindows.get(ownerId); if (owner) sendToMainWindow(owner, 'keymap:run-command', { commandId: 'closeContentFind' }); },
    target: ownerId => {
    if (!mainWindows.has(ownerId) || browser.windowId !== ownerId) return null;
    try { return browser.page(browser.conversationId).view.webContents; }
    catch { return null; }
  } });
  early.add(() => nativeContentFind.close());
  runPreview = new RunPreview(browser, (sessionId, toolCallId) => emit('run-preview:changed', { sessionId, toolCallId }));
  dynamicTools.register(RUN_PREVIEW_TOOL_SPEC, (args, engineId, signal, callId) => {
    const context = hostToolContext(engineId, signal);
    return runPreview.start(args, context.sessionId, callId, context.assertCurrent);
  });
  browserMcp = new BrowserMcpServer(browser, {
    releaseAccess: id => browserAccess.release(id),
    chromeEnabled: () => browserPreferences.get().chromeEnabled === true,
    chromeExtensionRoot: join(resourceDirs[0]!, 'plugins-builtin', 'browser', 'chrome-extension'),
    // The managed-policy install points Chrome at this HTTPS update manifest;
    // the CRX beside it is published by scripts/package-chrome-extension.mjs.
    chromePolicyUpdateManifestUrl: process.env.KLAUS_CHROME_EXT_MANIFEST ?? initialRegionStore.serverUrl() + '/ext/update_manifest.xml',
    buildStamp: app.getVersion(),
    reportDiagnostic: message => log.write('chrome', message),
    beginOperation: id => pip?.service.beginOperation(id),
    observeResult: (id, lease, result) => { if (typeof lease === 'number') pip?.service.browserResult(id, lease, result); },
  });
  // A refreshed deploy copy lets a running unpacked extension take over the
  // new build at its next idle moment, without any user action.
  void browserMcp.chrome.syncDeployedExtension().catch(() => {});
  early.add(() => browserMcp.shutdown());
  registerBrowserHandlers(registry, {
    selectWindow: context => {
      const owner = mainWindows.get(context.senderId);
      if (context.role !== 'main' || !owner || owner.isDestroyed()) throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'This window does not own a browser surface');
      const fields = object(context.args[0]) ?? {};
      if (context.channel === 'browser-use:set-conversation' && typeof fields.conversationId === 'string') conversationOwners.set(fields.conversationId, context.senderId);
      const passive = browser.passiveWindowRequest(owner, context.channel, fields);
      if (passive !== undefined) return passive;
      browser.adoptWindow(owner); return undefined;
    },
    manager: browser, data: browserData, annotations: browserAnnotations, preview: runPreview, sites: new SiteOpener(configRoot, browser), chrome: browserMcp.chrome, permissions: browserPermissions, secretFills: browserSecretFills, getSettings: () => browserSnapshot(),
    setEnabled: async enabled => withBrowserAvailability(await browserPreferences.setEnabled(enabled)),
    mutateSettings: async (action, value) => withBrowserAvailability(await browserPreferences.mutate(action, value)),
    chooseDownloadDirectory: async () => {
      const result = await dialog.showOpenDialog(focusedMainWindow(), { properties: ['openDirectory', 'createDirectory'],
        defaultPath: String(browserPreferences.get().downloadDirectory ?? app.getPath('downloads')) });
      if (result.canceled || !result.filePaths[0]) return { ok: true, cancelled: true };
      return withBrowserAvailability(await browserPreferences.mutate('set-preferences', { downloadDirectory: result.filePaths[0] }));
    },
  });
  const native = createNativeRuntime(window, registry, {
    configRoot, packaged: app.isPackaged, fixtureAddonPath: options.nativeFixtureAddonPath,
    sessionWorkdir: id => workspaces.remoteBinding(id) ? workspaces.resolveSessionDirectory(id) : null,
    deliver: (id, channel, value) => delivery.deliver(id, channel, value),
    log: (kind, detail) => log.write(kind, detail),
    searchRoots: async id => ({ root: await workspaces.sessionDirectory(id), extraRoots: workspaces.extraRoots(id) }),
  });
  early.add(() => native.shutdown());
  const ssh = createSshRuntime(window, registry, {
    addonPath: native.addonPath, identity: options.sshIdentity,
    deliver: (id, channel, value) => delivery.deliver(id, channel, value),
    log: (kind, message) => log.write(kind, message),
  });
  early.add(() => ssh.shutdown());
  const sshFiles = new SshFileService({ pool: ssh.pool, log: message => log.write('ssh-files', message) });
  const sshOwnerOf = (id: string): number | null => workspaces.remoteBinding(id) ? sessionMainWindow(id).webContents.id : null;
  registerRemoteWorkspaceTools(dynamicTools, { sshFiles, binding: id => {
    const workdir = workspaces.remoteBinding(id);
    return workdir ? { workdir, senderId: sessionMainWindow(id).webContents.id } : null;
  } });
  const credentials = new NativeSubscriptionCredentials({ configRoot, userHome: options.externalAuthHomeDir ?? homedir(), addon: native.addon,
    ...(process.platform === 'win32' ? {
      windowsSafeStorage: safeStorage, windowsKeyError: options.windowsProfile?.keyError,
      windowsLegacyPlaintextProof: options.windowsProfile?.legacyPlaintextProof,
      windowsLegacyMigrationJournal: options.windowsProfile?.legacyMigrationJournal,
      windowsLegacyPlaintextCleanupSha256: options.windowsProfile?.legacyPlaintextCleanupSha256,
    } : {}),
  });
  early.add(() => credentials.close(2500));
  if (resolve(configRoot) === resolve(join(homedir(), '.klaus'))) {
    const userHome = options.externalAuthHomeDir ?? homedir();
    await migrateLegacyInternationalKeychain({
      configRoot,
      legacyConfigRoot: join(userHome, '.klaus-international'),
      userHome,
      currentCredentials: credentials,
      addon: native.addon,
      log: (kind, detail) => log.write(kind, detail),
    });
  }
  if (process.platform === 'win32') {
    const syncResult = await credentials.syncClaudeEngineCopy().catch(error => ({
      synced: false,
      error: error instanceof Error ? error.message : String(error),
    }));
    if (syncResult.synced) log.write('credentials', 'Synced Windows Claude subscription credential copy for engine');
    else if (syncResult.error) log.write('credentials', `Windows Claude credential copy sync skipped (${syncResult.error})`);
  }
  mcpRuntime = createMcpRuntime(window, registry, {
    configRoot, sessions, state, workspaces, configuration: mcp, credentials,
    openExternal: options.openMcpAuthorizationUrl ?? (url => shell.openExternal(url)),
    emit, log: (kind, message) => log.write(kind, message),
  });
  early.add(() => mcpRuntime?.close());
  connectors = createConnectorsRuntime(registry, { configRoot, userHome: options.externalAuthHomeDir ?? homedir(),
    permissionRules: () => permissionRules.snapshot(), runtimeActive: () => mcpRuntime!.service.hasLiveSession(), runtimeStatus: () => mcpRuntime!.service.status(),
    currentTurn: id => state.runningTurnId(id), directory: id => sessions.directory(id),
    guardInteraction: async (_id, signal) => {
      signal.throwIfAborted(); const status = computerUse?.recording.status();
      if (status?.recording === true || status?.state === 'approving' || status?.state === 'starting') throw new Error('App interactions are paused while the user records a demonstration');
    },
    onElicitationCancelled: (sessionId, requestId) => events.cancelHostQuestion(sessionId, requestId),
    isAllowedForSession: (sessionId, connectorId) => bots ? bots.isConnectorAllowedForSession(sessionId, connectorId) : true,
    authorizeToolCall: (sessionId, connectorId, toolName) => bots?.authorizeConnectorToolCall(sessionId, connectorId, toolName, unattended(sessionId)),
    ensureDefaultAskRules: serverNames => permissionRules.ensureDefaultConnectorAskRules(serverNames),
    onChanged: async () => {
      mcpRevision++;
      await refreshBoundHostCapabilities('connectors', state.bindings());
      emit('app:preferences-changed', { key: 'connectors' }); emit('mcp:status:updated', { cwd: null });
    },
    log: (kind, detail) => log.write(kind, detail),
  });
  early.add(() => connectors?.shutdown());
  const senderId = window.webContents.id;
  windows.register(senderId, 'main');
  broadcaster.addTarget({ id: senderId, role: 'main' });
  const previews = new Set<BrowserWindow>();
  const closePreviews = (): void => { for (const preview of previews) if (!preview.isDestroyed()) preview.destroy(); };
  early.add(closePreviews);
  const openPreviewWindow = async (options: { kind: string; filePath: string; sessionId?: string; displayName?: string }): Promise<void> => {
    const preview = createArtifactWindow(edition.productName), id = preview.webContents.id;
    previews.add(preview); windows.register(id, 'artifact'); broadcaster.addTarget({ id, role: 'artifact' });
    preview.on('closed', () => { previews.delete(preview); subscriptions.clearOwner(id); windows.unregister(id); broadcaster.removeTarget(id); delivery.closeOwner(id); });
    preview.on('resize', () => { if (!preview.webContents.isDestroyed()) preview.webContents.send(HOST_CHANNELS.resized); });
    const query = Object.fromEntries(Object.entries(options).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    try { await preview.loadURL(appUrl('artifact.html') + '?' + new URLSearchParams(query)); preview.show(); }
    catch (error) { if (!preview.isDestroyed()) preview.destroy(); throw error; }
  };
  const documents = registerDocumentHandlers(registry, {
    configRoot, withFiles: (paths, work) => workspaces.withDirectoryOperation(async () => paths, work),
    specScope: async sessionId => {
      if (!sessions.canReadSessionMedia(sessionId)) throw new IpcHandlerError('UNKNOWN_SESSION', 'The selected conversation is unavailable');
      const roots = [workspaces.resolveSessionDirectory(sessionId), ...workspaces.extraRoots(sessionId)];
      const plans = state.pendingApprovalCards(sessionId).flatMap(card => {
        const request = object(card) ?? {}, input = object(request.toolInput ?? {}) ?? {};
        const name = string(request.toolName);
        return ['create_plan', 'CreatePlan', 'exit_plan_mode', 'ExitPlanMode'].includes(name) && typeof input.planFilePath === 'string' ? [input.planFilePath] : [];
      });
      const planRoot = await realpath(join(configRoot, 'plans')).catch(() => '');
      for (const path of plans) {
        if (!planRoot || !path.endsWith('.md') || isSpecialLocalPath(path)) continue;
        if (await realpath(dirname(path)).catch(() => '') === planRoot) artifactPaths.record(sessionId, path);
      }
      return { roots, plans: artifactPaths.paths(sessionId) };
    },
    openPath: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    openMemoryWindow: filePath => openPreviewWindow({ kind: 'memory', filePath }),
    chooseSpecExportPath: options.chooseSpecExportPath ?? (async name => {
      const result = await dialog.showSaveDialog(window, { defaultPath: name, filters: [{ name: 'Markdown', extensions: ['md'] }] });
      return result.canceled ? undefined : result.filePath;
    }),
  });
  early.add(() => documents.close());
  const skills = registerSkillHandlers(registry, {
    workspaces, request: (method, params) => sessions.request(method, object(params) ?? {}), openPreviewWindow,
    bundledSkills: () => extensions.discovery.bundledSkills(),
    onChanged: async () => { await invalidateSkillCatalog(); emit('app:preferences-changed', { key: 'skills' }); },
  });
  early.add(() => skills.close());
  const skillMarket = new SkillMarketService({ skills,
    endpoint: () => { const token = object(readStoredAuth(configRoot))?.token;
      return resolveSkillMarketEndpoint({ serverUrl: account.serverUrl, token: typeof token === 'string' ? token : undefined, environment: process.env }); },
    onChanged: async () => { await invalidateSkillCatalog(); emit('app:preferences-changed', { key: 'skills' }); },
    onProgress: progress => { push('skills:progress', { ...progress }); },
  });
  registerSkillMarketHandlers(registry, skillMarket);
  early.add(() => skillMarket.close());
  // The sub-agent plaza. Install delegates to the existing agent-file writer, so
  // a plaza install and a hand-authored agent share one validation, one atomic
  // write and one live-session invalidation path.
  const agentMarket = new AgentMarketService({ configRoot,
    saveAgent: payload => extensions.agentsSave(payload),
    endpoint: () => { const token = object(readStoredAuth(configRoot))?.token;
      const baseUrl = account.serverUrl.replace(/\/+$/, '');
      return baseUrl ? { baseUrl, ...(typeof token === 'string' && token ? { token } : {}) } : undefined; },
    onProgress: progress => { push('agents:progress', { ...progress }); },
  });
  registerAgentMarketHandlers(registry, agentMarket);
  early.add(() => agentMarket.close());
  const marketEndpoint = () => {
    const token = object(readStoredAuth(configRoot))?.token;
    return resolveSkillMarketEndpoint({ serverUrl: account.serverUrl, token: typeof token === 'string' ? token : undefined, environment: process.env });
  };
  const mcpOAuthOptions = { baseURL: options.mcpDeviceBaseUrl, marketEndpoint };
  const mcpBuiltins = new McpBuiltinService({ configRoot, mcp,
    endpoint: marketEndpoint,
    deviceClientId: (id, catalog) => resolveMcpDeviceClientId(configRoot, id, catalog, process.env, mcpOAuthOptions),
    log: message => log.write('mcp-catalog', message),
  });
  const mcpDiagnostics = new McpDiagnosticsService({ configRoot, mcp });
  registerMcpBuiltinHandlers(registry, mcpBuiltins, mcpDiagnostics);
  early.add(() => mcpBuiltins.close());
  early.add(() => mcpDiagnostics.close());
  const mcpDevice = new McpDeviceService({ configRoot, ...mcpOAuthOptions,
    catalog: () => mcpBuiltins.catalog(), install: (payload, signal) => mcpBuiltins.install(payload, signal),
  });
  registerMcpDeviceHandlers(registry, mcpDevice);
  early.add(() => mcpDevice.close());
  const externalImport = new ExternalAgentImportService({ home: options.externalImportHome ?? homedir(), appData: process.env.APPDATA,
    workspaces, request: (method, params) => sessions.request(method, object(params) ?? {}), skills, hooks: hooksStyles, mcp, plugins, cron: cronStore,
    onChanged: async () => {
      configuration.markChanged();
      await sessions.reloadPermissionRules();
      powerRuntime?.changed();
      emit('app:preferences-changed', { key: 'external-agent-import' });
      emit('app:preferences-changed', { key: 'cron' });
    },
  });
  registerExternalAgentImportHandlers(registry, externalImport);
  early.add(async () => {
    const results = await Promise.allSettled([externalImport.close(), skills.close(), plugins.close(), skillMarket.close(), pluginMarketplaces.close(), officialPlugins.close()]);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'External import startup resources did not finish closing');
  });
  registerWorkspaceHandlers(registry, { workspaces, configRoot, push, onSessionWorkdirChanged: () => {},
    // The dragged Projects-section order lives in the workspace store, not in a
    // settings:kv row, so nothing else broadcasts it. Other windows have to hear
    // about a reorder or they keep the arrangement they painted before the drag.
    onProjectOrderChanged: () => emit('app:preferences-changed', { key: SIDEBAR_PROJECT_ORDER_CHANGED_KEY }),
    onDeleteWorkspaceSessions: async ids => {
      for (const id of ids) {
        // The bindings are already gone in the same transaction; a transcript
        // that is missing on disk must not fail the group deletion.
        try { await sessions.deleteSession(id); } catch { /* already gone */ }
      }
    },
    pickDirectory: async () => null, pickDirectories: async () => [] });
  const hydrateOnePreviewSession = async (targetId: string): Promise<void> => {
    if (!targetId || hydratedPreviewSessions.has(targetId)) return;
    hydratedPreviewSessions.add(targetId);
    try {
      await sessions.storedHistory(targetId);
    } catch {
      // Unstored or unavailable sessions simply contribute no history paths.
    }
  };
  const hydratePreviewSession = async (sessionId: string): Promise<void> => {
    await hydrateOnePreviewSession(sessionId);
    if (bots) {
      for (const text of bots.groupReplyTextsForSession(sessionId)) {
        artifactPaths.recordPublishedFiles(sessionId, text);
      }
      for (const associatedId of bots.associatedPreviewSessions(sessionId)) {
        await hydrateOnePreviewSession(associatedId);
      }
    }
  };
  files = registerFileHandlers(registry, {
    workspaces, push,
    openPath: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    revealPath: path => shell.showItemInFolder(path), trashPath: path => shell.trashItem(path),
    requestSession: id => sessions.fileChanges(id),
    toFileUrl: (path, id, displayName) => media.grant(path, id, displayName),
    toHtmlPreviewUrl: (path, id, scopeRoot) => media.grantHtmlPreview(path, id, scopeRoot),
    toWidgetUrl: (path, id, scopeRoot) => media.grantWidgetSnapshot(path, id, scopeRoot),
    widgetSnapshot: (id, widgetId, revision, path) => widgets.snapshotPath(id, widgetId, revision, path),
    mediaScope,
    producedBySession: (path, id) => artifactPaths.has(id, path),
    citedBySession: (path, id) => artifactPaths.hasCited(id, path),
    associatedPreviewSessions: id => bots?.associatedPreviewSessions(id) ?? [],
    prepareAssociatedSession: id => sessions.prepareSessionMedia(id),
    hydratePreviewSession,
    authorizePreviewPath: (path, id) => artifactPaths.record(id, path, true),
    sshFiles, sshOwner: sshOwnerOf,
    log: message => log.write('files', message),
    openPreviewWindow,
    saveCopyDialog: async (senderId, defaultName) => {
      const contents = webContents.fromId(senderId);
      const owner = (contents && BrowserWindow.fromWebContents(contents)) ?? window;
      const result = await dialog.showSaveDialog(owner, { defaultPath: defaultName });
      return result.canceled || !result.filePath ? undefined : result.filePath;
    },
    saveOfficeDialog: async (senderId, defaultPath, filters) => {
      const contents = webContents.fromId(senderId);
      const owner = (contents && BrowserWindow.fromWebContents(contents)) ?? window;
      const result = await dialog.showSaveDialog(owner, { defaultPath, filters });
      return result.canceled || !result.filePath ? undefined : result.filePath;
    },
  });
  early.add(() => files?.close());
  const endResourceFiles = files;
  registerEndResourceHandlers(registry, new EndResourceOpener({
    checkedPreviewPath: (sessionId, filePath) => endResourceFiles.previewFilePath(sessionId, filePath),
    openPath: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    revealPath: path => shell.showItemInFolder(path),
    openExternal: url => shell.openExternal(url),
    downloadsDirectory: () => app.getPath('downloads'),
    fileIcon: async path => { const image = await app.getFileIcon(path, { size: 'normal' }); return image.isEmpty() ? undefined : image.toDataURL(); },
    selfBundleId: edition.application,
  }));
  const git = registerGitHandlers(registry, {
    workspaces, push,
    watchesRoot: root => files?.watchesRoot(root) ?? false,
    readLastTurn: async (id, turnId) => {
      const cwd = await workspaces.sessionDirectory(id), liveSessionId = state.liveSession(id);
      if (!liveSessionId) return readLastTurnFromHistory(id, cwd, (method, params) => sessions.request(method, params), turnId);
      return readLastTurnChanges(id, cwd, (method, params) => sessions.request(method,
        method === 'session/fileChanges' ? { ...params, sessionId: liveSessionId } : params), turnId);
    },
    openPath: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    revealPath: path => shell.showItemInFolder(path), sideQuestion: (id, question) => sessions.sideQuestion(id, question),
  });
  summaryCache = git;
  early.add(() => git.close());
  registerDeviceProjectHandlers(registry, { workspaces });
  async function quiesceResources(path: string): Promise<() => void> {
      const releases: Array<() => void> = [];
      const release = (): void => { for (const unlock of releases.splice(0).reverse()) unlock(); };
      try {
        releases.push(await sessions.quiesceDirectory(path));
        releases.push(await files!.quiesceDirectory(path));
        releases.push(await media.quiesceDirectory(path));
        releases.push(await native.quiesceDirectory(path));
        return release;
      } catch (error) { release(); throw error; }
  }
  async function forgetDirectory(path: string): Promise<void> {
      for (const id of await workspaces.detachDirectory(path)) {
        files!.stopWatching(id); mediaLifecycle.onDirectoryDetached(id); digram.releaseSession(id); model3d.releaseSession(id); await browserMcp.releaseSession(id);
      }
  }
  worktreeStorage = new WorktreeStorageService({
    configRoot, git, workspaces, packaged: app.isPackaged,
    sessionRows: async () => (await sessions.storageCatalog()).filter(row => object(row)?.archived !== true)
      .map(row => ({ ...object(row)!, isWorking: sessions.isStorageBusy(String(object(row)?.id ?? '')) })),
    archiveSession: async id => {
      const result = await sessions.setArchived(id, true);
      if (object(result)?.ok === true) emitStorageChatsChanged({ kind: 'archived', sessionIds: [id] });
      return result;
    },
    beforeRemove: async path => {
      const idle: Array<() => void> = [];
      try {
        for (const id of workspaces.sessionsInDirectory(path)) {
          const hold = await sessions.holdIdleStorageDeletion(id);
          if (!hold) throw new IpcHandlerError('WORKTREE_IN_USE', 'A conversation in this worktree is running');
          idle.push(hold);
        }
        const release = await quiesceResources(path);
        return () => { try { release(); } finally { for (const hold of idle.reverse()) hold(); } };
      } catch (error) { for (const hold of idle.reverse()) hold(); throw error; }
    },
    onRemoved: async path => {
      // Archived chats retain their directory and project bindings for snapshot restoration.
      for (const id of workspaces.sessionsInDirectory(path)) {
        files!.stopWatching(id); mediaLifecycle.onDirectoryDetached(id); digram.releaseSession(id); model3d.releaseSession(id); await browserMcp.releaseSession(id);
      }
      emit('app:preferences-changed', { key: 'worktrees' });
    },
    log: message => log.write('worktree-storage', message),
  });
  early.add(() => worktreeStorage?.close());
  const worktrees = registerWorktreeHandlers(registry, {
    git, workspaces, storage: worktreeStorage, beforeRemove: quiesceResources, onRemoved: forgetDirectory,
    openPath: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
  });
  early.add(() => worktrees.close());
  setImmediate(scheduleWorktreeCleanup);
  let closing = false;
  let preparingUpdate = false;
  let restarting = false;
  registry.register('system:restart-app', async () => {
    if (closing) throw new IpcHandlerError('APP_CLOSING', 'The application is shutting down');
    if (!restarting) {
      restarting = true;
      // Relaunch happens after the current process exits. The normal before-quit
      // handler drains host mutations, native resources and the single engine.
      // Keep both recovery stores intact so the next process can offer to
      // resume any turns this restart interrupts.
      activeTurnStore.saveForQuit(resumableSessions(), 'restart');
      await resumeLedger.freeze();
      app.relaunch({ args: process.argv.slice(1).filter(argument => !argument.startsWith(edition.protocol + ':')) });
      setImmediate(() => app.quit());
    }
    return { ok: true };
  }, 'application-lifecycle');
  let shutdownPromise: Promise<void> | undefined;
  let drainPromise: Promise<void> | undefined;
  let tray: Tray | undefined;
  let loginBounds: Electron.Rectangle | undefined;
  const setLoginWindow = (active: boolean): void => {
    if (window.isDestroyed()) throw new IpcHandlerError('WINDOW_CLOSED', 'The application window is closed');
    if (active) {
      loginBounds ??= window.getBounds();
      window.setResizable(false);
      window.setSize(900, 600);
      window.center();
    } else {
      window.setResizable(true);
      if (loginBounds) { window.setBounds(loginBounds); loginBounds = undefined; }
    }
  };
  let shortcuts: DesktopShortcuts | undefined;
  const request = (method: string, params: Json): Promise<Json> => cursorDiagnostics.request(method, () => sessions.request(method, object(params) ?? {}));
  dream = new DreamService({ configRoot, request,
    generation: () => sessions.engine()?.generation,
    subject: id => {
      const current = sessions.engine(), binding = state.bindings().find(row => row.rendererId === id);
      return current && !current.client.isClosed() && binding ? { ...binding, generation: current.generation, busy: state.isWorking(id) } : undefined;
    },
    startDream: async (subject, submissionId) => {
      const current = sessions.engine();
      if (!current || current.client.isClosed() || current.generation !== subject.generation || state.liveSession(subject.rendererId) !== subject.engineId) throw new Error('The dream conversation owner changed');
      return await requestAcknowledged(current.client, 'session/dreamNow', { sessionId: subject.engineId, submissionId }, 'dream') as Json;
    },
    onChanged: () => { configuration.markChanged(); emit('app:preferences-changed', { key: 'dream' }); },
    push: snapshot => push('dream:event', snapshot), log: message => log.write('memory-maintenance', message),
  });
  registerDreamHandlers(registry, dream);
  early.add(() => dream?.close());
  memorySnapshots = new MemorySnapshotService({
    generation: () => sessions.engine()?.generation,
    rendererId: id => state.bindings().find(row => row.engineId === id)?.rendererId ?? '',
    present: async (prompt, signal, snapshotOwner) => {
      const targetId = sessionMainWindow(snapshotOwner.rendererId).webContents.id;
      await subscriptions.wait(targetId, 'memory:snapshot:prompt', signal);
      await delivery.deliver(targetId, 'memory:snapshot:prompt', prompt, signal); return true;
    },
    resolve: async (owner, requestId, resolution) => {
      const current = sessions.engine();
      if (!current || current.client.isClosed() || current.generation !== owner.generation || state.liveSession(owner.rendererId) !== owner.engineId) throw new Error('The memory snapshot conversation owner changed');
      const method = 'decision' in resolution ? 'session/resolveAgentMemorySnapshotDecision' : 'session/settleAgentMemorySnapshotUnavailable';
      const audit = object(await requestAcknowledged(current.client, method, { sessionId: owner.engineId, requestId, ...resolution }, 'agentMemorySnapshotDecision'));
      if (object(audit?.request)?.requestId !== requestId || typeof audit?.status !== 'string' || audit.status === 'requested') throw new Error('The engine did not confirm the memory snapshot response');
    },
    log: message => log.write('memory-snapshot', message),
  });
  registry.register('memory-snapshot:respond', context => memorySnapshots!.respond(object(context.args[0]) ?? {}), 'memory-snapshot');
  early.add(() => memorySnapshots?.close());
  const mobileDiagnostics = new MobileDiagnosticsSwitch(() => engineSettings.row('klaus.providerTrace'), () => {
    mobile?.resetDiagnostics(); mobileDiagnosticLog.reset();
  });
  const mobileDiagnosticLog = new MobileDiagnosticLog(configRoot, mobileDiagnostics.enabled);
  early.add(async () => { await mobileDiagnosticLog.close(); mobileDiagnostics.close(); });
  registerRuntimeWindowsSandboxHandlers(registry, windowsSandboxSetup);
  const engineSettings = registerSettingsHandlers(registry, {
    configRoot, request,
    workspaceDependencies: workspaceDependencySettings,
    networkProxy,
    openConfig: async path => { const error = await shell.openPath(path); if (error) throw new Error(error); },
    log: (kind, detail) => log.write(kind, detail),
    sourceStatus: modelSourceStatus,
    onSettingsChanged: async (key, scope) => {
      if (key === COMPOSER_PREDICTIONS_ENABLED_KEY) await composerPredictions?.invalidateAll();
      await configuration.settingsChanged(key, scope);
      if (key === 'language') {
        const language = kvGet('language', configRoot);
        if (isFailure(language)) throw new IpcHandlerError(language.code, language.message);
        petLanguage = language || edition.defaultLanguage || 'en';
        await desktopPet?.updateSettings({ language: petLanguage.startsWith('zh') ? 'zh' : 'en' });
        petActivity?.refresh();
        prototype.refreshLanguage();
        videoEditing.refreshLanguage();
        ppt.refreshLanguage();
        design.refreshLanguage();
        photoEditing.refreshLanguage();
        motionGraphics.refreshLanguage();
        equityResearch.refreshLanguage();
        novelStudio.refreshLanguage();
      }
      if (key === 'theme') {
        novelStudio.refreshLanguage();
      }
      if (key === 'desktop_pet.realtime_provider') {
        const value = kvGet(key, configRoot);
        petRealtimeProviderId = !isFailure(value) && typeof value === 'string' && value ? value : undefined;
      }
      if (key === 'desktop_pet.realtime_provider' || key.startsWith('desktop_pet.realtime_voice.') || key === 'modelProviders' || key === 'auth_mode' || key === 'composer.main_model' || key === 'bailian.workspace_id') {
        if (key === 'modelProviders') refreshCustomModelCacheRef?.();
        stopScreenRtc();
        invalidateCompanionRealtimeOptions();
        await Promise.allSettled([petRealtime?.refreshAvailability(), chatRealtime?.refreshAvailability(), companionRealtime?.refreshAvailability()]);
        if (key === 'desktop_pet.realtime_provider' || key.startsWith('desktop_pet.realtime_voice.')) {
          await reconnectActiveCompanionRealtimeForVoiceChange();
        }
      }
      if (key === 'klaus.providerTrace') await mobileDiagnostics.refresh();
      emit('app:preferences-changed', { key });
      if (key === 'language') refreshMenus();
      if (key === 'notification.desktop') void notificationAuthorization?.ensure();
      if (key === UPDATER_AUTO_DOWNLOAD_KEY) {
        if (!readAutoDownloadUpdates()) await updater.disableAutomaticDownload();
        else if (updater.snapshot().state === 'available') void updater.check({ automaticNow: true });
      }
      // The two system-hotkey KV rows (`global_shortcut`, `quick_input_shortcut`)
      // no longer drive anything here. They moved into keybindings.json, and
      // `DesktopShortcuts` now reads its accelerators from the KeymapService, so
      // re-applying on a KV write would read the keymap and silently ignore the
      // value just written — a write that appears to succeed and does nothing.
      // The live path is `keymap:set`, which validates, writes, and re-applies the
      // hotkeys in one step; the agent path (`quickInput.setShortcut`) goes
      // through it and still verifies the OS registration took.
    },
  });
  // Migrate before the first consumer, not from the startup-cleanup stack.
  const legacyPermissionDefault = storedPermissionMode(configRoot);
  await engineSettings.migratePermissionDefault(legacyPermissionDefault);
  finishPermissionDefaultMigration(configRoot, legacyPermissionDefault);
  await initializeModelTierMapping(engineSettings, configRoot);
  await mobileDiagnostics.refresh();
  const voice = createVoiceRuntime(window, registry, {
    configRoot, models: voiceModelAccess(engineSettings, request, configRoot, () => sessions.engine(), source => source === 'codex' ? account.codexStatus() : account.subscriptions.claudeStatus(),
      () => setting('language') || edition.defaultLanguage || app.getLocale()), fixture: options.voiceFixture,
    cameraLeaseHeld: senderId => cameraLeaseHeld(webContents.fromId(senderId) ?? null),
    retainOnHide: id => chatVoiceOwnerId === id,
    realtimeReserved: () => chatVoiceRequestId !== undefined,
    onPartialTranscript: async event => {
      if (!computerUse) return undefined;
      return await computerUse.fastCommand({
        text: event.text,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        utteranceId: event.utteranceId,
        source: 'pretranscription',
        silenceMs: event.silenceMs,
      });
    },
    deliver: (id, channel, payload) => {
      if (id === NATIVE_VOICE_OWNER) {
        nativeVoice?.dictationEvent(object(payload) ?? {});
        return Promise.resolve();
      }
      return delivery.deliver(id, channel, payload);
    },
    log: (kind, message) => log.write(kind, message),
  });
  early.add(async () => { if (!(await voice.shutdown()).complete) throw new Error('Voice startup resources did not finish closing'); });
  const petVoiceOwners = new PetVoiceOwners({
    visible: id => desktopPet?.ownsWebContents(id) === true && desktopPet.snapshot().visible,
    attach: id => voice.attachOwner(id), detach: id => voice.detachOwner(id),
    stop: async id => { await petRealtime?.release(id); },
  });
  const petVoiceReleases = petVoiceOwners.releases;
  const attachPetVoice = (id: number): Promise<void> => petVoiceOwners.attach(id);
  const releasePetVoice = (id: number): void => { void petVoiceOwners.release(id).catch(error => log.write('pet-voice-cleanup', String(error))); };
  const composerService = registerComposerHandlers(registry, {
    configRoot, request, engineSettings, push: emit, runtimePolicyProjection,
    sessionCwd: id => sessions.directory(id),
    beforeSessionModelChange: id => sessions.prepareModelChange(id),
    isBotCoordinatorSession: id => sessions.isBotCoordinatorSession(id),
    onSessionConfigChanged: async change => {
      await configuration.composerChanged(change);
      invalidateCompanionRealtimeOptions();
      void petRealtime?.refreshAvailability().catch(error => log.write('pet-realtime-availability', String(error)));
      void chatRealtime?.refreshAvailability().catch(error => log.write('voice-chat-availability', String(error)));
      void companionRealtime?.refreshAvailability().catch(error => log.write('companion-realtime-availability', String(error)));
    },
  });
  composer = composerService;
  let invalidateSubscriptionUsage = (): void => {};
  const CATALOG_REFRESH_COOLDOWN_MS = 60_000;
  const catalogRefreshInflight = new Map<string, Promise<void>>();
  const catalogRefreshLastAt = new Map<string, number>();
  const FORCE_CATALOG_REFRESH_SOURCES = new Set(['codex', 'cursor', 'antigravity']);
  const WARM_CATALOG_REFRESH_SOURCES = new Set(['qoder', 'qwenwork', 'workbuddy', 'kimi', 'bailian', 'minimax', 'zhipu', 'ark', 'gemini', 'kiro', 'trae']);
  const refreshSourceModelCatalogInBackground = (
    rawSource: string,
    refreshOptions?: { force?: boolean; signedOut?: boolean },
  ): void => {
    if (closing) return;
    const source = rawSource.trim().toLowerCase();
    const force = refreshOptions?.force === true;
    const signedOut = refreshOptions?.signedOut === true;
    const supportsForce = FORCE_CATALOG_REFRESH_SOURCES.has(source);
    const supportsWarm = WARM_CATALOG_REFRESH_SOURCES.has(source);
    if (!supportsForce && (!supportsWarm || signedOut)) return;
    if (catalogRefreshInflight.has(source)) return;
    const now = Date.now();
    if (!force && now - (catalogRefreshLastAt.get(source) ?? 0) < CATALOG_REFRESH_COOLDOWN_MS) return;
    catalogRefreshLastAt.set(source, now);
    const method = `${source}/models`;
    const params: Json = supportsForce
      ? { read: signedOut ? 'cached' : 'warm', forceRefresh: true }
      : { read: 'warm' };
    const task = (async () => {
      try {
        await request(method, params);
      } catch (error) {
        if (!closing && !signedOut) {
          log.write('model-catalog-refresh', JSON.stringify({ source, error: String(error) }));
        }
      } finally {
        catalogRefreshInflight.delete(source);
      }
    })();
    catalogRefreshInflight.set(source, task);
  };
  const account = registerAuthHandlers(registry, {
    homeDir: options.externalAuthHomeDir,
    configRoot, request, push: emit, appVersion: app.getVersion(),
    clientConfigCacheTtlMs: 30_000,
    locale: () => app.getLocale(),
    fetch: (input, init) => (networkProxy ? networkProxy.accountFetch(input, init) : fetch(input, init)),
    subscriptionCredentials: credentials, subscriptionFetch,
    checkSourceEgress: source => networkProxy.ensureSourceEgressAllowed(source),
    beforeWipeLocal: async () => {
      if (closing || preparingUpdate || restarting) throw new IpcHandlerError('APP_CLOSING', 'The application is already shutting down');
      await drainForQuit();
    },
    afterWipeLocal: options.restartAfterWipeLocal ?? (() => {
      app.relaunch({ args: process.argv.slice(1).filter(argument => !argument.startsWith(edition.protocol + ':')) });
      restarting = true; setImmediate(() => app.quit());
    }),
    openExternal: url => shell.openExternal(url),
    onRegionChanged: region => {
      updater.setRegion(region);
      void featureGates?.accountChanged();
      emit('app:preferences-changed', { key: 'server_region' });
    },
    onAuthChanged: async change => {
      void composerPredictions?.invalidateAll().catch(error => log.write('prediction-auth-cleanup', String(error)));
      teamCollaboration?.refreshAccount();
      remoteDesktop?.refreshAccount();
      // The server resolves gates per user, so a login/logout changes answers.
      void featureGates?.accountChanged();
      // The guide rides the same payload: a sign-out must not leave the
      // previous account's introduction on screen.
      void onboardingGuide?.accountChanged();
      const signedOut = change?.signedOut === true;
      await configuration.markInferenceChanged(undefined, signedOut ? 'signed-out' : 'credential-changed');
      if (!closing) try { await mobile?.refreshAccount(); } catch (error) { log.write('mobile-account', String(error)); }
    },
    onSubscriptionAuthChanged: async change => {
      // Model-source credentials never alter the signed-in Klaus account, so
      // keep the mobile relay, feature gates, and collaboration watchers intact
      // instead of restarting transports or blocking behind relay readiness.
      invalidateSubscriptionUsage();
      // Authentication callbacks may still own the credential write queue.
      // Invalidate immediately and drain without waiting on that same queue.
      void composerPredictions?.invalidateAll().catch(error => log.write('prediction-auth-cleanup', String(error)));
      // Credential lifecycle broadcasts re-prepare live sessions in the
      // background; sessions that fail under the new credential state settle
      // quietly rather than popping a model-selection toast.
      const signedOut = change?.signedOut === true;
      if (change?.source === 'codex') {
        stopScreenRtc();
        setImmediate(() => refreshSourceModelCatalogInBackground('codex', { force: true, signedOut }));
      }
      await configuration.markInferenceChanged(undefined, signedOut ? 'signed-out' : 'credential-changed');
      mobile?.notePreferencesChanged('auth_mode');
      setImmediate(() => { if (!closing) void configuration.refreshSubagentModelCatalog().catch(error => log.write('subagent-model-catalog', String(error))); });
      if (!signedOut) setImmediate(() => { if (!closing) bots?.retryFailedWakeups('credential-changed'); });
      setImmediate(() => { if (!closing) void networkProxy?.syncToEngine().catch(error => log.write('network-proxy', String(error))); });
      setImmediate(() => { if (!closing) { invalidateCompanionRealtimeOptions(); void petRealtime?.refreshAvailability().catch(error => log.write('pet-realtime-availability', String(error))); void chatRealtime?.refreshAvailability().catch(error => log.write('voice-chat-availability', String(error))); void companionRealtime?.refreshAvailability().catch(error => log.write('companion-realtime-availability', String(error))); } });
    },
    log: (kind, detail) => {
      log.write(kind, detail);
      if (kind === 'cursor-diagnostic') {
        try { const value = JSON.parse(detail); cursorDiagnostics.record('host_auth', value.phase, value.fields); }
        catch { /* Only structured account diagnostics enter the shareable file. */ }
      }
    },
    loginWindow: setLoginWindow,
  });
  early.add(() => account.close());
  accountReady = true;
  early.add(() => networkProxy.close());
  networkProxy.startSystemWatcher();
  void networkProxy.syncToEngine().catch(error => log.write('network-proxy', String(error)));
  void account.subscriptions.hydrateGeminiApiKey().catch(error => log.write('gemini-auth', String(error)));
  composerPredictions = new ComposerPredictions({
    // Only a covered subscription reads remote configuration; every other account
    // runs the prompt this app ships, so neither dependency gates the feature.
    configRoot, fetch: (input, init) => subscriptionFetch(String(input), init ?? {}),
    supported: async () => (await sessions.client()).capabilities?.composerPredictions === true,
    codexAccessToken: async () => await account.subscriptions.codexAccessToken() ?? null,
    context: (id, signal) => sessions.predictionContext(id, signal),
    run: (id, sourceTurnId, prompt, effort, signal) => sessions.predictMessage(id, sourceTurnId, prompt, effort, signal),
  });
  registerComposerPredictionHandlers(registry, composerPredictions);
  early.add(() => composerPredictions?.close());
  const draftPolish = new DraftPolishService({
    configRoot,
    getEngine: () => sessions.engine(),
  });
  registerDraftPolishHandlers(registry, draftPolish);
  early.add(() => draftPolish.close());
  // Server-controlled feature gates. Created before the surfaces they gate so
  // every consumer reads a live service; the boot snapshot comes from the
  // local cache and the network refresh follows on the service's own timer.
  featureGates = new FeatureGatesService({
    configRoot,
    clientConfig: () => account.clientConfig(),
    accountId: () => {
      const user = object(object(readStoredAuth(configRoot))?.user);
      if (typeof user?.id === 'string') return account.scopeAccountId(user.id);
      return account.region() === 'international' ? 'international:__guest__' : null;
    },
    serverUrl: () => account.serverUrl,
    push: features => emit('feature-gates:updated', { features }),
    onChanged: () => teamCollaboration?.refreshGate(),
    onRelayUrlChanged: () => {
      if (!closing) mobile?.refreshRelayEndpoint();
    },
    log: message => log.write('feature-gates', message),
  });
  early.add(() => { featureGates?.close(); });
  registerFeatureGateHandlers(registry, featureGates);
  featureGates.start();
  // The post-upgrade guide rides the same control-plane payload as the gates,
  // but is fail-closed without a disk cache: a withdrawn guide must not replay
  // from a stale file after the server pulled it.
  onboardingGuide = new OnboardingGuideService({
    clientConfig: () => account.clientConfig(),
    accountId: () => {
      const user = object(object(readStoredAuth(configRoot))?.user);
      if (typeof user?.id === 'string') return account.scopeAccountId(user.id);
      return account.region() === 'international' ? 'international:__guest__' : null;
    },
    push: config => emit('onboarding-guide:updated', { config: config as unknown as Json }),
    log: message => log.write('onboarding-guide', message),
  });
  early.add(() => { onboardingGuide?.close(); });
  registerOnboardingGuideHandlers(registry, onboardingGuide);
  onboardingGuide.start();
  teamCollaboration = registerTeamCollaborationHandlers(registry, {
    configRoot, serverUrl: () => account.serverUrl, scopeAccount: id => account.scopeAccountId(id), sessions,
    // Fail-closed: until the server resolves the gate for this account, the
    // collaboration surface stays dark (see services/feature-gates.ts).
    gateEnabled: () => featureGates?.enabled('teamCollaboration') ?? false,
    saveFile: async (name, bytes, assertCurrent) => {
      const result = await dialog.showSaveDialog(window, { defaultPath: name });
      assertCurrent();
      if (result.canceled || !result.filePath) return false;
      await writeFile(result.filePath, bytes, { mode: 0o600 });
      return true;
    },
    account: () => {
      const stored = object(readStoredAuth(configRoot)), user = object(stored?.user);
      return typeof user?.id === 'string' && typeof stored?.token === 'string' && stored.token
        ? { id: user.id, token: stored.token } : null;
    },
    authorizationExpired: () => account.authorizationExpired(),
    push, log: message => log.write('team-collaboration', message),
    rendererId: engineId => state.bindings().find(binding => binding.engineId === engineId)?.rendererId,
    bindSessionDirectory: (sessionId, directory) => {
      bindSessionWorkdir(sessionId, directory, configRoot);
      configuration.markChanged(sessionId);
    },
    modelOptions: source => composerService.options(source),
    agentDefinitions: () => extensions.discovery.agents(),
    configureSessionModel: (sessionId, model) => {
      bindCollaborationModel(configRoot, sessionId, model);
      configuration.markChanged(sessionId);
    },
    pickDirectory: async () => {
      const result = await dialog.showOpenDialog(window, { properties: ['openDirectory'] });
      return result.canceled ? null : result.filePaths[0] ?? null;
    },
  });
  early.add(() => teamCollaboration?.close());
  teamCollaboration.start();
  qwenworkReadopt = () => account.subscriptions.qwenworkReadopt();
  workbuddyReadopt = () => account.subscriptions.workbuddyReadopt();
  cursorReadopt = () => account.subscriptions.cursorReadopt();
  const imageFailures = new ImageFailureLog(configRoot);
  mediaGeneration = new MediaGenerationService({
    features: new ModelFeatureSettings(configRoot), workspaces, imageFailures, imageTrace: log,
    google: {
      models: () => engineSettings.listModels(),
      credential: async (id, signal) => {
        const client = await sessions.client();
        signal.throwIfAborted();
        const value = object(await client.requestWithTimeout('model/credential/read', { id }, 15_000));
        if (client.isClosed() || sessions.engine()?.client !== client || value?.error) throw new Error('Credential unavailable');
        return typeof value?.apiKey === 'string' ? value.apiKey.trim() : '';
      },
      geminiSource: async signal => {
        signal.throwIfAborted();
        const useProxy = networkProxy!.useProxyForSource('gemini');
        const stored = readStoredGeminiApiKey(configRoot);
        if (!stored?.apiKey) return { configured: false, useProxy };
        return { configured: true, apiKey: stored.apiKey, ...(stored.apiBase ? { baseUrl: stored.apiBase } : {}), useProxy };
      },
      fetch: (url, init, useProxy) => networkProxy!.customModelFetch(url, init, useProxy),
    },
    subscriptions: account.subscriptions, qoder: createQoderMediaFacade(() => sessions.engine()),
    qwenwork: createQwenworkNativeMediaFacade(() => sessions.engine()),
    cursor: createCursorMediaFacade(() => sessions.engine()),
    workbuddy: createWorkbuddyMediaFacade(() => sessions.engine()),
    antigravity: createAntigravityMediaFacade(() => sessions.engine()),
    trae: createTraeMediaFacade(() => sessions.engine()),
    minimax: createMinimaxMediaFacade(() => sessions.engine()),
    bailian: createBailianMediaFacade(() => sessions.engine()),
    onPublished: (sessionId, paths) => artifactPaths.recordMany(sessionId, paths),
  });
  early.add(() => mediaGeneration?.close());
  registerMediaGenerationTools(dynamicTools, mediaGeneration, (_name, engineId, signal) => {
    const context = hostToolContext(engineId, signal);
    const provider = state.sessionProvider(context.sessionId);
    const source = provider?.source;
    if (!source) throw new IpcHandlerError('SESSION_UNAVAILABLE', 'The calling conversation has no active model source');
    // Media tools run on their own global backend selection, so the
    // conversation's language source supplies optional model attribution. Losing
    // the conversation cancels generation through the context's assertCurrent.
    return { ...context, source, ...(source === 'cursor' ? { modelSelection: provider!.selection } : {}) };
  });
  const usage = new UsageService({
    authMode: sessionId => readSessionModel(sessionId || '', configRoot).source,
    claudeCacheKey: async () => claudeUsageCacheKey(await account.subscriptions.claudeAccounts()),
    antigravityCacheKey: () => readAntigravityUsageCacheKey(configRoot),
    sourceStatus: modelSourceStatus,
    fetch: subscriptionFetch,
    models: async signal => {
      signal?.throwIfAborted(); const client = await sessions.client(), rows = await engineSettings.listModels();
      const configured: Json[] = [];
      for (const raw of rows) {
        signal?.throwIfAborted(); if (client.isClosed() || sessions.engine()?.client !== client) throw new Error('The usage engine connection changed');
        const row = object(raw) ?? {}, credential = object(await client.requestWithTimeout('model/credential/read', { id: row.id! }, 15_000));
        if (!credential || credential.error != null || (credential.apiKey != null && typeof credential.apiKey !== 'string')) throw new Error('The engine returned an invalid model credential state');
        const hasCredential = (typeof credential.apiKey === 'string' && !!credential.apiKey.trim())
          || allowsEmptyApiKeyForCustomEndpoint(typeof row.provider === 'string' ? row.provider : null, typeof row.baseUrl === 'string' ? row.baseUrl : null);
        configured.push({ name: row.name ?? null, provider: row.provider ?? null, model: row.model ?? null, hasCredential });
      }
      signal?.throwIfAborted(); if (client.isClosed() || sessions.engine()?.client !== client) throw new Error('The usage engine connection changed'); return configured;
    },
    onRenewal: url => {
      log.write('bailian-console-renewal', JSON.stringify({ outcome: 'opening' }));
      void shell.openExternal(url).catch(error => log.write('bailian-console-renewal', JSON.stringify({ outcome: 'failed', error: String(error) })));
    },
    onUsageRefreshed: (mode, refreshOptions) => {
      refreshSourceModelCatalogInBackground(mode, { force: refreshOptions.force });
    },
    codexAccessToken: signal => account.subscriptions.codexAccessToken(signal),
    qwenworkRecover: () => account.subscriptions.qwenworkReadopt(),
    request: async (method, params, signal) => {
      signal?.throwIfAborted(); const client = await sessions.client(); signal?.throwIfAborted();
      // An allowance read can include a rejected request, renewal and one retry;
      // let the engine return its renewal error before the host deadline wins.
      const timeoutMs = method === 'qwenwork/usage' ? 50_000 : (method === 'antigravity/usage' || method === 'claude/usage' ? 25_000 : 15_000);
      const value = await client.requestWithTimeout(method, params, timeoutMs); signal?.throwIfAborted();
      if (client.isClosed() || sessions.engine()?.client !== client) throw new Error('The usage engine connection changed'); return value;
    },
  });
  invalidateSubscriptionUsage = () => { usage.invalidateClaude(); usage.invalidateAntigravity(); };
  registerUsageHandlers(registry, usage);
  early.add(() => usage.close());
  const feedback = new FeedbackService({ workspaces, imageFailures, appVersion: app.getVersion(), serverUrl: () => account.serverUrl,
    token: () => { const token = object(readStoredAuth(configRoot))?.token; return typeof token === 'string' ? token : undefined; },
    ...createFeedbackWindowAdapter(id => windows.roleOf(id) === 'main' ? mainWindows.get(id) : undefined),
  });
  registerFeedbackHandlers(registry, feedback);
  early.add(() => feedback.close());
  const communicationAccount = () => {
    const auth = object(readStoredAuth(configRoot)), userId = object(auth?.user)?.id;
    return typeof auth?.token === 'string' && auth.token && typeof userId === 'string' && userId ? { token: auth.token, userId } : undefined;
  };
  const communicationAuthorizationExpired = () => { void account.authorizationExpired().catch(error => log.write('mobile-account-revoked', String(error))); };
  const communicationSettings = new MobileSettingsStore(configRoot, () => account.serverUrl, process.env, edition.mobilePort);
  friends = new FriendsService({ configRoot, serverURL: () => account.serverUrl, scopeAccount: id => account.scopeAccountId(id), protocol: edition.protocol, account: communicationAccount, sessions,
    pushMessage: (sessionId, message) => chat.enqueue([{type:'user_message',sessionId,message}]),
    appendDisplayMessage: (sessionId, messageId, text, metadata) => sessions.appendDisplayMessage(sessionId, messageId, text, metadata),
    enabled: () => communicationSettings.read().enabled, authorizationExpired: communicationAuthorizationExpired,
    log: (kind, detail) => log.write(kind, detail),
    language: () => { const value = kvGet('language', configRoot); return typeof value === 'string' && value ? value : edition.defaultLanguage || app.getLocale(); },
    ensureTransport: () => mobile ? mobile.ensureFriendTransport() : Promise.reject(new Error('The desktop transport is starting; retry shortly')),
    apps: async () => {
      const [choices, client] = await Promise.all([discoverFriendApps(computerUse?.ownerAppsAvailable().available ?? false), sessions.client()]);
      return { ...choices, taskCommands: client.capabilities?.taskCommands === true };
    },
    changed: () => { emit('app:preferences-changed', { key: 'friends' }); emit('friends:changed', null); },
    emit: (channel, payload) => emit(channel, payload),
    // A busy paired conversation runs an approved task as its next turn; the
    // turn-end signal wakes that wait.
    onTurnSettled: listener => threadWaitSignals.onChange(listener),
    // An approval may choose another location for a conversation the pair
    // already uses; the binding changes before the engine session is rebuilt.
    relocateSession: async (threadId, location) => {
      workspaces.bindSession(threadId, { workdir: location.localWorkdir ?? location.workdir ?? undefined, workspaceId: location.workspaceId, projectRoot: location.projectRoot });
      configuration.markChanged(threadId); media.revokeSession(threadId); mobile?.noteSessionMetadata(threadId);
    },
    notifyAccess: (sender, path, taskId) => notifications?.friendAccessRequest(sender, path, taskId),
    pendingTask: (sender, prompt, taskId) => notifications?.friendRequest(sender, prompt, taskId),
    friendMessage: info => notifications?.friendMessage(info),
    executionTargets: () => {
      const projects = object(workspaces.projectsList());
      const registry = object(workspaces.list());
      return {
        projects: (Array.isArray(projects?.roots) ? projects!.roots : []).flatMap(raw => {
          const row = object(raw), root = typeof row?.path === 'string' ? row.path : '';
          if (!root) return [];
          const label = typeof row?.label === 'string' && row.label.trim() ? row.label.trim() : basename(root);
          return [{ root, name: label }];
        }),
        workspaces: (Array.isArray(registry?.workspaces) ? registry!.workspaces : []).flatMap(raw => {
          const row = object(raw), id = typeof row?.id === 'string' ? row.id : '';
          if (!id || !Array.isArray(row?.roots)) return [];
          return [{ id, name: typeof row?.name === 'string' ? row.name : '', roots: row.roots.filter((root): root is string => typeof root === 'string') }];
        }),
      };
    },
  });
  registerFriendsHandlers(registry, friends);
  early.add(() => friends?.close());
  bots = new BotsService({
    configRoot,
    sessions: {
      newSession: options => sessions.newSession(options),
      rename: (id, title) => sessions.rename(id, title),
      retireSession: id => sessions.deleteSession(id, false),
      deliverDelegation: (targetId, request) => sessions.deliverDelegation(targetId, request),
      listSessions: () => sessions.listSessions() as unknown as Promise<Json>,
      threadRow: id => sessions.threadRow(id),
      setArchived: (id, archived) => sessions.setArchived(id, archived),
      send: (id, prompt, displayMetadata, mediaPaths) => {
        const metadata = displayMetadata?.botWorkerWakeup === true
          ? displayMetadata
          : {
              ...(displayMetadata ?? {}),
              ...(typeof displayMetadata?.clientMessageId === 'string' && displayMetadata.clientMessageId
                ? {}
                : { clientMessageId: randomUUID() }),
              ...(displayMetadata?.displayText !== undefined ? {} : { displayText: prompt }),
            };
        return sessions.send(
          id,
          {
            text: prompt,
            displayMetadata: metadata,
            ...(mediaPaths && mediaPaths.length > 0 ? { mediaPaths } : {}),
          },
          undefined,
          undefined,
          { frame: true },
        );
      },
      enqueueFollowUp: (id, prompt, displayMetadata) => {
        const queueId = typeof displayMetadata?.clientMessageId === 'string' && displayMetadata.clientMessageId
          ? displayMetadata.clientMessageId
          : randomUUID();
        const displayText = typeof displayMetadata?.displayText === 'string'
          ? displayMetadata.displayText
          : prompt;
        const metadata = {
          ...(displayMetadata ?? {}),
          clientMessageId: queueId,
          displayText,
        };
        return sessions.clientQueueAdd(id, {
          id: queueId,
          item: {
            id: queueId,
            source: 'local',
            editing: false,
            text: displayText,
            finalText: prompt,
            displayText,
            media: [],
            liveAttachments: [],
            selectedTextAttachments: [],
            pastedCards: [],
            clientMessageId: queueId,
            displayMetadata: metadata,
            createdAt: Date.now(),
          },
          dispatchIfIdle: true,
        });
      },
      followUp: (id, prompt, displayMetadata) => {
        const messageId = typeof displayMetadata?.steerMessageId === 'string' && displayMetadata.steerMessageId
          ? displayMetadata.steerMessageId
          : randomUUID();
        const metadata = {
          ...(displayMetadata ?? {}),
          clientMessageId: typeof displayMetadata?.clientMessageId === 'string' && displayMetadata.clientMessageId
            ? displayMetadata.clientMessageId
            : messageId,
          steerMessageId: messageId,
          ...(displayMetadata?.displayText !== undefined ? {} : { displayText: prompt }),
        };
        return sessions.followUp(
          id,
          {
            text: prompt,
            displayMetadata: metadata,
          },
          { frame: true },
        );
      },
      interrupt: id => sessions.interrupt(id, undefined, 'system'),
      readStoredHistory: id => sessions.storedHistory(id),
      isSessionWorking: id => state.isWorking(id),
    },
    bindSessionWorkdir: (sessionId, workdir) => {
      void workspaces.setWorkdir({ sessionId, workdir }).catch(() => {});
    },
    onHomeSessionCreated: row => {
      chat.enqueue([{ type: 'session_title_updated', sessionId: String(row.id ?? ''), title: String(row.title ?? '') }]);
    },
    validateWorkerModel: async (workerModel, thinkingLevel) => {
      const resolved = await resolveExplicitModelSelectionWithThinking(workerModel, thinkingLevel, {
        configRoot,
        request,
        engine: engineSettings,
        sourceStatus: modelSourceStatus,
        log: (kind, detail) => log.write(kind, detail),
      });
      return {
        selection: resolved.selection,
        ...(resolved.supportedThinkingLevels !== undefined
          ? { supportedThinkingLevels: resolved.supportedThinkingLevels }
          : {}),
      };
    },
    projectRoots: () => {
      const roots = object(workspaces.projectsList())?.roots;
      const rows = Array.isArray(roots) ? roots : [];
      return rows.flatMap(entry => {
        const path = typeof object(entry)?.path === 'string' ? object(entry)!.path as string : '';
        return path.trim() ? [path.trim()] : [];
      });
    },
    projectEntries: () => {
      const entries: Array<{ path: string; label?: string }> = [];
      const seen = new Set<string>();
      const push = (path: string, label?: string) => {
        const cleanPath = path.trim();
        if (!cleanPath || seen.has(cleanPath)) return;
        seen.add(cleanPath);
        const cleanLabel = label?.trim();
        entries.push(cleanLabel ? { path: cleanPath, label: cleanLabel } : { path: cleanPath });
      };
      const roots = object(workspaces.projectsList())?.roots;
      if (Array.isArray(roots)) {
        for (const entry of roots) {
          const row = object(entry);
          const path = typeof row?.path === 'string' ? row.path : '';
          const label = typeof row?.label === 'string' ? row.label : undefined;
          push(path, label);
        }
      }
      for (const item of workspaces.listUnifiedProjects()) {
        for (const rootPath of item.roots) {
          push(rootPath, item.kind === 'root' ? item.name : undefined);
        }
      }
      return entries;
    },
    projectsSummary: () => {
      const roots = object(workspaces.projectsList())?.roots;
      const rows = Array.isArray(roots) ? roots : [];
      return rows.flatMap(entry => {
        const row = object(entry);
        const path = typeof row?.path === 'string' ? row.path.trim() : '';
        const label = typeof row?.label === 'string' && row.label.trim() ? row.label.trim() : '';
        if (!path) return [];
        return [`- ${label ? `${label}: ` : ''}\`${path}\``];
      }).slice(0, 25).join('\n');
    },
    onSessionContextChanged: sessionId => configuration.markChanged(sessionId),
    onSessionPermissionChanged: (sessionId, mode) => composerService.setPermission({ sessionId, mode }),
    onSessionModelChanged: async (sessionId, model, thinkingLevel) => {
      if (model) {
        const source = modelSource(model);
        await composerService.setModel({
          sessionId,
          mode: model,
          ...(source ? { source } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          updateDefaults: false,
        });
      } else if (thinkingLevel) {
        await composerService.setThinking({
          sessionId,
          level: thinkingLevel,
          updateDefaults: false,
        });
      }
    },
    isWindowFocused: () => [...mainWindows.values()].some(owner => !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && owner.isFocused()),
    onBotConnectorsChanged: async sessionId => {
      mcpRevision++;
      const bindings = sessionId ? state.bindings().filter(b => b.rendererId === sessionId) : state.bindings();
      if (bindings.length > 0) await refreshBoundHostCapabilities('connectors', bindings);
    },
    cronStore,
    cronRuntime,
    channels: () => channels.list(),
    channelContextForSession: id => channelTurns.contextFor(id),
    deliverChannelMessage: async (binding, content) => {
      await channels.deliverToBinding(binding, content);
    },
    deliverBoundChannelAlert: (channelId, content) => channels.deliverProactiveToOwner(channelId, content),
    notifyUrgentDesktop: notice => {
      notifications?.botUrgentAlert({
        ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
        title: notice.title,
        ...(notice.subtitle ? { subtitle: notice.subtitle } : {}),
        body: notice.body,
      });
    },
    notifyUrgentMobile: notice => {
      mobile?.publishTaskNotice(notice.sessionId, notice.incidentKey, notice.failed, {
        ...(notice.title ? { title: notice.title } : {}),
        ...(notice.previewText ? { previewText: notice.previewText } : {}),
      });
    },
    markSessionUnread: sessionId => {
      if (!sessionId) return;
      const activelyViewing = sessions.retainedViewOwners(sessionId).some(ownerId => {
        const owner = mainWindows.get(ownerId);
        return !!owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && owner.isFocused();
      });
      if (activelyViewing) return;
      const stored = kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, configRoot);
      const current = parseSidebarUnreadSessions(isFailure(stored) ? undefined : stored);
      if (current.includes(sessionId)) return;
      const next = [...current, sessionId];
      const written = kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(next), configRoot);
      if (!isFailure(written)) {
        push('app:preferences-changed', { key: SIDEBAR_UNREAD_SESSIONS_KEY });
      }
    },
    connectors: connectors?.service,
    emitChanged: snapshot => {
      emit('bots:changed', snapshot as unknown as Json);
      mobile?.notifyBotsChanged();
    },
    emitGroupEvent: event => {
      emit('bot-groups:event', event as unknown as Json);
      mobile?.notifyBotGroupEvent(object(event as unknown as Json) ?? {});
    },
    remoteWorkers: {
      setBackgroundWatchHosts: hostIds => remoteDesktop?.setBackgroundWatchHosts(hostIds),
      hostStatus: hostId => remoteDesktop?.hostConnectionStatus(hostId) ?? 'offline',
      knownHostName: hostId => remoteDesktop?.knownHostName(hostId) ?? null,
      readThread: async (hostId, threadId, callerSessionId, signal) => {
        if (!remoteThreads) throw new Error('Remote conversation communication is unavailable.');
        return remoteThreads.request(
          hostId,
          'read_thread',
          { threadId, turnLimit: 1, includeOutputs: false },
          callerSessionId || 'bot-reconcile',
          signal ?? new AbortController().signal,
        );
      },
      listPendingInteractions: async (hostId, threadId) => {
        if (!remoteDesktop || remoteDesktop.hostConnectionStatus(hostId) !== 'online') return [];
        const extractList = (raw: Json): JsonObject[] => {
          if (Array.isArray(raw)) return raw.map(item => object(item)).filter((item): item is JsonObject => Boolean(item));
          const obj = object(raw);
          const nested = obj?.requests ?? obj?.questions ?? obj?.items;
          if (Array.isArray(nested)) return nested.map(item => object(item)).filter((item): item is JsonObject => Boolean(item));
          return obj && Object.keys(obj).length > 0 && (typeof obj.requestId === 'string' || typeof obj.id === 'string') ? [obj] : [];
        };
        const channels: Array<{ query: string; push: string }> = [
          { query: 'permission:pending', push: 'permission:request' },
          { query: 'elicit:pending', push: 'elicit:request' },
          { query: 'question:pending', push: 'question:requested' },
          { query: 'planning-input:pending', push: 'planning-input:requested' },
        ];
        const settled = await Promise.allSettled(
          channels.map(async entry => {
            const raw = await remoteDesktop!.invoke({ hostId, channel: entry.query, args: [{ sessionId: threadId }] });
            return extractList(raw).map(item => ({
              channel: entry.push,
              payload: { ...item, sessionId: typeof item.sessionId === 'string' && item.sessionId ? item.sessionId : threadId } as Json,
            }));
          }),
        );
        const out: Array<{ channel: string; payload: Json }> = [];
        for (const res of settled) {
          if (res.status === 'fulfilled') out.push(...res.value);
        }
        return out;
      },
      interruptSession: async (hostId, threadId) => {
        if (!remoteDesktop || remoteDesktop.hostConnectionStatus(hostId) !== 'online') return;
        await remoteDesktop.invoke({ hostId, channel: 'chat:interrupt', args: [{ sessionId: threadId }] });
      },
    },
    log: message => log.write('bots', message),
  });
  registerBotsHandlers(registry, bots);
  early.add(() => bots?.close());
  const resolveRelayBaseUrl = (): string => resolveTrustedRelayOrigin(account.serverUrl, featureGates?.relayUrl());
  remoteThreads = new RemoteThreadClient({ configRoot, serverURL: () => account.serverUrl, relayURL: resolveRelayBaseUrl, account: communicationAccount,
    enabled: () => threadToolsEnabled(configRoot) && communicationSettings.read().enabled,
    authorizationExpired: communicationAuthorizationExpired,
  });
  early.add(() => remoteThreads?.close());
  remoteDesktop = new RemoteDesktopClient({
    configRoot,
    serverURL: () => account.serverUrl,
    relayURL: resolveRelayBaseUrl,
    scopeAccount: id => account.scopeAccountId(id),
    account: communicationAccount,
    attachments,
    enabled: () => communicationSettings.read().enabled,
    authorizationExpired: communicationAuthorizationExpired,
    push: (channel, value) => emit(channel, value),
  });
  registerRemoteDesktopHandlers(registry, remoteDesktop);
  early.add(() => remoteDesktop?.close());
  early.add(attachRemoteNativeLifecycle(window.webContents, () => {
    if (closing) return;
    browser.setConversation('manual'); browser.hide();
    return remoteDesktop?.releaseNative();
  }, error => log.write('remote-native-reset', error.message)));
  const remoteExecution = new RemoteExecutionHost({
    configRoot,
    workspaces,
    headlessRegistry: registry,
    requestEngine: (method, params, signal) => {
      const timeoutMs = method === 'command/exec' && typeof params?.timeoutMs === 'number'
        ? Math.max(30_000, params.timeoutMs + 5_000)
        : undefined;
      return sessions.request(
        method,
        (params ?? {}) as Record<string, Json>,
        timeoutMs,
        signal ? { signal } : undefined,
      );
    },
    engineEvents: engine,
    push,
    sideQuestion: (id, question) => sessions.sideQuestion(id, question),
    readLastTurn: async (id, turnId) => {
      const cwd = await workspaces.sessionDirectory(id);
      const liveSessionId = state.liveSession(id);
      if (!liveSessionId) return readLastTurnFromHistory(id, cwd, (method, params) => sessions.request(method, params), turnId);
      return readLastTurnChanges(id, cwd, (method, params) => sessions.request(
        method,
        method === 'session/fileChanges' ? { ...params, sessionId: liveSessionId } : params,
      ), turnId);
    },
    mediaScope,
    producedBySession: (path, id) => artifactPaths.has(id, path),
    log: (kind, detail) => log.write(kind, detail),
  });
  early.add(() => remoteExecution.close());
  mobile = createMobileRuntime({ registry, router, sessions, threadTools,
    connectionChanged: () => powerRuntime?.changed(),
    unreadChanged: () => emit('app:preferences-changed', { key: SIDEBAR_UNREAD_SESSIONS_KEY }),
    isDesktopViewingSession: (sessionId, _remoteOrigin) => sessions.retainedViewOwners(sessionId).some(ownerId => {
      const owner = mainWindows.get(ownerId);
      return !!owner && !owner.isDestroyed() && owner.isVisible() && !owner.isMinimized() && owner.isFocused();
    }),
    suppressPushNotice: (sessionId, kind, options) => {
      const friendId = friends?.friendshipIdForSession(sessionId);
      if (friendId) {
        try {
          const parsed: unknown = JSON.parse(setting('notification.mutedFriends') || '[]');
          if (Array.isArray(parsed) && parsed.includes(friendId)) return true;
        } catch { /* ignore unreadable mute list */ }
      }
      if ((kind === 'done' || kind === 'failed') && !options?.authFailed) {
        if (options?.channelDelivered) return true;
        if (channelTurns?.isChannelTurn(sessionId)) return true;
        if (bots?.isCatalogHiddenSession(sessionId)) return true;
      }
      if (bots?.shouldSuppressMobilePushNotice(sessionId, kind, {
        turnId: options?.turnId,
        authFailed: options?.authFailed,
        duplicatePrefRaw: rawBotDuplicateNotificationPref(),
      })) return true;
      return false;
    },
    suppressSessionUnread: (sessionId, options) =>
      Boolean(bots?.isCatalogHiddenSession(sessionId))
      || (bots
        ? bots.shouldSuppressSessionUnread(sessionId, options?.turnId, false, rawBotDuplicateNotificationPref())
        : shouldSuppressBotRoutedCompletion(sessionId, options?.turnId)),
    sessionTitle: sessionId => notifications?.titleFor(sessionId),
    friendMessage: (message, signal) => friends!.receive(message, signal), media, files, digram,
    desktopNative: native.remote, desktopExecution: remoteExecution,
    composerPredictions, draftPolish, bots,
    cronRunNow: id => cronRuntime ? cronRuntime.runNow(id) : Promise.resolve({ ok: false, error: 'Automation scheduler is unavailable' }),
    configRoot, serverURL: () => account.serverUrl, relayURL: resolveRelayBaseUrl,
    hostname: profileScopedDevice ? `${readDefaultMobileDeviceName()} (dev preview)` : undefined,
    appVersion: app.getVersion(),
    friendRevoked: friendshipId => friends!.revokeIncoming(friendshipId),
    friendDisconnected: () => friends!.transportDisconnected(),
    friendConnected: () => { void friends!.reconcileAuthorization().catch(error => log.write('friends-reconcile', String(error))); },
    diagnosticsEnabled: mobileDiagnostics.enabled,
    log: (event, fields) => {
      if (event === 'load_diagnostic') mobileDiagnosticLog.write(fields);
      else log.write('mobile', JSON.stringify({ event, ...fields }));
    },
    isClosing: () => closing,
    authorizationExpired: communicationAuthorizationExpired,
    account: communicationAccount,
    deviceStatus: async () => {
      // The settings device list polls every five seconds and this adds a
      // second cloud read per poll, so reachability is cached briefly; a
      // rename or removal still lands on the next poll after the TTL.
      const now = Date.now();
      if (deviceStatusCache && now - deviceStatusCache.at < 10_000) return deviceStatusCache.status;
      const rows = await remoteThreads?.discover(AbortSignal.timeout(10_000)).catch(() => null) ?? { hosts: [] };
      const status: Record<string, string> = {};
      for (const host of rows.hosts) status[host.id] = host.status;
      deviceStatusCache = { at: now, status };
      return status;
    },
  });
  early.add(() => mobile?.close());
  powerRuntime = createPowerSaveRuntime(registry, {
    configRoot,
    context: () => ({ localExecutionAllowed: true,
      hasActiveLocalConversation: state.runningSessions().some(id => sessions.isCatalogVisible(id) && !powerSuppressedConversations.has(id))
        || events.agentTasks.activeConversations().some(({ parentId, id }) => sessions.isCatalogVisible(parentId)
          && sessions.isCatalogVisible(id) && !powerSuppressedConversations.has(id)),
      remoteControlEnabled: mobile?.remoteControlKeepsAwake() ?? false,
      realtimeVoicePhase: ((phase) => phase === 'connecting' ? 'starting' : phase ?? 'inactive')(chatRealtime?.snapshot().phase) }),
    emit, log: message => log.write('power-save', message),
  });
  early.add(() => powerRuntime?.close());
  events.agentTasks.onChanged = () => powerRuntime?.changed();
  registerCronSettingsHandlers(registry, {
    ...cronCleanup, configRoot, store: cronStore, runtime: cronRuntime, powerSettings: powerRuntime.settings,
  });
  const show = (): void => {
    const owner = focusedMainWindow();
    if (owner.isDestroyed()) return;
    if (owner.isMinimized()) owner.restore();
    owner.show(); owner.focus();
  };
  const setting = (key: string): string | undefined => {
    const value = kvGet(key, configRoot);
    if (isFailure(value)) throw new IpcHandlerError(value.code, value.message);
    return value ?? undefined;
  };
  const notificationNavigation = new AbortController();
  const nativeNotifications = new NativeNotifications({ log: message => log.write('notification', message),
    open: async target => {
      if (closing) return;
      show();
      if (!target) return;
      const channel = target.kind === 'friend-task' ? 'deep-link:friend-task' : 'deep-link:open-session';
      const payload: Json = target.kind === 'friend-task' ? { taskId: target.taskId } : { sessionId: target.sessionId };
      await deliverToFocusedMain(channel, payload, notificationNavigation.signal);
    },
  });
  notificationAuthorization = new NotificationAuthorization({
    enabled: () => setting('notification.desktop') !== 'off',
    request: async () => {
      if (window.isDestroyed() || window.webContents.isDestroyed()) return 'unavailable';
      return String(await window.webContents.executeJavaScript(`(() => {
        if (typeof Notification === 'undefined' || typeof Notification.requestPermission !== 'function') return 'unavailable';
        if (Notification.permission !== 'default') return Notification.permission;
        return Notification.requestPermission();
      })()`, true));
    },
    log: message => log.write('notification', message),
  });
  notifications = new DesktopNotifications({
    focused: options.notificationFixture?.focused ?? (() => [...mainWindows.values()].some(owner => !owner.isDestroyed() && owner.isFocused())), setting,
    rendererId: id => state.bindings().find(row => row.engineId === id)?.rendererId,
    isBackground: id => (cronRuntime?.isRunSession(id) ?? false) || (bots?.isCatalogHiddenSession(id) ?? false) || (computerUse?.isCompanionSession(id) ?? false),
    isPrivate: id => retiredPrivateSessions.isPrivateThread(id),
    pendingPresentation: (id, terminalId) => sessions.hasPendingNotificationWork(id, terminalId, events.agentTasks.activeConversations()),
    suppressOutcome: (id, turnId, failed) => shouldSuppressBotRoutedCompletion(id, turnId, Boolean(failed)) || (computerUse?.isCompanionSession(id) ?? false),
    show: options.notificationFixture?.show ?? (notice => nativeNotifications.show(notice)),
    sound: kind => emit('notify:sound', kind), log: message => log.write('notification', message),
    broadcast: (channel, payload) => emit(channel, payload),
    mobileOutcome: (sessionId, turnId, failed, options) => mobile?.publishTaskNotice(sessionId, turnId, failed, options),
  });
  const closeNotifications = (): void => { notificationNavigation.abort(); notificationAuthorization!.close(); notifications!.close(); nativeNotifications.close(); };
  early.add(closeNotifications);
  pip = createPipRuntime(window, registry, {
    addonPath: native.addonPath, helperPath: pipProducerPath() ?? '',
    diagnosticPath: join(configRoot, 'computer-use-pip-crash.log'), subscriptions,
    readPreferences: () => setting(PIP_PREFERENCES_KEY) ?? null,
    writePreferences: raw => { const result = kvSet(PIP_PREFERENCES_KEY, raw, configRoot);
      if (isFailure(result)) throw new IpcHandlerError(result.code, result.message); },
    language: () => setting('language') || app.getLocale().split('-')[0] || 'en',
    deliver: (id, channel, value, signal) => delivery.deliver(id, channel, value as unknown as Json, signal),
    focusBrowser: async (target, signal) => {
      const targetFields = object(target)!;
      const id = requiredString(targetFields, 'sessionId'), browserId = requiredString(targetFields, 'browserId');
      if (target.backend === 'iab') {
        await deliverToFocusedMain('deep-link:open-session', { sessionId: id }, signal);
        signal.throwIfAborted();
        if (browser.conversationId !== id) throw new Error('The selected conversation changed before focusing its browser');
      }
      for (const [name, fields] of [['tabs', { action: 'select' }], ['visibility', { action: 'set', visible: true }]] as const) {
        signal.throwIfAborted();
        const result = await browserMcp.operations.execute(id, name, { ...fields, browserId, tabId: target.tabId });
        signal.throwIfAborted();
        if (result.isError === true) throw new Error(`The browser could not ${name === 'tabs' ? 'select the saved tab' : 'show the saved tab'}`);
      }
    },
    log: (kind, message) => log.write(kind, message),
  });
  early.add(async () => { if (!(await pip!.shutdown()).complete) throw new Error('Picture-in-Picture startup resources did not finish closing'); });
  const computerHelper = computerUseHelperPath(), recordingHelper = recordingHelperPath();
  let quickInputRef: QuickInputRuntime | undefined;
  let syncCompanionHotkey: (() => void) | undefined;
  let activeScreenRealtimeSessionRef: (() => ScreenRealtimeSession | undefined) | undefined;
  const screenRealtimeSpeakerTarget: CompanionVoiceSpeakerTarget = {
    get speaker(): boolean {
      if (screenRealtimeSessions.size > 0) {
        return (activeScreenRealtimeSessionRef?.() ?? screenRtc)?.speaker ?? companionFallbackSpeech.reader.speaker;
      }
      return companionFallbackSpeech.reader.speaker;
    },
    setSpeaker(value: boolean): void {
      companionFallbackSpeech.reader.setSpeaker(value);
      for (const session of screenRealtimeSessions.values()) session.setSpeaker(value);
    },
    setVoiceSpeed(speed: number): void {
      companionFallbackSpeech.reader.setVoiceSpeed(speed);
      for (const session of screenRealtimeSessions.values()) session.setVoiceSpeed(speed);
    },
    setVoiceName(voiceName: string): void {
      companionFallbackSpeech.reader.setVoiceName(voiceName);
      for (const session of screenRealtimeSessions.values()) session.setVoiceName?.(voiceName);
    },
  };
  reconnectActiveCompanionRealtimeForVoiceChange = async (): Promise<void> => {
    if (anyScreenRealtimeActive()) return;
    if (nativeVoice?.hasActiveRealtimeCall()) {
      await nativeVoice.reconnectForVoicePreferenceChange(lastCompanionSessionId);
    }
  };
  const syncCompanionWorkspaceOptions = (): void => {
    const cuSettings = computerUse?.policy.get();
    if (!cuSettings) return;
    applyCompanionVoiceSettingsToTargets(cuSettings, {
      screenRtc: screenRealtimeSpeakerTarget,
      nativeVoice,
    });
    for (const session of screenRealtimeSessions.values()) {
      session.updateContext(lastCompanionSessionId);
    }
    const instructions = buildCompanionRealtimeInstructions({
      textReplies: !cuSettings.companionVoiceReply,
      language: menuChinese() ? 'zh' : 'en',
      voiceSpeed: cuSettings.companionVoiceSpeed,
    });
    const sessionPatch: Record<string, unknown> = {
      ...(instructions ? { instructions } : {}),
      speed: cuSettings.companionVoiceSpeed,
    };
    if (!cuSettings.companionEnabled) {
      stopScreenRtc();
      void nativeVoice?.stop();
      if (quickInputRef?.isNativePanelVisible()) {
        void quickInputRef.hide(undefined, undefined, 'companion').catch(() => {});
      }
    } else {
      nativeVoice?.update(sessionPatch);
    }
    void companionRealtime?.updateSession(sessionPatch).catch(() => {});
    quickInputRef?.refreshCompanionState();
    broadcaster.emit('screen-companion:realtime-session-update', { session: sessionPatch } as unknown as Json);
    syncCompanionHotkey?.();
  };
  let recordingShortcuts = 0;
  let cachedCustomModels: CustomModelCapabilityRow[] = [];
  const refreshCustomModelCache = (): void => {
    void engineSettings.listModels().then(rows => {
      if (Array.isArray(rows)) cachedCustomModels = rows as unknown as CustomModelCapabilityRow[];
    }).catch(() => {});
  };
  refreshCustomModelCacheRef = refreshCustomModelCache;
  refreshCustomModelCache();
  let syncCompanionRealtimeContext: ((pushedFg?: { appName: string; bundleId?: string; windowTitle?: string }, options?: { clockOnly?: boolean }) => void) | undefined;
  let syncTrayStateRef: (() => void) | undefined;
  computerUse = await createComputerUseRuntime(registry, { configRoot,
    backgroundHostExecutable: app.isPackaged && process.platform === 'darwin' ? process.execPath : undefined,
    onControlStateChange: () => {
      quickInputRef?.refreshCompanionState();
      if (computerUse) emit('computer-use:control-state-changed', computerUse.controlState() as unknown as Json);
      syncCompanionRealtimeContext?.();
      syncTrayStateRef?.();
    },
    isSelfCompanionFocused: () => quickInputRef?.snapshot().focused === true,
    isCompanionIslandVisible: () => quickInputRef?.snapshot().visible === true,
    canConfirmByVoice: sessionId => {
      for (const session of screenRealtimeSessions.values()) {
        if (session.canConfirm(sessionId)) return true;
      }
      return nativeVoice?.canConfirm(sessionId) === true;
    },
    isCompanionVoiceBusy: () => {
      const phase = quickInputRef?.nativeVoiceSnapshot()?.phase;
      return anyScreenRealtimeBusy() || nativeVoice?.busy() === true || companionRealtime?.reserved() === true || phase === 'active' || phase === 'connecting' || phase === 'dictating';
    },
    isNativeCompanionPanelActive: () => quickInputRef?.isUsingNativePanel() === true,
    isNativeCompanionComposerActive: () => quickInputRef?.isNativeComposerExpanded() === true,
    syncNativeCompanionIsland: params => quickInputRef?.syncFromCompanionControl(params),
    dodgeCompanionIsland: point => { quickInputRef?.dodgePoint(point); },
    activeModelCapabilities: sessionId => {
      try {
        const pref = readSessionModel(sessionId, configRoot);
        const mode = typeof pref.mode === 'string' ? pref.mode.trim() : '';
        const sep = mode.indexOf(':');
        const source = sep > 0 ? mode.slice(0, sep) : pref.source;
        const modelId = sep > 0 ? mode.slice(sep + 1) : mode;
        return resolveModelVisionCapability(source, modelId, cachedCustomModels);
      } catch {
        return undefined;
      }
    },
    availableModelsForSource: async source => {
      try {
        const rows = await composerService.options(source, false, 'cached');
        const prefix = `${source}:`;
        const result: SameSourceCatalogModel[] = [];
        for (const raw of rows) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const row = raw as Record<string, unknown>;
          if (row.available === false) continue;
          const value = typeof row.value === 'string' ? row.value.trim() : '';
          const modelId = value.startsWith(prefix) ? value.slice(prefix.length) : value;
          if (!modelId) continue;
          const caps = row.capabilities && typeof row.capabilities === 'object'
            ? row.capabilities as Record<string, unknown>
            : undefined;
          const explicitVision = typeof row.supportsVision === 'boolean'
            ? row.supportsVision
            : typeof caps?.vision === 'boolean'
              ? caps.vision
              : undefined;
          const resolved = resolveModelVisionCapability(source, modelId, cachedCustomModels, explicitVision);
          result.push({
            source,
            modelId,
            supportsVision: resolved?.supportsVision ?? false,
          });
        }
        return result;
      } catch {
        return [];
      }
    },
    queryUsage: (sessionId, options) => usage.query(sessionId, options),
    customModels: async () => {
      try {
        const rows = await engineSettings.listModels();
        if (Array.isArray(rows)) {
          cachedCustomModels = rows as unknown as CustomModelCapabilityRow[];
          return cachedCustomModels;
        }
      } catch { /* fall back to cached custom models */ }
      return cachedCustomModels;
    },
    muteVoiceMicrophone: async sessionId => {
      if (chatVoiceOwnerId === undefined || !chatRealtime) return false;
      if (chatVoiceTargetSessionId && chatVoiceTargetSessionId !== sessionId) return false;
      const snap = chatRealtime.snapshot();
      if (snap.phase !== 'active' && snap.phase !== 'connecting') return false;
      try {
        await chatRealtime.action(chatVoiceOwnerId, 'microphone', true);
        return true;
      } catch {
        return false;
      }
    },
    unmuteVoiceMicrophone: async sessionId => {
      if (chatVoiceOwnerId === undefined || !chatRealtime) return false;
      if (chatVoiceTargetSessionId && chatVoiceTargetSessionId !== sessionId) return false;
      const snap = chatRealtime.snapshot();
      if (snap.phase !== 'active' && snap.phase !== 'connecting') return false;
      try {
        await chatRealtime.action(chatVoiceOwnerId, 'microphone', false);
        return true;
      } catch {
        return false;
      }
    },
    switchSessionModel: async (sessionId, modelRef) => {
      const sep = modelRef.indexOf(':');
      if (sep < 1) return false;
      const source = modelRef.slice(0, sep);
      setSessionModel(sessionId, modelRef, source, configRoot);
      state.markModelChanged(sessionId);
      emit('app:preferences-changed', { key: 'composer.main_model', sessionId, mode: modelRef, source });
      return true;
    },
    onQuotaGuardEvent: event => {
      emit('computer-use:quota-guard:event', event as unknown as Json);
    },
    completeText: async req => {
      const client = await sessions.client();
      const response = await client.requestWithTimeout(
        'engine/completeText',
        {
          operationId: req.operationId,
          source: req.source,
          modelId: req.modelId,
          system: req.system,
          prompt: req.prompt,
          maxOutputTokens: req.maxOutputTokens,
        } as unknown as Json,
        req.timeoutMs,
      );
      const raw = response && typeof response === 'object' && !Array.isArray(response)
        ? response as Record<string, unknown>
        : {};
      return {
        source: typeof raw.source === 'string' ? raw.source : '',
        modelId: typeof raw.modelId === 'string' ? raw.modelId : '',
        text: typeof raw.text === 'string' ? raw.text : '',
      };
    },
    cancelTextCompletion: async operationId => {
      try {
        const client = await sessions.client();
        await client.requestWithTimeout('engine/cancelTextCompletion', { operationId }, 1500);
      } catch { /* best-effort cancel */ }
    },
    completeMultimodal: async req => {
      const client = await sessions.client();
      const response = await client.requestWithTimeout(
        'engine/completeMultimodal',
        {
          operationId: req.operationId,
          source: req.source,
          modelId: req.modelId,
          system: req.system,
          prompt: req.prompt,
          images: req.images,
          maxOutputTokens: req.maxOutputTokens,
        } as unknown as Json,
        req.timeoutMs,
      );
      const raw = response && typeof response === 'object' && !Array.isArray(response)
        ? response as Record<string, unknown>
        : {};
      return {
        source: typeof raw.source === 'string' ? raw.source : '',
        modelId: typeof raw.modelId === 'string' ? raw.modelId : '',
        text: typeof raw.text === 'string' ? raw.text : '',
      };
    },
    cancelMultimodalCompletion: async operationId => {
      try {
        const client = await sessions.client();
        await client.requestWithTimeout('engine/cancelMultimodalCompletion', { operationId }, 1500);
      } catch { /* best-effort cancel */ }
    },
    // Only a phone-started turn is gated: a locally started session keeps working
    // the same way whether or not the screen happens to be locked.
    computerUseRefusal: sessionId => lockedScreenRefusal({
      locked: powerMonitor.getSystemIdleState(1) === 'locked',
      allowed: mobile?.allowLockedComputerUse() ?? false,
      remoteOrigin: mobile?.isRemoteOriginSession(sessionId) ?? false,
    }),
    taskScope: id => {
      const scope = friendSessionScope(configRoot, id);
      if (!scope) return undefined;
      return { active: scope.active === true && scope.accountId === communicationAccount()?.userId && scope.grant?.computerUse === true,
        apps: scope.grant?.computerUse ? scope.grant.apps : [] };
    },
    command: computerHelper ? { executable: computerHelper, env: { ...process.env, KLAUS_COMPUTER_USE_KEYCHAIN_SERVICE: edition.keychainService } } : undefined,
    recordingCommand: options.recordingFixtureCommand ?? (recordingHelper ? { executable: recordingHelper } : undefined),
    currentTurn: id => state.runningTurnId(id), pip: () => pip?.service,
    onElicitationCancelled: (sessionId, requestId) => events.cancelHostQuestion(sessionId, requestId),
    onVirtualKey: event => {
      broadcaster.emit('quick-input:virtual-key', event as unknown as Json);
    },
    onCompanionGesture: event => {
      if (quickInputRef?.isNativePanelAvailable()) {
        const action = event.gesture === 'ptt-start'
          ? 'pttStart'
          : event.gesture === 'ptt-end'
            ? 'pttEnd'
            : 'doubleTap';
        if (action === 'pttStart' || action === 'doubleTap') {
          void quickInputRef.show({ surface: 'companion', inactive: true }).catch(() => {});
        }
        sendCompanionVoiceCommand({ action, ...(lastCompanionSessionId ? { sessionId: lastCompanionSessionId } : {}) });
        return;
      }
      broadcaster.emit('quick-input:companion-gesture', event as unknown as Json);
    },
    enabledChanged: async signal => {
      mcpRevision++;
      await refreshBoundHostCapabilities('computer-use', state.bindings());
      signal.throwIfAborted(); emit('app:preferences-changed', { key: 'computer_use.enabled' });
    },
    createRecorderWindow: () => createRecorderWindow(setting('language') || edition.defaultLanguage || app.getLocale()),
    language: () => setting('language') || edition.defaultLanguage || app.getLocale(),
    registerRecorderOwner: owner => { const id = owner.webContents.id; windows.register(id, 'recorder'); broadcaster.addTarget({ id, role: 'recorder' }); },
    unregisterRecorderOwner: id => { subscriptions.clearOwner(id); delivery.closeOwner(id); windows.unregister(id); broadcaster.removeTarget(id); },
    recordingEnded: async value => {
      const targetId = sessionMainWindow(value.sessionId).webContents.id;
      await subscriptions.wait(targetId, 'computer-use:record:ended');
      await delivery.deliver(targetId, 'computer-use:record:ended', { ...value });
    },
    shortcutConflicts: () => {
      const states: ShortcutState[] = [];
      for (const slot of ['screenCompanion', 'screenCompanionStop', 'quickInput', 'main'] as const) {
        const s = shortcuts?.state(slot);
        if (s) states.push(s);
      }
      return states;
    },
    applySafeShortcut: async (slot, accelerator) => {
      try {
        if (slot === 'screenCompanion' || slot === 'screenCompanionStop') {
          const commandId = slot === 'screenCompanion' ? 'toggleScreenCompanion' : 'stopScreenCompanion';
          await keymap.update(commandId, { type: 'set', accelerator });
          shortcuts?.apply(slot);
          return { ok: true, ...(shortcuts ? { state: shortcuts.state(slot) } : {}) };
        }
        const commandId = slot === 'main' ? 'summonMainWindow' : 'openQuickInput';
        await keymap.update(commandId, { type: 'set', accelerator });
        shortcuts?.apply(slot);
        return { ok: true, ...(shortcuts ? { state: shortcuts.state(slot) } : {}) };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    borrowShortcut: async source => {
      const result = await borrowConflictingShortcut(source);
      if (result.ok) shortcuts?.apply('screenCompanion');
      return { ok: result.ok, ...(result.error ? { error: result.error } : {}) };
    },
    restoreShortcut: async source => {
      const result = await restoreBorrowedShortcuts(source);
      shortcuts?.apply('screenCompanion');
      return result;
    },
    resetOnboardingAndTcc: async () => {
      const resetServices: string[] = [];
      if (process.platform === 'darwin') {
        const bundleId = resolveMacTccBundleId();
        for (const svc of ['ScreenCapture', 'Accessibility', 'Microphone']) {
          try {
            await new Promise<void>(resolve => {
              execFile('tccutil', ['reset', svc, bundleId], { timeout: 2000 }, () => resolve());
            });
            resetServices.push(svc);
          } catch { /* best-effort */ }
        }
      }
      return { ok: true, resetServices };
    },
    onWorkspaceOptionsChanged: () => {
      syncCompanionWorkspaceOptions();
    },
    pickArchiveDirectory: async () => {
      const picked = await dialog.showOpenDialog(focusedMainWindow(), {
        properties: ['openDirectory', 'createDirectory'],
      });
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, canceled: true };
      return { ok: true, path: picked.filePaths[0] };
    },
    openCompanion: () => openScreenCompanion(),
    interruptSession: sessionId => sessions.interrupt(sessionId, undefined, 'user-stop'),
    onActionStarted: (sid, dsl) => companionLatencyTracker.actionStarted(sid, dsl),
    onCancelStreamingDsl: (_sessionId, reason) => {
      if (anyScreenRealtimeActive()) {
        if (reason === 'preempt') {
          for (const session of screenRealtimeSessions.values()) {
            if (session.active) session.interrupt();
          }
        } else {
          stopActiveScreenCall();
        }
      }
      else return companionRealtime?.cancelCompanionDsl(reason);
    },
    onCompanionHotkeyTriggered: async event => {
      if (closing || recordingShortcuts || !computerUse?.policy.get().companionEnabled || powerMonitor.getSystemIdleState(1) === 'locked') return;
      // Only defer to the non-exclusive Carbon accelerator when the daemon tap
      // was passive; an active consuming tap has already swallowed the KeyDown.
      if (!event.coldStart && !event.consumed && shortcuts?.state('screenCompanion')?.active) return;
      const nowMs = Date.now();
      if (!event.coldStart && nowMs - lastCompanionHotkeyHandledAtMs < 180) return;
      lastCompanionHotkeyHandledAtMs = nowMs;
      log.write('hotkey-daemon', `handling companion hotkey=${event.hotkey} coldStart=${event.coldStart} consumed=${event.consumed === true}`);
      if (computerUse?.isControlling()) {
        const sid = lastCompanionSessionId;
        if (sid) {
          computerUse.preemptPendingActions(sid);
          void sessions.interrupt(sid, undefined, 'user-stop').catch(() => {});
        }
        return;
      }
      if (!event.coldStart && quickInputRef?.isNativePanelVisible()) {
        sendCompanionVoiceCommand({ action: 'stop' });
        await quickInputRef.hide(undefined, undefined, 'companion');
        return;
      }
      const result = await openScreenCompanion();
      if (!result.ok) throw new Error(result.error ?? 'Companion panel unavailable');
    },
    onClearCompletedHistory: protectedSessions => {
      companionScreenMemory.clearUnprotectedSessions(protectedSessions);
      if (lastCompanionSessionId && !protectedSessions.has(lastCompanionSessionId)) {
        lastCompanionSessionId = undefined;
      }
      return sessions.clearCompanionSessions(protectedSessions).catch(() => {});
    },
    getSessionContextPercent: sessionId => sessions.sessionContextPercent(sessionId),
    log: (kind, message) => log.write(kind, message),
  });
  early.add(async () => { if (!(await computerUse!.shutdown()).complete) throw new Error('Computer Use startup resources did not finish closing'); });
  // Local environment-history observation: macOS-only, admin-manageable, and
  // strictly local (a bounded timeline under the config root, never uploaded).
  const computerHistoryManaged = new ManagedComputerUsePolicyReader();
  computerHistory = new ComputerHistoryService({ configRoot,
    command: computerHelper ? { executable: computerHelper } : undefined,
    managedPolicy: () => computerHistoryManaged.read(),
    log: message => log.write('computer-history', message) });
  registerComputerHistorySettingsHandlers(registry, computerHistory, {
    onChanged: () => configuration.markChanged(),
  });
  computerHistory.autostart();
  const activeComputerHistory = computerHistory;
  early.add(async () => { if (!(await activeComputerHistory.shutdown()).complete) throw new Error('Computer History startup resources did not finish closing'); });
  const quickDeliveryTargets = new Map<string, number>();
  const quickDelivery = new QuickInputDelivery({
    ready: async (signal, value) => {
      const owner = mainWindows.get(quickDeliveryTargets.get(value.submissionId) ?? -1);
      if (!owner || owner.isDestroyed()) throw new IpcHandlerError('WINDOW_CLOSED', 'The quick input destination closed');
      if (owner.isMinimized()) owner.restore(); owner.show(); owner.focus();
      await subscriptions.wait(owner.webContents.id, 'quick-input:submit', signal);
    },
    deliver: value => delivery.deliver(quickDeliveryTargets.get(value.submissionId)!, 'quick-input:submit', { ...value }),
  });
  early.add(() => quickDelivery.close());
  const submitQuickToMain = (value: QuickInputSubmission, signal: AbortSignal): Promise<void> => {
    if (!quickDeliveryTargets.has(value.submissionId)) quickDeliveryTargets.set(value.submissionId, focusedMainWindow().webContents.id);
    return quickDelivery.submit(value, signal).finally(() => quickDeliveryTargets.delete(value.submissionId));
  };
  const activeDelegatedBidiTurnBySession = new Map<string, ActiveDelegatedVoiceTurn>();
  let lastCompanionSessionId: string | undefined;
  let companionPrewarmFlight: Promise<string | undefined> | undefined;
  let prewarmedCompanionSpeed: 'fast' | 'balanced' | 'deliberate' | undefined;
  let fireRealtimePrewarmRef: ((override?: { authMode?: string; modelProviderId?: string }) => void) | undefined;
  const ensureCompanionSession = async (): Promise<{ sessionId: string; created: boolean }> => {
    const lang = (setting('language') || edition.defaultLanguage || app.getLocale()).toLowerCase().startsWith('zh') ? 'zh' : 'en';
    const currentSpeed = computerUse?.policy.get().companionModelSpeed ?? 'fast';
    let sessionId = lastCompanionSessionId;
    if (sessionId && prewarmedCompanionSpeed && prewarmedCompanionSpeed !== currentSpeed) {
      sessionId = undefined;
      lastCompanionSessionId = undefined;
      prewarmedCompanionSpeed = undefined;
    }
    if (sessionId && computerUse?.consumeContextResetNeeded(sessionId)) {
      companionScreenMemory.clearSession(sessionId);
      sessionId = undefined;
      lastCompanionSessionId = undefined;
      prewarmedCompanionSpeed = undefined;
    }
    if (sessionId) {
      const existing = await sessions.threadRow(sessionId).catch(() => undefined);
      if (!existing || existing.archived === true || !computerUse?.isCompanionSession(sessionId)) {
        sessionId = undefined;
        lastCompanionSessionId = undefined;
        prewarmedCompanionSpeed = undefined;
      }
    }
    if (!sessionId && companionPrewarmFlight) {
      const prewarmed = await companionPrewarmFlight.catch(() => undefined);
      if (prewarmed && computerUse?.isCompanionSession(prewarmed) && (!prewarmedCompanionSpeed || prewarmedCompanionSpeed === currentSpeed)) {
        sessionId = prewarmed;
      }
    }
    if (sessionId) {
      return { sessionId, created: false };
    }
    const thinkingOverride = companionThinkingLevelForSpeed(currentSpeed);
    const row = object(await sessions.newSession({
      screenCompanion: true,
      thinkingOverride,
      preserveThinkingDefault: true,
      beforeInit: id => {
        computerUse?.markCompanionSession(id);
      },
    }));
    const createdId = typeof row?.id === 'string' ? row.id : '';
    if (!createdId) throw new Error(lang === 'zh' ? '无法创建屏幕协作会话' : 'Could not create Screen Companion session');
    lastCompanionSessionId = createdId;
    prewarmedCompanionSpeed = currentSpeed;
    return { sessionId: createdId, created: true };
  };
  const prewarmCompanionSession = (): void => {
    if (closing || computerUse?.policy.get().companionEnabled === false) return;
    const currentSpeed = computerUse?.policy.get().companionModelSpeed ?? 'fast';
    if (lastCompanionSessionId && prewarmedCompanionSpeed === currentSpeed) return;
    if (companionPrewarmFlight && prewarmedCompanionSpeed === currentSpeed) return;
    if (lastCompanionSessionId && prewarmedCompanionSpeed !== currentSpeed) {
      lastCompanionSessionId = undefined;
    }
    const flight = (async () => {
      try {
        const thinkingOverride = companionThinkingLevelForSpeed(currentSpeed);
        const row = object(await sessions.newSession({
          screenCompanion: true,
          thinkingOverride,
          preserveThinkingDefault: true,
          beforeInit: id => {
            computerUse?.markCompanionSession(id);
          },
        }));
        const createdId = typeof row?.id === 'string' ? row.id : '';
        if (createdId) {
          lastCompanionSessionId = createdId;
          prewarmedCompanionSpeed = currentSpeed;
          void sessions.followHistory(createdId).catch(() => {});
        }
        return createdId || undefined;
      } catch {
        return undefined;
      }
    })().finally(() => {
      if (companionPrewarmFlight === flight) companionPrewarmFlight = undefined;
    });
    companionPrewarmFlight = flight;
  };
  let companionVoiceOwnerWindowId: number | undefined;
  const companionUnthrottledWindowIds = new Set<number>();
  const resolveCompanionVoiceOwnerWindow = (): BrowserWindow | undefined => {
    const activeId = companionRealtime?.activeOwnerId() ?? companionVoiceOwnerWindowId;
    if (activeId !== undefined) {
      const owned = mainWindows.get(activeId);
      if (owned && !owned.isDestroyed() && !owned.webContents.isDestroyed()) return owned;
    }
    const focused = focusedMainWindow();
    if (focused && !focused.isDestroyed() && !focused.webContents.isDestroyed()) return focused;
    for (const candidate of mainWindows.values()) {
      if (!candidate.isDestroyed() && !candidate.webContents.isDestroyed()) return candidate;
    }
    return undefined;
  };
  const setCompanionMainBackgroundThrottling = (throttled: boolean): void => {
    if (!throttled) {
      const target = resolveCompanionVoiceOwnerWindow();
      if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
        try {
          target.webContents.setBackgroundThrottling(false);
          companionUnthrottledWindowIds.add(target.webContents.id);
        } catch { /* ignore */ }
      }
      return;
    }
    for (const wid of [...companionUnthrottledWindowIds]) {
      companionUnthrottledWindowIds.delete(wid);
      const win = mainWindows.get(wid);
      if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
        try { win.webContents.setBackgroundThrottling(true); } catch { /* ignore */ }
      }
    }
  };
  let cachedGeminiRealtimeSource: { fetchedAtMs: number; value: ScreenRealtimeGeminiSourceSnapshot } | undefined;
  const readCachedGeminiRealtimeSource = (): ScreenRealtimeGeminiSourceSnapshot => {
    const now = Date.now();
    if (cachedGeminiRealtimeSource && now - cachedGeminiRealtimeSource.fetchedAtMs <= 2_000) {
      return cachedGeminiRealtimeSource.value;
    }
    const stored = readStoredGeminiApiKey(configRoot);
    const value: ScreenRealtimeGeminiSourceSnapshot = stored?.apiKey
      ? { configured: true, ...(stored.apiBase ? { apiBase: stored.apiBase } : {}) }
      : { configured: false };
    cachedGeminiRealtimeSource = { fetchedAtMs: now, value };
    return value;
  };
  const resolveCurrentScreenTier0Route = (options?: { requireUsingNativePanel?: boolean }): ScreenRealtimeTier0Route => {
    const panelOk = options?.requireUsingNativePanel
      ? quickInputRef?.isUsingNativePanel() === true
      : quickInputRef?.isNativePanelAvailable() === true;
    const resolved = resolveSessionAuth(lastCompanionSessionId ?? '__companion_realtime_probe__', configRoot);
    const activeSource = resolved.kind === 'engineModel' ? resolved.source : undefined;
    const activeSelection = resolved.kind === 'engineModel' ? resolved.selection : undefined;
    const needsGeminiProbe =
      activeSource === 'gemini'
      || petRealtimeProviderId === 'subscription:gemini'
      || petRealtimeProviderId === 'source:gemini';
    const customProviders: ScreenRealtimeCustomProviderSnapshot[] = cachedCustomModels.map(item => {
      const row = item as unknown as Record<string, unknown>;
      return {
        id: String(row.id ?? ''),
        ...(typeof row.provider === 'string' ? { provider: row.provider } : {}),
        ...(typeof row.model === 'string' ? { model: row.model } : {}),
        ...(typeof row.baseUrl === 'string' ? { baseUrl: row.baseUrl } : {}),
        isDefault: row.isDefault === true,
        ...(typeof row.apiKeyPrefix === 'string' ? { apiKeyPrefix: row.apiKeyPrefix } : {}),
        ...(typeof row.workspaceId === 'string' ? { workspaceId: row.workspaceId } : {}),
        ...(typeof row.projectId === 'string' ? { projectId: row.projectId } : {}),
        ...(typeof row.location === 'string' ? { location: row.location } : {}),
        ...(() => {
          const hasVertexAdc = hasLocalVertexAdcOrOAuth(row);
          return {
            ...(typeof row.hasCredential === 'boolean'
              ? { hasCredential: row.hasCredential || hasVertexAdc }
              : {}),
            hasVertexOAuthOrAdc: hasVertexAdc,
          };
        })(),
      };
    });
    return resolveScreenRealtimeTier0Route({
      configuredRealtimeProvider: petRealtimeProviderId,
      activeAuthSource: activeSource,
      activeModelSelection: activeSelection,
      nativePanelAvailable: panelOk,
      companionEnabled: computerUse?.policy.get().companionEnabled !== false,
      ...(needsGeminiProbe ? { geminiSource: readCachedGeminiRealtimeSource() } : {}),
      customProviders,
      defaultBailianWorkspaceId: setting('bailian.workspace_id'),
      enabledProtocols: [...screenRealtimeSessions.keys()],
    });
  };
  const activeScreenRealtimeSession = (options?: { requireUsingNativePanel?: boolean }): ScreenRealtimeSession | undefined => {
    const route = resolveCurrentScreenTier0Route(options);
    return route.active && route.protocol ? screenRealtimeSessions.get(route.protocol) : undefined;
  };
  activeScreenRealtimeSessionRef = () => activeScreenRealtimeSession({ requireUsingNativePanel: true });
  const useScreenRtc = (): boolean => Boolean(activeScreenRealtimeSession({ requireUsingNativePanel: true }));
  const companionReasoningEffortForSpeed = (speed?: 'fast' | 'balanced' | 'deliberate'): 'low' | 'medium' | 'xhigh' => {
    if (speed === 'deliberate') return 'xhigh';
    if (speed === 'balanced') return 'medium';
    return 'low';
  };
  let backgroundReserveTimer: NodeJS.Timeout | undefined;
  const canBackgroundReserveScreenRtc = (): boolean => (
    !closing
    && Boolean(activeScreenRealtimeSession({ requireUsingNativePanel: false }))
  );
  const scheduleBackgroundScreenReservation = (delayMs = 350): void => {
    clearTimeout(backgroundReserveTimer);
    if (!canBackgroundReserveScreenRtc()) return;
    backgroundReserveTimer = setTimeout(() => {
      backgroundReserveTimer = undefined;
      const targetSession = activeScreenRealtimeSession({ requireUsingNativePanel: false });
      if (!canBackgroundReserveScreenRtc() || !targetSession) return;
      if (quickInputRef?.isNativePanelVisible() && targetSession.busy) return;
      if (lastCompanionSessionId && targetSession.hasValidReservation(lastCompanionSessionId)) return;
      prewarmCompanionSession();
      void ensureCompanionSession().then(async ({ sessionId }) => {
        const currentTarget = activeScreenRealtimeSession({ requireUsingNativePanel: false });
        if (!canBackgroundReserveScreenRtc() || !currentTarget || closing) return;
        await sessions.followHistory(sessionId).catch(() => {});
        if (!canBackgroundReserveScreenRtc() || closing) return;
        if (!currentTarget.hasValidReservation(sessionId)) {
          currentTarget.reserve(sessionId);
        }
      }).catch(() => {});
    }, Math.max(0, delayMs));
    backgroundReserveTimer.unref?.();
  };
  early.add(() => clearTimeout(backgroundReserveTimer));
  const showScreenError = () => applyCompanionReplyText((setting('language') || app.getLocale()).startsWith('zh')
    ? '屏幕协作连接失败，请检查订阅登录、网络和屏幕录制权限后重试。'
    : 'Screen connection failed. Check sign-in, network and screen recording access, then retry.', lastCompanionSessionId);
  const sendCompanionVoiceCommand = (command: {
    action: 'prewarm' | 'start' | 'stop' | 'toggleMute' | 'setMuted' | 'pttStart' | 'pttEnd' | 'doubleTap' | 'interrupt';
    muted?: boolean;
    sessionId?: string;
    autoVoice?: boolean;
    reserveAfterStop?: boolean;
    primeFrame?: boolean;
  }): boolean => {
    if (command.action === 'stop') stopActiveScreenCall();
    const targetScreenSession = activeScreenRealtimeSession({ requireUsingNativePanel: true });
    if (targetScreenSession) {
      if (command.action === 'interrupt') {
        targetScreenSession.interrupt();
        return true;
      }
      if (command.action === 'stop') {
        if (command.reserveAfterStop && lastCompanionSessionId && quickInput.isNativePanelVisible() && !closing) {
          targetScreenSession.reserve(lastCompanionSessionId);
        }
        return true;
      }
      const generation = screenGeneration;
      void ensureCompanionSession().then(({ sessionId }) => {
        const liveTarget = activeScreenRealtimeSession({ requireUsingNativePanel: true });
        if (generation !== screenGeneration || !liveTarget || !quickInput.isNativePanelVisible()) return;
        if (command.action === 'prewarm') liveTarget.reserve(sessionId);
        return liveTarget.command(sessionId, command);
      }).catch(() => { if (generation === screenGeneration) showScreenError(); });
      return true;
    }
    if (nativeVoice) {
      nativeVoice.command(command);
      return true;
    }
    if (command.action === 'stop') {
      const warmOwner = command.reserveAfterStop ? resolveCompanionVoiceOwnerWindow() : undefined;
      companionVoiceOwnerWindowId = undefined;
      let delivered = false;
      for (const win of mainWindows.values()) {
        if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
          sendToMainWindow(win, 'screen-companion:voice-command', { ...command, reserveAfterStop: win === warmOwner });
          delivered = true;
        }
      }
      return delivered;
    }
    const owner = resolveCompanionVoiceOwnerWindow();
    if (!owner || owner.isDestroyed() || owner.webContents.isDestroyed()) return false;
    sendToMainWindow(owner, 'screen-companion:voice-command', command as unknown as Json);
    return true;
  };
  const shouldStartCompanionCall = (): boolean => {
    const settings = computerUse?.policy.get();
    return !!settings?.companionEnabled && settings.companionAutoVoice && settings.companionDefaultInput === 'voice';
  };
  const quickInput = new QuickInputRuntime({
    createWindow: createQuickInputWindow, pageUrl: appUrl('quick-input.html'),
    workArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
    language: () => setting('language') || edition.defaultLanguage || app.getLocale().split('-')[0],
    onExcludedWindowIdsChange: ids => computerUse?.setExcludedWindowIds(ids),
    registerOwner: owner => {
      const id = owner.webContents.id; windows.register(id, 'quick-input'); broadcaster.addTarget({ id, role: 'quick-input' });
    },
    unregisterOwner: id => {
      subscriptions.clearOwner(id);
      delivery.closeOwner(id);
      windows.unregister(id);
      broadcaster.removeTarget(id);
      void companionRealtime?.release(id).catch(error => log.write('companion-realtime-unregister', String(error)));
    },
    invalidateDelivery: id => { subscriptions.clearOwner(id); delivery.closeOwner(id, 'Quick input renderer changed'); },
    attachVoiceOwner: voice.attachOwner, detachVoiceOwner: voice.detachOwner,
    deliverFocus: async (id, value) => { await subscriptions.wait(id, 'quick-input:focus'); await delivery.deliver(id, 'quick-input:focus', value); },
    deliverState: async (id, value) => {
      try {
        await delivery.deliver(id, 'quick-input:state', value);
      } catch {
        // Ignore if the companion renderer has not subscribed yet or closed mid-transition.
      }
    },
    companionState: () => {
      const base = computerUse?.controlState() ?? { mode: 'new-conversation' as const, guideCount: 0 };
      const summonShortcut = shortcuts?.state('screenCompanion')?.effective ?? keymap.globalSlotValue('toggleScreenCompanion') ?? 'Alt+Space';
      const stopShortcut = shortcuts?.state('screenCompanionStop')?.effective ?? keymap.globalSlotValue('stopScreenCompanion') ?? 'CommandOrControl+Shift+.';
      return { ...base, summonShortcut, stopShortcut };
    },
    fastCommand: value => computerUse?.fastCommand(value) ?? Promise.resolve({ handled: false, reason: 'inactive' }),
    steerActiveSession: async (value, signal) => {
      if (useScreenRtc()) return { steered: false };
      signal.throwIfAborted();
      const lang = (setting('language') || edition.defaultLanguage || app.getLocale()).toLowerCase().startsWith('zh') ? 'zh' : 'en';
      const payload = {
        text: value.text,
        displayMetadata: {
          clientMessageId: value.submissionId,
          steerMessageId: value.submissionId,
          displayText: value.text,
        },
      } as unknown as Record<string, Json>;
      if (state.isWorking(value.sessionId)) {
        const runningTurnId = state.runningSubmissionId(value.sessionId) ?? undefined;
        computerUse?.preemptPendingActions(value.sessionId, runningTurnId, { notifyEngine: false });
        const steerPayload = {
          ...payload,
          expectedTurnId: runningTurnId ?? null,
        };
        const reply = object(await sessions.followUp(value.sessionId, steerPayload, { frame: true }));
        if (reply?.ok === false) {
          throw new Error(string(reply.error, 'Live guidance could not be delivered'));
        }
        return {
          steered: true,
          feedback: lang === 'zh' ? '已实时传达给正在控屏的会话' : 'Sent live guidance to active session',
        };
      }
      const companion = computerUse?.controlState(value.sessionId);
      if (companion?.mode === 'control-companion' && companion.sessionId === value.sessionId) {
        await sessions.send(value.sessionId, payload, undefined, undefined, { frame: true });
        return {
          steered: true,
          feedback: lang === 'zh' ? '已发送到当前引导会话' : 'Sent to active guided session',
        };
      }
      return { steered: false };
    },
    submitCompanionBackground: async (value, signal) => {
      signal.throwIfAborted();
      const submittedAtMs = Date.now();
      const lang = (setting('language') || edition.defaultLanguage || app.getLocale()).toLowerCase().startsWith('zh') ? 'zh' : 'en';
      const { sessionId, created } = await ensureCompanionSession();
      signal.throwIfAborted();
      const liveScreenSession = activeScreenRealtimeSession({ requireUsingNativePanel: true });
      if (liveScreenSession) {
        if (!quickInput.isNativePanelVisible()) throw new Error('Screen session closed');
        companionScreenMemory.recordUserInput(sessionId, value.text);
        await liveScreenSession.submit(sessionId, value.text, signal, value.submissionId);
        return { sessionId };
      }
      companionScreenMemory.recordUserInput(sessionId, value.text);
      companionLatencyTracker.beginTurn({ sessionId, turnId: value.submissionId, source: 'typed', speechEndAtMs: submittedAtMs });
      const wantPreFrame = shouldCaptureCompanionFirstFrame(value.text);
      // Use one authorized snapshot. A rejected frame must not inherit
      // foreground metadata cached before an application or policy change.
      const preFrame = wantPreFrame
        ? await computerUse?.captureFastCompanionFirstFrame(sessionId).catch(() => undefined)
        : undefined;
      const fgContext = wantPreFrame ? preFrame : await computerUse?.captureForegroundContext().catch(() => undefined);
      if (signal.aborted) {
        companionLatencyTracker.finishTurn(sessionId, 'cancelled');
        signal.throwIfAborted();
      }
      if (preFrame) {
        companionLatencyTracker.markFirstFrame(sessionId, {
          usedDeltaStream: preFrame.usedDeltaStream === true,
          zeroSyncDiskWrite: preFrame.zeroSyncDiskWrite === true,
        });
      }
      const fgApp = fgContext?.appName;
      const fgBundle = fgContext?.bundleId;
      const fgTitle = fgContext?.windowTitle;
      const localClock = formatLocalClockMinute(new Date()).replace(/"/g, "'");
      const contextPrefix = `<screen_context local_time="${localClock}"${fgApp ? ` foreground_app="${fgApp.replace(/"/g, "'")}"` : ''}${fgBundle ? ` bundle_id="${fgBundle.replace(/"/g, "'")}"` : ''}${fgTitle ? ` window_title="${fgTitle.replace(/"/g, "'").slice(0, 120)}"` : ''} />\n`;
      const preFramePrefix = preFrame
        ? `<screen_preframe>${preFrame.summary}</screen_preframe>\n`
        : '';
      const preFrameMedia = preFrame?.base64
        ? [{ type: 'image', inlineBase64: preFrame.base64, name: 'screen-frame.jpg', mimeType: preFrame.mimeType }]
        : preFrame?.path
          ? [{ path: preFrame.path, name: 'screen-frame.jpg', mimeType: preFrame.mimeType }]
          : undefined;
      const payload = {
        text: `${contextPrefix}${preFramePrefix}${value.text}`,
        ...(preFrameMedia ? { media: preFrameMedia } : {}),
        displayMetadata: {
          clientMessageId: value.submissionId,
          displayText: value.text,
        },
      } as unknown as Record<string, Json>;
      try {
        if (state.isWorking(sessionId)) {
          const runningTurnId = state.runningSubmissionId(sessionId) ?? undefined;
          computerUse?.preemptPendingActions(sessionId, runningTurnId, { notifyEngine: false });
          const steerPayload = {
            ...payload,
            expectedTurnId: runningTurnId ?? null,
          };
          const reply = object(await sessions.followUp(sessionId, steerPayload, { frame: true }));
          if (reply?.ok === false) {
            throw new Error(string(reply.error, lang === 'zh' ? '无法传达屏幕协作指令' : 'Could not deliver Screen Companion guidance'));
          }
        } else {
          await sessions.send(sessionId, payload, undefined, undefined, { frame: true });
        }
      } catch (error) {
        companionLatencyTracker.finishTurn(sessionId, signal.aborted ? 'cancelled' : 'error');
        if (created) {
          lastCompanionSessionId = undefined;
          void sessions.deleteSession(sessionId, false).catch(() => {});
        }
        throw error;
      }
      lastCompanionSessionId = sessionId;
      computerUse?.registerCompanionSession(sessionId);
      return {
        sessionId,
        feedback: lang === 'zh' ? '已在后台启动屏幕协作' : 'Started Screen Companion in background',
      };
    },
    submitToMain: submitQuickToMain,
    onFocusChange: focused => { computerUse?.onCompanionFocusChanged(focused); },
    onSteerDelivered: sessionId => { computerUse?.noteCompanionSteer(sessionId); },
    readPositionOffset: mode => {
      try {
        const raw = kvGet(`quick_input.offset.${mode}`, configRoot);
        if (!raw || typeof raw !== 'string') return undefined;
        const parsed = JSON.parse(raw) as Partial<QuickInputPositionOffset>;
        if (typeof parsed.xRatio === 'number' && typeof parsed.yRatio === 'number') {
          const anchor = parsed.anchor === 'left' || parsed.anchor === 'center' || parsed.anchor === 'right' ? parsed.anchor : undefined;
          return { xRatio: parsed.xRatio, yRatio: parsed.yRatio, ...(anchor ? { anchor } : {}) };
        }
      } catch { /* ignore malformed saved offset */ }
      return undefined;
    },
    savePositionOffset: (mode, offset) => {
      try {
        kvSet(`quick_input.offset.${mode}`, JSON.stringify(offset), configRoot);
      } catch { /* best-effort position persistence */ }
    },
    onHidePauseRequested: sessionId => {
      computerUse?.pauseTurn(sessionId);
    },
    onShow: explicitCompanionOpen => {
      computerUse?.syncBannerVisibility();
      syncTrayStateRef?.();
      prewarmCompanionSession();
      const sessionId = lastCompanionSessionId;
      if (sessionId) {
        void sessions.followHistory(sessionId).catch(() => {});
      }
      // Fire-and-forget TCP/TLS keep-alive + token freshness prewarm; never opens microphone.
      if (!useScreenRtc()) fireRealtimePrewarmRef?.();
      if (quickInput.isUsingNativePanel()) {
        const autoCall = shouldStartCompanionCall();
        if (!autoCall || explicitCompanionOpen !== true) {
          sendCompanionVoiceCommand({
            action: 'prewarm', primeFrame: explicitCompanionOpen === true && !autoCall,
          });
        }
      }
    },
    onHide: ownerId => {
      computerUse?.syncBannerVisibility();
      syncTrayStateRef?.();
      void companionRealtime?.release(ownerId).catch(error => log.write('companion-realtime-hide', String(error)));
    },
    interruptSpeech: () => {
      if (companionVoicePhase === 'speaking' || quickInput.nativeVoiceSnapshot()?.activity === 'speaking') {
        sendCompanionVoiceCommand({ action: 'interrupt' });
      }
    },
    onNativeInputStart: () => {
      computerUse?.clearCompanionReceipt(lastCompanionSessionId);
      if (!useScreenRtc()) computerUse?.clearCompanionGuides(lastCompanionSessionId);
      companionAssistantReplyBuffer.clear();
      companionFallbackSpeech.stop();
    },
    onNativeCommandStop: () => {
      companionFallbackSpeech.stop();
      sendCompanionVoiceCommand({ action: 'stop' });
    },
    onNativeHide: () => {
      computerUse?.releaseCompanionCapture();
      computerUse?.clearCompanionReceipt(lastCompanionSessionId);
      computerUse?.clearCompanionGuides();
      companionAssistantReplyBuffer.clear();
      companionFallbackSpeech.stop();
      sendCompanionVoiceCommand({ action: 'stop' });
      void companionRealtime?.releaseActive().catch(error => log.write('companion-realtime-native-hide', String(error)));
      setCompanionMainBackgroundThrottling(true);
      computerUse?.syncBannerVisibility();
      syncTrayStateRef?.();
      scheduleBackgroundScreenReservation(300);
    },
    onVisibilityChange: visible => {
      if (!visible && !quickInputRef?.isNativePanelVisible()) { stopActiveScreenCall(); void nativeVoice?.stop(); }
      computerUse?.syncBannerVisibility();
      syncTrayStateRef?.();
    },
    isVoiceActive: () => {
      if (companionRealtime?.reserved() === true) return true;
      const tel = quickInputRef?.nativeVoiceSnapshot();
      return Boolean(tel && (tel.phase === 'active' || tel.phase === 'connecting' || tel.phase === 'dictating'));
    },
    isVoiceMuted: () => quickInputRef?.nativeVoiceSnapshot()?.muted === true,
    isSpeakerEnabled: () => computerUse
      ? isCompanionVoiceReplyEnabled({
          policy: computerUse.policy,
          screenRtc: screenRealtimeSpeakerTarget,
          nativeVoice,
          useScreenRtc,
        })
      : (useScreenRtc() ? screenRealtimeSpeakerTarget.speaker : nativeVoice?.speakerEnabled === true),
    autoStartCall: shouldStartCompanionCall,
    nativePanel: computerUse?.nativeOverlay
      ? {
          get available() { return Boolean(computerUse?.nativeOverlay.available); },
          sync: args => computerUse!.nativeOverlay.companionIsland(args),
          dodgePoint: point => { void computerUse?.nativeOverlay.companionIsland({ dodgePoint: point }); },
        }
      : undefined,
    log: message => log.write('quick-input', message),
  });
  quickInputRef = quickInput;
  if (computerUse?.nativeOverlay) {
    const offNativeIslandAction = computerUse.nativeOverlay.onAction(ev => {
      if (ev.surface !== 'companionIsland') return;
      if (ev.action === 'submit') {
        const text = typeof ev.text === 'string' ? ev.text : '';
        void quickInput.submitNativeText(text).catch(error => log.write('quick-input-native-submit', String(error)));
      } else if (ev.action === 'setForm') {
        const form = ev.form === 'collapsed' || ev.form === 'expanded' ? ev.form : 'collapsed';
        quickInput.setNativeForm(form, { focusInput: form === 'expanded' });
        computerUse?.syncBannerVisibility();
      } else if (ev.action === 'close' || ev.action === 'doubleEscape' || ev.action === 'stopSession' || ev.action === 'hangup') {
        const action = ev.action;
        void quickInput.nativeSessionAction(action, ev.inputFocused === true, () => {
          if (!anyScreenRealtimeActive() && computerUse?.controlState().mode === 'control-companion') computerUse.stopTurn();
          sendCompanionVoiceCommand({ action: 'stop', reserveAfterStop: action === 'hangup' });
          if (action === 'hangup') {
            computerUse?.releaseCompanionCapture();
            void companionRealtime?.releaseActive().catch(error => log.write('companion-realtime-hangup', String(error)));
          }
        }).catch(error => log.write('quick-input-native-stop', String(error)));
      } else if (ev.action === 'escape') {
        stopActiveScreenCall();
        if (computerUse?.controlState().mode === 'control-companion') {
          computerUse.stopTurn();
        } else {
          quickInput.setNativeForm('collapsed');
          computerUse?.syncBannerVisibility();
        }
      } else if (ev.action === 'togglePlayback' && computerUse) {
        void toggleCompanionVoiceReplyFromOverlay({
          policy: computerUse.policy,
          screenRtc: screenRealtimeSpeakerTarget,
          nativeVoice,
          useScreenRtc,
          onImmediateUiRefresh: () => quickInput.refreshCompanionState(),
          onPersisted: () => syncCompanionWorkspaceOptions(),
        }).catch(error => log.write('companion-toggle-playback', String(error)));
      } else if (ev.action === 'muteMicrophone' || ev.action === 'unmuteMicrophone') {
        // The connection may have changed while the menu was open.
        sendCompanionVoiceCommand({
          action: 'setMuted',
          muted: ev.action === 'muteMicrophone',
          sessionId: lastCompanionSessionId,
        });
      } else if (ev.action === 'toggleMute') {
        sendCompanionVoiceCommand({
          action: 'toggleMute',
          ...(lastCompanionSessionId ? { sessionId: lastCompanionSessionId } : {}),
        });
      } else if (ev.action === 'undo') {
        const sid = computerUse?.controlState().sessionId ?? lastCompanionSessionId;
        if (sid) {
          void computerUse?.fastCommand({ text: 'undo', sessionId: sid }).then(res => {
            if (res?.feedback) applyCompanionReplyText(res.feedback, sid);
          }).catch(() => {});
        }
      } else if (ev.action === 'dismissReply') {
        quickInput.setNativeReplyText('');
      }
    });
    early.add(offNativeIslandAction);
  }
  early.add(async () => { if (!(await quickInput.shutdown()).complete) throw new Error('Quick input startup resources did not finish closing'); });
  const clipboardFiles = new ClipboardFiles({ read: options.readClipboardFiles ?? (() => clipboard.read()) });
  early.add(() => clipboardFiles.close());
  let permissionCompanion: PermissionCompanionOverlay | undefined;
  let lastPermissionRestartSessionId: string | undefined;
  const readCorePermissions = async (): Promise<{
    screenRecording: 'granted' | 'denied' | 'unknown';
    accessibility: 'granted' | 'denied' | 'unknown';
    microphone: 'granted' | 'denied' | 'unknown';
  }> => {
    const checked = object(await systemPermissions.check()) ?? {};
    const perms = object(checked.permissions) ?? {};
    const norm = (value: unknown): 'granted' | 'denied' | 'unknown' =>
      value === 'granted' || value === 'denied' ? value : 'unknown';
    return {
      screenRecording: norm(perms.screenRecording),
      accessibility: norm(perms.accessibility),
      microphone: norm(perms.microphone),
    };
  };
  const restartForPermissions = async (sessionId?: string): Promise<{ ok: boolean; error?: string }> => {
    try {
      const core = await readCorePermissions();
      const pendingPermissions = [
        ...(core.accessibility !== 'granted' ? ['accessibility'] : []),
        ...(core.screenRecording !== 'granted' ? ['screenRecording'] : []),
        ...(core.microphone !== 'granted' ? ['microphone'] : []),
      ];
      const effectiveSessionId = sessionId || lastPermissionRestartSessionId;
      saveTccRestartState(configRoot, {
        ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
        pendingPermissions,
      });
      permissionCompanion?.hide();
      app.relaunch({ args: buildTccRelaunchArgs(process.argv, 'klaus') });
      setTimeout(() => { app.exit(0); }, 120);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  const systemPermissions = new SystemPermissions({
    preferences: systemPreferences,
    openExternal: url => shell.openExternal(url),
    language: () => setting('language') || edition.defaultLanguage || app.getLocale().split('-')[0],
    showCompanionGuide: focusedKind => permissionCompanion ? permissionCompanion.show(focusedKind) : false,
    closeCompanionGuide: () => { permissionCompanion?.hide(); },
    ...nativeSystemPermissionProbes(native.addon),
  });
  permissionCompanion = new PermissionCompanionOverlay({
    language: () => {
      const lang = setting('language') || edition.defaultLanguage || app.getLocale();
      return lang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    },
    checkPermissions: readCorePermissions,
    getSystemSettingsBounds: () => computerUse?.querySystemSettingsBounds() ?? Promise.resolve(undefined),
    nativeOverlay: computerUse?.nativeOverlay,
    onAllGranted: () => {
      permissionCompanion?.hide();
      void quickInputRef?.show().catch(() => {});
    },
    onRestart: () => { void restartForPermissions(lastPermissionRestartSessionId); },
    log: message => log.write('permission-companion', message),
  });
  early.add(() => permissionCompanion?.destroy());
  early.add(async () => { await restoreBorrowedShortcuts(); });
  early.add(() => systemPermissions.close());
  registerAuxiliaryHandlers(registry, { quickInput, clipboard: clipboardFiles, textClipboard: clipboard,
    permissions: systemPermissions, restartForPermissions: async sessionId => {
      if (sessionId) lastPermissionRestartSessionId = sessionId;
      return await restartForPermissions(sessionId);
    },
  });
  if (hasAfterTccRestartFlag(process.argv)) {
    const recovered = consumeTccRestartState(configRoot);
    if (recovered) {
      void (async () => {
        try {
          if (recovered.sessionId) {
            await deliverToFocusedMain('deep-link:open-session', { sessionId: recovered.sessionId }, notificationNavigation.signal);
          }
          emit('computer-use:tcc-recovered', {
            ...(recovered.sessionId ? { sessionId: recovered.sessionId } : {}),
            pendingPermissions: recovered.pendingPermissions,
            permissions: await readCorePermissions(),
          } as unknown as Json);
        } catch (error) {
          log.write('tcc-restart-recovery', String(error));
        }
      })();
    }
  }
  registerImageHandlers(registry, new ImageActions({
    media,
    remoteMedia: remoteDesktop ? {
      grant: (hostId, path, sessionId) => remoteDesktop.grantMedia(hostId, path, sessionId),
      respond: request => remoteDesktop.mediaResponse(request),
    } : undefined,
    saveDialog: async name => {
      const result = await dialog.showSaveDialog(window, { defaultPath: name });
      return result.canceled ? undefined : result.filePath;
    },
    copyImage: async bytes => {
      const image = nativeImage.createFromBuffer(bytes);
      if (image.isEmpty()) throw new Error('Could not decode the image for clipboard copy');
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(image.toPNG())], { type: 'image/png' }) })]);
    },
    reveal: path => shell.showItemInFolder(path),
    diagnostic: detail => log.write('image-load', JSON.stringify(detail)),
  }));
  const showQuickInput = (): Promise<{ok:boolean;error?:string}> => quickInput.show({ surface: 'quick-input' });
  const openScreenCompanion = async (): Promise<{ok:boolean;error?:string}> => {
    const result = await quickInput.show({ surface: 'companion' });
    if (result.ok && quickInput.isNativePanelAvailable() && shouldStartCompanionCall()) {
      sendCompanionVoiceCommand({
        action: 'start',
        autoVoice: true,
        ...(lastCompanionSessionId ? { sessionId: lastCompanionSessionId } : {}),
      });
    }
    return result;
  };
  const openQuickInput = (): void => {
    void showQuickInput().then(result => {
      if (!result.ok) return dialog.showMessageBox({ type:'error', title:'Klaus Quick Input', message:result.error || 'Quick input could not open' });
      return undefined;
    }).catch(error => log.write('quick-input', String(error)));
  };
  // Keymap: the single store for every command binding, including the two
  // os-global system hotkeys. The keymap is a single store
  // and every write re-applies global hotkeys + menu + renderer; Klaus does
  // the same trio in `onKeymapChanged`. The registry is built once from the
  // command table; capabilities are the always-present desktop surfaces.
  const keymapRegistry = new KeybindingRegistry(KLAUS_COMMANDS, {
    platform: platformOf(process.platform),
    capabilities: new Set(['browser', 'dictation', 'terminal', 'voice', 'worktree']),
    // FIND_COMMAND_ID is null because navigation keys stay surface-owned; the option
    // is omitted entirely rather than passed as null — same guard the renderer's
    // state module uses.
    ...(FIND_COMMAND_ID == null ? {} : { findCommandId: FIND_COMMAND_ID }),
  });
  const keymap = new KeymapService({
    registry: keymapRegistry,
    keymapPath: keymapFilePath(configRoot),
    log: message => log.write('keymap', message),
    onKeymapChanged: () => {
      shortcuts?.apply('main');
      shortcuts?.apply('quickInput');
      shortcuts?.apply('screenCompanion');
      shortcuts?.apply('screenCompanionStop');
      syncCompanionHotkey?.();
      shortcuts?.apply('desktopPet');
      shortcuts?.apply('voiceChat');
      void desktopPet?.updateSettings({ shortcut: keymap.globalSlotValue('toggleDesktopPet') }).catch(error => log.write('desktop-pet', String(error)));
      refreshMenus();
      push('keymap:changed');
    },
  });
  keymap.loadSync();

  // Carry a pre-existing custom system-hotkey choice from the legacy KV rows into
  // keybindings.json on first run, so upgrading does not silently reset it.
  void keymap.migrateLegacyGlobalShortcuts(key => setting(key) ?? null)
    .then(migrated => {
      if (migrated) {
        shortcuts?.apply('main');
        shortcuts?.apply('quickInput');
        shortcuts?.apply('screenCompanion');
        shortcuts?.apply('desktopPet');
      }
    })
    .catch(error => log.write('keymap', String(error)));
  const keymapCaptures = registerKeymapHandlers(registry, {
    keymap,
    // A capture must see the raw key, so every registered global
    // hotkey is released for the duration of the recording.
    suppressGlobals: () => {
      const restore = shortcuts?.suppress();
      recordingShortcuts++;
      if (recordingShortcuts === 1) {
        void computerUse?.setHotkeyDaemonSuppressed(true);
      }
      return () => {
        recordingShortcuts = Math.max(0, recordingShortcuts - 1);
        if (recordingShortcuts === 0) {
          void computerUse?.setHotkeyDaemonSuppressed(false);
        }
        restore?.();
      };
    },
  });
  // The host owns the capture lifetime, so a window that disappears mid-recording
  // cannot leave the system hotkeys unregistered for good. These are the four
  // events the capture lifetime listens for: blur, destroyed, renderer
  // gone, and a main-frame navigation that is not same-document.
  window.on('blur', () => keymapCaptures.endCaptures());
  window.once('closed', () => keymapCaptures.endCaptures());
  window.webContents.once('destroyed', () => keymapCaptures.endCaptures());
  window.webContents.on('render-process-gone', () => keymapCaptures.endCaptures());
  window.webContents.on('did-start-navigation', event => {
    if (event.isMainFrame && !event.isSameDocument) keymapCaptures.endCaptures();
  });
  // The two os-global slots read their accelerator from the keymap now, so
  // keybindings.json — not the `SHORTCUTS` constant — is the single source.
  const readShortcutSlot = (row: string): string | undefined => {
    if (row === 'global_shortcut') return keymap.globalSlotValue('summonMainWindow');
    if (row === 'quick_input_shortcut') return keymap.globalSlotValue('openQuickInput');
    if (row === 'screen_companion_shortcut') {
      if (computerUse?.policy.get().companionEnabled === false) return '';
      return keymap.globalSlotValue('toggleScreenCompanion');
    }
    if (row === 'screen_companion_stop_shortcut') {
      if (computerUse?.policy.get().companionEnabled === false) return '';
      return keymap.globalSlotValue('stopScreenCompanion');
    }
    if (row === 'desktop_pet_shortcut') {
      return keymap.globalSlotValue('toggleDesktopPet');
    }
    if (row === 'voice_chat_shortcut') return keymap.globalSlotValue('toggleVoiceChat');
    return setting(row);
  };
  shortcuts = new DesktopShortcuts({ shortcuts: globalShortcut, read: readShortcutSlot,
    toggleMain: () => { const owner = focusedMainWindow(); if (owner.isVisible() && owner.isFocused()) owner.hide(); else show(); },
    toggleQuickInput: async () => { const result = await quickInput.toggle({ surface: 'quick-input' }); if (!result.ok) throw new Error(result.error); },
    toggleScreenCompanion: async () => {
      // 0x1006304b8: registration fallback is not an active-tap consumption.
      log.write('hotkey-daemon', 'triggered path=accelerator consumed=false');
      if (computerUse?.policy.get().companionEnabled === false) return;
      const nowMs = Date.now();
      if (nowMs - lastCompanionHotkeyHandledAtMs < 180) return;
      lastCompanionHotkeyHandledAtMs = nowMs;
      const wasVisible = quickInput.isNativePanelVisible();
      const result = await quickInput.toggle({ surface: 'companion' });
      if (!result.ok) throw new Error(result.error);
      if (quickInput.isNativePanelAvailable()) {
        if (wasVisible) {
          sendCompanionVoiceCommand({ action: 'stop' });
        } else if (shouldStartCompanionCall()) {
          sendCompanionVoiceCommand({
            action: 'start',
            autoVoice: true,
            ...(lastCompanionSessionId ? { sessionId: lastCompanionSessionId } : {}),
          });
        }
      }
    },
    stopScreenCompanion: async () => {
      stopActiveScreenCall();
      const stateSnapshot = computerUse?.controlState();
      if (stateSnapshot?.mode === 'control-companion') {
        await computerUse?.stopTurn(stateSnapshot.sessionId);
      }
    },
    toggleDesktopPet: async () => { await desktopPet?.toggleFromShortcut(); },
    toggleVoiceChat: async () => {
      if (powerMonitor.getSystemIdleState(1) === 'locked') return;
      const owner = chatVoiceOwnerId === undefined ? focusedMainWindow() : mainWindows.get(chatVoiceOwnerId);
      if (owner && !owner.isDestroyed()) sendToMainWindow(owner, 'voice:chat:toggle', { action: chatVoiceOwnerId === undefined ? 'start' : 'stop' });
    },
    log: message => log.write('shortcut', message),
  });
  early.add(() => shortcuts?.close());
  early.add(() => keymap.close());
  shortcuts.start();
  petLanguage = setting('language') || edition.defaultLanguage || 'en';
  petRealtimeProviderId = setting('desktop_pet.realtime_provider') || undefined;
  const petActivityStore = new PetActivityStore(join(configRoot, 'pet-activity.json'), { onError: error => log.write('pet-activity-store', String(error)) });
  let petActivityHydrated = false;
  petActivity = new DesktopPetActivity({
    suppressCompletion: (id, turnId, failed) => cronRuntime?.suppressCompletion(id, failed, turnId) === true,
    rendererId: id => state.bindings().find(binding => binding.engineId === id)?.rendererId,
    isPrivate: id => retiredPrivateSessions.isPrivateThread(id),
    language: () => petLanguage,
    changed: tasks => {
      desktopPet?.setTasks(tasks);
      if (petActivityHydrated) petActivityStore.save(petActivity!.persistenceSnapshot());
    },
  });
  desktopPet = new DesktopPetRuntime({
    createWindow: () => {
      const owner = createPetWindow();
      if (process.platform === 'darwin' && native.addon.configurePetPanel && !native.addon.configurePetPanel(owner.getNativeWindowHandle())) { owner.destroy(); throw new Error('Could not configure the companion panel'); }
      return owner;
    },
    focusWindow: (owner, active) => {
      if (process.platform !== 'darwin' || !native.addon.focusPetPanel) return false;
      owner.setFocusable(active); native.addon.configurePetPanel?.(owner.getNativeWindowHandle());
      return native.addon.focusPetPanel(owner.getNativeWindowHandle(), active);
    },
    activateApplication: () => app.focus({ steal: true }),
    pageUrl: appUrl('pet.html'), dataDirectory: configRoot,
    voice: {
      state: async id => {
        const ownerId = id ?? BrowserWindow.getAllWindows().find(owner => desktopPet!.ownsWebContents(owner.webContents.id))?.webContents.id;
        return ownerId === undefined ? petRealtime!.snapshot() : petRealtime!.state(ownerId);
      },
      start: async () => { throw new Error('Start the live audio connection from the companion voice panel.'); },
      stop: id => petRealtime!.action(id, 'stop'),
      microphone: (id, muted) => petRealtime!.action(id, 'microphone', muted), speaker: (id, muted) => petRealtime!.action(id, 'speaker', muted),
    },
    visibilityChanged: (id, visible) => { if (visible) void attachPetVoice(id).catch(error => log.write('pet-voice-owner', String(error))); else releasePetVoice(id); },
    builtIns: BUILT_IN_PETS.map(pet => ({ ...pet, spritesheetUrl: appUrl(pet.spritesheetUrl.replace(/^\//, '')) })),
    broadcast: snapshot => { broadcaster.emit('desktop-pet:state', snapshot as unknown as Json); },
    emit: (channel, payload) => broadcaster.emit(channel, payload as Json),
    openMain: async () => {
      await deliverToFocusedMain('app:navigate', { view: 'chat', focusComposer: true }, notificationNavigation.signal);
    },
    openSettings: async () => {
      await deliverToFocusedMain('app:navigate', { view: 'settings', tab: 'pets' }, notificationNavigation.signal);
    },
    openTask: async id => {
      await deliverToFocusedMain('deep-link:open-session', { sessionId: id }, notificationNavigation.signal);
    },
    submit: text => submitQuickToMain({ text, submissionId: randomUUID() }, notificationNavigation.signal),
    createPet: async directory => {
      const packageDirectory = resourceDirs.map(root => join(root, 'plugins-builtin', 'desktop-pet')).find(path => existsSync(join(path, 'plugin.json')));
      if (!packageDirectory) throw new Error('The desktop pet creation workflow is missing from this installation.');
      await plugins.ensureBundled('desktop-pet', packageDirectory);
      const text = directory
        ? `Use the installed create-desktop-pet skill to upgrade the desktop pet in ${directory} to sprite version 2. Keep its character and existing animations, add sixteen look directions, and validate the sprite manifest and image before finishing.`
        : 'Use the installed create-desktop-pet skill to help me create a custom desktop pet. First ask what character I want, then generate and validate a transparent animated sprite sheet. Use a 1536 by 2288 PNG or WebP image with an 8 by 11 grid of 192 by 208 cells. Rows 0 through 8 are idle, run right, run left, wave, jump, failure, waiting, running, and review; rows 9 and 10 hold sixteen look directions at 22.5 degree intervals. Save the image and pet.json with displayName, description, spriteVersionNumber: 2, and spritesheetPath in a new directory under ' + join(configRoot, 'pets') + '. Refresh the pet catalog when finished.';
      await deliverToFocusedMain('desktop-pet:draft', { text }, notificationNavigation.signal);
    },
    pickFile: async () => {
      const result = await dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: 'Pet sprite sheets', extensions: ['png', 'webp'] }] });
      return result.canceled ? undefined : result.filePaths[0];
    },
    openDirectory: async directory => { const error = await shell.openPath(directory); if (error) throw new Error(error); },
    acknowledgeTask: id => petActivity?.acknowledge(id), dismissTask: id => petActivity?.dismiss(id),
    ownsConversation: id => petComposer?.isSelectedConversation(id) === true,
    isSessionReserved: () => petRealtime?.reserved() === true,
    captureActiveApplication: () => {
      const token = native.addon.captureActiveApplication?.();
      petForegroundApplication = typeof token === 'string' && token ? token : String(process.pid);
      return typeof token === 'string' && token ? token : undefined;
    },
    restoreActiveApplication: token => native.addon.restoreActiveApplication?.(token) === true,
    ...(process.platform === 'darwin' && native.addon.beginPetWindowDrag && native.addon.stopPetWindowDrag ? {
      startNativeDrag: (owner: BrowserWindow, point: Electron.Point, listener: (event: { windowX: number; windowY: number; ended: boolean; altKey: boolean }) => void, originBounds: Electron.Rectangle) => beginNativePetWindowDrag(
        { beginPetWindowDrag: native.addon.beginPetWindowDrag!, stopPetWindowDrag: native.addon.stopPetWindowDrag! }, owner.getNativeWindowHandle(), point, listener, message => log.write('pet-pointer', message), originBounds),
    } : {}),
    respondTask: (id, requestId, response) => petResponder.respond(id, requestId, response),
    readShortcut: () => keymap.globalSlotValue('toggleDesktopPet'),
    writeShortcut: async value => {
      if (keymap.globalSlotValue('toggleDesktopPet') === value) return;
      await keymap.update('toggleDesktopPet', value ? { type: 'set', accelerator: value } : { type: 'clear' });
      const registration = shortcuts?.state('desktopPet');
      if (registration?.error) throw new Error(registration.error);
    },
    ...(process.platform === 'darwin' && native.addon.observePetOutsideClicks && native.addon.stopPetOutsideClicks ? { observeOutsideClicks: (listener: (point: Electron.Point) => void, owner: BrowserWindow) => observeNativePetOutsideClicks(
      { observePetOutsideClicks: native.addon.observePetOutsideClicks!, stopPetOutsideClicks: native.addon.stopPetOutsideClicks! }, owner.getNativeWindowHandle(), () => screen.getCursorScreenPoint(), listener, message => log.write('pet-pointer', message),
      native.addon.petWindowNumber ? windowNumber => BrowserWindow.getAllWindows().some(candidate => !candidate.isDestroyed() && native.addon.petWindowNumber!(candidate.getNativeWindowHandle()) === windowNumber) : undefined,
    ) } : (process.platform === 'darwin' || process.platform === 'win32') && native.addon.pointerButtons ? { observeOutsideClicks: (listener: (point: Electron.Point) => void) => observePetOutsideClicks(
      () => native.addon.pointerButtons!(), () => screen.getCursorScreenPoint(), listener, message => log.write('pet-pointer', message),
    ) } : {}),
    registerOwner: owner => {
      const id = owner.webContents.id; windows.register(id, 'pet'); broadcaster.addTarget({ id, role: 'pet' });
      owner.webContents.on('did-start-navigation', details => { if (details.isMainFrame && !details.isSameDocument) { petComposer?.revokeAttachments(id); releasePetVoice(id); } });
    },
    unregisterOwner: id => { subscriptions.clearOwner(id); delivery.closeOwner(id); windows.unregister(id); broadcaster.removeTarget(id); petComposer?.release(id); releasePetVoice(id); },
    log: message => log.write('desktop-pet', message),
  });
  registerDesktopPetHandlers(registry, desktopPet);
  const petResponder = new DesktopPetResponder({ state, events, sessions, activity: petActivity,
    openUrl: url => shell.openExternal(url),
    rememberComputerUseApp: app => computerUse!.policy.addAllowedApp({ app }),
    resolveAttachments: async groups => {
      const selected = await petComposer!.resolveAttachments(groups), uploaded: Record<string, Json> = {};
      for (const [question, files] of Object.entries(selected)) {
        const rows: Json[] = [];
        for (const raw of Array.isArray(files) ? files : []) {
          const file = object(raw)!;
          if (!/^image\/(?:png|jpeg|gif|webp)$/.test(string(file.type))) throw new Error('This question accepts image attachments only');
          const result = object(await attachments.uploadPath({ path: file.path! }));
          if (!result || result.ok === false || typeof result.path !== 'string') throw new Error(string(result?.error, 'The question attachment could not be uploaded'));
          rows.push({ ...result, name: file.name!, type: file.type! });
        }
        uploaded[question] = rows;
      }
      await petComposer!.resolveAttachments(groups);
      return uploaded;
    },
    resolved: (channel, payload) => {
      if (channel === 'question:resolved') emit(channel, payload);
      else if (payload.interrupted === true) chat.enqueue([{ type: 'elicit_cancelled', sessionId: payload.sessionId ?? null, requestId: payload.requestId ?? null, reason: 'resolved' }]);
    },
  });
  petComposer = new PetComposer({
    owns: id => desktopPet!.ownsWebContents(id), visible: () => desktopPet!.snapshot().visible, root: configRoot,
    pickFiles: async id => desktopPet!.withInteraction(id, async () => {
      const contents = webContents.fromId(id), owner = contents && BrowserWindow.fromWebContents(contents);
      if (!owner) throw new Error('The companion window is unavailable');
      const result = await dialog.showOpenDialog(owner, { title: 'Attach files', properties: ['openFile', 'multiSelections'] });
      return result.canceled ? [] : result.filePaths;
    }),
    screenshots: async id => desktopPet!.withInteraction(id, async () => {
      const sources = await desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 320, height: 200 }, fetchWindowIcons: false });
      const available = sources.filter(source => !source.thumbnail.isEmpty());
      if (!available.length) throw new Error('Allow Screen Recording in system settings to attach a window or screen');
      return available.map(source => ({ id: source.id, name: source.name, previewUrl: source.thumbnail.toDataURL() }));
    }),
    capture: async (sourceId, id) => desktopPet!.withInteraction(id, async () => {
      if (sourceId.startsWith('window:')) return computerUse!.captureAppshot(sourceId, notificationNavigation.signal, undefined, appshotRuntime?.snapshot().settings.soundEnabled ?? true);
      const sources = await desktopCapturer.getSources({ types: [sourceId.startsWith('screen:') ? 'screen' : 'window'], thumbnailSize: { width: 3840, height: 2160 }, fetchWindowIcons: false });
      const source = sources.find(source => source.id === sourceId);
      if (!source || source.thumbnail.isEmpty()) throw new Error('This screenshot source is no longer available');
      return { data: source.thumbnail.toPNG(), context: { capturedAt: Date.now(), windowTitle: source.name, accessibilityUnavailableReason: 'A display capture has no single application context.' } };
    }),
    captureForeground: async id => desktopPet!.withInteraction(id, () => computerUse!.captureAppshot(undefined, notificationNavigation.signal, petForegroundApplication, appshotRuntime?.snapshot().settings.soundEnabled ?? true)),
    captureEvent: (id, event) => { if (desktopPet!.ownsWebContents(id)) broadcaster.emit('desktop-pet:capture-event', event as unknown as Json); },
    submit: async value => {
      let id: string;
      const files: Array<{ path: string; name: string; mimeType: string; context?: PetAppshotContext }> = [];
      try {
        if (value.targetTaskId && !sessions.isCatalogVisible(value.targetTaskId)) throw new Error('The selected conversation is unavailable.');
        for (const file of value.files) {
          const uploaded = object(await attachments.uploadPath({ path: file.path }));
          if (!uploaded || uploaded.ok === false || typeof uploaded.path !== 'string') throw new Error(string(uploaded?.error, 'The selected file could not be uploaded'));
          files.push({ path: uploaded.path, name: file.name, mimeType: file.mimeType, ...(file.context ? { context: file.context } : {}) });
        }
        id = value.targetTaskId ?? string(object(await sessions.newSession())?.id);
        if (!id) throw new Error('The new conversation has no identity');
      } catch (error) { throw new PetComposerPreparationError(error instanceof Error ? error.message : String(error)); }
      if (!value.targetTaskId) petActivity!.remember({ id, title: value.text.trim() || files[0]?.name || (petLanguage === 'zh' ? '新对话' : 'New conversation') });
      petComposer!.beginConversation(value.ownerId, id, '');
      const inline = files.filter(file => /^(?:image\/(?:png|jpeg|gif|webp)|application\/pdf)$/.test(file.mimeType));
      const references = files.filter(file => !inline.includes(file));
      const text = value.text + (value.replyTo ? '\n\nReplying to ' + value.replyTo.role + ':\n' + value.replyTo.text : '')
        + files.filter(file => file.context).map(file => '\n\n' + appshotContextText(file.context!)).join('')
        + (references.length ? '\n\nAttached:\n' + references.map(file => '- ' + file.path).join('\n') : '');
      const petMessageId = randomUUID();
      const payload = {
        text,
        media: inline,
        displayMetadata: {
          clientMessageId: petMessageId,
          displayText: value.text,
          attachments: files,
          ...(value.replyTo ? { replyTo: value.replyTo } : {}),
        },
      } as unknown as Record<string, Json>;
      if (state.isWorking(id)) {
        const steerPayload = {
          ...payload,
          displayMetadata: { ...(object(payload.displayMetadata) ?? {}), steerMessageId: petMessageId },
          expectedTurnId: state.runningSubmissionId(id) ?? null,
        };
        const reply = object(await sessions.followUp(id, steerPayload, { frame: true }));
        if (reply?.ok === false) throw new Error(string(reply.error, 'The message could not be delivered'));
      } else await sessions.send(id, payload, undefined, undefined, { frame: true });
      return { sessionId: id, ...(state.runningTurnId(id) ? { turnId: state.runningTurnId(id) } : {}) };
    },
    conversation: {
      history: id => sessions.followHistory(id),
      stop: async id => { requireInterruptConfirmation(await sessions.interrupt(id, state.runningTurnId(id))); },
      currentTurn: id => state.runningTurnId(id),
      changed: (id, snapshot) => {
        if (desktopPet!.ownsWebContents(id)) broadcaster.emit('desktop-pet:conversation', snapshot as unknown as Json);
      },
    },
  });
  const pendingMainCaptures = new Map<string, { ownerId: number; accept(accepted: boolean, error?: string): void }>();
  registry.register('desktop-pet:ack-main-capture', context => {
    if (!mainWindows.has(context.senderId) || context.role !== 'main') throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Application capture belongs to the main window');
    const value = object(context.args[0]), id = string(value?.captureId), receipt = pendingMainCaptures.get(id);
    if (!receipt || receipt.ownerId !== context.senderId || typeof value?.accepted !== 'boolean') throw new IpcHandlerError('UNKNOWN_REQUEST', 'The application capture receipt expired');
    receipt.accept(value.accepted, typeof value.error === 'string' ? value.error : undefined); return null;
  }, 'appshot');
  appshotRuntime = new AppshotRuntime({
    filename: join(configRoot, 'appshot-settings.json'),
    observe: (shortcut: string | null, callback: () => void) => {
      if (!shortcut) return;
      if (shortcut === 'DoubleCommand' || shortcut === 'DoubleAlt' || shortcut === 'DoubleOption' || shortcut === 'DoubleShift') {
        if (!native.addon.observeAppshotShortcut || !native.addon.stopAppshotShortcut) return;
        const token = native.addon.observeAppshotShortcut(shortcut, callback);
        if (token) return () => native.addon.stopAppshotShortcut!(token);
        return undefined;
      }
      if (!globalShortcut.register(shortcut, callback)) throw new Error('The application capture shortcut is already in use.');
      return () => globalShortcut.unregister(shortcut);
    },
    capture: async (settings, signal) => {
      const owner = BrowserWindow.getAllWindows().find(item => desktopPet!.ownsWebContents(item.webContents.id));
      const token = appshotCaptureApplication({ ownedWindowFocused: BrowserWindow.getFocusedWindow() != null, companionFocused: owner?.isFocused() === true, previousApplication: petForegroundApplication, captureExternalApplication: () => native.addon.captureActiveApplication?.() ?? undefined });
      const mini = settings.alwaysSendToMini || !focusedMainWindow().isFocused();
      const captured = await computerUse!.captureAppshot(undefined, signal, token, settings.soundEnabled); signal.throwIfAborted();
      if (mini) {
        await desktopPet!.show();
        const deadline = Date.now() + 10_000;
        let target: BrowserWindow | undefined;
        while (Date.now() < deadline) {
          signal.throwIfAborted();
          target = BrowserWindow.getAllWindows().find(item => desktopPet!.ownsWebContents(item.webContents.id) && item.isVisible());
          if (target) break;
          await delay(20, undefined, { signal });
        }
        if (!target) throw new Error('The companion did not become ready for application capture.');
        await subscriptions.wait(target.webContents.id, 'desktop-pet:capture-event', signal); signal.throwIfAborted();
        if (settings.destination === 'new-chat') await petComposer!.selectConversation(target.webContents.id, null);
        else if (settings.destination === 'last-chat' && !petComposer!.conversationState(target.webContents.id).sessionId) {
          const rows = await sessions.listSessions(), id = string(object(rows[0])?.id);
          if (id) await petComposer!.selectConversation(target.webContents.id, id);
        }
        await petComposer!.adoptCaptured(target.webContents.id, captured); signal.throwIfAborted();
        await desktopPet!.focusInput();
      } else {
        const captureId = randomUUID(), directory = join(configRoot, 'uploads', 'appshots'); await mkdir(directory, { recursive: true }); signal.throwIfAborted();
        const path = join(directory, captureId + '.png'); await writeFile(path, captured.data, { flag: 'wx', mode: 0o600 });
        const uploaded = object(await attachments.uploadPath({ path })); signal.throwIfAborted();
        if (!uploaded || uploaded.ok === false || typeof uploaded.path !== 'string') throw new Error(string(uploaded?.error, 'The application screenshot could not be attached.'));
        if (uploaded.path !== path) await rm(path, { force: true });
        const targetId = focusedMainWindow().webContents.id;
        await subscriptions.wait(targetId, 'desktop-pet:appshot-main-capture', signal); signal.throwIfAborted();
        let accept!: (accepted: boolean, error?: string) => void;
        const received = new Promise<void>((resolve, reject) => {
          accept = (accepted, error) => accepted ? resolve() : reject(new Error(error || 'The conversation could not receive the application screenshot.'));
        });
        const timeout = setTimeout(() => accept(false, 'The conversation did not acknowledge the application screenshot.'), 15_000);
        const cancelled = (): void => accept(false, 'Application capture was cancelled.');
        signal.addEventListener('abort', cancelled, { once: true }); pendingMainCaptures.set(captureId, { ownerId: targetId, accept });
        try {
          await Promise.all([received, delivery.deliver(targetId, 'desktop-pet:appshot-main-capture', {
            captureId, threadTarget: settings.destination,
            attachment: { path: uploaded.path, name: 'Screenshot.png', mimeType: 'image/png', size: captured.data.byteLength, previewUrl: `data:image/png;base64,${Buffer.from(captured.data).toString('base64')}`, context: captured.context },
          } as unknown as Json, signal)]);
          signal.throwIfAborted(); show();
        } finally { clearTimeout(timeout); signal.removeEventListener('abort', cancelled); pendingMainCaptures.delete(captureId); }
      }
    },
    failed: message => { broadcaster.emit('desktop-pet:capture-event', { type: 'failed', captureId: randomUUID(), message }); },
    log: message => log.write('appshot', message),
  });
  registerAppshotHandlers(registry, appshotRuntime);
  early.add(() => appshotRuntime?.close());
  /** Per-subscription voice preference; the historical Codex key keeps its name. */
  const petRealtimeVoicePreference = (options: PetRealtimeOptions): string | undefined => {
    const suffix = options.sourceId.startsWith('subscription:') ? options.sourceId.slice('subscription:'.length) : '';
    const saved = suffix ? setting(`desktop_pet.realtime_voice.${suffix}`) : undefined;
    return typeof saved === 'string' && saved && options.voices.includes(saved) ? saved : options.defaultVoice;
  };
  const petRealtimeOptions = (sourceId?: string, sessionId?: string): Promise<PetRealtimeOptions> => petRealtimeSourceOptions({
    log: error => log.write('pet-realtime-source', String(error)),
    capabilities: async selected => {
      const mode = selected.startsWith('subscription:') ? selected.slice('subscription:'.length) : '';
      const value = object(await sessions.request('session/realtimeCapabilities', mode ? { authMode: mode } : { modelProviderId: selected }));
      return { available: value?.available === true,
        ...(typeof value?.reason === 'string' ? { reason: value.reason } : {}),
        ...(['v1', 'frameless', 'public', 'qoder', 'multimodal'].includes(string(value?.protocol)) ? { protocol: value!.protocol as PetRealtimeOptions['protocol'] } : {}),
        ...(['engine', 'peer'].includes(string(value?.transcriptSource)) ? { transcriptSource: value!.transcriptSource as PetRealtimeOptions['transcriptSource'] } : {}),
        voices: Array.isArray(value?.voices) ? value.voices.filter((voice): voice is string => typeof voice === 'string') : [],
        ...(typeof value?.defaultVoice === 'string' ? { defaultVoice: value.defaultVoice } : {}),
        ...(typeof value?.model === 'string' ? { model: value.model } : {}),
      };
    },
  }, sourceId ?? petRealtimeProviderId, sessionId);
  registry.register('desktop-pet:set-main-conversation', async context => {
    if (context.role !== 'main' || !mainWindows.has(context.senderId)) throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Conversation context belongs to a registered main window');
    const value = object(context.args[0])?.sessionId;
    if (value !== null && (typeof value !== 'string' || !value || value.length > 512 || !sessions.isCatalogVisible(value))) throw new IpcHandlerError('BAD_REQUEST', 'Invalid visible conversation');
    if (typeof value === 'string') petMainConversations.set(context.senderId, value);
    else petMainConversations.delete(context.senderId);
    await petRealtime?.refreshAvailability(); return null;
  }, 'desktop-pet-realtime');
  registry.register('desktop-pet:realtime-options', async context => {
    const payload = object(context.args[0]), sourceId = payload?.sourceId, sessionId = payload?.sessionId;
    if (sourceId !== undefined && (typeof sourceId !== 'string' || !sourceId || sourceId.length > 512)) throw new IpcHandlerError('BAD_REQUEST', 'Invalid realtime source');
    if (sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512)) throw new IpcHandlerError('BAD_REQUEST', 'Invalid realtime conversation');
    return await petRealtimeOptions(sourceId as string | undefined, sessionId as string | undefined) as unknown as Json;
  }, 'desktop-pet-realtime');
  petRealtime = new DesktopPetRealtime({
    owns: id => desktopPet!.ownsWebContents(id), visible: () => desktopPet!.snapshot().visible,
    beforeStart: () => { if (chatVoiceRequestId !== undefined || chatRealtime?.reserved() || companionRealtime?.reserved()) throw new IpcHandlerError('VOICE_BUSY', 'A voice chat is already active'); },
    availability: async (ownerId, id) => {
      const targetSessionId = petVoiceTarget(id, petComposer?.conversationState(ownerId).sessionId, petMainConversations.get(focusedMainWindow().webContents.id));
      const options = await petRealtimeOptions(petRealtimeProviderId ?? '', targetSessionId);
      if (options.available) await attachPetVoice(ownerId);
      const voice = petRealtimeVoicePreference(options);
      return { ...options, ...(voice ? { voice } : {}) };
    },
    prepare: async (ownerId, targetSessionId, signal, availability) => {
      signal.throwIfAborted();
      targetSessionId ??= availability.targetSessionId;
      if (targetSessionId && !sessions.isCatalogVisible(targetSessionId)) throw new Error('The selected conversation is unavailable.');
      const id = targetSessionId || string(object(await sessions.newSession())?.id);
      if (!id) throw new Error('The realtime conversation could not be created.');
      await sessions.followHistory(id); signal.throwIfAborted();
      const engineId = state.liveSession(id);
      if (!engineId) throw new Error('The realtime conversation is not active.');
      if (!targetSessionId || petComposer!.conversationState(ownerId).sessionId) petComposer!.beginConversation(ownerId, id, '');
      return { sessionId: id, engineId,
        ...((availability.sourceId ?? '').startsWith('subscription:') ? { authMode: (availability.sourceId ?? '').slice('subscription:'.length) } : { modelProviderId: availability.sourceId }),
        protocol: availability.protocol, transcriptSource: availability.transcriptSource, voice: availability.voice };
    },
    request: async (method, params, signal) => {
      signal?.throwIfAborted(); const client = await sessions.client(); signal?.throwIfAborted();
      const value = await client.requestWithTimeout(method, params, 45_000, signal ? { signal } : undefined);
      signal?.throwIfAborted(); return value as Json;
    },
    emit: (id, event) => { if (desktopPet!.ownsWebContents(id)) broadcaster.emit('desktop-pet:voice-event', event as unknown as Json); },
    log: message => log.write('pet-realtime', message),
  });
  registerPetRealtimeHandlers(registry, petRealtime);
  early.add(() => petRealtime?.close());
  const ownsVoiceChat = (id: number): boolean => { const owner = mainWindows.get(id); return !!owner && !owner.isDestroyed() && !owner.webContents.isDestroyed(); };
  chatRealtime = new DesktopPetRealtime({
    owns: ownsVoiceChat,
    visible: ownsVoiceChat,
    resumeOnStopFailure: true,
    beforeStart: () => { if (petRealtime?.reserved() || companionRealtime?.reserved()) throw new IpcHandlerError('VOICE_BUSY', 'Another voice conversation is already active'); },
    availability: async (ownerId, id) => {
      const targetSessionId = id ?? petMainConversations.get(ownerId);
      if (targetSessionId && !sessions.isCatalogVisible(targetSessionId)) throw new IpcHandlerError('BAD_REQUEST', 'The selected voice conversation is unavailable');
      const options = await petRealtimeOptions(petRealtimeProviderId ?? '', targetSessionId);
      const voice = petRealtimeVoicePreference(options);
      return { ...options, ...(voice ? { voice } : {}) };
    },
    prepare: async (_ownerId, targetSessionId, signal, availability) => {
      signal.throwIfAborted();
      targetSessionId ??= availability.targetSessionId;
      if (targetSessionId && !sessions.isCatalogVisible(targetSessionId)) throw new Error('The selected voice conversation is unavailable');
      const id = targetSessionId || string(object(await sessions.newSession())?.id);
      if (!id) throw new Error('The voice conversation could not be created');
      await sessions.followHistory(id); signal.throwIfAborted();
      const engineId = state.liveSession(id);
      if (!engineId) throw new Error('The voice conversation is not active');
      return { sessionId: id, engineId,
        ...((availability.sourceId ?? '').startsWith('subscription:') ? { authMode: (availability.sourceId ?? '').slice('subscription:'.length) } : { modelProviderId: availability.sourceId }),
        protocol: availability.protocol, transcriptSource: availability.transcriptSource, voice: availability.voice };
    },
    request: async (method, params, signal) => {
      signal?.throwIfAborted(); const client = await sessions.client(); signal?.throwIfAborted();
      const value = await client.requestWithTimeout(method, params, 45_000, signal ? { signal } : undefined);
      signal?.throwIfAborted(); return value as Json;
    },
    emit: (id, event) => {
      if (event.type !== 'state') { const owner = mainWindows.get(id); if (owner) sendToMainWindow(owner, 'voice:chat:event', event as unknown as Json); return; }
      if (chatVoiceRequestId && id === chatVoiceOwnerId && event.state.generation < chatVoiceReservedGeneration) return;
      const owner = mainWindows.get(id); if (owner) sendToMainWindow(owner, 'voice:chat:event', event as unknown as Json);
      if (id === chatVoiceOwnerId) voicePresentation?.update(id, event.state.phase === 'connecting' ? { ...event.state, sessionId: chatVoiceTargetSessionId } : event.state);
      if (event.state.phase === 'inactive' && chatVoiceOwnerId === id) releaseChatVoiceLease(id); powerRuntime?.changed();
    },
    log: message => log.write('voice-chat', message),
  });
  voicePresentation = new VoiceChatPresentationRuntime({
    createWindow: () => {
      const owner = createVoiceChatWindow();
      if (process.platform === 'darwin' && native.addon.configurePetPanel && !native.addon.configurePetPanel(owner.getNativeWindowHandle())) { owner.destroy(); throw new Error('Could not configure the voice panel'); }
      return owner;
    },
    register: owner => { const id = owner.webContents.id; windows.register(id, 'voice-chat'); broadcaster.addTarget({ id, role: 'voice-chat' }); },
    unregister: id => { subscriptions.clearOwner(id); delivery.closeOwner(id); windows.unregister(id); broadcaster.removeTarget(id); },
    pageUrl: () => appUrl('voice-chat.html'),
    workArea: () => screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea,
    send: (owner, value) => { if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) broadcaster.emit('voice:overlay:event', value as unknown as Json); },
    ownerEligible: id => ownsVoiceChat(id) && mainWindows.get(id)!.isVisible() && mainWindows.get(id)!.isFocused(),
    preferences: () => {
      return { language: setting('language') === 'zh' ? 'zh' : 'en', dark: setting('theme') === 'dark' || setting('theme') !== 'light' && nativeTheme.shouldUseDarkColors };
    },
    position: () => { try { const saved = JSON.parse(setting('voice_chat.overlay_position') || 'null'); return saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? { x: saved.x, y: saved.y } : undefined; } catch { return undefined; } },
    savePosition: value => { kvSet('voice_chat.overlay_position', JSON.stringify(value), configRoot); },
    action: async (id, action, muted) => {
      if (action === 'stop') { const owner = mainWindows.get(id); if (owner) sendToMainWindow(owner, 'voice:chat:toggle', { action: 'stop' }); }
      const value = await chatRealtime!.action(id, action, muted);
      if (action === 'stop' && value.phase === 'inactive') releaseChatVoiceLease(id);
      return value;
    },
    open: async (id, sessionId) => { const owner = mainWindows.get(id); if (!owner || owner.isDestroyed()) return; if (owner.isMinimized()) owner.restore(); owner.show(); owner.focus(); sendToMainWindow(owner, 'deep-link:open-session', { sessionId }); },
    log: message => log.write('voice-chat-presentation', message),
  });
  function releaseChatVoiceLease(id: number, requestId?: string): void {
    if (chatVoiceOwnerId !== id || requestId !== undefined && chatVoiceRequestId !== requestId) return;
    const owner = mainWindows.get(id), sessionId = chatVoiceTargetSessionId;
    chatVoiceOwnerId = undefined; chatVoiceRequestId = undefined; chatVoiceTargetSessionId = undefined;
    if (sessionId) sessions.sessionInterestChanged(sessionId);
    if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
      owner.webContents.setBackgroundThrottling(chatVoiceBackgroundThrottling);
      if (!owner.isVisible()) void voice.detachOwner(id).catch(error => log.write('voice-chat-owner', String(error)));
    }
  }
  async function stopChatVoiceSession(sessionId: string): Promise<void> {
    if (chatVoiceTargetSessionId !== sessionId) return;
    const id = chatVoiceOwnerId, owner = id === undefined ? undefined : mainWindows.get(id);
    if (owner) sendToMainWindow(owner, 'voice:chat:toggle', { action: 'stop' });
    await chatRealtime?.releaseSession(sessionId);
    if (id !== undefined && !chatRealtime?.reserved()) { releaseChatVoiceLease(id); voicePresentation?.releaseOwner(id); }
  }
  registerVoiceChatHandlers(registry, chatRealtime, ownsVoiceChat, voicePresentation, {
    reserve: async (id, requestId, sessionId) => {
      if (chatVoiceRequestId && (chatVoiceOwnerId !== id || chatVoiceRequestId !== requestId) || petRealtime?.reserved() || companionRealtime?.reserved() || voice.service.busy()) throw new IpcHandlerError('VOICE_BUSY', 'Another voice operation is already active');
      if (!sessionId || !sessions.isCatalogVisible(sessionId)) throw new IpcHandlerError('BAD_REQUEST', 'The voice conversation is unavailable');
      const owner = mainWindows.get(id)!;
      if (!chatVoiceRequestId) chatVoiceBackgroundThrottling = owner.webContents.getBackgroundThrottling();
      chatVoiceOwnerId = id; chatVoiceRequestId = requestId; chatVoiceTargetSessionId = sessionId; chatVoiceReservedGeneration = chatRealtime!.snapshot().generation + 1; owner.webContents.setBackgroundThrottling(false);
      sessions.sessionInterestChanged(sessionId);
      try { await voice.attachOwner(id); } catch (error) { releaseChatVoiceLease(id, requestId); throw error; }
      if (chatVoiceOwnerId !== id || chatVoiceRequestId !== requestId) throw new IpcHandlerError('VOICE_EXPIRED', 'The voice reservation changed');
      voicePresentation!.update(id, { ...chatRealtime!.snapshot(), sessionId, phase: 'connecting', generation: chatRealtime!.snapshot().generation + 1 });
    },
    assert: (id, requestId, required = false) => { if (required && chatVoiceRequestId === undefined || chatVoiceRequestId !== undefined && (id !== chatVoiceOwnerId || requestId !== chatVoiceRequestId)) throw new IpcHandlerError('VOICE_EXPIRED', 'The voice reservation changed'); },
    end: (id, requestId) => { if (chatVoiceRequestId === requestId) releaseChatVoiceLease(id); },
  });
  early.add(() => chatRealtime?.close());
  early.add(() => voicePresentation?.close());
  const activeCompanionAuthSource = (): string | undefined => {
    const resolved = resolveSessionAuth(lastCompanionSessionId ?? '__companion_realtime_probe__', configRoot);
    return resolved.kind === 'engineModel' ? resolved.source : undefined;
  };
  const COMPANION_REALTIME_OPTIONS_TTL_MS = 30_000;
  let companionRealtimeOptionsCache:
    | { key: string; fetchedAtMs: number; value: PetRealtimeOptions & { voice?: string; resolvedFromActiveSource?: boolean } }
    | undefined;
  invalidateCompanionRealtimeOptions = () => {
    companionRealtimeOptionsCache = undefined;
    cachedGeminiRealtimeSource = undefined;
  };
  const companionRealtimeOptions = async (): Promise<PetRealtimeOptions & { voice?: string; resolvedFromActiveSource?: boolean }> => {
    const explicit = petRealtimeProviderId;
    const activeSource = activeCompanionAuthSource();
    const cacheKey = `${explicit ?? ''}|${activeSource ?? ''}|${lastCompanionSessionId ?? ''}`;
    if (
      companionRealtimeOptionsCache
      && companionRealtimeOptionsCache.key === cacheKey
      && Date.now() - companionRealtimeOptionsCache.fetchedAtMs <= COMPANION_REALTIME_OPTIONS_TTL_MS
    ) {
      return { ...companionRealtimeOptionsCache.value };
    }
    const effectiveProvider = resolveSameSourceRealtimeProvider(explicit, activeSource);
    const options = await petRealtimeOptions(effectiveProvider ?? '', lastCompanionSessionId);
    const voicePref = petRealtimeVoicePreference(options);
    const result = {
      ...options,
      ...(voicePref ? { voice: voicePref } : {}),
      resolvedFromActiveSource: !explicit && Boolean(effectiveProvider),
    };
    companionRealtimeOptionsCache = { key: cacheKey, fetchedAtMs: Date.now(), value: result };
    return { ...result };
  };
  let companionVoicePhase: 'idle' | 'listening' | 'speaking' = 'idle';
  const fireRealtimePrewarm = (override?: { authMode?: string; modelProviderId?: string }): void => {
    if (closing) return;
    void (async () => {
      try {
        let params: Record<string, Json> | undefined;
        if (override?.authMode) {
          params = { authMode: override.authMode };
        } else if (override?.modelProviderId) {
          params = { modelProviderId: override.modelProviderId };
        } else {
          const resolved = await companionRealtimeOptions();
          if (closing || !resolved.available || !resolved.sourceId) return;
          params = resolved.sourceId.startsWith('subscription:')
            ? { authMode: resolved.sourceId.slice('subscription:'.length) }
            : { modelProviderId: resolved.sourceId };
        }
        if (closing || !params) return;
        const client = await sessions.client();
        await client.requestWithTimeout('session/realtimePrewarm', params, 6_000);
      } catch { /* best-effort warm keep-alive */ }
    })();
  };
  fireRealtimePrewarmRef = fireRealtimePrewarm;
  registry.register('screen-companion:realtime-availability', async () => {
    return await companionRealtimeOptions() as unknown as Json;
  }, 'screen-companion-realtime');
  registry.register('screen-companion:set-user-busy', async context => {
    const payload = object(context.args[0]);
    computerUse?.setUserBusy({
      ...(typeof payload?.composing === 'boolean' ? { composing: payload.composing } : {}),
      ...(typeof payload?.menuOpen === 'boolean' ? { menuOpen: payload.menuOpen } : {}),
    });
    return { ok: true };
  }, 'screen-companion-realtime');
  registry.register('screen-companion:append-review-audio', async context => {
    const payload = object(context.args[0]);
    const pcm16Base64 = typeof payload?.pcm16Base64 === 'string' ? payload.pcm16Base64 : '';
    if (!pcm16Base64 || pcm16Base64.length > 512 * 1024) return { ok: false };
    const targetSessionId = typeof payload?.sessionId === 'string' && payload.sessionId.trim()
      ? payload.sessionId.trim()
      : (lastCompanionSessionId ?? 'companion');
    const sampleRate = typeof payload?.sampleRate === 'number' && Number.isFinite(payload.sampleRate) ? payload.sampleRate : 16000;
    const channels = typeof payload?.channels === 'number' && Number.isFinite(payload.channels) ? payload.channels : 1;
    const direction = payload?.direction === 'downlink' ? 'downlink' : 'uplink';
    if (direction === 'downlink') companionLatencyTracker.markDownlink(targetSessionId, pcm16Base64);
    else companionLatencyTracker.markUplink(targetSessionId, pcm16Base64);
    await computerUse?.appendReviewAudio(targetSessionId, pcm16Base64, { sampleRate, channels, direction }).catch(() => {});
    return { ok: true };
  }, 'screen-companion-realtime');
  let pendingAudioInputState: string | undefined;
  registry.register('screen-companion:voice-telemetry', async context => {
    if (nativeVoice && mainWindows.has(context.senderId)) return { ok: true };
    const payload = object(context.args[0]);
    const timings = object(payload?.connectTimings);
    if (timings && typeof timings.requestId === 'string') {
      const transport = companionRealtime?.connectionTimingsFor(context.senderId, timings.requestId);
      const sid = companionRealtime?.snapshot().sessionId;
      if (transport && sid) companionLatencyTracker.voiceConnect(sid, timings, transport);
    }
    const phaseRaw = typeof payload?.phase === 'string' ? payload.phase : 'inactive';
    const phase: 'inactive' | 'connecting' | 'active' | 'dictating' | 'error' =
      phaseRaw === 'connecting' || phaseRaw === 'active' || phaseRaw === 'dictating' || phaseRaw === 'error'
        ? phaseRaw
        : 'inactive';
    const activityRaw = typeof payload?.activity === 'string' ? payload.activity : undefined;
    const activity: 'idle' | 'listening' | 'speaking' | undefined =
      activityRaw === 'idle' || activityRaw === 'listening' || activityRaw === 'speaking' ? activityRaw : undefined;
    const bars = Array.isArray(payload?.bars)
      ? payload.bars.slice(0, 12).map(v => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0))
      : undefined;
    const dictationText = typeof payload?.dictationText === 'string' ? payload.dictationText.trim() : '';
    if (phase === 'connecting' || phase === 'active' || phase === 'dictating') {
      companionVoiceOwnerWindowId = context.senderId;
    } else if (companionVoiceOwnerWindowId === context.senderId) {
      companionVoiceOwnerWindowId = undefined;
    }
    quickInput.setNativeVoiceTelemetry({
      phase,
      muted: payload?.muted === true,
      ...(activity ? { activity } : {}),
      ...(typeof payload?.audioLevel === 'number' && Number.isFinite(payload.audioLevel) ? { audioLevel: payload.audioLevel } : {}),
      ...(bars ? { bars } : {}),
    });
    if (activity === 'listening' && (typeof payload?.audioLevel === 'number' && payload.audioLevel > 0.15)) {
      const sid = computerUse?.controlState().sessionId ?? lastCompanionSessionId;
      if (sid) computerUse?.recordVoiceSoftYield(sid);
    }
    if (dictationText) {
      void quickInput.submitNativeText(dictationText).catch(err => log.write('companion-voice-dictation', String(err)));
    }
    return { ok: true };
  }, 'screen-companion-realtime');
  companionRealtime = new DesktopPetRealtime({
    onMicrophoneChange: message => {
      pendingAudioInputState = message;
      log.write('companion-realtime-input', pendingAudioInputState);
      syncCompanionRealtimeContext?.(undefined, { clockOnly: true });
    },
    owns: id => id === NATIVE_VOICE_OWNER ? !!nativeVoice : quickInput.ownsWebContents(id) || (quickInput.isNativePanelAvailable() && !nativeVoice && mainWindows.has(id)),
    visible: id => id === NATIVE_VOICE_OWNER ? quickInput.isNativePanelVisible() : quickInput.isVisible(),
    beforeStart: () => {
      if (voice.service.busy() || petRealtime?.reserved() || chatRealtime?.reserved() || chatVoiceRequestId !== undefined) {
        throw new IpcHandlerError('VOICE_BUSY', 'Another voice conversation is already active');
      }
    },
    availability: async () => await companionRealtimeOptions(),
    prepare: async (_ownerId, _targetSessionId, signal, availability) => {
      signal.throwIfAborted();
      // Parallelize foreground sampling with session bootstrap so prepare never
      // adds a serial 350 ms wait before session/realtimeStart.
      const fgContextPromise = Promise.race([
        computerUse?.captureForegroundContext().catch(() => undefined) ?? Promise.resolve(undefined),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 180)),
      ]);
      const { sessionId } = await ensureCompanionSession();
      signal.throwIfAborted();
      const [, fgContext] = await Promise.all([
        sessions.followHistory(sessionId),
        fgContextPromise,
      ]);
      signal.throwIfAborted();
      const engineId = state.liveSession(sessionId);
      if (!engineId) throw new Error('The Screen Companion session is not active.');
      const cuSettings = computerUse?.policy.get();
      const instructions = buildCompanionRealtimeInstructions({
        textReplies: cuSettings
          ? !cuSettings.companionVoiceReply
          : (companionRealtime ? companionRealtime.snapshot().speakerMuted : (!!nativeVoice && !nativeVoice.speakerEnabled)),
        appName: fgContext?.appName,
        windowTitle: fgContext?.windowTitle,
        language: menuChinese() ? 'zh' : 'en',
        voiceSpeed: cuSettings?.companionVoiceSpeed,
      });
      return {
        sessionId,
        engineId,
        ...((availability.sourceId ?? '').startsWith('subscription:')
          ? { authMode: (availability.sourceId ?? '').slice('subscription:'.length) }
          : { modelProviderId: availability.sourceId }),
        protocol: availability.protocol,
        transcriptSource: availability.transcriptSource,
        voice: availability.voice,
        ...(instructions ? { instructions } : {}),
      };
    },
    request: async (method, params, signal) => {
      signal?.throwIfAborted(); const client = await sessions.client(); signal?.throwIfAborted();
      const value = await client.requestWithTimeout(method, params, 45_000, signal ? { signal } : undefined);
      signal?.throwIfAborted(); return value as Json;
    },
    emit: (id, event) => {
      if (id === NATIVE_VOICE_OWNER) { nativeVoice?.event(event); return; }
      if (quickInput.ownsWebContents(id)) {
        broadcaster.emit('screen-companion:realtime-event', event as unknown as Json);
        return;
      }
      if (quickInput.isNativePanelAvailable() && mainWindows.has(id)) {
        const owner = mainWindows.get(id);
        if (owner && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
          sendToMainWindow(owner, 'screen-companion:realtime-event', event as unknown as Json);
        }
      }
    },
    onAudioChunk: chunk => {
      if (chunk.direction === 'downlink') companionLatencyTracker.markDownlink(chunk.sessionId, chunk.pcm16Base64);
      else companionLatencyTracker.markUplink(chunk.sessionId, chunk.pcm16Base64);
      void computerUse?.appendReviewAudio(chunk.sessionId, chunk.pcm16Base64, {
        sampleRate: chunk.sampleRate,
        channels: chunk.channels,
        direction: chunk.direction,
      }).catch(() => {});
    },
    onEngineEvent: event => {
      if (!event.sessionId) return;
      if (event.kind === 'input_audio_buffer.speech_started') {
        computerUse?.beginVoiceInput(event.sessionId, typeof event.payload?.item_id === 'string' ? event.payload.item_id : undefined);
        quickInput.beginNativeInput();
        if (companionVoicePhase !== 'listening') {
          companionVoicePhase = 'listening';
          syncTrayStateRef?.();
        }
        if (computerUse?.isControlling(event.sessionId)) {
          // Brief speech onset triggers a soft voice yield so ambient noise or a quick
          // cough auto-resumes without destroying an in-flight batch.
          computerUse.recordVoiceSoftYield(event.sessionId, event.turnId);
        }
        // Warm resident first frame immediately on speech onset without waiting for keyword heuristics.
        primeRealtimePreFrame(event.sessionId);
      } else if (event.kind === 'input_audio_buffer.speech_stopped') {
        companionLatencyTracker.voiceEvent(event.sessionId, 'speechEnd');
      } else if (['response.audio.delta', 'response.output_audio.delta', 'conversation.output_audio.delta', 'output_audio.delta'].includes(event.kind)) {
        if (typeof event.payload?.delta === 'string' && event.payload.delta) companionLatencyTracker.markDownlink(event.sessionId, event.payload.delta);
        if ((!nativeVoice || nativeVoice.speakerEnabled) && companionVoicePhase !== 'speaking') {
          companionVoicePhase = 'speaking';
          syncTrayStateRef?.();
        }
      } else if (
        event.kind === 'response.done'
        || event.kind === 'response.audio.done'
        || event.kind === 'response.output_audio.done'
        || event.kind === 'response.audio_transcript.done'
        || event.kind === 'response.output_audio_transcript.done'
        || event.kind === 'response.text.done'
        || event.kind === 'response.output_text.done'
      ) {
        if (event.kind === 'response.done' || event.kind === 'response.audio.done' || event.kind === 'response.output_audio.done'
          || event.kind === 'response.output_audio_transcript.done' || event.kind === 'response.audio_transcript.done') {
          companionLatencyTracker.voiceCompleted(event.sessionId);
        }
        const replyText = (event.text ?? '').trim();
        if (replyText) {
          applyCompanionReplyText(replyText, event.sessionId);
        }
        if (companionVoicePhase === 'speaking') {
          companionVoicePhase = 'listening';
          syncTrayStateRef?.();
        }
      } else if (event.kind === 'conversation.item.input_audio_transcription.delta') {
        computerUse?.beginVoiceInput(event.sessionId, typeof event.payload?.item_id === 'string' ? event.payload.item_id : undefined);
        quickInput.beginNativeInput();
        // In frameless calls the first audible answer can precede the final
        // transcript. Open the record now, without calling this the speech end.
        if (event.payload?.delta) {
          companionLatencyTracker.voiceEvent(event.sessionId, 'partial', undefined, undefined,
            typeof event.payload.item_id === 'string' ? event.payload.item_id : undefined);
        }
        if (companionVoicePhase === 'speaking') {
          companionVoicePhase = 'listening';
          syncTrayStateRef?.();
        }
        // In frameless realtime protocols, input_audio_buffer.speech_started is not emitted
        // and delegation.created can arrive before turn.done; warm the preframe on first speech delta.
        primeRealtimePreFrame(event.sessionId);
      } else if (event.kind === 'conversation.item.input_audio_transcription.completed') {
        const transcript = (event.text ?? '').trim();
        const itemId = typeof event.payload?.item_id === 'string' ? event.payload.item_id : undefined;
        if (computerUse?.finishVoiceInput(event.sessionId, transcript, itemId)) return;
        if (transcript) {
          const completedBidiTurnId = typeof event.payload?.user_bidi_turn_id === 'string'
            ? event.payload.user_bidi_turn_id.trim() || undefined
            : undefined;
          companionLatencyTracker.voiceEvent(event.sessionId, 'transcript', completedBidiTurnId, undefined,
            typeof event.payload?.item_id === 'string' ? event.payload.item_id : undefined);
          // Only preempt pending local desktop actions when the completed transcription
          // belongs to a genuinely NEW voice turn — never interrupt the currently active
          // delegated turn when its own late turn.done transcription arrives (MC-06).
          if (
            computerUse?.isControlling(event.sessionId)
            && shouldPreemptDelegatedVoiceTurn(activeDelegatedBidiTurnBySession.get(event.sessionId), completedBidiTurnId, transcript)
          ) {
            computerUse.preemptPendingActions(event.sessionId, event.turnId, { notifyEngine: false });
          }
          if (shouldCaptureCompanionFirstFrame(transcript)) {
            primeRealtimePreFrame(event.sessionId);
          }
        }
      } else if (event.kind === 'companion.dsl.action' || event.kind === 'companion.dsl.completed' || event.kind === 'companion.dsl.cancelled') {
        if (event.payload) {
          computerUse?.handleRealtimeDslEvent(event.sessionId, event.payload);
          const key = event.payload.responseId;
          if (event.kind === 'companion.dsl.completed' && Number(event.payload.totalActions) > 0 && typeof key === 'string' && computerUse) {
            void companionLatencyTracker.modelCompleted(event.sessionId, computerUse.streamingDslExecutor.waitForResponse(key));
          }
        }
      } else if (event.kind === 'task.queued') {
        lastCompanionSessionId = event.sessionId;
        const queuedBidiTurnId = typeof event.payload?.user_bidi_turn_id === 'string'
          ? event.payload.user_bidi_turn_id.trim() || undefined
          : undefined;
        const queuedUtterance = typeof event.payload?.utterance === 'string'
          ? event.payload.utterance.trim() || undefined
          : undefined;
        // Never inherit a previous delegated turn's bidiTurnId/utterance on a fresh task.queued (D1-FIX-09).
        companionLatencyTracker.voiceEvent(event.sessionId, 'delegation', queuedBidiTurnId, event.turnId);
        activeDelegatedBidiTurnBySession.set(event.sessionId, {
          turnId: event.turnId,
          bidiTurnId: queuedBidiTurnId,
          utterance: queuedUtterance,
          queuedAtMs: Date.now(),
        });
        computerUse?.registerCompanionSession(event.sessionId);
      } else if (event.kind === 'task.started') {
        lastCompanionSessionId = event.sessionId;
        const queuedBidiTurnId = typeof event.payload?.user_bidi_turn_id === 'string'
          ? event.payload.user_bidi_turn_id.trim() || undefined
          : undefined;
        const queuedUtterance = typeof event.payload?.utterance === 'string'
          ? event.payload.utterance.trim() || undefined
          : undefined;
        const prev = activeDelegatedBidiTurnBySession.get(event.sessionId);
        const sameTurn = Boolean(prev?.turnId && event.turnId && prev.turnId === event.turnId);
        if (!sameTurn) companionLatencyTracker.voiceEvent(event.sessionId, 'delegation', queuedBidiTurnId, event.turnId);
        activeDelegatedBidiTurnBySession.set(event.sessionId, {
          turnId: event.turnId ?? (sameTurn ? prev?.turnId : undefined),
          bidiTurnId: queuedBidiTurnId ?? (sameTurn ? prev?.bidiTurnId : undefined),
          utterance: queuedUtterance ?? (sameTurn ? prev?.utterance : undefined),
          queuedAtMs: sameTurn ? (prev?.queuedAtMs ?? Date.now()) : Date.now(),
        });
        computerUse?.registerCompanionSession(event.sessionId);
      } else if (event.kind === 'task.superseded') {
        if (event.turnId && activeDelegatedBidiTurnBySession.get(event.sessionId)?.turnId !== event.turnId) return;
        companionLatencyTracker.cancelVoice(event.sessionId);
        activeDelegatedBidiTurnBySession.delete(event.sessionId);
        computerUse?.preemptPendingActions(event.sessionId, event.turnId, { notifyEngine: false });
      } else if (event.kind === 'task.event') {
        const nested = object(event.payload?.event);
        if (nested && (nested.result !== undefined || nested.error !== undefined)) {
          const active = activeDelegatedBidiTurnBySession.get(event.sessionId);
          if (active?.turnId && event.turnId && active.turnId !== event.turnId) return;
          activeDelegatedBidiTurnBySession.delete(event.sessionId);
          if (!drainingCompanionResponses.has(event.sessionId)) computerUse?.clearCompanionSession(event.sessionId, { keepDeltaStream: true });
          companionLatencyTracker.voiceCompleted(event.sessionId, event.turnId, nested.error !== undefined);
        }
      }
    },
    onPhaseChange: phase => {
      const live = phase === 'connecting' || phase === 'active';
      quickInput.setBackgroundThrottling(!live);
      if (!nativeVoice && quickInput.isNativePanelAvailable()) {
        setCompanionMainBackgroundThrottling(!live);
      }
      if (!live) {
        unsubscribeCompanionVideo?.();
        unsubscribeCompanionVideo = undefined;
        companionVoicePhase = 'idle';
        pendingAudioInputState = undefined;
        lastSyncedRealtimeContextDigest = '';
        lastSyncedRealtimeClockMinute = '';
        lastPreFramePrimedAtMs = 0;
        pendingContextSync = undefined;
        if (lastCompanionSessionId) companionLatencyTracker.cancelVoice(lastCompanionSessionId);
        activeDelegatedBidiTurnBySession.clear();
        computerUse?.clearCompanionSession(lastCompanionSessionId);
        computerUse?.releaseCompanionCapture();
        if (foregroundWatchUnsub) {
          foregroundWatchUnsub();
          foregroundWatchUnsub = undefined;
        }
        void computerUse?.setForegroundWatch(false).catch(() => {});
        if (realtimeContextSyncTimer) {
          clearInterval(realtimeContextSyncTimer);
          realtimeContextSyncTimer = undefined;
        }
      } else {
        companionVoicePhase = 'listening';
        const activeSid = companionRealtime?.snapshot().sessionId ?? lastCompanionSessionId;
        if (phase === 'active' && activeSid) {
          lastCompanionSessionId = activeSid;
          if (computerUse && companionRealtime?.acceptsVideo(activeSid)) {
            unsubscribeCompanionVideo?.();
            unsubscribeCompanionVideo = computerUse.subscribeCompanionVideo(activeSid, async frame => {
              await companionRealtime?.appendVideo(activeSid, frame);
            });
          } else {
            void computerUse?.ensureCompanionDeltaStream(activeSid).catch(() => {});
          }
          primeRealtimePreFrame(activeSid);
        }
        if (phase === 'active') {
          if (!foregroundWatchUnsub && computerUse) {
            foregroundWatchUnsub = computerUse.onForegroundChanged(fg => {
              if (!fg) {
                pendingContextSync = undefined;
                lastSyncedRealtimeContextDigest = '';
                return;
              }
              syncCompanionRealtimeContext?.(fg);
            });
            void computerUse.setForegroundWatch(true).catch(() => {});
          }
          if (!realtimeContextSyncTimer) {
            syncCompanionRealtimeContext?.(undefined, { clockOnly: true });
            // Pure in-memory clock minute rollover sync (D1-FIX-16) — zero periodic Helper foreground polling (PF-05).
            realtimeContextSyncTimer = setInterval(() => {
              syncCompanionRealtimeContext?.(undefined, { clockOnly: true });
            }, 60_000);
            realtimeContextSyncTimer.unref?.();
          }
        }
      }
      syncTrayStateRef?.();
    },
    onAfterStopPrewarm: info => {
      fireRealtimePrewarm(info);
    },
    onInterrupt: sessionId => {
      if (sessionId) computerUse?.preemptPendingActions(sessionId);
    },
    log: message => log.write('companion-realtime', message),
  });
  let lastSyncedRealtimeContextDigest = '';
  let realtimeContextSyncTimer: ReturnType<typeof setInterval> | undefined;
  let unsubscribeCompanionVideo: (() => void) | undefined;
  let foregroundWatchUnsub: (() => void) | undefined;
  let realtimeContextSyncInFlight = false;
  let pendingContextSync: (() => void) | undefined;
  let lastPreFramePrimedAtMs = 0;
  const primeRealtimePreFrame = (sessionId: string): void => {
    if (companionRealtime?.snapshot().protocol === 'multimodal') {
      if (!companionRealtime.acceptsVideo(sessionId)) return;
      // Only a composite capture includes the ordered multi-display strip.
      if (process.platform === 'darwin' && screen.getAllDisplays().length <= 1) return;
    }
    const nowMs = Date.now();
    if (nowMs - lastPreFramePrimedAtMs < 2500) return;
    lastPreFramePrimedAtMs = nowMs;
    const generation = companionRealtime?.snapshot().generation;
    void computerUse?.captureFastCompanionFirstFrame(sessionId).then(frame => {
      if (!frame || !companionRealtime?.reserved() || generation !== companionRealtime.snapshot().generation) return;
      companionLatencyTracker.markFirstFrame(sessionId, {
        usedDeltaStream: frame.usedDeltaStream === true,
        zeroSyncDiskWrite: frame.zeroSyncDiskWrite === true,
      });
      void companionRealtime.appendContext(`<screen_preframe>${frame.summary}</screen_preframe>`, {
        role: 'system',
        imageBase64: frame.base64,
        imageMimeType: frame.mimeType,
      });
    }).catch(() => {});
  };
  let lastSyncedRealtimeClockMinute = '';
  syncCompanionRealtimeContext = (pushedFg?: { appName: string; bundleId?: string; windowTitle?: string }, options?: { clockOnly?: boolean }): void => {
    if (!companionRealtime?.reserved() || !computerUse) return;
    if (realtimeContextSyncInFlight) {
      // Coalesce to the newest foreground, even if another append is awaiting
      // the engine. A clock tick must not displace a pending window change.
      if (!pendingContextSync || !options?.clockOnly) pendingContextSync = () => syncCompanionRealtimeContext?.(pushedFg, options);
      return;
    }
    const generation = companionRealtime.snapshot().generation;
    realtimeContextSyncInFlight = true;
    void (async () => {
      try {
        const fg = options?.clockOnly
          ? undefined
          : (pushedFg ?? await computerUse!.captureForegroundContext().catch(() => undefined));
        if (!companionRealtime?.reserved() || generation !== companionRealtime.snapshot().generation) return;
        const notes = options?.clockOnly ? [] : computerUse!.taskNotes.list().slice(0, 4);
        const fgPart = fg ? `${fg.appName}|${fg.windowTitle ?? ''}` : '';
        const notesPart = notes.map(n => `${n.id}:${n.updatedAt}`).join(',');
        const clockMinute = formatLocalClockMinute(new Date());
        const clockChanged = clockMinute !== lastSyncedRealtimeClockMinute;
        const digest = `${fgPart}##${notesPart}`;
        const contextChanged = !options?.clockOnly && Boolean(digest && digest !== '##' && digest !== lastSyncedRealtimeContextDigest);
        const inputState = pendingAudioInputState;
        if (!contextChanged && !clockChanged && !inputState) return;
        const lines: string[] = inputState ? [inputState] : [];
        if (clockChanged) {
          lines.push(companionClockContext());
        }
        if (contextChanged && fg) {
          lines.push(`Updated foreground window: ${fg.appName}${fg.windowTitle ? ` — ${fg.windowTitle.slice(0, 120)}` : ''}.`);
        }
        if (contextChanged && notes.length > 0) {
          lines.push(`Shared task notes: ${notes.map(n => `${n.title}: ${n.content.slice(0, 120)}`).join(' | ')}`);
        }
        if (lines.length > 0 && await companionRealtime.appendContext(lines.join('\n'), { role: 'system' })
          && generation === companionRealtime.snapshot().generation) {
          if (pendingAudioInputState === inputState) pendingAudioInputState = undefined;
          if (contextChanged) lastSyncedRealtimeContextDigest = digest;
          if (clockChanged) lastSyncedRealtimeClockMinute = clockMinute;
        }
      } finally {
        realtimeContextSyncInFlight = false;
        const next = pendingContextSync;
        pendingContextSync = undefined;
        next?.();
      }
    })();
  };
  // Hydrate persisted engine `role='companion'` sessions into computerUse on startup so
  // DesktopNotifications stays silent across restarts (D1-FIX-17).
  void sessions.hydrateCompanionSessions().then(ids => {
    for (const id of ids) computerUse?.markCompanionSession(id);
  }).catch(() => {});
  early.add(() => {
    if (realtimeContextSyncTimer) {
      clearInterval(realtimeContextSyncTimer);
      realtimeContextSyncTimer = undefined;
    }
  });
  if (process.platform === 'darwin' && computerHelper) {
    nativeVoice = new NativeCompanionVoice({
      executable: join(dirname(computerHelper), 'klaus-voice-peer'),
      openChannel: computerUse?.openVoiceChannel,
      realtime: companionRealtime,
      voice: voice.service,
      visible: () => quickInput.isNativePanelVisible(),
      telemetry: state => {
        const { transcript: _transcript, error: _error, ...voiceOnlyState } = state;
        quickInput.setNativeVoiceTelemetry(voiceOnlyState);
        if (state.activity === 'listening' && (state.audioLevel ?? 0) > .15 && lastCompanionSessionId) {
          computerUse?.recordVoiceSoftYield(lastCompanionSessionId);
        }
      },
      submit: text => { void quickInput.submitNativeText(text).catch(error => log.write('companion-dictation', String(error))); },
      review: (sid, audio, direction) => {
        if (direction === 'uplink') companionLatencyTracker.markUplink(sid, audio);
        else companionLatencyTracker.markDownlink(sid, audio);
        void computerUse?.appendReviewAudio(sid, audio, { sampleRate: 48000, channels: 1, direction }).catch(() => {});
      },
      timings: (sid, timings, engine) => companionLatencyTracker.voiceConnect(sid, timings, engine),
      log: message => log.write('companion-native-voice', message),
    });
    if (computerUse) {
      const control = computerUse;
      screenRtc = new ScreenRtc({
        openChannel: control.openVoiceChannel,
        current: () => !closing && quickInput.isNativePanelVisible() && activeScreenRealtimeSession({ requireUsingNativePanel: true }) === screenRtc && control.policy.get().companionEnabled,
        negotiate: async (sessionId, offerSdp, reserve, signal) => {
          await sessions.followHistory(sessionId);
          const engineId = state.liveSession(sessionId);
          if (!engineId || !control.isCompanionSession(sessionId)) throw new Error('Screen session unavailable');
          const client = await sessions.client();
          signal.throwIfAborted();
          const reasoningEffort = companionReasoningEffortForSpeed(control.policy.get().companionModelSpeed);
          const primaryDisplay = screen.getPrimaryDisplay();
          const customContext = companionScreenMemory.buildCustomContext(sessionId, {
            taskNotes: control.taskNotesList(sessionId),
            customInstructions: control.policy.get().customRules,
            foreground: control.peekForegroundContext(),
          });
          const screenContext = buildCompanionScreenSessionContext({
            screenPointsWidth: primaryDisplay?.size?.width ?? 1440,
            screenPointsHeight: primaryDisplay?.size?.height ?? 900,
            scaleFactor: primaryDisplay?.scaleFactor ?? 2,
            maxPictureWidth: 1024,
            maxInspectWidth: 2048,
            ...(customContext ? { customContext } : {}),
          });
          const answer = object(await client.requestWithTimeout('session/realtimeStart', {
            authMode: 'codex',
            protocol: reserve ? 'screen-reserve' : 'screen',
            requestId: randomUUID(),
            sessionId: engineId,
            offerSdp,
            reasoningEffort,
            instructions: screenContext,
          }, 35000, { signal }));
          if (answer?.protocol !== 'screen' || typeof answer.answerSdp !== 'string') throw new Error('Screen transport unavailable');
          return {
            sdp: answer.answerSdp,
            ...(typeof answer.cacheExpiresAtMs === 'number' ? { cacheExpiresAtMs: answer.cacheExpiresAtMs } : {}),
          };
        },
        subscribe: control.subscribeScreenVideo,
        refreshVideo: control.refreshScreenVideo,
        execute: async (sessionId, action, signal) => {
          const responseId = randomUUID();
          const cancel = () => control.streamingDslExecutor.cancelResponse(responseId, 'cancelled');
          signal.throwIfAborted();
          signal.addEventListener('abort', cancel, { once: true });
          try {
            if (!control.handleRealtimeDslEvent(sessionId, {
              type: 'companion.dsl.action', responseId, actionId: responseId, seq: 1, action,
            })) return false;
            const result = await control.streamingDslExecutor.waitForResponse(responseId);
            const rec = result.records[0];
            if (!signal.aborted && rec?.status === 'executed') {
              companionScreenMemory.recordAction(sessionId, action, control.peekForegroundContext());
              return { ok: true };
            }
            const status = signal.aborted || rec?.status === 'cancelled'
              ? 'cancelled' as const
              : (rec?.status === 'denied' ? 'denied' as const : 'failed' as const);
            const rawErr = rec?.error ?? rec?.status ?? 'not_executed';
            const secretText = typeof action.payload?.text === 'string' && action.payload.text.length > 0
              ? action.payload.text
              : undefined;
            const reason = (secretText ? rawErr.split(secretText).join('[redacted]') : rawErr)
              .replace(/[\r\n\t]+/g, ' ')
              .slice(0, 160);
            return { ok: false, status, reason };
          } finally {
            signal.removeEventListener('abort', cancel);
            control.handleRealtimeDslEvent(sessionId, { type: 'companion.dsl.completed', responseId });
          }
        },
        microphone: async () => {
          if (voice.service.busy() || petRealtime?.reserved() || chatRealtime?.reserved() || chatVoiceRequestId !== undefined) return false;
          return (await voice.service.microphone(NATIVE_VOICE_OWNER, { operationId: randomUUID() })).ok === true;
        },
        microphoneUnavailable: () => {
          const zh = (setting('language') || app.getLocale()).startsWith('zh');
          const access = systemPreferences.getMediaAccessStatus('microphone');
          if (access === 'denied' || access === 'restricted') {
            applyCompanionReplyText(zh
              ? '请在系统设置 → 隐私与安全性 → 麦克风中允许访问。你也可以直接打字。'
              : 'Allow microphone access in System Settings → Privacy & Security → Microphone, or type here.', lastCompanionSessionId);
          } else {
            applyCompanionReplyText(zh
              ? '麦克风暂时不可用。可以打字，或稍后点麦克风重试。'
              : 'Microphone unavailable. Type here or click the microphone to retry.', lastCompanionSessionId);
          }
        },
        review: id => new VoiceReview(join(resourceRoot(), 'speech', process.platform + '-' + process.arch, 'klaus-speech-helper'),
          (setting('language') || app.getLocale()).startsWith('zh') ? 'zh-CN' : 'en-US',
          () => control.hasVoiceReview(id), item => control.beginVoiceInput(id, item),
          (item, text) => {
            const consumedByConfirm = control.finishVoiceInput(id, text, item);
            if (!consumedByConfirm && text.trim()) {
              companionScreenMemory.recordUserInput(id, text);
            }
          }),
        label: text => applyCompanionReplyText(text, lastCompanionSessionId),
        onAssistantReply: (sid, text) => companionScreenMemory.recordAssistantReply(sid, text),
        contextRevision: sid => companionScreenMemory.getRevision(
          sid,
          control.taskNotesList(sid),
          control.policy.get().customRules,
        ),
        telemetry: value => {
          const { transcript: _transcript, error: _error, ...voiceOnlyValue } = value;
          quickInput.setNativeVoiceTelemetry(voiceOnlyValue);
          if (value.phase === 'error') showScreenError();
        },
        trace: (name, data) => log.write('screen-transport', JSON.stringify({ atMs: Date.now(), name, ...data })),
        onInterrupted: sid => control.endRealtimeControl(sid),
        // 0x1004e54cc / 0x1004e55a4: make the wait and cancellation path visible.
        onReconnectWait: (seconds, attempt) => {
          const zh = (setting('language') || app.getLocale()).startsWith('zh');
          applyCompanionReplyText(!seconds ? '' : zh
            ? `${seconds} 秒后第 ${attempt} 次重连，按 Esc 取消。`
            : `Reconnecting in ${seconds}s (attempt ${attempt}). Escape cancels.`, lastCompanionSessionId);
        },
        onInputIssue: kind => {
          const zh = (setting('language') || app.getLocale()).startsWith('zh');
          const notices = {
            denied: zh ? '当前账号无权使用屏幕协作。' : 'This account cannot use Screen Companion.',
            reject: zh ? '输入过长，请缩短后重试。' : 'Shorten your input and try again.',
            limit: zh ? '请求已达上限，请稍后重试。' : 'Request limit reached. Try again later.',
            conflict: zh ? '任务状态已变化，请重新发送。' : 'Task state changed. Send your request again.',
          };
          applyCompanionReplyText(notices[kind], lastCompanionSessionId);
        },
        onCallEnded: (sid, failed, wasActive) => {
          if (!wasActive) return;
          control.endRealtimeControl(sid);
          const visible = quickInput.isNativePanelVisible();
          log.write('screen-transport', JSON.stringify({ name: 'call-ended', failed, visible,
            controlling: control.controlState(sid).mode === 'control-companion' }));
          // Hide owns scheduling. Expiring an unclaimed offer must not reserve again.
          if (visible) quickInput.refreshCompanionState();
        },
      });
      screenRealtimeSessions.set(screenRtc.protocol, screenRtc);
      screenGeminiLive = new ScreenGeminiLive({
        openChannel: control.openVoiceChannel,
        current: () =>
          !closing
          && quickInput.isNativePanelVisible()
          && activeScreenRealtimeSession({ requireUsingNativePanel: true }) === screenGeminiLive
          && control.policy.get().companionEnabled,
        resolveRoute: () => resolveCurrentScreenTier0Route({ requireUsingNativePanel: false }),
        buildScreenContext: sessionId => {
          const primaryDisplay = screen.getPrimaryDisplay();
          const customContext = companionScreenMemory.buildCustomContext(sessionId, {
            taskNotes: control.taskNotesList(sessionId),
            customInstructions: control.policy.get().customRules,
            foreground: control.peekForegroundContext(),
          });
          return buildCompanionScreenSessionContext({
            screenPointsWidth: primaryDisplay?.size?.width ?? 1440,
            screenPointsHeight: primaryDisplay?.size?.height ?? 900,
            scaleFactor: primaryDisplay?.scaleFactor ?? 2,
            maxPictureWidth: 1024,
            maxInspectWidth: 2048,
            ...(customContext ? { customContext } : {}),
          });
        },
        reasoningEffort: () =>
          companionReasoningEffortForSpeed(control.policy.get().companionModelSpeed),
        transport: createEngineGeminiLiveTransport({
          followHistory: sessionId => sessions.followHistory(sessionId),
          resolveEngineSessionId: sessionId => state.liveSession(sessionId),
          isCompanionSession: sessionId => control.isCompanionSession(sessionId),
          client: () => sessions.client(),
        }),
        subscribeFrames: control.subscribeScreenFrames,
        refreshVideo: control.refreshScreenVideo,
        execute: async (sessionId, action, signal) => {
          const responseId = randomUUID();
          const cancel = () =>
            control.streamingDslExecutor.cancelResponse(responseId, 'cancelled');
          signal.throwIfAborted();
          signal.addEventListener('abort', cancel, { once: true });
          try {
            if (
              !control.handleRealtimeDslEvent(sessionId, {
                type: 'companion.dsl.action',
                responseId,
                actionId: responseId,
                seq: 1,
                action,
              })
            ) {
              return false;
            }
            const result = await control.streamingDslExecutor.waitForResponse(responseId);
            const rec = result.records[0];
            if (!signal.aborted && rec?.status === 'executed') {
              companionScreenMemory.recordAction(
                sessionId,
                action,
                control.peekForegroundContext(),
              );
              return { ok: true };
            }
            const status =
              signal.aborted || rec?.status === 'cancelled'
                ? ('cancelled' as const)
                : rec?.status === 'denied'
                  ? ('denied' as const)
                  : ('failed' as const);
            const rawErr = rec?.error ?? rec?.status ?? 'not_executed';
            const secretText =
              typeof action.payload?.text === 'string' && action.payload.text.length > 0
                ? action.payload.text
                : undefined;
            const reason = (secretText ? rawErr.split(secretText).join('[redacted]') : rawErr)
              .replace(/[\r\n\t]+/g, ' ')
              .slice(0, 160);
            return { ok: false, status, reason };
          } finally {
            signal.removeEventListener('abort', cancel);
            control.handleRealtimeDslEvent(sessionId, {
              type: 'companion.dsl.completed',
              responseId,
            });
          }
        },
        microphone: async () => {
          if (
            voice.service.busy()
            || petRealtime?.reserved()
            || chatRealtime?.reserved()
            || chatVoiceRequestId !== undefined
          ) {
            return false;
          }
          return (
            (await voice.service.microphone(NATIVE_VOICE_OWNER, { operationId: randomUUID() }))
              .ok === true
          );
        },
        microphoneUnavailable: () => {
          const zh = (setting('language') || app.getLocale()).startsWith('zh');
          const access = systemPreferences.getMediaAccessStatus('microphone');
          if (access === 'denied' || access === 'restricted') {
            applyCompanionReplyText(
              zh
                ? '请在系统设置 → 隐私与安全性 → 麦克风中允许访问。你也可以直接打字。'
                : 'Allow microphone access in System Settings → Privacy & Security → Microphone, or type here.',
              lastCompanionSessionId,
            );
          } else {
            applyCompanionReplyText(
              zh
                ? '麦克风暂时不可用。可以打字，或稍后点麦克风重试。'
                : 'Microphone unavailable. Type here or click the microphone to retry.',
              lastCompanionSessionId,
            );
          }
        },
        review: id =>
          new VoiceReview(
            join(
              resourceRoot(),
              'speech',
              process.platform + '-' + process.arch,
              'klaus-speech-helper',
            ),
            (setting('language') || app.getLocale()).startsWith('zh') ? 'zh-CN' : 'en-US',
            () => control.hasVoiceReview(id),
            item => control.beginVoiceInput(id, item),
            (item, text) => {
              const consumedByConfirm = control.finishVoiceInput(id, text, item);
              if (!consumedByConfirm && text.trim()) {
                companionScreenMemory.recordUserInput(id, text);
              }
            },
          ),
        label: text => applyCompanionReplyText(text, lastCompanionSessionId),
        onAssistantReply: (sid, text) => companionScreenMemory.recordAssistantReply(sid, text),
        contextRevision: sid =>
          companionScreenMemory.getRevision(
            sid,
            control.taskNotesList(sid),
            control.policy.get().customRules,
          ),
        telemetry: value => {
          const { transcript: _transcript, error: _error, ...voiceOnlyValue } = value;
          quickInput.setNativeVoiceTelemetry(voiceOnlyValue);
          if (value.phase === 'error') showScreenError();
        },
        trace: (name, data) =>
          log.write('screen-transport', JSON.stringify({ atMs: Date.now(), name, ...data })),
        onInterrupted: sid => control.endRealtimeControl(sid),
        onCallEnded: (sid, failed, wasActive) => {
          if (!wasActive) return;
          control.endRealtimeControl(sid);
          const visible = quickInput.isNativePanelVisible();
          log.write(
            'screen-transport',
            JSON.stringify({
              name: 'gemini-call-ended',
              failed,
              visible,
              controlling: control.controlState(sid).mode === 'control-companion',
            }),
          );
          if (visible) quickInput.refreshCompanionState();
        },
      });
      screenRealtimeSessions.set(screenGeminiLive.protocol, screenGeminiLive);
      let lastSyncedBailianWorkspaceId: string | undefined;
      const buildScreenSessionInstructions = (sessionId: string): string => {
        const primaryDisplay = screen.getPrimaryDisplay();
        const customContext = companionScreenMemory.buildCustomContext(sessionId, {
          taskNotes: control.taskNotesList(sessionId),
          customInstructions: control.policy.get().customRules,
          foreground: control.peekForegroundContext(),
        });
        return buildCompanionScreenSessionContext({
          screenPointsWidth: primaryDisplay?.size?.width ?? 1440,
          screenPointsHeight: primaryDisplay?.size?.height ?? 900,
          scaleFactor: primaryDisplay?.scaleFactor ?? 2,
          maxPictureWidth: 1024,
          maxInspectWidth: 2048,
          ...(customContext ? { customContext } : {}),
        });
      };
      screenQwenOmni = new ScreenQwenOmni({
        openChannel: control.openVoiceChannel,
        current: () => !closing && quickInput.isNativePanelVisible() && activeScreenRealtimeSession({ requireUsingNativePanel: true }) === screenQwenOmni && control.policy.get().companionEnabled,
        resolveRoute: () => resolveCurrentScreenTier0Route({ requireUsingNativePanel: false }),
        buildInstructions: buildScreenSessionInstructions,
        startEngineSession: async request => {
          await sessions.followHistory(request.sessionId);
          const engineId = state.liveSession(request.sessionId);
          if (!engineId || !control.isCompanionSession(request.sessionId)) throw new Error('Screen session unavailable');
          const client = await sessions.client();
          request.signal.throwIfAborted();
          const desiredWorkspace = request.workspaceId ?? '';
          if (lastSyncedBailianWorkspaceId !== desiredWorkspace) {
            await client.requestWithTimeout('config/batchWrite', {
              edits: [{ keyPath: 'desktop.bailianWorkspaceId', value: desiredWorkspace || null, mergeStrategy: 'replace' }],
            }, 10000, { signal: request.signal }).catch(() => {});
            lastSyncedBailianWorkspaceId = desiredWorkspace;
          }
          const answer = object(await client.requestWithTimeout('session/realtimeStart', {
            protocol: 'qwen-omni-realtime',
            requestId: request.requestId,
            sessionId: engineId,
            modelProviderId: request.modelProviderId,
            ...(request.voice ? { voice: request.voice } : {}),
            ...(request.instructions ? { instructions: request.instructions } : {}),
          }, 30000, { signal: request.signal }));
          if (answer?.protocol !== 'qwen-omni-realtime' || typeof answer.callId !== 'string') {
            throw new Error('Qwen-Omni transport unavailable');
          }
          return {
            engineSessionId: engineId,
            callId: answer.callId,
            protocol: answer.protocol,
          };
        },
        requestEngine: async (method, params) => {
          const client = await sessions.client();
          return await client.requestWithTimeout(method, params as JsonObject, 15000);
        },
        subscribeFrames: control.subscribeScreenFrames,
        refreshVideo: control.refreshScreenVideo,
        reencodeJpeg: (jpegBytes, step) => {
          try {
            let img = nativeImage.createFromBuffer(jpegBytes);
            if (img.isEmpty()) return null;
            if (step.scale < 1) {
              img = img.resize({ width: step.width, height: step.height, quality: 'good' });
            }
            return img.toJPEG(step.quality);
          } catch {
            return null;
          }
        },
        execute: async (sessionId, action, signal) => {
          const responseId = randomUUID();
          const cancel = () => control.streamingDslExecutor.cancelResponse(responseId, 'cancelled');
          signal.throwIfAborted();
          signal.addEventListener('abort', cancel, { once: true });
          try {
            if (!control.handleRealtimeDslEvent(sessionId, {
              type: 'companion.dsl.action', responseId, actionId: responseId, seq: 1, action,
            })) return false;
            const result = await control.streamingDslExecutor.waitForResponse(responseId);
            const rec = result.records[0];
            if (!signal.aborted && rec?.status === 'executed') {
              companionScreenMemory.recordAction(sessionId, action, control.peekForegroundContext());
              return { ok: true };
            }
            const status = signal.aborted || rec?.status === 'cancelled'
              ? 'cancelled' as const
              : (rec?.status === 'denied' ? 'denied' as const : 'failed' as const);
            const rawErr = rec?.error ?? rec?.status ?? 'not_executed';
            const secretText = typeof action.payload?.text === 'string' && action.payload.text.length > 0
              ? action.payload.text
              : undefined;
            const reason = (secretText ? rawErr.split(secretText).join('[redacted]') : rawErr)
              .replace(/[\r\n\t]+/g, ' ')
              .slice(0, 160);
            return { ok: false, status, reason };
          } finally {
            signal.removeEventListener('abort', cancel);
            control.handleRealtimeDslEvent(sessionId, { type: 'companion.dsl.completed', responseId });
          }
        },
        microphone: async () => {
          if (voice.service.busy() || petRealtime?.reserved() || chatRealtime?.reserved() || chatVoiceRequestId !== undefined) return false;
          return (await voice.service.microphone(NATIVE_VOICE_OWNER, { operationId: randomUUID() })).ok === true;
        },
        microphoneUnavailable: () => {
          const zh = (setting('language') || app.getLocale()).startsWith('zh');
          const access = systemPreferences.getMediaAccessStatus('microphone');
          if (access === 'denied' || access === 'restricted') {
            applyCompanionReplyText(zh
              ? '请在系统设置 → 隐私与安全性 → 麦克风中允许访问。你也可以直接打字。'
              : 'Allow microphone access in System Settings → Privacy & Security → Microphone, or type here.', lastCompanionSessionId);
          } else {
            applyCompanionReplyText(zh
              ? '麦克风暂时不可用。可以打字，或稍后点麦克风重试。'
              : 'Microphone unavailable. Type here or click the microphone to retry.', lastCompanionSessionId);
          }
        },
        review: id => new VoiceReview(join(resourceRoot(), 'speech', process.platform + '-' + process.arch, 'klaus-speech-helper'),
          (setting('language') || app.getLocale()).startsWith('zh') ? 'zh-CN' : 'en-US',
          () => control.hasVoiceReview(id), item => control.beginVoiceInput(id, item),
          (item, text) => {
            const consumedByConfirm = control.finishVoiceInput(id, text, item);
            if (!consumedByConfirm && text.trim()) {
              companionScreenMemory.recordUserInput(id, text);
            }
          }),
        label: text => applyCompanionReplyText(text, lastCompanionSessionId),
        onAssistantReply: (sid, text) => companionScreenMemory.recordAssistantReply(sid, text),
        onUserTranscript: (sid, text) => companionScreenMemory.recordUserInput(sid, text),
        contextRevision: sid => companionScreenMemory.getRevision(
          sid,
          control.taskNotesList(sid),
          control.policy.get().customRules,
        ),
        telemetry: value => {
          const { transcript: _transcript, error: _error, ...voiceOnlyValue } = value;
          quickInput.setNativeVoiceTelemetry(voiceOnlyValue);
          if (value.phase === 'error') showScreenError();
        },
        trace: (name, data) => log.write('screen-transport', JSON.stringify({ atMs: Date.now(), protocol: 'qwen-omni-realtime', name, ...data })),
        onInterrupted: sid => control.endRealtimeControl(sid),
        onCallEnded: (sid, failed, wasActive) => {
          if (!wasActive) return;
          control.endRealtimeControl(sid);
          const visible = quickInput.isNativePanelVisible();
          log.write('screen-transport', JSON.stringify({ name: 'call-ended', protocol: 'qwen-omni-realtime', failed, visible,
            controlling: control.controlState(sid).mode === 'control-companion' }));
          if (visible) quickInput.refreshCompanionState();
        },
      });
      screenRealtimeSessions.set(screenQwenOmni.protocol, screenQwenOmni);
      const offGuideOverlayNotice = control.nativeOverlay.onAction(ev => {
        if (ev.surface !== 'guide') return;
        if (ev.action === 'dismissPlatter' || ev.action === 'dismissAnnotation') {
          for (const session of screenRealtimeSessions.values()) session.noteAnnotationDismissed(ev.requestId);
        } else if (ev.action === 'annotationWindowChanged') {
          for (const session of screenRealtimeSessions.values()) session.noteAnnotationWindowChanged(ev.requestId);
        }
      });
      early.add(offGuideOverlayNotice);
      early.add(() => {
        for (const session of screenRealtimeSessions.values()) session.stop();
      });
    }
    if (computerUse) {
      applyCompanionVoiceSettingsToTargets(computerUse.policy.get(), {
        screenRtc: screenRealtimeSpeakerTarget,
        nativeVoice,
      });
    }
    early.add(() => companionFallbackSpeech.stop());
    early.add(() => nativeVoice?.stop());
  }
  registerCompanionRealtimeHandlers(registry, companionRealtime);
  early.add(() => companionRealtime?.close());
  const stopVoiceOnLock = (): void => {
    stopScreenRtc();
    void nativeVoice?.stop();
    if (chatVoiceOwnerId !== undefined) { const owner = mainWindows.get(chatVoiceOwnerId); if (owner) sendToMainWindow(owner, 'voice:chat:toggle', { action: 'stop' }); void chatRealtime?.release(chatVoiceOwnerId).catch(error => log.write('voice-chat-lock', String(error))); }
    void companionRealtime?.releaseActive().catch(error => log.write('companion-realtime-lock', String(error)));
  };
  const probeRemoteOnResume = (): void => { remoteDesktop?.onSystemResume(); bots?.onSystemResume(); };
  powerMonitor.on('suspend', stopScreenRtc);
  early.add(() => { powerMonitor.removeListener('suspend', stopScreenRtc); });
  powerMonitor.on('lock-screen', stopVoiceOnLock);
  powerMonitor.on('resume', probeRemoteOnResume);
  early.add(() => { powerMonitor.removeListener('lock-screen', stopVoiceOnLock); powerMonitor.removeListener('resume', probeRemoteOnResume); });
  early.add(async () => { await Promise.allSettled([...petVoiceReleases]); });
  registerPetComposerHandlers(registry, petComposer);
  early.add(() => petComposer?.close());
  early.add(() => desktopPet?.shutdown());
  early.add(() => petActivity?.close());
  protocol.handle('klaus-pet', async request => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'local' || request.method !== 'GET') return new Response('forbidden', { status: 403 });
      const asset = await desktopPet!.asset(decodeURIComponent(url.pathname.slice(1)));
      return new Response(Buffer.from(asset.bytes), { headers: { 'Content-Type': asset.mime, 'Cache-Control': 'private, max-age=86400' } });
    } catch { return new Response('not found', { status: 404 }); }
  });
  early.add(() => protocol.unhandle('klaus-pet'));
  await desktopPet.initialize();
  await desktopPet.updateSettings({ language: setting('language') === 'zh' ? 'zh' : 'en' });
  const retainedPetActivity = await petActivityStore.load();
  await sessions.listSessions();
  petActivity.reconcile(retainedPetActivity.filter(record => sessions.isCatalogVisible(record.id)));
  petActivityHydrated = true;
  petActivityStore.save(petActivity.persistenceSnapshot());
  early.add(() => petActivityStore.flush());
  desktopPet.setTasks(petActivity.snapshot());
  scheduleBackgroundScreenReservation(600);
  const controlChannels = new Set(KLAUS_CONTROL_CHANNELS);
  const control = new KlausControlService({
    context: (engineId, signal) => {
      const context = hostToolContext(engineId, signal);
      return { ...context, currentBrowserSessionId: () => browser.conversationId,
        dispatch: async (channel, payload) => {
          context.assertCurrent();
          if (!controlChannels.has(channel) || !roles.mayInvoke('main', channel)) throw new IpcHandlerError('FORBIDDEN', 'This application action is unavailable to model tools');
          const owner = sessionMainWindow(context.sessionId);
          if (owner.isDestroyed()) throw new IpcHandlerError('WINDOW_CLOSED', 'The main application window is unavailable');
          const handler = registry.lookup(channel);
          if (!handler) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'This application action has no handler');
          // The update owner starts verification after this tool can finish;
          // its prepareToQuit callback will drain all dynamic/control work.
          const result = channel === 'updater:install' ? updater.requestInstall(context.signal)
            : await handler({ role: 'main', senderId: owner.webContents.id, channel, args: [payload], signal: context.signal, assertCurrent: context.assertCurrent });
          context.assertCurrent(); return result;
        } };
    },
    manual: () => readFile(manualPath(), 'utf8'),
    storedRows: () => { const rows = kvSnapshot(configRoot); if (isFailure(rows)) throw new IpcHandlerError(rows.code, rows.message); return rows; },
    threadTool: (name, payload, context) => threadTools.execute(name, payload, context),
    navigate: async (payload, context) => {
      context.assertCurrent();
      await deliverToFocusedMain('app:navigate', payload, context.signal);
      context.assertCurrent();
    },
    preferencesChanged: async (key, context) => {
      context.assertCurrent(); await configuration.settingsChanged(key); emit('app:preferences-changed', { key });
      if (key === 'language') refreshMenus();
    },
    authorizeWriteAction: ({ key, action, payload, asked, context }) => {
      bots?.authorizeKlausControlWriteAction({
        sessionId: context.sessionId,
        unattended: context.unattended,
        key,
        action,
        payload,
        asked,
      });
    },
    quickInput: {
      shortcuts: () => (['main', 'quickInput', 'screenCompanion', 'screenCompanionStop'] as const)
        .map(slot => ({ ...shortcuts!.state(slot) })) as unknown as Json,
      card: () => quickInput.snapshot(),
      show: async context => { context.assertCurrent(); return await quickInput.show(); },
      hide: async context => { context.assertCurrent(); return await quickInput.hide(undefined, undefined, 'quick-input'); },
      setShortcut: async (which, value) => {
        const commandBySlot = {
          main: 'summonMainWindow',
          quickInput: 'openQuickInput',
          screenCompanion: 'toggleScreenCompanion',
          screenCompanionStop: 'stopScreenCompanion',
        } as const;
        const commandId = commandBySlot[which];
        if (value === 'off') await keymap.update(commandId, { type: 'clear' });
        else if (value === 'default') await keymap.update(commandId, { type: 'reset' });
        else await keymap.update(commandId, { type: 'set', accelerator: value });
        shortcuts?.apply(which);
      },
    },
    computerUse: {
      setCompanionPreferences: async (patch, context) => {
        if (!computerUse) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'Computer Use policy is unavailable');
        context.assertCurrent();
        const { realtimeVoice, ...workspacePatch } = patch;
        let appliedRealtimeVoice: string | undefined;
        if (realtimeVoice !== undefined) {
          const rtOptions = await companionRealtimeOptions();
          context.assertCurrent();
          const isReset = realtimeVoice.toLowerCase() === 'default';
          if (!isReset && rtOptions.voices.length > 0 && !rtOptions.voices.includes(realtimeVoice)) {
            throw new IpcHandlerError('BAD_REQUEST', `Unsupported realtimeVoice '${realtimeVoice}'. Available voices: ${rtOptions.voices.join(', ')}`);
          }
          const suffix = rtOptions.sourceId.startsWith('subscription:')
            ? rtOptions.sourceId.slice('subscription:'.length)
            : (activeCompanionAuthSource() || 'codex');
          const voiceKey = `desktop_pet.realtime_voice.${suffix}`;
          const saved = kvSet(voiceKey, isReset ? '' : realtimeVoice, configRoot);
          if (isFailure(saved)) throw new IpcHandlerError(saved.code, saved.message);
          stopScreenRtc();
          invalidateCompanionRealtimeOptions();
          await Promise.allSettled([
            petRealtime?.refreshAvailability(),
            chatRealtime?.refreshAvailability(),
            companionRealtime?.refreshAvailability(),
          ]);
          await reconnectActiveCompanionRealtimeForVoiceChange();
          emit('app:preferences-changed', { key: voiceKey });
          appliedRealtimeVoice = isReset ? (rtOptions.defaultVoice ?? '') : realtimeVoice;
        }
        const hasWorkspaceKeys = Object.keys(workspacePatch).length > 0;
        const updated = hasWorkspaceKeys
          ? await computerUse.policy.setWorkspaceOptions(workspacePatch as Record<string, unknown>)
          : { ok: true, settings: computerUse.policy.get() };
        syncCompanionWorkspaceOptions();
        return {
          ok: true,
          settings: updated.settings,
          ...(appliedRealtimeVoice !== undefined ? { realtimeVoice: appliedRealtimeVoice } : {}),
        } as unknown as Json;
      },
    },
    bots: {
      list: () => {
        if (!bots) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'Resident Bots service is unavailable');
        return bots.list();
      },
      get: botId => {
        if (!bots) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'Resident Bots service is unavailable');
        return bots.get(botId);
      },
      setNotificationPolicy: async (botId, notificationPolicy) => {
        if (!bots) throw new IpcHandlerError('CHANNEL_UNAVAILABLE', 'Resident Bots service is unavailable');
        if (!isBotNotificationPolicy(notificationPolicy)) {
          throw new IpcHandlerError('BAD_REQUEST', `Invalid notificationPolicy: ${String(notificationPolicy)}`);
        }
        return (await bots.update({ id: botId, notificationPolicy })).bot;
      },
    },
  });
  registerKlausControlTools(dynamicTools, control);
  early.add(() => control.close());
  const windowOp = (id: number, op: WindowOp): Json => {
    const contents = webContents.fromId(id);
    const owner = contents ? BrowserWindow.fromWebContents(contents) : null;
    if (!owner || !windows.roleOf(id)) throw new IpcHandlerError('WINDOW_CLOSED', 'The window is no longer available');
    const role = windows.roleOf(id);
    if (role !== 'main' && role !== 'artifact' && !(role === 'recorder' && op.op === 'close')) {
      throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'This window cannot perform that operation');
    }
    if (role === 'main' && owner !== window && op.op === 'close') { owner.close(); return null; }
    const result = handleWindowOp(op, windows.roleOf(id)!, owner);
    if (!result.ok) throw new IpcHandlerError('WINDOW_OPERATION_FAILED', result.error);
    return result.value;
  };
  const binding = { route: async (...args: Parameters<IpcRouter['route']>) => {
    const result = await router.route(...args);
    if (result.ok && args[0].role === 'main' && args[1] !== 'session:delete') mobile?.noteRendererSession(args[2] ?? [], args[1]);
    if (result.ok && args[0].role === 'main') mobile?.noteRendererResponse(args[1], args[2] ?? []);
    return result;
  }, roleOf: windows.resolver(), windowOp };
  invokeLease.bind(binding);
  const displayMetrics = createDisplayMetricsCoordinator<BrowserWindow>({
    screen,
    onDisplayMetricsChanged: (owner, payload) => {
      browser.syncDisplayMetrics(owner);
      canvasByWindow.get(owner.webContents.id)?.syncDisplayMetrics(owner);
      prototype.syncDisplayMetrics(owner);
      videoEditing.syncDisplayMetrics(owner);
      ppt.syncDisplayMetrics();
      design.syncDisplayMetrics();
      photoEditing.syncDisplayMetrics(owner);
      motionGraphics.syncDisplayMetrics(owner);
      equityResearch.syncDisplayMetrics(owner);
      novelStudio.syncDisplayMetrics(owner);
      sendToMainWindow(owner, 'app:display-metrics-changed', {
        scaleFactor: payload.scaleFactor,
        reason: payload.reason,
        ...(payload.changedMetrics ? { changedMetrics: payload.changedMetrics } : {}),
      });
    },
  });
  early.add(() => displayMetrics.dispose());
  const attachMainWindow = (owner: BrowserWindow, primary = false, logicalWindowId = primary ? 'primary' : randomUUID()): void => {
    const detachDisplayMetrics = displayMetrics.attachWindow(owner);
    owner.webContents.on('console-message', (_event, _level, message) => {
      if (isTrustedAppUrl(owner.webContents.mainFrame.url)) cursorDiagnostics.renderer(message);
    });
    const id = owner.webContents.id;
    mainWindows.set(id, owner); windows.register(id, 'main'); broadcaster.addTarget({ id, role: 'main' });
    windowRestore.registerWindow(id, logicalWindowId, primary);
    const closeTextContextMenu = installTextContextMenu(owner, template => Menu.buildFromTemplate(template), {
      copyLink: async (url, title) => { await clipboard.write([new ClipboardItem({ 'text/plain': url, 'electron application/bookmark': { title, url } })]); },
      search: async text => { const url = new URL('https://www.google.com/search'); url.searchParams.set('q', text); await shell.openExternal(url.toString()); },
      log: error => log.write('text-context-menu', String(error)),
    }, () => kvGet('language', configRoot) === 'zh');
    textContextMenusByWindow.set(id, closeTextContextMenu);
    if (!primary) { createComposerCommands(owner); createImageZoomCommands(owner); createCanvas(owner); native.attachWindow(owner); ssh.attachWindow(owner); voice.attachWindow(owner); pip!.attachWindow(owner); }
    owner.on('focus', () => {
      lastMainWindow = owner; browser.adoptWindow(owner); refreshMenus();
      void petRealtime?.refreshAvailability().catch(error => log.write('pet-realtime-source', String(error)));
      void chatRealtime?.refreshAvailability().catch(error => log.write('voice-chat-availability', String(error)));
      void companionRealtime?.refreshAvailability().catch(error => log.write('companion-realtime-availability', String(error)));
      scheduleBackgroundScreenReservation(200);
    });
    owner.on('resize', () => { if (!owner.webContents.isDestroyed()) owner.webContents.send(HOST_CHANNELS.resized); });
    owner.on('close', event => {
      if (!closing && primary) {
        event.preventDefault();
        owner.hide();
        refreshMenus();
        return;
      }
      if (!closing && !primary) {
        const record = windowRestore.getWindowRecord(id);
        const rawBounds = owner.isMaximized() || owner.isFullScreen() ? owner.getNormalBounds() : owner.getBounds();
        const fallbackSessionId = [...conversationOwners.entries()].find(([, ownerId]) => ownerId === id)?.[0] ?? null;
        const activeSessionId = record?.rendererState.activeSessionId ?? fallbackSessionId;
        const browserSnapshot = browser.snapshotForWindow(id, activeSessionId);
        closedWindowStore.push({
          windowId: logicalWindowId,
          closedAtMs: Date.now(),
          bounds: {
            x: rawBounds.x,
            y: rawBounds.y,
            width: rawBounds.width,
            height: rawBounds.height,
            ...(owner.isMaximized() ? { maximized: true } : {}),
            ...(owner.isFullScreen() ? { fullScreen: true } : {}),
          },
          ...(record?.rendererState ?? { activeSessionId: null }),
          activeSessionId,
          ...(browserSnapshot ? { browser: browserSnapshot } : {}),
        });
        if (browser.windowId === id) browser.adoptWindow(window);
      }
    });
    owner.webContents.once('destroyed', () => sessions.releaseViewOwner(id));
    const detachQuestions = (): void => {
      void browserAnnotations.releaseWindow(id).catch(error => log.write('browser-annotation-cleanup', String(error)));
      sessions.releaseViewOwner(id);
      void chatRealtime?.release(id).catch(error => log.write('voice-chat-cleanup', String(error)));
      const ownedCompanionVoice = companionRealtime?.activeOwnerId() === id || companionVoiceOwnerWindowId === id;
      void companionRealtime?.release(id).catch(error => log.write('companion-realtime-cleanup', String(error)));
      companionUnthrottledWindowIds.delete(id);
      if (ownedCompanionVoice) {
        if (companionVoiceOwnerWindowId === id) companionVoiceOwnerWindowId = undefined;
        quickInput.setNativeVoiceTelemetry({ phase: 'inactive', muted: false, activity: 'idle', audioLevel: 0 });
      }
      releaseChatVoiceLease(id);
      voicePresentation?.releaseOwner(id);
      nativeContentFind.closeOwner(id);
      petMainConversations.delete(id);
      void petRealtime?.refreshAvailability().catch(error => log.write('pet-realtime-source', String(error)));
      void chatRealtime?.refreshAvailability().catch(error => log.write('voice-chat-availability', String(error)));
      void companionRealtime?.refreshAvailability().catch(error => log.write('companion-realtime-availability', String(error)));
      feedback.releaseRenderer(id);
      for (const [sessionId, ownerId] of conversationOwners) if (ownerId === id) void memorySnapshots!.rendererUnavailable(sessionId).catch(error => log.write('memory-snapshot', String(error)));
      void sessions.detachQuestionOwner(id).catch(error => log.write('side-question-owner', String(error)));
      void composerPredictions?.detachOwner(id).catch(error => log.write('prediction-owner', String(error)));
      void teamCollaboration?.detachOwner(id).catch(error => log.write('collaboration-draft-owner', String(error)));
      dropCameraLease(id);
    };
    owner.on('hide', () => { voicePresentation?.changed(); emitMainWindowFocused(owner); });
    owner.on('minimize', () => { voicePresentation?.changed(); emitMainWindowFocused(owner); });
    owner.on('restore', () => { voicePresentation?.changed(); emitMainWindowFocused(owner); });
    owner.on('blur', () => { voicePresentation?.changed(); emitMainWindowFocused(owner); });
    owner.on('focus', () => { voicePresentation?.changed(); emitMainWindowFocused(owner); });
    owner.on('closed', () => {
      detachDisplayMetrics();
      closeTextContextMenu(); textContextMenusByWindow.delete(id);
      detachQuestions(); subscriptions.clearOwner(id); delivery.closeOwner(id); windows.unregister(id); broadcaster.removeTarget(id);
      mainWindows.delete(id); nativeMenuStates.delete(id); browser.forgetWindow(id);
      windowRestore.unregisterWindow(id);
      composerCommandsByWindow.get(id)?.close(); composerCommandsByWindow.delete(id);
      imageZoomByWindow.get(id)?.close(); imageZoomByWindow.delete(id);
      const service = canvasByWindow.get(id); canvasByWindow.delete(id);
      if (service) void service.dispose().catch(error => log.write('canvas-window-close', String(error)));
      for (const [sessionId, ownerId] of conversationOwners) if (ownerId === id) conversationOwners.delete(sessionId);
      if (!closing) { lastMainWindow = window; browser.adoptWindow(focusedMainWindow()); refreshMenus(); }
    });
    owner.webContents.on('did-start-navigation', details => {
      if (details.isMainFrame && !details.isSameDocument) { detachQuestions(); subscriptions.clearOwner(id); delivery.closeOwner(id, 'Renderer navigated'); }
    });
    owner.webContents.on('preload-error', (_event, _path, error) => log.write('preload-error', error.message));
    owner.webContents.on('render-process-gone', (_event, details) => {
      detachQuestions(); subscriptions.clearOwner(id); delivery.closeOwner(id, 'Renderer process exited');
      log.write('renderer-gone', JSON.stringify({ ...details, senderId: id }));
    });
  };
  attachMainWindow(window, true, 'primary');
  async function openMainWindow(openOptions?: { restore?: ClosedWindowSnapshot }): Promise<BrowserWindow> {
    if (closing) throw new IpcHandlerError('WINDOW_CLOSED', 'The application is shutting down');
    const restore = openOptions?.restore;
    if (restore) {
      const liveId = windowRestore.findLiveWebContentsIdByLogicalId(restore.windowId);
      if (liveId !== undefined) {
        const existing = mainWindows.get(liveId);
        if (existing && !existing.isDestroyed()) {
          if (existing.isMinimized()) existing.restore();
          existing.show();
          existing.focus();
          return existing;
        }
      }
    }
    const logicalWindowId = restore?.windowId ?? randomUUID();
    const owner = createMainWindow(edition.productName, restore ? { bounds: restore.bounds } : undefined);
    attachMainWindow(owner, false, logicalWindowId);
    if (restore) windowRestore.stageBootstrap(restore);
    const params = new URLSearchParams({ windowId: logicalWindowId });
    if (restore) params.set('restoreWindow', '1');
    try {
      await owner.loadURL(appUrl('index.html') + '?' + params.toString());
      if (closing || owner.isDestroyed()) throw new IpcHandlerError('WINDOW_CLOSED', 'The application window closed while loading');
      lastMainWindow = owner;
      owner.show();
      if (restore?.bounds.fullScreen) owner.setFullScreen(true);
      else if (restore?.bounds.maximized) owner.maximize();
      owner.focus();
      if (restore?.browser) {
        void browser.restoreWindowSnapshot(restore.browser)
          .catch(error => log.write('window-restore-browser', String(error)));
      }
      refreshMenus();
      return owner;
    } catch (error) {
      if (!owner.isDestroyed()) owner.destroy();
      throw error;
    }
  }
  async function reopenClosedTarget(
    request: { senderId?: number; preferBrowserTab?: boolean; conversationId?: string } = {},
  ): Promise<ReopenClosedActionResult> {
    if (closing) return { ok: false, action: 'none', error: 'The application is shutting down' };
    const focused = request.senderId !== undefined
      ? mainWindows.get(request.senderId)
      : (() => {
          const current = BrowserWindow.getFocusedWindow();
          return current && mainWindows.get(current.webContents.id) === current ? current : undefined;
        })();
    const browserFocused = request.preferBrowserTab === true
      || (focused ? browser.isBrowserViewFocused(focused.webContents.id) : false);
    const targetConversationId = request.conversationId
      || (focused ? (windowRestore.getWindowRecord(focused.webContents.id)?.rendererState.activeSessionId ?? browser.conversationId) : browser.conversationId);
    if (browserFocused && browser.isAvailable() && targetConversationId && browser.hasClosedTab(targetConversationId)) {
      const reopened = await browser.reopenClosedTab(targetConversationId);
      if (reopened.reopened) {
        return {
          ok: true,
          action: 'reopened-browser-tab',
          ...(reopened.tabId ? { tabId: reopened.tabId } : {}),
          ...(reopened.url ? { url: reopened.url } : {}),
        };
      }
    }
    const snapshot = closedWindowStore.pop();
    if (snapshot) {
      try {
        await openMainWindow({ restore: snapshot });
        return { ok: true, action: 'reopened-window', windowId: snapshot.windowId };
      } catch (error) {
        closedWindowStore.push(snapshot);
        throw error;
      }
    }
    if (!window.isDestroyed() && !window.isVisible()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      refreshMenus();
      return { ok: true, action: 'shown-primary', windowId: 'primary' };
    }
    return { ok: true, action: 'none' };
  }
  registry.registerAll({
    'app:content-find': async context => {
      if (context.role !== 'main' || !mainWindows.has(context.senderId)) throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Content Find belongs to a registered main window');
      const value = payload(context);
      if (value.action === 'stop') { nativeContentFind.stop(context.senderId); return null; }
      if (browser.windowId !== context.senderId || !browser.state().visible) throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'The browser search surface is unavailable');
      if (value.action !== 'find' || typeof value.query !== 'string' || value.query.length > 16384) throw new IpcHandlerError('BAD_REQUEST', 'Invalid content search');
      const options = object(value.options) ?? {};
      if (Object.keys(options).some(key => !['forward', 'findNext', 'matchCase'].includes(key) || typeof options[key] !== 'boolean')) throw new IpcHandlerError('BAD_REQUEST', 'Invalid content search options');
      return await nativeContentFind.find(context.senderId, value.query, options) as unknown as Json;
    },
    'window:setTitleBarColors': context => {
      const value = payload(context), color = requiredString(value, 'color'), symbolColor = requiredString(value, 'symbolColor');
      if (![color, symbolColor].every(item => /^#[\da-f]{6}$/i.test(item))) throw new IpcHandlerError('BAD_REQUEST', 'Expected six-digit color values');
      const contents = webContents.fromId(context.senderId), owner = contents && BrowserWindow.fromWebContents(contents);
      if (!owner) throw new IpcHandlerError('WINDOW_CLOSED', 'The window is no longer available');
      owner.setBackgroundColor(color);
      if (process.platform === 'win32') owner.setTitleBarOverlay({ color, symbolColor });
      return null;
    },
    'window:new': async context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Opening windows belongs to main windows');
      const opened = await openMainWindow();
      const record = windowRestore.getWindowRecord(opened.webContents.id);
      return { ok: true, windowId: record?.logicalWindowId ?? '' };
    },
    'window:reopen-closed': async context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Reopening closed targets belongs to main windows');
      const value = object(context.args[0]) ?? {};
      const preferBrowserTab = value.preferBrowserTab === true;
      const conversationId = typeof value.conversationId === 'string' && value.conversationId.trim() ? value.conversationId.trim() : undefined;
      return await reopenClosedTarget({ senderId: context.senderId, preferBrowserTab, conversationId }) as unknown as Json;
    },
    'window:report-state': context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Window state reporting belongs to main windows');
      const report = sanitizeWindowRendererStateReport(context.args[0]);
      if (!report) throw new IpcHandlerError('BAD_REQUEST', 'Invalid window state snapshot');
      windowRestore.reportRendererState(context.senderId, report);
      return { ok: true };
    },
    'window:consume-restore-state': context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Window restore bootstrap belongs to main windows');
      return windowRestore.consumeRestoreForWindow(context.senderId) as unknown as Json;
    },
    'app:native-menu-state': context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'Native menu state belongs to main windows');
      const value = parseNativeMenuState(payload(context));
      if (!value) throw new IpcHandlerError('BAD_REQUEST', 'Invalid native menu state');
      nativeMenuStates.set(context.senderId, value);
      if (focusedMainWindow().webContents.id === context.senderId) refreshMenus();
      return null;
    },
    'app:distribution': () => ({ ...publicDesktopDistribution(edition, account.serverUrl, account.siteUrl) }),
    'app:openExternal': async context => {
      const value = payload(context);
      const url = requiredString(value, 'url');
      const parsed = new URL(url);
      if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol)) throw new IpcHandlerError('BAD_REQUEST', 'Unsupported external URL');
      await shell.openExternal(url);
      return null;
    },
    'app:setApprovalBadge': context => {
      const value = payload(context);
      const count = value.count;
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new IpcHandlerError('BAD_REQUEST', 'count must be a nonnegative integer');
      app.setBadgeCount(count);
      return null;
    },
    'composer:edit-focus': context => {
      const value = payload(context);
      // Anything that is not the exact shape is read as "no composer owns the
      // focus", which leaves the keystroke with Chromium instead of swallowing it.
      const commands = composerCommandsByWindow.get(context.senderId);
      if (!commands) throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'This window does not own composer editing');
      commands.reportFocus(value);
      return null;
    },
    'app:loginItem:get': () => ({ enabled: app.getLoginItemSettings().openAtLogin }),
    'app:loginItem:set': context => {
      const value = payload(context);
      if (typeof value.enabled !== 'boolean') throw new IpcHandlerError('BAD_REQUEST', 'enabled is required');
      if (!app.isPackaged) {
        // Never mutate real OS login items from an unpackaged development session.
        return { ok: true, enabled: false };
      }
      app.setLoginItemSettings(buildLoginItemSettings(value.enabled, process.platform));
      // Settings rows treat a missing `ok` as a failed write, so the envelope
      // carries it alongside the read-back registration state.
      return { ok: true, enabled: app.getLoginItemSettings().openAtLogin };
    },
    // The friends scan dialog leases the camera for as long as it is open; the
    // voice media gate consults the lease before admitting video.
    'app:camera-lease': context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'The camera lease belongs to the main window');
      grantCameraLease(context.senderId);
      return null;
    },
    'app:camera-lease-release': context => {
      if (context.role !== 'main') throw new IpcHandlerError('FORBIDDEN_CHANNEL', 'The camera lease belongs to the main window');
      releaseCameraLease(context.senderId);
      return null;
    },
  }, 'application');
  const menuChinese = () => nativeMenuUsesChinese(kvGet('language', configRoot), edition.defaultLanguage, app.getLocale());
  const menuDiagnostics = new DesktopMenuDiagnostics({
    app, configRoot, parent: () => focusedMainWindow(), chinese: menuChinese,
    status: () => ({ engineProcesses: engine.liveProcessCount(), ...native.counts() }),
    onChanged: () => refreshMenus(), log: (kind, detail) => log.write(kind, detail),
  });
  early.add(() => menuDiagnostics.close());
  function refreshMenus(): void {
    if (!menusInitialized) return;
    const chinese = menuChinese();
    const labels = chinese
      ? { newChat: '新对话', show: '显示 Klaus', quickInput: '快速输入', mini: '迷你助手', settings: '设置', quit: '退出' }
      : { newChat: 'New Chat', show: 'Show Klaus', quickInput: 'Quick Input', mini: 'Mini', settings: 'Settings', quit: 'Quit' };
    const menuLabels = nativeMenuLabels(chinese);
    // Menu accelerators are computed from the LIVE keymap on every build, never
    // cached as constants — the live keymap is read each time. A user edit,
    // a reset, or a locale change therefore shows up in the menu immediately,
    // because every one of those paths calls refreshMenus.
    const keymapState = keymap.snapshot();
    const acceleratorFor = (commandId: string): string | undefined =>
      menuAccelerators(commandId, keymapState, keymapRegistry)[0];
    // A menu item does NOT execute the action: it forwards the command id back to
    // the renderer, which dispatches through the same handler table a keybinding
    // uses (a `run-command` payload). That keeps exactly one execution path per
    // command even though two surfaces can trigger it.
    const runCommandItem = (commandId: string): Electron.MenuItemConstructorOptions => {
      // A menu command with no label is a wiring error, so it throws rather than
      // falling back to some other command's text — it throws
      // (`Electron menu command 'x' is not defined`). A silently mislabelled menu
      // item would run one action while reading as another.
      const label = menuLabels.commands[commandId];
      if (label == null) throw new Error(`Native menu command is not labelled: ${commandId}`);
      const accelerator = commandId === 'findInThread'
        ? effectiveKeybindings(commandId, keymapState, keymapRegistry).find(key => acceleratorFor(commandId) === key || findHandoffCommand(key, platformOf(process.platform)) === 'find')
        : acceleratorFor(commandId);
      return {
        id: commandId,
        label,
        ...(accelerator == null ? {} : { accelerator }),
        click: () => runMainWindowCommand(commandId),
      };
    };
    // The macOS "Check for Updates…" app-menu item: a manual check that
    // shares the single UpdateService operation, disabled with a progress
    // label while checking/downloading, and hidden when updates are
    // unsupported (dev builds, Tauri-era installs, custom data profiles).
    const buildUpdateMenuItem = (): Electron.MenuItemConstructorOptions => {
      const status = updaterStatusForMenu[0];
      if (!status?.supported) return { label: menuLabels.update.check, enabled: false, visible: false };
      // Klaus's UpdateService has no distinct installing state: a confirmed
      // install hands off and quits, so only check/download disable the item.
      const label = status.state === 'checking' ? menuLabels.update.checking
        : status.state === 'downloading' ? menuLabels.update.downloading
        : menuLabels.update.check;
      return {
        label,
        enabled: status.state !== 'checking' && status.state !== 'downloading' && status.state !== 'installing',
        click: () => { void updater.check({ explicit: true }); },
      };
    };
    // The default File/Edit/View/Window/Help bar only makes sense on macOS, where the
    // system menu bar lives outside the window. On Windows and Linux it renders as an
    // extra row above the sidebar that duplicates nothing the UI needs, so no
    // application menu is installed there at all.
    //
    // The command items are what make the keymap visible in the menu bar: each one
    // carries the accelerator the user currently has bound, and clicking it
    // forwards the command id instead of running the action, so the menu and the
    // keyboard share one execution path.
    if (process.platform === 'darwin') {
      const owner = focusedMainWindow();
      const helpAction = (action: 'documentation' | 'whatsNew' | 'feedback') => () => {
        const target = focusedMainWindow();
        void target.webContents.executeJavaScript(`window.klausMenuHelp?.${action}()`, true)
          .catch(error => log.write('menu-help', String(error)));
      };
      Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate({
        name: app.name, labels: menuLabels,
        state: nativeMenuStates.get(owner.webContents.id) ?? INITIAL_NATIVE_MENU_STATE,
        command: runCommandItem,
        update: buildUpdateMenuItem(),
        editMenu: createOwnedEditMenu(template => Menu.buildFromTemplate(template), owner.webContents, mainWindowEditCommands(owner), command => Menu.sendActionToFirstResponder(`${command}:`), menuLabels),
        newWindow: () => { void openMainWindow().catch(error => { log.write('new-window', String(error)); dialog.showErrorBox(menuLabels.actions.newWindow, String(error)); }); },
        mini: { accelerator: keymap.globalSlotValue('toggleDesktopPet') || undefined, click: () => { void desktopPet?.toggleFromShortcut().catch(error => log.write('desktop-pet', String(error))); } },
        zoom: dispatchImageMenuZoom,
        findNavigation: direction => {
          void focusedMainWindow().webContents.executeJavaScript(`window.klausContentFindNavigation?.(${JSON.stringify(direction)})`, true)
            .catch(error => log.write('content-find-navigation', String(error)));
        },
        development: !app.isPackaged,
        support: {
          documentation: helpAction('documentation'), whatsNew: helpAction('whatsNew'), feedback: helpAction('feedback'),
          troubleshooting: () => { void menuDiagnostics.openTroubleshooting(); }, status: () => { void menuDiagnostics.showStatus(); },
          taskManager: () => { void menuDiagnostics.showTaskManager(); }, trace: () => { void menuDiagnostics.toggleTrace(); },
        },
        trace: { state: menuDiagnostics.traceState, enabled: menuDiagnostics.traceEnabled },
      })));
    } else {
      Menu.setApplicationMenu(null);
    }
    const companionShortcutRaw = (shortcuts?.state('screenCompanion')?.effective
      ?? keymap.globalSlotValue('toggleScreenCompanion'))
      || 'Alt+Space';
    const companionShortcutLabel = process.platform === 'darwin'
      ? companionShortcutRaw
          .replace(/CommandOrControl\+|CmdOrCtrl\+|Command\+|Cmd\+/gi, '⌘')
          .replace(/Control\+|Ctrl\+/gi, '⌃')
          .replace(/Option\+|Alt\+/gi, '⌥')
          .replace(/Shift\+/gi, '⇧')
      : companionShortcutRaw;
    const cuSettings = computerUse?.policy.get();
    const screenCompanionTrayLabel = chinese
      ? `唤出屏幕协作（${companionShortcutLabel}）`
      : `Summon Screen Companion (${companionShortcutLabel})`;
    tray?.setContextMenu(Menu.buildFromTemplate([
      { label: labels.newChat, click: () => { show(); sendToMainWindow(focusedMainWindow(), 'tray:new-chat'); } },
      { label: labels.show, click: show },
      { label: screenCompanionTrayLabel, click: () => { void openScreenCompanion().catch(error => log.write('screen-companion-tray', String(error))); } },
      { label: labels.mini, click: () => { void desktopPet?.toggleFromShortcut().catch(error => log.write('desktop-pet', String(error))); } },
      { label: labels.settings, click: () => { show(); sendToMainWindow(focusedMainWindow(), 'tray:open-settings'); } },
      { type: 'separator' }, { label: labels.quit, click: () => app.quit() },
    ]));
  }
  const iconPath = join(resourceRoot(), 'tray-icon.png');
  if (options.tray !== false && existsSync(iconPath)) {
    const icon = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 });
    if (process.platform === 'darwin') icon.setTemplateImage(true);
    tray = new Tray(icon);
    early.add(() => tray?.destroy());
    tray.setToolTip(edition.productName);
    tray.on('click', show);
  }
  const syncTrayState = (): void => {
    // Active Screen Companion state renders on the native floating AppKit/Metal island
    // rather than mutating a dynamic menu-bar status icon.
    computerUse?.syncNativeCompanionIsland({ voicePhase: companionVoicePhase });
    if (menusInitialized) refreshMenus();
  };
  syncTrayStateRef = syncTrayState;
  menusInitialized = true;
  refreshMenus();
  let updaterDisposeDeferred = false;
  const drainForQuit = (deferUpdaterDispose = false): Promise<void> => drainPromise ??= (async () => {
    await prototype.prepareToClose();
    await videoEditing.prepareToClose();
    await ppt.prepareToClose();
    await design.prepareToClose();
    await photoEditing.prepareToClose();
    await motionGraphics.prepareToClose();
    await equityResearch.prepareToClose();
    await novelStudio.prepareToClose();
    if (!preparingUpdate) {
      activeTurnStore.saveForQuit(resumableSessions(), restarting ? 'restart' : 'quit');
      await resumeLedger.freeze();
    }
    closing = true;
    stopResponsivenessMonitor();
    invokeLease.close();
    app.removeListener('browser-window-focus', checkPluginUpdates);
    closeNotifications();
    log.write('shutdown', 'Stopping IPC and engine ownership');
    const mobileClosing = mobile!.close();
    shortcuts?.close(); quickDelivery.close();
    petActivity?.close(); petComposer?.close();
    const petClosing = desktopPet?.shutdown();
    voicePresentation?.close();
    powerMonitor.removeListener('lock-screen', stopVoiceOnLock);
    powerMonitor.removeListener('resume', probeRemoteOnResume);
    const collaborationClosing = teamCollaboration!.close();
    const accountClosing = collaborationClosing.finally(() => usage.close()).finally(() => account.close());
    const quickClosing = quickInput.shutdown();
    stopScreenRtc();
    const voiceClosing = Promise.allSettled([quickClosing, nativeVoice?.stop(), petRealtime?.close(), chatRealtime?.close(), companionRealtime?.close()]).then(async () => { await Promise.allSettled([...petVoiceReleases]); return voice.shutdown(); });
    const questionsClosing = Promise.all([sessions.closeSideQuestions(), composerPredictions?.close()]);
    const mcpRuntimeClosing = mcpRuntime!.close();
    const cronClosing = cronRuntime!.close();
    const pairingClosing = Promise.all([wechatPairing.close(), whatsappPairing.close()]), channelsClosing = channels.close(), channelTurnsClosing = channelTurns.close();
    const acquisitionClosing = Promise.allSettled([skillMarket.close(), pluginMarketplaces.close(), officialPlugins.close(), externalImport.close(), skills.close(), plugins.close(), mcpDevice.close().finally(() => mcpBuiltins.close()), mcpDiagnostics.close(), feedback.close()]).then(async results => {
      const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'Extension acquisition did not finish closing');
    });
    worktrees.close();
    const errors: unknown[] = [];
    const ownersClosing = [
        petClosing,
        appshotRuntime?.close(),
        petActivityStore.flush(),
        mobileClosing,
        remoteThreads?.close(),
        remoteDesktop?.close(),
        workspaceDependencies.close(),
        control.close().finally(() => threadTools.close()),
        connectors!.shutdown(),
        Promise.allSettled([accountClosing, mcpRuntimeClosing]).then(async results => {
          const report = await credentials.close(2500);
          log.write('credential-shutdown', JSON.stringify(report));
          if (!report.complete) throw new Error('Credential operations did not finish before the shutdown deadline');
          const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
          if (errors.length) throw new AggregateError(errors, 'Account and MCP authorization shutdown failed');
        }), mediaGeneration!.close(), Promise.resolve().then(() => powerRuntime?.close()), Promise.resolve().then(() => files?.close()),
        collaborationClosing, git.close(), questionsClosing, cronClosing, dream!.close(), memorySnapshots!.close(), pairingClosing, channelsClosing, channelTurnsClosing, channelsClosing.then(() => discordAccess.close(), () => discordAccess.close()), permissionRules.close(), skillWatcher.close(), extensions.close(), acquisitionClosing, hooksStyles.close(), attachments.close(), mcp.close(), documents.close(), agentTasks.close(),
        cronMetadataBackfill,
        drainPendingCronCleanups(),
        computerUse!.shutdown().then(async result => {
          const picture = await pip!.shutdown();
          if (!result.complete || !picture.complete) throw new Error('Computer Use and Picture-in-Picture resources did not finish before the shutdown deadline');
        }),
        // The accepted update awaits this drain. Disposing its owner here would
        // wait for the same install operation and prevent either from finishing.
        // For normal quit with a verified download ready, pause background checks
        // and defer disposal until after the single-instance lock closes so
        // quit-time auto-install can hand off without holding open file locks.
        ...(preparingUpdate
          ? []
          : deferUpdaterDispose && !restarting && updater.hasPendingUpdateForQuit()
            ? [(() => { updaterDisposeDeferred = true; return updater.pauseForQuitInstall(); })()]
            : [updater.dispose()]),
        ssh.shutdown().then(result => { if (!result.complete) throw new Error('SSH resources did not finish before the shutdown deadline'); }),
        clipboardFiles.close(), quickClosing.then(result => { if (!result.complete) throw new Error('Quick input resources did not finish before the shutdown deadline'); }),
        voiceClosing.then(result => { if (!result.complete) throw new Error('Voice resources did not finish before the shutdown deadline'); }),
      ];
    const ownersSettled = Promise.allSettled(ownersClosing);
    try { await dynamicTools!.close(); } catch (error) { errors.push(error); }
      // Accepted host mutations may still be awaiting engine terminal replies.
      // Keep their connection alive until every owner has drained its work.
      errors.push(...(await ownersSettled).flatMap(result => result.status === 'rejected' ? [result.reason] : []));
      const results = await Promise.allSettled([
        sessions.shutdown(), browserMcp.shutdown(), native.shutdown(), digram.shutdown(), model3d.shutdown(),
      ]);
      errors.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason] : []));
      for (const error of errors) log.write('shutdown-error', String(error));
      const nativeResult = results[2];
      if (nativeResult?.status === 'fulfilled') {
        log.write('native-shutdown', JSON.stringify(nativeResult.value));
        if (!nativeResult.value.complete) errors.push(new Error('Native resources did not finish before the shutdown deadline'));
      }
    if (errors.length) throw new AggregateError(errors, 'Application resources did not finish closing');
  })().catch(error => {
    if (!closing) {
      prototype.abortClosePreparation();
      videoEditing.abortClosePreparation();
      ppt.abortClosePreparation();
      design.abortClosePreparation();
      photoEditing.abortClosePreparation();
      motionGraphics.abortClosePreparation();
      equityResearch.abortClosePreparation();
      novelStudio.abortClosePreparation();
      preparingUpdate = false;
      activeTurnStore.unfreeze(resumableSessions());
      resumeLedger.unfreeze();
      resumeLedger.set(resumableSessions());
      drainPromise = undefined;
    }
    throw error;
  });
  confirmBeforeInstall = async (version: string, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted) return false;
    const activeLocalSessions = state.runningSessions().filter(id => !id.startsWith('__') && !id.startsWith('channel-'));
    const activeCronCount = cronRuntime?.runningCount() ?? 0;
    const activeSessionSet = new Set(activeLocalSessions);
    for (const sessionId of cronRuntime?.runningSessionIds() ?? []) {
      if (!sessionId.startsWith('__') && !sessionId.startsWith('channel-')) activeSessionSet.add(sessionId);
    }
    const activeSessionCount = Math.max(activeSessionSet.size, activeCronCount);
    if (activeSessionCount === 0 && activeCronCount === 0) return true;
    show();
    const targetWindow = focusedMainWindow();
    if (!targetWindow || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) return false;
    if (targetWindow.isMinimized()) targetWindow.restore();
    targetWindow.focus();
    const prompt = {
      version,
      activeSessionCount,
      ...(activeCronCount > 0 ? { activeCronCount } : {}),
    };
    const waitController = new AbortController();
    const abortWait = (): void => { waitController.abort(); };
    signal.addEventListener('abort', abortWait, { once: true });
    const { requestId, confirmed } = updateInstallConfirmations.request(prompt, signal);
    const cancelForWindowLoss = (): void => {
      waitController.abort();
      updateInstallConfirmations.cancel(requestId);
    };
    const cancelForReload = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) cancelForWindowLoss();
    };
    targetWindow.once('closed', cancelForWindowLoss);
    targetWindow.webContents.once('destroyed', cancelForWindowLoss);
    targetWindow.webContents.once('render-process-gone', cancelForWindowLoss);
    targetWindow.webContents.on('did-start-navigation', cancelForReload);
    try {
      await subscriptions.wait(targetWindow.webContents.id, 'updater:confirm-install', waitController.signal);
      if (signal.aborted || waitController.signal.aborted || targetWindow.isDestroyed() || targetWindow.webContents.isDestroyed()) {
        updateInstallConfirmations.cancel(requestId);
        return false;
      }
      sendToMainWindow(targetWindow, 'updater:confirm-install', { requestId, ...prompt });
      return await confirmed;
    } catch {
      updateInstallConfirmations.cancel(requestId);
      return false;
    } finally {
      signal.removeEventListener('abort', abortWait);
      if (!targetWindow.isDestroyed()) {
        targetWindow.removeListener('closed', cancelForWindowLoss);
        if (!targetWindow.webContents.isDestroyed()) {
          targetWindow.webContents.removeListener('destroyed', cancelForWindowLoss);
          targetWindow.webContents.removeListener('render-process-gone', cancelForWindowLoss);
          targetWindow.webContents.removeListener('did-start-navigation', cancelForReload);
        }
      }
    }
  };
  clearAbortedInstallState = () => {
    preparingUpdate = false;
    cronRuntime?.resumeScheduling();
    quitState.reset();
    const running = resumableSessions();
    activeTurnStore.clearAfterAbort(running);
    resumeLedger.unfreeze();
    resumeLedger.set(running);
  };
  let updateDrainPromise: Promise<void> | undefined;
  const prepareUpdate = (): Promise<void> => {
    if (shutdownPromise || (closing && !preparingUpdate)) return Promise.reject(new Error('The application is already shutting down'));
    return updateDrainPromise ??= (async () => {
      preparingUpdate = true;
      quitState.allowQuitTemporarily({ allowWithoutPrompt: true, skipDrainBeforeQuit: true });
      await waitForCronBeforeUpdate(cronRuntime, {
        graceMs: DEFAULT_UPDATE_CRON_GRACE_MS,
        log: message => log.write('updater-cron-grace', message),
      });
      const running = resumableSessions();
      activeTurnStore.saveForInstall(running);
      await resumeLedger.freeze();

      const projectRoots = (() => {
        const roots = object(workspaces.projectsList())?.roots;
        if (!Array.isArray(roots)) return [];
        return roots.flatMap(entry => {
          const path = object(entry)?.path;
          return typeof path === 'string' && path.trim() ? [path] : [];
        });
      })();

      await Promise.allSettled([
        withShutdownDeadline(
          () => Promise.allSettled([
            prototype.prepareToClose(),
            videoEditing.prepareToClose(),
            ppt.prepareToClose(),
            design.prepareToClose(),
            photoEditing.prepareToClose(),
            motionGraphics.prepareToClose(),
            equityResearch.prepareToClose(),
            novelStudio.prepareToClose(),
          ]),
          DEFAULT_UPDATE_EDITOR_FLUSH_MS,
          error => log.write('updater-editor-flush', String(error)),
        ),
        stopWindowsGitFsMonitors(projectRoots, {
          log: message => log.write('updater-git-fsmonitor', message),
        }),
      ]);

      closing = true;
      stopResponsivenessMonitor();
      invokeLease.close();
      app.removeListener('browser-window-focus', checkPluginUpdates);
      displayMetrics.dispose();
      closeNotifications();
      shortcuts?.close();
      quickDelivery.close();
      petActivity?.close();
      petComposer?.close();
      voicePresentation?.close();
      powerMonitor.removeListener('lock-screen', stopVoiceOnLock);
      powerMonitor.removeListener('resume', probeRemoteOnResume);
      worktrees.close();
      log.write('updater-fast-drain', 'Releasing engine, database, and native locks for update handoff');

      const drainOutcome = await withShutdownDeadline(async () => {
        await runOrderedUpdateDrain({
          engineOwners: [
            () => cronRuntime?.close(),
            () => dynamicTools?.close(),
          ],
          shutdownSessions: () => sessions.shutdown(),
          shutdownEngineFallback: () => engine.shutdownAll(),
          independentOwners: [
            () => native.shutdown(),
            () => credentials.close(1_500),
            () => mobile?.close(),
            () => remoteDesktop?.close(),
            () => mcpRuntime?.close(),
            () => browserMcp?.shutdown(),
            () => ssh.shutdown(),
            () => computerUse?.shutdown(),
            () => pip?.shutdown(),
            () => digram?.shutdown(),
            () => model3d?.shutdown(),
            () => channels.close(),
            () => channelTurns.close(),
            () => petActivityStore.flush(),
            () => desktopPet?.shutdown(),
          ],
          onError: error => log.write('updater-fast-drain-error', String(error)),
        });
      }, DEFAULT_UPDATE_DRAIN_DEADLINE_MS, error => log.write('updater-fast-drain-error', String(error)));

      if (!drainOutcome.completed) {
        log.write('updater-fast-drain', `Core shutdown hit ${DEFAULT_UPDATE_DRAIN_DEADLINE_MS}ms ceiling; proceeding to update handoff`);
      }
      await options.beforeUpdateHandoff?.();
      armProcessExitWatchdog(DEFAULT_FORCED_EXIT_MS, {
        nativeArm: delayMs => native.addon.armTerminateCurrentProcess?.(delayMs) ?? false,
        fallbackExit: code => app.exit(code),
        log: message => log.write('updater-watchdog', message),
      });
    })().catch(error => {
      if (!closing) {
        clearAbortedInstallState?.();
        updateDrainPromise = undefined;
      }
      throw error;
    });
  };
  const shutdown = (shutdownOptions?: { deferUpdaterDispose?: boolean }): Promise<void> => shutdownPromise ??= (async () => {
    const errors: unknown[] = [];
    const deferUpdater = shutdownOptions?.deferUpdaterDispose === true;
    try { await drainForQuit(deferUpdater); } catch (error) { if (!closing) { shutdownPromise = undefined; throw error; } errors.push(error); }
    const finalizers = [
        () => (updaterDisposeDeferred ? Promise.resolve() : updater.dispose()),
        () => displayMetrics.dispose(),
        () => delivery.close(), () => ipcMain.removeListener(HOST_CHANNELS.deliveryAck, acknowledge),
        () => subscriptions.close(), () => ipcMain.removeListener(HOST_CHANNELS.listenerState, listenerState),
        () => prototype.dispose(true), () => videoEditing.dispose(true), () => ppt.dispose(true), () => design.dispose(true), () => photoEditing.dispose(true), () => motionGraphics.dispose(true), () => equityResearch.dispose(true), () => novelStudio.dispose(true),
        () => menuDiagnostics.close(),
        () => nativeContentFind.close(),
        () => Promise.all([...canvasByWindow.values()].map(service => service.dispose())), () => browser.dispose(), () => chat.close(), () => tray?.destroy(), closePreviews,
        () => media.close(), () => protocol.unhandle(MEDIA_SCHEME), () => protocol.unhandle('klaus-pet'),
        () => { for (const owner of mainWindows.values()) if (!owner.isDestroyed()) owner.destroy(); },
        () => served.close(), () => cursorLog.close(), () => log.close(), () => invokeLease.dispose(),
      ];
      for (const finish of finalizers) { try { await finish(); } catch (error) { errors.push(error); } }
    if (errors.length) throw new AggregateError(errors, 'Application cleanup did not complete');
  })();
  const finishDeferredUpdaterQuit = async (quitOptions?: { install?: boolean }): Promise<void> => {
    if (!updaterDisposeDeferred) return;
    updaterDisposeDeferred = false;
    try {
      if (quitOptions?.install !== false && !restarting) {
        await updater.installOnQuit();
      }
    } finally {
      await updater.dispose();
    }
  };
  fullShutdown = shutdown;
  await mobile.startFromSettings();
  await browserPreferences.initialize();
  // A packaged app provisions only the official plugins its build bundled. A
  // development launch may point KLAUS_OFFICIAL_PLUGINS_DIR at a marketplace
  // checkout (`<dir>/plugins/<name>`) to exercise the same offline install.
  const developmentOfficialPlugins = !app.isPackaged ? process.env.KLAUS_OFFICIAL_PLUGINS_DIR?.trim() : undefined;
  const bundledPrototype = [
    ...resourceDirs.map(directory => join(directory, 'plugins-official', 'prototype-studio')),
    ...(developmentOfficialPlugins ? [resolve(developmentOfficialPlugins, 'plugins', 'prototype-studio')] : []),
  ].find(path => existsSync(join(path, 'runtime', 'dist', 'runtime-manifest.json')));
  if (bundledPrototype) await plugins.ensureBundledOfficial('prototype-studio', bundledPrototype);
  const bundledPhotoEditing = [
    ...resourceDirs.map(directory => join(directory, 'plugins-official', 'photo-editing')),
    ...(developmentOfficialPlugins ? [resolve(developmentOfficialPlugins, 'plugins', 'photo-editing')] : []),
  ].find(path => existsSync(join(path, 'runtime', 'dist', 'runtime-manifest.json')));
  if (bundledPhotoEditing) await plugins.ensureBundledOfficial('photo-editing', bundledPhotoEditing);
  const bundledMotionGraphics = [
    ...resourceDirs.map(directory => join(directory, 'plugins-official', 'motion-graphics')),
    ...(developmentOfficialPlugins ? [resolve(developmentOfficialPlugins, 'plugins', 'motion-graphics')] : []),
  ].find(path => existsSync(join(path, 'runtime', 'dist', 'runtime-manifest.json')));
  if (bundledMotionGraphics) await plugins.ensureBundledOfficial('motion-graphics', bundledMotionGraphics);
  const bundledEquityResearch = [
    ...resourceDirs.map(directory => join(directory, 'plugins-official', 'equity-research')),
    ...(developmentOfficialPlugins ? [resolve(developmentOfficialPlugins, 'plugins', 'equity-research')] : []),
  ].find(path => existsSync(join(path, 'runtime', 'dist', 'runtime-manifest.json')));
  if (bundledEquityResearch) await plugins.ensureBundledOfficial('equity-research', bundledEquityResearch);
  const bundledNovelStudio = [
    ...resourceDirs.map(directory => join(directory, 'plugins-official', 'novel-studio')),
    ...(developmentOfficialPlugins ? [resolve(developmentOfficialPlugins, 'plugins', 'novel-studio')] : []),
  ].find(path => existsSync(join(path, 'runtime', 'dist', 'runtime-manifest.json')));
  if (bundledNovelStudio) await plugins.ensureBundledOfficial('novel-studio', bundledNovelStudio);
  await refreshDigramEnabled();
  // Discover catalog changes in the background while retaining cached content offline.
  pluginMarketplaces.startUpdateChecks();
  app.on('browser-window-focus', checkPluginUpdates);
  log.write('legacy-ui-state', JSON.stringify(stageLegacyUiState(configRoot, homedir(), process.platform)));
  const initialAuth = object(klausAuthStatus(configRoot));
  if (initialAuth?.loggedIn !== true && initialAuth?.guest !== true) setLoginWindow(true);
  await window.loadURL(appUrl('index.html'));
  await appshotRuntime.initialize();
  void notificationAuthorization.ensure();
  if (!options.notificationFixture) void nativeNotifications.restore();
  cronMetadataBackfill = backfillCronAutomationSessionMetadata(cronStore, sessions, message => log.write('cron', message))
    .then(() => undefined)
    .catch(error => { log.write('cron', `automation metadata backfill failed: ${String(error)}`); });
  cronRuntime.start();
  bots?.startBackgroundServices();
  updater.start();
  recoveryCoordinator = new StartupRecoveryCoordinator({
    activeTurnStore,
    resumeLedger,
    readSummary: sessionId => sessions.threadRow(sessionId),
    readHistory: sessionId => sessions.historyPage(sessionId, { limit: 10, itemsView: 'notLoaded' }),
    activateHistory: sessionId => sessions.history(sessionId),
    continueTurn: sessionId => sessions.continueTurn(sessionId),
    // Scheduled runs interrupted by a restart are marked failed by CronRuntime.start()
    // and must wait for their next slot instead of appearing in the recovery prompt.
    isRecoverable: sessionId => (
      !sessionId.startsWith('__')
      && !sessionId.startsWith('channel-')
      && !cronRuntime?.wasInterruptedAtStartup(sessionId)
      && !bots?.isCatalogHiddenSession(sessionId)
      && !sessions.isSideTask(sessionId)
      && !retiredPrivateSessions.isPrivateThread(sessionId)
    ),
    isWorking: sessionId => state.isWorking(sessionId),
    isBotSession: sessionId => bots?.isBotOwnedSession(sessionId) === true,
    onChanged: snapshot => emit('session:recovery-state', snapshot as unknown as Json),
    onPendingResolved: (sessionId, disposition) => {
      if (disposition === 'resumed' || disposition === 'paused') {
        bots?.flushHeldWakeupsForSession(sessionId);
      }
    },
    log: (kind, message) => log.write(kind, message),
  });
  // Restart recovery: scan interrupted local sessions from the past 24 hours
  // read-only and surface a confirmation prompt instead of silently resuming.
  const resumeRecoveryImmediate = setImmediate(() => {
    if (closing) return;
    void recoveryCoordinator!.scanStartup(startupTurnCandidates.records)
      .then(pending => {
        if (pending.length) log.write('resume-recovery', `awaiting confirmation for ${pending.length} session(s)`);
      })
      .finally(() => {
        if (!closing) {
          bots?.reconcileInterruptedWorkersOnStartup({
            shouldDeferWakeup: sessionId => recoveryCoordinator?.hasPending(sessionId) === true,
          });
        }
      });
  });
  early.add(() => clearImmediate(resumeRecoveryImmediate));
  const systemPathOpener = createSystemPathOpener({
    show,
    folder: directory => {
      workspaces.projectsAdd({ path: directory });
      show();
      void deliverToFocusedMain('deep-link:open-folder', { directory }, notificationNavigation.signal)
        .catch(() => { if (!closing) log.write('open-file', 'The folder open action could not be delivered to the main window'); });
    },
    files: files => {
      void deliverToFocusedMain('deep-link:open-files', { files }, notificationNavigation.signal)
        .catch(() => { if (!closing) log.write('open-file', 'The file open action could not be delivered to the main window'); });
    },
    onError: error => log.write('open-file', error instanceof Error ? error.message : String(error)),
  });
  early.add(systemPathOpener.dispose);
  // A parked daemon may replay a wake during authentication. Wait until
  // the native panel, voice lease and session manager can accept it.
  const allowInteractivePreview = process.env.KLAUS_TEST !== '1' || process.env.KLAUS_DEV_LAUNCH === '1';
  if (process.platform === 'darwin' && allowInteractivePreview && !process.env.VITEST) {
    syncCompanionHotkey = () => {
      if (!computerUse || closing) return;
      const hotkey = keymap.globalSlotValue('toggleScreenCompanion');
      const enabled = computerUse.policy.get().companionEnabled && hotkey && hotkey !== 'off';
      const change = enabled ? computerUse.startHotkeyDaemon({ hotkey }) : computerUse.stopHotkeyDaemon();
      void change.catch(error => log.write('hotkey-daemon', String(error)));
    };
    syncCompanionHotkey();
  }
  const startHidden = options.show === false || shouldStartHidden(app, process.argv);
  if (!startHidden) show();
  if (options.show !== false && allowInteractivePreview) {
    const prewarmQuickInputTimer = setTimeout(() => {
      if (closing || computerUse?.policy.get().companionEnabled === false || quickInput.isNativePanelAvailable()) return;
      void quickInput.prewarmWindow().catch(error => log.write('quick-input-prewarm', String(error)));
    }, 3_000);
    prewarmQuickInputTimer.unref?.();
    early.add(() => clearTimeout(prewarmQuickInputTimer));
  }
  void channels.startConfigured().then(results => { for (const result of results) if (result.ok !== true) log.write('channel-startup', JSON.stringify(result)); }).catch(error => log.write('channel-startup', String(error)));
  log.write('ready', JSON.stringify({ version: app.getVersion(), node: process.versions.node, electron: process.versions.electron, implementedChannels: registry.size() }));
  return {
    window, registry, sessions, engine, browser, canvas, prototype, videoEditing, ppt, design, photoEditing, motionGraphics, equityResearch, novelStudio, digram, model3d, nativeCounts: native.counts,
    show, openMainWindow, reopenClosedTarget, closedWindowStore, focusedMainWindow, runMainWindowCommand, showQuickInput, deliver: (id, channel, value) => delivery.deliver(id, channel, value),
    openDeepLink: url => {
      const action = parseDeepLink(url, edition.protocol);
      if (!action) return;
      show();
      if (action.kind === 'friend') {
        // The friends page island mounts on first show; wait for it to be
        // listening before handing over the scanned-or-clicked invite.
        void deliverToFocusedMain('deep-link:friend-invite', { email: action.email }, notificationNavigation.signal)
          .catch(() => { if (!closing) log.write('deep-link', 'The friend invite link could not be delivered to the main window'); });
        return;
      }
      if (action.kind === 'open') sendToMainWindow(focusedMainWindow(), 'deep-link:open-session', { sessionId: action.sessionId });
      else if (action.kind === 'issue') {
        void deliverToFocusedMain('deep-link:open-team-issue', { projectId: action.projectId, issueId: action.issueId }, notificationNavigation.signal)
          .catch(() => { if (!closing) log.write('deep-link', 'The Issue link could not be delivered to the main window'); });
      }
      else sendToMainWindow(focusedMainWindow(), action.kind === 'new' ? 'tray:new-chat' : 'tray:open-settings');
    },
    openSystemPaths: systemPathOpener.open,
    shutdown, prepareUpdate, finishDeferredUpdaterQuit,
  };
  } catch (error) {
    invokeLease.close();
    try { await (fullShutdown ? fullShutdown() : early.close()); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Application startup failed and cleanup was incomplete'); }
    throw error;
  }
}
