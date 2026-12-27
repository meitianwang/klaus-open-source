import { app, nativeImage, type BrowserWindow } from 'electron';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { petAppshot } from '../pets/appshot';
import type { Json } from '../ipc/contract';
import type { ChannelRegistry } from '../ipc/registry';
import { registerComputerUseSettingsHandlers } from '../ipc/handlers/computer-use';
import { registerRecordingHandlers } from '../ipc/handlers/recording';
import { NativeComputerUse, type ComputerUseHelperCommand } from '../native/computer-use';
import { ComputerUseAudioRecorder } from '../services/computer-use/audio';
import { ComputerUsePolicyService, computerUseSafetyForbidden } from '../services/computer-use/policy';
import { ComputerUseAppDetails } from '../services/computer-use/app-details';
import { ManagedComputerUsePolicyReader } from '../services/computer-use/managed-policy';
import { ComputerUseTelemetry, COMPUTER_USE_TELEMETRY_EVENTS } from '../services/computer-use/telemetry';
import type { ComputerUseTaskScope } from '../services/computer-use/policy';
import type { ComputerUseBackend } from '../services/computer-use/types';
import { ComputerUseConnector, ESCAPE_STOP_MESSAGES, LOCK_PAUSE_MESSAGES } from '../services/computer-use/connector';
import { ComputerUseActionLedger, type ComputerUseUndoResult } from '../services/computer-use/action-ledger';
import {
  ComputerUseFastTrack,
  type CustomModelCapabilityRow,
  type FastTrackCompleteTextRequest,
  type FastTrackCompleteTextResponse,
} from '../services/computer-use/fast-track';
import {
  ComputerUseQuotaGuard,
  hasSameSourceAlternateAccountInSnapshot,
  type QuotaGuardNoticeEvent,
  type QuotaGuardPromptEvent,
} from '../services/computer-use/quota-guard';
import { ComputerUseEscapeWatcher } from '../services/computer-use/escape-watch';
import {
  FastCommandPretranscriptionDeduplicator,
  fastCommandFeedback,
  matchFastCommand,
  matchPretranscriptionFastCommand,
  type FastCommandResult,
} from '../services/computer-use/fast-commands';
import { ComputerUseLockedUseWatcher } from '../services/computer-use/locked-use-watch';
import { ScreenGuideService } from '../services/computer-use/screen-guide';
import { ComputerUseUserYieldWatcher } from '../services/computer-use/user-yield-watch';
import { storeBytes } from '../services/media';
import { HostMcpServer, type HostMcpCallContext } from '../services/mcp/host-server';
import { RecordingConnector, RECORDING_TOOLS } from '../services/recording/connector';
import type { RecordingCommand } from '../services/recording/helper';
import { RecordingService, type RecordingEnded } from '../services/recording/service';
import type { PipService } from '../services/pip';
import { RecorderPanel } from './recorder-panel';
import { ComputerUseOverlay } from './computer-use-overlay';
import { ComputerUseYieldBar } from './computer-use-yield-bar';
import { ScreenGuideOverlay } from './screen-guide-overlay';
import { bundleIconPathFromRoot, icnsIconDataUrl } from '../browser/site-open';

export interface ComputerUseRuntimeDependencies {
  configRoot: string;
  command?: ComputerUseHelperCommand;
  recordingCommand?: RecordingCommand;
  currentTurn(sessionId: string): string | undefined;
  pip(): PipService | undefined;
  enabledChanged(signal: AbortSignal): Promise<void>;
  createRecorderWindow(): BrowserWindow;
  registerRecorderOwner(window: BrowserWindow): void;
  unregisterRecorderOwner(id: number): void;
  recordingEnded(value: RecordingEnded): Promise<void>;
  /** Resolved UI language for the in-use banner; a `zh` prefix reads the zh copy. */
  language?(): string;
  /** A Computer Use question died without a user answer; the card must close. */
  onElicitationCancelled?(sessionId: string, requestId: string): void;
  log(kind: string, message: string): void;
  taskScope?(sessionId: string): ComputerUseTaskScope | undefined;
  /** Undefined when Computer Use is allowed; otherwise the reason it is refused. */
  computerUseRefusal?(sessionId: string): string | undefined;
  /** Fires whenever active control, guide visibility, or soft-pause state changes. */
  onControlStateChange?(): void;
  /** Resolve the active session's model and vision capability for adaptive routing. */
  activeModelCapabilities?(sessionId: string): { source: string; modelId: string; supportsVision: boolean } | undefined;
  /** Optional override for read-only same-source alternate account availability checks. */
  hasSameSourceAlternateAccount?(source: string, rawUsage?: Json): Promise<boolean> | boolean;
  /** Read-only usage snapshot query across supported model sources. */
  queryUsage?(sessionId: string, options: { source: string; force?: boolean }): Promise<Json>;
  /** Configured custom model list for vision capability inspection. */
  customModels?(): Promise<readonly CustomModelCapabilityRow[]> | readonly CustomModelCapabilityRow[];
  /** Mute/unmute active voice call microphone when quota guard pauses control. */
  muteVoiceMicrophone?(sessionId: string): Promise<boolean> | boolean;
  unmuteVoiceMicrophone?(sessionId: string): Promise<boolean> | boolean;
  /** Switch a session's active model when explicitly approved or via enabled fallback queue. */
  switchSessionModel?(sessionId: string, modelRef: string): Promise<boolean> | boolean;
  /** Push quota guard notices/prompts/resolutions to renderer windows. */
  onQuotaGuardEvent?(event:
    | { kind: 'notice'; notice: QuotaGuardNoticeEvent }
    | { kind: 'prompt'; prompt: QuotaGuardPromptEvent }
    | { kind: 'resolved'; promptId: string; decision: string; targetModel?: string }): void;
  /** Host text completion hook for zero-engine-change fast-track AX screening. */
  completeText?(request: FastTrackCompleteTextRequest): Promise<FastTrackCompleteTextResponse>;
  cancelTextCompletion?(operationId: string): Promise<void> | void;
}
interface Owner { retiring: boolean; closing?: Promise<void> }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Computer tools, approval transport and recording share one authenticated task owner. */
export async function createComputerUseRuntime(registry: ChannelRegistry, deps: ComputerUseRuntimeDependencies) {
  const native: NativeComputerUse = new NativeComputerUse({ command: deps.command, autoUnlockEnabled: (): boolean => policy.autoUnlockEnabled() });
  // The native queue applies auto-unlock when an input job actually enters. A
  // separate task backend keeps that decision permanently false for friend work.
  const restrictedNative = new NativeComputerUse({ command: deps.command, autoUnlockEnabled: () => false });
  const metadataNative = new NativeComputerUse({ command: deps.command, autoUnlockEnabled: () => false });
  await Promise.all([native.initialize(), restrictedNative.initialize(), metadataNative.initialize()]);
  const backend: ComputerUseBackend = {
    availability: () => native.availability(),
    request: (request, signal) => {
      const { friendTaskRestricted, ...args } = request.args;
      return (friendTaskRestricted === true ? restrictedNative : native).request({ ...request, args }, signal);
    },
    close: async deadlineMs => {
      const results = await Promise.allSettled([native.close(deadlineMs), restrictedNative.close(deadlineMs), metadataNative.close(deadlineMs)]);
      return { complete: results.every(result => result.status === 'fulfilled' && result.value.complete) };
    },
  };
  const owners = new Map<string, Owner>(), turns = new Map<string, string>(), background = new Set<Promise<unknown>>();
  let closing = false, shutdownFlight: Promise<{ complete: boolean }> | undefined;
  // The local usage ledger and the admin-provisioned enterprise policy are both
  // data on disk; neither contacts a network.
  const telemetry = new ComputerUseTelemetry(deps.configRoot, { log: message => deps.log('computer-use-telemetry', message) });
  const actionLedger = new ComputerUseActionLedger(deps.configRoot, { log: message => deps.log('computer-use-ledger', message) });
  const fastTrack = deps.completeText
    ? new ComputerUseFastTrack({
        configRoot: deps.configRoot,
        completeText: deps.completeText,
        cancelTextCompletion: deps.cancelTextCompletion,
        log: message => deps.log('computer-use-fast-track', message),
      })
    : undefined;
  const managedPolicy = new ManagedComputerUsePolicyReader();
  let serverLaunchRecorded = false;
  const policy: ComputerUsePolicyService = new ComputerUsePolicyService({ configRoot: deps.configRoot, availability: () => backend.availability(),
    loginPassword: native.loginPassword, taskScope: deps.taskScope, managedPolicy: () => managedPolicy.read(), telemetry,
    enabledChanged: async (enabled, signal) => {
      if (!enabled) await Promise.all([...owners.keys()].filter(id => policy.taskScope(id) === undefined).map(releaseSession));
      signal.throwIfAborted(); await deps.enabledChanged(signal);
    },
  });
  const panel = new RecorderPanel({ createWindow: deps.createRecorderWindow, registerOwner: deps.registerRecorderOwner,
    unregisterOwner: deps.unregisterRecorderOwner, log: message => deps.log('recorder-panel', message) });
  const recording = new RecordingService({ recordingsRoot: join(deps.configRoot, 'computer-use-recordings'), command: deps.recordingCommand,
    policy: () => ({ blockedApps: policy.get().deniedApps }),
    showPanel: state => panel.show(state), closePanel: id => panel.close(id), ended: deps.recordingEnded,
    log: message => deps.log('recording', message),
  });
  panel.bind(recording);
  const recordingConnector = new RecordingConnector(recording);
  const audio = new ComputerUseAudioRecorder({ command: deps.command, root: join(deps.configRoot, 'computer-use-audio'),
    available: () => native.audioAvailable(), log: message => deps.log('computer-use-audio', message) });
  const screenGuideOverlay = new ScreenGuideOverlay({
    log: message => deps.log('screen-guide-overlay', message),
    onDisplayTopologyChanged: () => { screenGuide.clearAll(); },
  });
  const screenGuide = new ScreenGuideService({
    displays: () => screenGuideOverlay.displays(),
    convertPoint: (point, space) => screenGuideOverlay.convertPoint(point, space),
    onChange: (annotations, nowMs) => {
      screenGuideOverlay.render(annotations, nowMs);
      deps.onControlStateChange?.();
    },
  });
  const connector = new ComputerUseConnector({ policy, backend,
    screenGuide,
    screenGuideCoordinateSpace: process.platform === 'win32' ? 'physical' : 'logical',
    // The full-desktop surface stitches every visible display and drives global
    // input; only the Windows native helper implements it.
    desktopAvailable: process.platform === 'win32',
    escapeStopMessage: process.platform === 'win32' ? ESCAPE_STOP_MESSAGES.windows : ESCAPE_STOP_MESSAGES.macos,
    currentModelCapabilities: deps.activeModelCapabilities,
    fastTrack,
    onLedgerEntry: entry => { actionLedger.record(entry); },
    onAutoUnlocked: (sessionId, turnId) => {
      // The screen just went from locked to unlocked by automation: guard it with
      // the re-lock watch (higher priority than unlocked user-yield) and face
      // the banner at every display for this turn.
      void userYieldWatcher.stop();
      lockedUseWatcher.ensure(sessionId, turnId);
      if (overlayOwner === sessionId) overlay.setAllDisplays(true);
    },
    refusal: sessionId => deps.computerUseRefusal?.(sessionId),
    saveScreenshot: (data, mime) => storeBytes(Buffer.from(data, 'base64'), mime, deps.configRoot),
    audio: { start: (id, ms, signal) => audio.start(id, ms, signal), stop: (id, signal) => audio.stop(id, signal) },
    beginOperation: id => deps.pip()?.beginOperation(id),
    approvedWindow: async (id, epoch, surface, signal) => {
      signal.throwIfAborted(); if (typeof epoch === 'number') deps.pip()?.approvedWindow(id, epoch, surface);
    },
    guardInteraction: async (_id, signal) => {
      signal.throwIfAborted();
      const state = recording.status();
      if (state.recording === true || state.state === 'approving' || state.state === 'starting') throw new Error('Computer input is paused while the user records a demonstration');
    },
  });
  const overlay = new ComputerUseOverlay({ language: () => deps.language?.(), log: message => deps.log('computer-use-overlay', message) });
  // The banner belongs to the session whose call armed it, independent of whether the
  // escape watch itself could arm; that session's turn end or release hides it.
  let overlayOwner: string | undefined;
  let overlayTurn: string | undefined;
  let yieldBarOwner: { sessionId: string; turnId: string } | undefined;
  const resolvedLanguage = (): 'zh' | 'en' => {
    const lang = deps.language?.();
    return typeof lang === 'string' && lang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  };
  const hideOverlayFor = (id: string): void => {
    let changed = false;
    if (overlayOwner === id) { overlayOwner = undefined; overlayTurn = undefined; overlay.hide(); changed = true; }
    if (yieldBarOwner?.sessionId === id) { yieldBarOwner = undefined; yieldBar.hide(); changed = true; }
    if (changed) deps.onControlStateChange?.();
  };
  const resolveActiveControlSession = (requested?: string): string | undefined => {
    if (requested && owners.has(requested)) return requested;
    if (yieldBarOwner?.sessionId) return yieldBarOwner.sessionId;
    if (overlayOwner) return overlayOwner;
    const activeGuides = screenGuide.list();
    return activeGuides[0]?.sessionId;
  };
  const pauseActiveControl = (
    sessionId: string,
    turnId: string,
    source: 'mouse' | 'keyboard' | 'wheel' | 'command',
    message?: string,
  ): boolean => {
    if (lockedUseWatcher.watching || connector.turnStopped(sessionId, turnId)) return false;
    const paused = connector.pauseTurn(sessionId, turnId, source, message);
    if (!paused) return false;
    void userYieldWatcher.stop();
    overlay.hide();
    yieldBarOwner = { sessionId, turnId };
    yieldBar.show();
    deps.onControlStateChange?.();
    return true;
  };
  const quotaGuard = new ComputerUseQuotaGuard({
    policy: () => policy.quotaGuardSnapshot(),
    activeModel: sessionId => deps.activeModelCapabilities?.(sessionId),
    queryUsage: (sessionId, options) => deps.queryUsage ? deps.queryUsage(sessionId, options) : Promise.resolve({}),
    customModels: deps.customModels,
    hasSameSourceAlternateAccount: async (source, rawUsage) => {
      if (deps.hasSameSourceAlternateAccount) {
        return deps.hasSameSourceAlternateAccount(source, rawUsage);
      }
      if (rawUsage !== undefined) {
        return hasSameSourceAlternateAccountInSnapshot(rawUsage);
      }
      if (!deps.queryUsage) return false;
      const activeSession = resolveActiveControlSession();
      if (!activeSession) return false;
      try {
        const snapshot = await deps.queryUsage(activeSession, { source });
        return hasSameSourceAlternateAccountInSnapshot(snapshot);
      } catch {
        return false;
      }
    },
    pauseControl: (sessionId, turnId, message) => {
      const targetTurn = turnId ?? turns.get(sessionId) ?? connector.activeControlSummary(sessionId)?.turnId;
      if (targetTurn) {
        pauseActiveControl(sessionId, targetTurn, 'command', message);
      }
      actionLedger.record({
        sessionId,
        turnId: targetTurn ?? '',
        toolName: 'quota_guard_pause',
        actionKind: 'system',
        targetSummary: message,
        durationMs: 0,
        status: 'paused',
        undoHint: 'none',
      });
    },
    resumeControl: sessionId => {
      resumeActiveControl(sessionId);
    },
    stopControl: sessionId => {
      stopActiveControl(sessionId);
    },
    muteMicrophone: deps.muteVoiceMicrophone,
    unmuteMicrophone: deps.unmuteVoiceMicrophone,
    switchSessionModel: deps.switchSessionModel,
    onNotice: notice => {
      deps.onQuotaGuardEvent?.({ kind: 'notice', notice });
    },
    onPrompt: prompt => {
      deps.onQuotaGuardEvent?.({ kind: 'prompt', prompt });
    },
    onPromptResolved: (promptId, decision, targetModel) => {
      deps.onQuotaGuardEvent?.({ kind: 'resolved', promptId, decision, ...(targetModel ? { targetModel } : {}) });
    },
    onAuditSwitch: entry => {
      actionLedger.record({
        sessionId: entry.sessionId,
        turnId: entry.turnId ?? '',
        toolName: 'quota_guard_switch',
        actionKind: 'system',
        targetSummary: `${entry.fromRef} -> ${entry.toRef} (${entry.automatic ? 'auto' : 'approved'})`,
        durationMs: 0,
        status: 'completed',
        undoHint: 'none',
      });
    },
    log: message => deps.log('computer-use-quota-guard', message),
  });
  const undoLedgerEntry = async (entryId: string): Promise<ComputerUseUndoResult> => {
    const entry = actionLedger.find(entryId);
    if (!entry) {
      return { ok: false, kind: 'not_found', message: 'Ledger entry was not found.' };
    }
    if (entry.undoHint === 'clear_guide') {
      const cleared = entry.sessionId ? screenGuide.clearSession(entry.sessionId) : screenGuide.clearAll();
      return {
        ok: true,
        kind: 'clear_guide',
        message: cleared > 0 ? 'Cleared active screen guide overlays.' : 'No active screen guides remained to clear.',
      };
    }
    if (entry.undoHint === 'restore_focus') {
      if (!entry.previousFocusApp) {
        return { ok: false, kind: 'restore_focus', message: 'No previous application window was recorded.' };
      }
      const restored = await connector.restoreFocus(entry.sessionId, entry.previousFocusApp);
      return { ok: restored.ok, kind: 'restore_focus', message: restored.message };
    }
    return {
      ok: false,
      kind: entry.undoHint,
      message: 'This action cannot be undone automatically. Please undo text or click changes directly in the target app.',
    };
  };
  const resumeActiveControl = (requestedSessionId?: string): { ok: boolean; resumed: boolean; sessionId?: string; feedback?: string } => {
    const targetSessionId = requestedSessionId ?? yieldBarOwner?.sessionId ?? overlayOwner;
    if (!targetSessionId) return { ok: false, resumed: false };
    const result = connector.resumeTurn(targetSessionId, yieldBarOwner?.sessionId === targetSessionId ? yieldBarOwner.turnId : undefined);
    if (!result.resumed) return { ok: false, resumed: false, sessionId: targetSessionId };
    yieldBarOwner = undefined;
    yieldBar.hide();
    overlayOwner = targetSessionId;
    overlayTurn = result.turnId ?? turns.get(targetSessionId);
    overlay.show();
    if (overlayTurn && !connector.turnStopped(targetSessionId, overlayTurn)) {
      escapeWatcher.ensure(targetSessionId, overlayTurn);
      if (policy.yieldOnInputEnabled() && !lockedUseWatcher.watching) {
        userYieldWatcher.ensure(targetSessionId, overlayTurn);
      }
    }
    deps.onControlStateChange?.();
    const feedback = resolvedLanguage() === 'zh' ? '已继续控制' : 'Control resumed';
    return { ok: true, resumed: true, sessionId: targetSessionId, feedback };
  };
  const stopActiveControl = (requestedSessionId?: string): { ok: boolean; stopped: boolean; sessionId?: string; feedback?: string } => {
    const targetSessionId = resolveActiveControlSession(requestedSessionId);
    const clearedGuides = targetSessionId ? screenGuide.clearSession(targetSessionId) : screenGuide.clearAll();
    const turnId = targetSessionId
      ? (yieldBarOwner?.sessionId === targetSessionId ? yieldBarOwner.turnId : undefined)
        ?? (overlayOwner === targetSessionId ? overlayTurn : undefined)
        ?? turns.get(targetSessionId)
        ?? connector.activeControlSummary(targetSessionId)?.turnId
      : undefined;
    if (targetSessionId && turnId) {
      connector.stopTurn(targetSessionId, turnId);
    }
    overlayOwner = undefined;
    overlayTurn = undefined;
    yieldBarOwner = undefined;
    overlay.hide();
    yieldBar.hide();
    void escapeWatcher.stop();
    void userYieldWatcher.stop();
    void lockedUseWatcher.stop();
    native.invalidateCapture();
    restrictedNative.invalidateCapture();
    deps.onControlStateChange?.();
    const stopped = Boolean((targetSessionId && turnId) || clearedGuides > 0);
    return {
      ok: stopped,
      stopped,
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      feedback: fastCommandFeedback('stop', resolvedLanguage()),
    };
  };
  const currentControlState = (requestedSessionId?: string): {
    mode: 'new-conversation' | 'control-companion';
    sessionId?: string;
    status?: 'controlling' | 'guiding' | 'paused';
    guideCount: number;
    appName?: string;
  } => {
    const targetSessionId = resolveActiveControlSession(requestedSessionId);
    const guides = targetSessionId ? screenGuide.list(targetSessionId) : screenGuide.list();
    const guideCount = guides.length;
    const summary = targetSessionId ? connector.activeControlSummary(targetSessionId) : undefined;
    const paused = Boolean(
      (yieldBarOwner && (!targetSessionId || yieldBarOwner.sessionId === targetSessionId))
      || summary?.paused,
    );
    const controlling = Boolean(overlayOwner && (!targetSessionId || overlayOwner === targetSessionId));
    if (!paused && !controlling && guideCount === 0) {
      return { mode: 'new-conversation', guideCount: 0 };
    }
    const status = paused ? 'paused' : controlling ? 'controlling' : 'guiding';
    return {
      mode: 'control-companion',
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      status,
      guideCount,
      ...(summary?.appName ? { appName: summary.appName } : {}),
    };
  };
  const pretranscriptionDedup = new FastCommandPretranscriptionDeduplicator();
  const dispatchFastCommand = async (payload: {
    text: string;
    sessionId?: string;
    utteranceId?: string;
    source?: 'final' | 'pretranscription';
    silenceMs?: number;
  }): Promise<FastCommandResult> => {
    const targetSessionId = resolveActiveControlSession(payload.sessionId);
    const guideCount = (targetSessionId ? screenGuide.list(targetSessionId) : screenGuide.list()).length;
    const summary = targetSessionId ? connector.activeControlSummary(targetSessionId) : undefined;
    const controlActive = Boolean(
      (overlayOwner && (!targetSessionId || overlayOwner === targetSessionId))
      || (yieldBarOwner && (!targetSessionId || yieldBarOwner.sessionId === targetSessionId))
      || summary?.paused,
    );
    const guidesVisible = guideCount > 0;
    if (!controlActive && !guidesVisible) return { handled: false, reason: 'inactive' };
    const isPretranscription = payload.source === 'pretranscription';
    const matched = isPretranscription
      ? matchPretranscriptionFastCommand(payload.text, { controlActive, guidesVisible, silenceMs: payload.silenceMs })
      : matchFastCommand(payload.text, { controlActive, guidesVisible });
    if (!matched) return { handled: false, reason: 'no-match' };
    const lang = resolvedLanguage();
    if (pretranscriptionDedup.isDuplicate({
      utteranceId: payload.utteranceId,
      sessionId: targetSessionId,
      action: matched.kind,
    })) {
      return {
        handled: true,
        action: matched.kind,
        reason: 'deduplicated',
        feedback: fastCommandFeedback(matched.kind, lang),
      };
    }
    const recordPretranscriptionIfNeeded = (handled: boolean): void => {
      if (isPretranscription && handled) {
        pretranscriptionDedup.record({
          utteranceId: payload.utteranceId,
          sessionId: targetSessionId,
          action: matched.kind,
        });
      }
    };
    switch (matched.kind) {
      case 'stop': {
        const stopped = stopActiveControl(targetSessionId);
        const handled = stopped.stopped || controlActive || guidesVisible;
        recordPretranscriptionIfNeeded(handled);
        return {
          handled,
          action: 'stop',
          reason: 'executed',
          feedback: fastCommandFeedback('stop', lang),
        };
      }
      case 'pause': {
        const turnId = targetSessionId
          ? (overlayOwner === targetSessionId ? overlayTurn : undefined) ?? turns.get(targetSessionId) ?? summary?.turnId
          : undefined;
        if (!targetSessionId || !turnId) {
          return { handled: false, action: 'pause', reason: 'no-target' };
        }
        const paused = pauseActiveControl(targetSessionId, turnId, 'command');
        if (!paused) {
          return { handled: false, action: 'pause', reason: 'failed' };
        }
        native.invalidateCapture();
        restrictedNative.invalidateCapture();
        recordPretranscriptionIfNeeded(true);
        return {
          handled: true,
          action: 'pause',
          reason: 'executed',
          feedback: fastCommandFeedback('pause', lang),
        };
      }
      case 'clear_guides': {
        if (targetSessionId) screenGuide.clearSession(targetSessionId);
        else screenGuide.clearAll();
        recordPretranscriptionIfNeeded(true);
        return {
          handled: true,
          action: 'clear_guides',
          reason: 'executed',
          feedback: fastCommandFeedback('clear_guides', lang),
        };
      }
      case 'scroll_up':
      case 'scroll_down': {
        if (!targetSessionId) return { handled: false, action: matched.kind, reason: 'no-target' };
        const scroll = await connector.fastScroll(
          targetSessionId,
          matched.kind === 'scroll_up' ? 'up' : 'down',
          matched.pages ?? 0.8,
        );
        if (!scroll.ok) {
          return {
            handled: false,
            action: matched.kind,
            reason: scroll.reason === 'no-target' ? 'no-target' : 'failed',
          };
        }
        recordPretranscriptionIfNeeded(true);
        return {
          handled: true,
          action: matched.kind,
          reason: 'executed',
          feedback: fastCommandFeedback(matched.kind, lang),
        };
      }
    }
  };
  const yieldBar = new ComputerUseYieldBar({
    language: () => deps.language?.(),
    log: message => deps.log('computer-use-yield-bar', message),
    onResume: () => { resumeActiveControl(); },
    onStop: () => { stopActiveControl(); },
  });
  // One single-slot watcher: the most recent computer-use call owns the watch, and a
  // physical Escape stops the turn the watch is attributed to. Best-effort by design;
  // a missing permission degrades to "no emergency stop" with a log line.
  const escapeWatcher = new ComputerUseEscapeWatcher({ command: deps.command,
    available: () => backend.availability().available,
    log: message => deps.log('computer-use-escape', message),
    onEscape: (sessionId, turnId) => {
      screenGuide.clearAll();
      connector.stopTurn(sessionId, turnId);
      overlayOwner = undefined; overlayTurn = undefined; yieldBarOwner = undefined;
      overlay.hide(); yieldBar.hide();
      void escapeWatcher.stop();
      void userYieldWatcher.stop();
      deps.onControlStateChange?.();
    },
    onIdleStop: sessionId => { screenGuide.clearSession(sessionId); hideOverlayFor(sessionId); } });
  // A second single-slot watcher, armed only after this session actually
  // auto-unlocked the screen: physical keyboard or mouse input during that
  // unlock re-locks natively and pauses the attributed turn.
  const lockedUseWatcher = new ComputerUseLockedUseWatcher({ command: deps.command,
    available: () => process.platform === 'darwin' && backend.availability().available,
    log: message => deps.log('computer-use-locked', message),
    onPhysicalInput: (sessionId, turnId, relocked) => {
      screenGuide.clearAll();
      connector.stopTurn(sessionId, turnId, relocked ? LOCK_PAUSE_MESSAGES.relocked : LOCK_PAUSE_MESSAGES.relockFailed);
      overlayOwner = undefined; overlayTurn = undefined; yieldBarOwner = undefined;
      overlay.hide(); yieldBar.hide();
      void lockedUseWatcher.stop();
      void userYieldWatcher.stop();
      deps.onControlStateChange?.();
    },
    onIdleStop: sessionId => { screenGuide.clearSession(sessionId); hideOverlayFor(sessionId); } });
  // Unlocked collaborative yield watcher: soft-pauses control when physical
  // keyboard/mouse input arrives (never locks the screen; lower priority than
  // locked-use and physical Escape).
  const userYieldWatcher = new ComputerUseUserYieldWatcher({ command: deps.command,
    available: () => backend.availability().available,
    log: message => deps.log('computer-use-yield', message),
    onPhysicalInput: (sessionId, turnId, source) => {
      if (!policy.yieldOnInputEnabled()) return;
      pauseActiveControl(sessionId, turnId, source);
    },
    onIdleStop: sessionId => { screenGuide.clearSession(sessionId); hideOverlayFor(sessionId); } });
  const recordingNames = new Set(RECORDING_TOOLS.map(tool => tool.name));
  const mcp = new HostMcpServer({ name: 'computer-use', currentTurn: deps.currentTurn,
    onElicitationCancelled: (sessionId, requestId) => deps.onElicitationCancelled?.(sessionId, requestId),
    log: (event, detail) => deps.log('computer-use-mcp', JSON.stringify({ event, ...detail })),
    enabled: () => {
      if (closing) return false;
      for (const id of owners.keys()) {
        try { if (policy.taskScope(id) && policy.sessionSettings(id).enabled) return true; } catch { /* Invalid task scope is unavailable. */ }
      }
      try { return policy.get().enabled; } catch { return false; }
    },
    tools: () => [...connector.tools, ...RECORDING_TOOLS],
    call: async (name, args, context) => {
      const started = performance.now();
      let terminalStatus: 'completed' | 'error' | 'cancelled' = 'completed';
      try {
        const result = await dispatchToolCall(name, args, context);
        return result;
      } catch (error) {
        terminalStatus = context.signal.aborted ? 'cancelled' : 'error';
        throw error;
      } finally {
        const row = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {};
        telemetry.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.toolCalled, toolName: name,
          durationMs: Math.round(performance.now() - started), terminalStatus,
          errorPresent: terminalStatus !== 'completed', sessionId: context.sessionId, turnId: context.turnId,
          ...(typeof row.app === 'string' ? { app: row.app } : {}) });
      }
    },
  });
  async function dispatchToolCall(name: string, args: Record<string, unknown>, context: HostMcpCallContext): Promise<unknown> {
    context.assertCurrent();
    if (policy.taskScope(context.sessionId) !== undefined) {
      policy.guardSession(context.sessionId);
      if (recordingNames.has(name)) throw new Error('Friend tasks cannot record computer activity');
    }
    if (recordingNames.has(name)) return recordingConnector.call(name, args, context);
    // Read-only screen guide overlays never inject input and must not trigger
    // the active-control banner. Any already-armed Escape watch still clears
    // them immediately through onEscape and connector.stopTurn.
    if (name === 'show_screen_guide' || name === 'clear_screen_guide') {
      return connector.call(name, args, context);
    }
    // The in-use banner and physical watchers share the turn's lifetime; an
    // Escape-stopped or yield-paused turn must not re-arm them until resumed.
    if (!connector.turnStopped(context.sessionId, context.turnId) && !connector.turnPaused(context.sessionId, context.turnId)) {
      escapeWatcher.ensure(context.sessionId, context.turnId);
      if (policy.yieldOnInputEnabled() && !lockedUseWatcher.watching) {
        userYieldWatcher.ensure(context.sessionId, context.turnId);
      }
      overlayOwner = context.sessionId; overlayTurn = context.turnId; overlay.show();
      quotaGuard.startSession(context.sessionId, context.turnId, true);
      deps.onControlStateChange?.();
    }
    const result = await connector.call(name, args, context);
    if (name === 'set_computer_use_policy') await recording.updatePolicy();
    return result;
  }
  const bundleIcon = async (bundleRoot: string): Promise<string | undefined> => {
    const bundled = icnsIconDataUrl(bundleIconPathFromRoot(bundleRoot) ?? '');
    if (bundled) {
      // Normalize the container's largest entry to a row-sized PNG so the data
      // URL stays small over IPC and remains crisp at 2x scale.
      const normalized = nativeImage.createFromDataURL(bundled).resize({ width: 64, height: 64 }).toDataURL();
      if (normalized.startsWith('data:image/png;base64,')) return normalized;
    }
    try {
      const icon = await app.getFileIcon(bundleRoot);
      return icon.isEmpty() ? undefined : icon.resize({ width: 32, height: 32 }).toDataURL();
    } catch { return undefined; }
  };
  const appDetails = new ComputerUseAppDetails(async selector => {
    if (selector === 'app:self') {
      const path = process.platform === 'darwin' ? process.execPath.replace(/\/Contents\/MacOS\/[^/]+$/, '') : process.execPath;
      return { name: app.getName(), iconDataUrl: await bundleIcon(path) };
    }
    const input = selector.replace(/^(bundle:|path:|name:)/, '');
    const result = object(await metadataNative.request({ resourceId: 'settings-app-details', operationId: randomUUID(), generation: 1,
      sequence: 1, method: 'resolve', args: { input } }, AbortSignal.timeout(2000)));
    const name = typeof result.name === 'string' ? result.name : input;
    if (typeof result.path !== 'string') return { name };
    return { name, iconDataUrl: await bundleIcon(result.path) };
  });
  registerComputerUseSettingsHandlers(registry, policy, async () => {
    const raw = object(await metadataNative.request({ resourceId: 'settings-app-list', operationId: randomUUID(), generation: 1,
      sequence: 1, method: 'listApps', args: {} }, AbortSignal.timeout(3000)));
    if (!Array.isArray(raw.apps) || raw.apps.length > 80) throw new Error('Computer Use app list is invalid');
    // System UI and authentication surfaces are never offered as saved-app candidates.
    const visible = raw.apps.filter((item: unknown) => {
      const row = object(item);
      return !(typeof row.bundleId === 'string' && computerUseSafetyForbidden({ input: row.bundleId, bundleId: row.bundleId }));
    });
    const result = { ...raw, apps: await Promise.all(visible.map(async (item: unknown) => {
      const app = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {};
      if (typeof app.path !== 'string') return app;
      const iconDataUrl = await bundleIcon(app.path);
      return iconDataUrl ? { ...app, iconDataUrl } : app;
    })) };
    return result as unknown as Json;
  }, async selector => {
    try { return await appDetails.get(selector) as unknown as Json; }
    catch { return { name: selector === 'app:self' ? app.getName() : selector.replace(/^(bundle:|path:|name:)/, '') }; }
  }, sessionId => (sessionId ? screenGuide.clearSession(sessionId) : screenGuide.clearAll()), {
    fastCommand: dispatchFastCommand,
    resumeTurn: resumeActiveControl,
    stopTurn: stopActiveControl,
    controlState: currentControlState,
    quotaGuardRespond: payload => quotaGuard.respond(payload),
    ledgerList: options => actionLedger.list(options),
    ledgerUndo: undoLedgerEntry,
    ledgerClear: () => actionLedger.clear(),
  });
  registerRecordingHandlers(registry, panel);

  async function releaseSession(id: string): Promise<void> {
    const owner = owners.get(id); if (!owner) return;
    if (owner.closing) return owner.closing;
    owner.retiring = true; turns.delete(id);
    quotaGuard.stopSession(id);
    screenGuide.clearSession(id);
    escapeWatcher.stopFor(id); lockedUseWatcher.stopFor(id); userYieldWatcher.stopFor(id); hideOverlayFor(id);
    const native = connector.closeSession(id), recorded = recording.stopSession(id), transport = mcp.releaseSession(id), audioRelease = audio.release(id);
    const work = (async () => {
      const results = await Promise.allSettled([native, recorded, transport, audioRelease]);
      const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason]
        : result.value && !result.value.complete ? [new Error('Computer Use task resources have not finished closing')] : []);
      if (errors.length) throw new AggregateError(errors, 'Computer Use task cleanup is incomplete');
      if (owners.get(id) === owner) owners.delete(id);
    })();
    owner.closing = work;
    void work.finally(() => { if (owner.closing === work) owner.closing = undefined; }).catch(() => {});
    return work;
  }
  async function releaseAll(): Promise<void> {
    const results = await Promise.allSettled([...owners.keys()].map(id => releaseSession(id)));
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'Computer Use resources have not finished closing');
  }
  function report(task: Promise<unknown>): void {
    background.add(task);
    void task.catch(error => deps.log('computer-use-lifecycle', String(error))).finally(() => background.delete(task));
  }
  return {
    policy, recording, actionLedger, quotaGuard, fastTrack,
    controlState: currentControlState,
    fastCommand: dispatchFastCommand,
    resumeTurn: resumeActiveControl,
    stopTurn: stopActiveControl,
    async captureAppshot(sourceId?: string, signal = new AbortController().signal, applicationToken?: string, soundEnabled = true) {
      if (closing) throw new Error('Application capture is shutting down');
      const match = sourceId?.match(/^window:(\d+)(?::\d+)?$/), windowId = match ? Number(match[1]) : undefined;
      if (sourceId && !windowId) throw new Error('Application capture requires a window source');
      const processId = applicationToken && /^\d+$/.test(applicationToken) ? Number(applicationToken) : undefined;
      if (applicationToken && (!processId || !Number.isSafeInteger(processId))) throw new Error('The original foreground application is unavailable');
      return petAppshot(await native.request({ resourceId: randomUUID(), operationId: randomUUID(), generation: 1, sequence: 1, method: 'appshot', args: { ...(windowId ? { windowId } : {}), ...(processId ? { processId } : {}), soundEnabled } }, signal));
    },
    ownerAppsAvailable: () => restrictedNative.availability(),
    async hostCapabilities(id: string): Promise<Record<string, Json>> {
      if (closing) throw new Error('Computer Use is shutting down');
      const initialScope = policy.taskScopeIdentity(id);
      if (!policy.sessionSettings(id).enabled) return { mcpServers: [], runtimeCapabilityRoots: [] };
      if (owners.get(id)?.retiring) await releaseSession(id);
      if (closing) throw new Error('Computer Use is shutting down');
      let owner = owners.get(id);
      if (!owner) { connector.attachSession(id); owner = { retiring: false }; owners.set(id, owner); }
      try {
        const capabilities = await mcp.hostCapabilities(id);
        if (!serverLaunchRecorded) {
          serverLaunchRecorded = true;
          telemetry.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.serverLaunched, transport: 'http' });
        }
        policy.assertTaskScopeCurrent(id, initialScope);
        if (closing || owner.retiring || owners.get(id) !== owner) throw new Error('Computer Use task changed during capability startup');
        return capabilities;
      } catch (error) { await releaseSession(id).catch(failure => deps.log('computer-use-startup', String(failure))); throw error; }
    },
    releaseSession,
    connectionLost: () => report(releaseAll()),
    observe(events: readonly unknown[]): void {
      for (const raw of events) {
        const event = object(raw), id = typeof event.sessionId === 'string' ? event.sessionId : '';
        if (!id || !owners.has(id)) continue;
        const prior = turns.get(id), turn = typeof event.turnId === 'string' ? event.turnId : prior;
        if (event.type === 'stream_mode' && event.mode === 'requesting' && turn) {
          if (prior && prior !== turn) mcp.cancelTurn(id, prior); turns.set(id, turn);
        } else if (event.type === 'done' || event.type === 'interrupted' || (event.type === 'api_error' && event.terminal === true)) {
          if (turn) mcp.cancelTurn(id, turn); turns.delete(id);
          quotaGuard.stopSession(id);
          screenGuide.clearSession(id);
          escapeWatcher.stopFor(id); lockedUseWatcher.stopFor(id); userYieldWatcher.stopFor(id); hideOverlayFor(id);
        }
      }
    },
    shutdown(): Promise<{ complete: boolean }> {
      if (shutdownFlight) return shutdownFlight;
      closing = true;
      const tasks = [releaseAll(), mcp.shutdown()];
      const task = (async () => {
        const results = await Promise.allSettled(tasks);
        await Promise.allSettled([...background]);
        const reports = await Promise.allSettled([panel.shutdown(), connector.close(), audio.close(), escapeWatcher.close(), lockedUseWatcher.close(), userYieldWatcher.close()]);
        quotaGuard.close();
        screenGuide.destroy();
        screenGuideOverlay.destroy();
        yieldBar.destroy();
        overlay.destroy();
        const errors = [...results, ...reports].flatMap(result => result.status === 'rejected' ? [result.reason] : []);
        for (const error of errors) deps.log('computer-use-shutdown', String(error));
        return { complete: !errors.length && reports.every(result => result.status === 'fulfilled' && result.value.complete) && owners.size === 0 };
      })();
      shutdownFlight = task;
      void task.finally(() => { if (shutdownFlight === task) shutdownFlight = undefined; }).catch(() => {});
      return task;
    },
  };
}
