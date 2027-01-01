import { app, BrowserWindow, nativeImage, screen, shell } from 'electron';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { petAppshot } from '../pets/appshot';
import type { RealtimeVideoFrame } from '../pets/realtime';
import type { Json } from '../ipc/contract';
import type { ChannelRegistry } from '../ipc/registry';
import { registerComputerUseSettingsHandlers } from '../ipc/handlers/computer-use';
import { registerRecordingHandlers } from '../ipc/handlers/recording';
import { NativeComputerUse, type CompanionGestureEvent, type ComputerUseHelperCommand, type ForegroundChangedEvent, type VirtualInputKeyEvent } from '../native/computer-use';
import { stripCompanionActionDsl } from '../services/computer-use/companion-stream-dsl';
import { ComputerUseAudioRecorder } from '../services/computer-use/audio';
import { ComputerUsePolicyService, computerUseSafetyForbidden } from '../services/computer-use/policy';
import { ComputerUseAppDetails } from '../services/computer-use/app-details';
import { ManagedComputerUsePolicyReader } from '../services/computer-use/managed-policy';
import { ComputerUseTelemetry, COMPUTER_USE_TELEMETRY_EVENTS } from '../services/computer-use/telemetry';
import type { ComputerUseTaskScope } from '../services/computer-use/policy';
import type { ComputerUseBackend } from '../services/computer-use/types';
import { type CompanionForeground, ComputerUseConnector, ESCAPE_STOP_MESSAGES, LOCK_PAUSE_MESSAGES } from '../services/computer-use/connector';
import { COMPANION_CORE_TOOLS } from '../services/computer-use/tools';
import { recoverStaleBorrowedShortcuts, setBorrowedShortcutLedgerDir, setNativeSymbolicHotKeyHandler } from './shortcuts';
import { ComputerUseActionLedger, type ComputerUseUndoResult } from '../services/computer-use/action-ledger';
import {
  ComputerUseFastTrack,
  type CustomModelCapabilityRow,
  type FastTrackCompleteTextRequest,
  type FastTrackCompleteTextResponse,
  type FastTrackCompleteMultimodalRequest,
  type FastTrackCompleteMultimodalResponse,
  type SameSourceCatalogModel,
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
import { InPlaceConfirmCoordinator } from '../services/computer-use/in-place-confirm';
import { SoftYieldController } from '../services/computer-use/soft-yield';
import { ComputerUseUserYieldWatcher } from '../services/computer-use/user-yield-watch';
import { storeBytes, storeScreenshotCopy } from '../services/media';
import { HostMcpServer, type HostMcpCallContext } from '../services/mcp/host-server';
import { RecordingConnector, RECORDING_TOOLS } from '../services/recording/connector';
import type { RecordingCommand } from '../services/recording/helper';
import { RecordingService, type RecordingEnded } from '../services/recording/service';
import type { PipService } from '../services/pip';
import { RecorderPanel } from './recorder-panel';
import { AiCursorOverlay } from './ai-cursor-overlay';
import { CompanionNotesWindow } from './companion-notes-window';
import { ComputerUseConfirmCard } from './computer-use-confirm-card';
import { ComputerUseDiagnosticsHud } from './computer-use-diagnostics-hud';
import { ComputerUseOverlay } from './computer-use-overlay';
import { ComputerUseYieldBar } from './computer-use-yield-bar';
import { DesktopCanvasWindowManager } from './desktop-canvas-windows';
import { NativeOverlayBridge } from './native-overlay-bridge';
import { ScreenGuideOverlay } from './screen-guide-overlay';
import { bundleIconPathFromRoot, icnsIconDataUrl } from '../browser/site-open';
import { ComputerUseTaskNotes, DEFAULT_CONTEXT_RESET_PERCENT } from '../services/computer-use/task-notes';
import { ComputerUseSessionArchive } from '../services/computer-use/session-archive';
import { ComputerUseTaskLedger } from '../services/computer-use/task-ledger';
import { ComputerUseDiagnosticsCollector } from '../services/computer-use/diagnostics-trace';
import { DeltaFrameStreamController } from '../services/computer-use/delta-frame-stream';
import { StreamingDslExecutor, type CompactDslDispatchEnvelope } from '../services/computer-use/streaming-dsl-executor';
import { HotkeyDaemonSupervisor, type HotkeyDaemonStatus } from './hotkey-daemon-launch-agent';
import type { ShortcutState } from './shortcuts';
import type { QuickInputTurnReceipt } from './quick-input';

export interface ComputerUseRuntimeDependencies {
  configRoot: string;
  command?: ComputerUseHelperCommand;
  backgroundHostExecutable?: string;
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
  onActionStarted?(sessionId: string, dsl: boolean): (() => void) | undefined;
  /** Returns true when Klaus's companion floating input bar currently holds focus so typing steers instead of triggering yield. */
  isSelfCompanionFocused?(): boolean;
  /** Returns true when the top-center Screen Companion island is visible and owns the single active-control status and stop affordance. */
  isCompanionIslandVisible?(): boolean;
  isCompanionVoiceBusy?(): boolean;
  canConfirmByVoice?(sessionId: string): boolean;
  /** Returns true when the macOS native glass companion panel is owning the Screen Companion UI (0 auxiliary Electron renderers). */
  isNativeCompanionPanelActive?(): boolean;
  /** Returns true when the native glass companion panel's inline composer is currently expanded for virtual typing. */
  isNativeCompanionComposerActive?(): boolean;
  /** Temporarily move the floating companion island aside when a click/drag targets a point underneath it. */
  dodgeCompanionIsland?(point: { x: number; y: number }): void;
  /** Resolve the active session's model and vision capability for adaptive routing. */
  activeModelCapabilities?(sessionId: string): { source: string; modelId: string; supportsVision: boolean } | undefined;
  /** Read-only same-source model catalog lookup for visual fast-track routing. */
  availableModelsForSource?(source: string): Promise<readonly SameSourceCatalogModel[]> | readonly SameSourceCatalogModel[];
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
  /** Host text and multimodal completion hooks for fast-track AX and visual target screening. */
  completeText?(request: FastTrackCompleteTextRequest): Promise<FastTrackCompleteTextResponse>;
  cancelTextCompletion?(operationId: string): Promise<void> | void;
  completeMultimodal?(request: FastTrackCompleteMultimodalRequest): Promise<FastTrackCompleteMultimodalResponse>;
  cancelMultimodalCompletion?(operationId: string): Promise<void> | void;
  /** Optional host hooks for global shortcut diagnostics, archive directory picker, and summoning Quick Input. */
  shortcutConflicts?(): ShortcutState[];
  applySafeShortcut?(slot: 'main' | 'quickInput' | 'screenCompanion' | 'screenCompanionStop', accelerator: string): Promise<{ ok: boolean; state?: ShortcutState; error?: string }>;
  borrowShortcut?(source: 'raycast' | 'alfred' | 'spotlight' | 'claude'): Promise<{ ok: boolean; error?: string }>;
  restoreShortcut?(source?: 'raycast' | 'alfred' | 'spotlight' | 'claude'): Promise<{ ok: boolean; restored: Array<'raycast' | 'alfred' | 'spotlight' | 'claude'> }>;
  resetOnboardingAndTcc?(): Promise<{ ok: boolean; resetServices: string[]; error?: string }>;
  onWorkspaceOptionsChanged?(): void;
  pickArchiveDirectory?(): Promise<{ ok: boolean; path?: string; canceled?: boolean }>;
  openCompanion?(): Promise<{ ok: boolean; error?: string }>;
  /** Interrupt a running session turn when Stop is triggered from Screen Companion before tool calls begin. */
  interruptSession?(sessionId: string): Promise<unknown> | void;
  /** Optional callback invoked when the user clears completed companion history. Receives active/protected session ids. */
  onClearCompletedHistory?(protectedSessions: ReadonlySet<string>): Promise<unknown> | void;
  /** Read real context-window usage percentage (0-100) for a companion session (e.g. via `session/contextSnapshot`). */
  getSessionContextPercent?(sessionId: string): Promise<number | undefined>;
  /** Routed physical keystrokes captured by VirtualInputRouter while focus-locked companion control is active. */
  onVirtualKey?(event: VirtualInputKeyEvent): void;
  /** Native hotkey PTT hold & double-tap gestures captured by the resident helper CGEventTap. */
  onCompanionGesture?(event: CompanionGestureEvent): void;
  /** Sends a streaming companion DSL cancellation signal back to the Rust engine (e.g. Esc / preempt). */
  onCancelStreamingDsl?(sessionId: string, reason: string): Promise<boolean> | boolean | void;
  /** Single-source-of-truth native companion island sync delegated to QuickInputRuntime (D2-FIX-07). */
  syncNativeCompanionIsland?(params: {
    visible: boolean;
    phase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
    label?: string;
  }): void;
  /** Invoked when the standalone native hotkey daemon delivers a live or cold-start wakeup trigger. */
  onCompanionHotkeyTriggered?(event: { hotkey: string; atMs: number; coldStart: boolean; consumed?: boolean }): void | Promise<void>;
}
interface Owner { retiring: boolean; closing?: Promise<void> }
const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Read-only toolset exposed when Screen Companion is enabled without full Computer Use control. */
const COMPANION_READONLY_TOOLS = new Set([
  'get_desktop_screenshot',
  'inspect',
  'show_screen_guide',
  'clear_screen_guide',
  'write_task_note',
  'read_task_notes',
]);

/** Suppress the secondary screen-saver control banner whenever the top-center companion island already hosts status and emergency stop. */
export function shouldShowComputerUseBanner(options: {
  isCompanionSession: boolean;
  isCompanionIslandVisible: boolean;
}): boolean {
  return !(options.isCompanionSession && options.isCompanionIslandVisible);
}

/** Computer tools, approval transport and recording share one authenticated task owner. */
export async function createComputerUseRuntime(registry: ChannelRegistry, deps: ComputerUseRuntimeDependencies) {
  let nativeOverlayRef: NativeOverlayBridge | undefined;
  let deltaFrameStreamRef: DeltaFrameStreamController | undefined;
  let connectorRef: ComputerUseConnector | undefined;
  type ForegroundListener = (fg: (CompanionForeground & { windowId?: number; atMs: number }) | undefined) => void;
  const foregroundListeners = new Set<ForegroundListener>();
  let foregroundWatchActive = false;
  let foregroundWatchRequested = false;
  let foregroundWatchRevision = 0;
  const handleNativeForegroundChanged = (event: ForegroundChangedEvent): void => {
    if (!foregroundWatchActive) return;
    const accepted = connectorRef?.setCachedForegroundContext(event);
    const normalized = accepted && {
      ...accepted,
      ...(event.windowId > 0 ? { windowId: event.windowId } : {}),
      atMs: event.atMs,
    };
    for (const listener of foregroundListeners) {
      try { listener(normalized); } catch { /* ignore subscriber errors */ }
    }
  };
  const native: NativeComputerUse = new NativeComputerUse({
    command: deps.command,
    autoUnlockEnabled: (): boolean => policy.autoUnlockEnabled(),
    canStartPermissionGuide: (): boolean => !closing && !overlayOwner && !yieldBarOwner
      && !activeCompanionSessionId && !turns.size && !background.size && !dslOwners.size
      && !deltaStreamStartFlight && !deltaFrameStream.isActive() && !foregroundWatchRequested
      && !deps.isCompanionVoiceBusy?.() && !deps.isCompanionIslandVisible?.()
      && ![...owners.keys()].some(id => deps.currentTurn(id) || connector.activeControlSummary(id)?.paused),
    onVirtualKey: event => { deps.onVirtualKey?.(event); },
    onCompanionGesture: event => { deps.onCompanionGesture?.(event); },
    onOverlayAction: event => { nativeOverlayRef?.dispatchAction(event); },
    onDeltaFrame: frame => { deltaFrameStreamRef?.handleIncomingFrame(frame); },
    onForegroundChanged: event => { handleNativeForegroundChanged(event); },
  });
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
  const nativeOverlay = new NativeOverlayBridge(
    backend,
    () => native.supportsNativeOverlay(),
    message => deps.log('native-overlay', message),
  );
  nativeOverlayRef = nativeOverlay;
  const deltaFrameStream = new DeltaFrameStreamController(backend);
  deltaFrameStreamRef = deltaFrameStream;
  let deltaStreamStartFlight: Promise<void> | undefined;
  let nativeVideoSession: string | undefined;
  const startCompanionDeltaStream = (sessionId: string): Promise<void> => {
    if (closing || process.platform !== 'darwin' || !backend.availability().available) {
      return Promise.resolve();
    }
    if (deltaFrameStream.isActive()) {
      if (deltaFrameStream.isPaused()) {
        return deltaFrameStream.resume(true).then(() => {}).catch(err => {
          deps.log('delta-frame-stream', `resume failed: ${String(err)}`);
        });
      }
      return Promise.resolve();
    }
    if (deltaStreamStartFlight) return deltaStreamStartFlight;
    const flight = deltaFrameStream.start({
      streamId: `companion:${sessionId}`,
      // This stream primes a still or feeds a 2 Hz video subscriber. Action
      // observations use their own capture path and configured refresh rate.
      activeFps: Math.min(6, policy.get().companionCaptureFps ?? 30),
      maxWidth: 1024,
      includeImage: nativeVideoSession !== sessionId,
      nativeVideo: nativeVideoSession === sessionId,
    }).then(() => {
      deps.log('delta-frame-stream', `started streamId=companion:${sessionId}`);
    }).catch(err => {
      deps.log('delta-frame-stream', `start failed: ${String(err)}`);
    }).finally(() => {
      if (deltaStreamStartFlight === flight) deltaStreamStartFlight = undefined;
    });
    deltaStreamStartFlight = flight;
    return flight;
  };
  const stopCompanionDeltaStream = (): Promise<void> => {
    if (!deltaFrameStream.isActive() && !deltaStreamStartFlight) return Promise.resolve();
    deltaStreamStartFlight = undefined;
    return deltaFrameStream.stop().then(() => {
      deps.log('delta-frame-stream', 'stopped');
    }).catch(err => {
      deps.log('delta-frame-stream', `stop failed: ${String(err)}`);
    });
  };
  // The call, not a single delegated task, owns this subscription. Keep a
  // single pending wakeup and read the newest frame only when ready to send.
  let videoSessionId: string | undefined;
  const subscribeCompanionVideo = (sessionId: string, send: (frame: RealtimeVideoFrame) => Promise<void>): (() => void) => {
    videoSessionId = sessionId;
    const streamId = randomUUID();
    let seq = 0;
    let disposed = false;
    let sending = false;
    let pending = false;
    let nextSend = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const allowed = (): boolean => !disposed && !closing && videoSessionId === sessionId
      && !deps.computerUseRefusal?.(sessionId) && !yieldBarOwner && policy.get().companionEnabled
      && (screen?.getAllDisplays?.().length ?? 1) <= 1;
    const flush = async (): Promise<void> => {
      nextSend = performance.now() + 500;
      const frame = deltaFrameStream.getFreshFrame();
      if (!frame?.imageBase64 || frame.mimeType !== 'image/jpeg' || frame.imageBase64.length > 512 * 1024
        || frame.streamId !== 'companion:' + sessionId || !allowed()) return;
      const foreground = await connector.captureForegroundContext(frame);
      const latest = deltaFrameStream.getFreshFrame();
      if (!foreground || !latest || !allowed() || latest.streamId !== frame.streamId
        || latest.foregroundPid !== frame.foregroundPid || latest.windowId !== frame.windowId
        || latest.displayId !== frame.displayId || Date.now() - frame.capturedAtMs > 1500) return;
      await send({
        streamId,
        seq: ++seq,
        capturedAtMs: Math.trunc(frame.capturedAtMs),
        imageBase64: frame.imageBase64,
        keyframe: frame.isKeyframe,
      });
    };
    const schedule = (): void => {
      if (disposed || timer) return;
      if (sending) { pending = true; return; }
      timer = setTimeout(() => {
        timer = undefined;
        sending = true;
        void flush().catch(() => {
          if (!disposed) deps.log('delta-frame-stream', 'Realtime frame delivery failed');
        }).finally(() => {
          sending = false;
          if (pending) { pending = false; schedule(); }
        });
      }, Math.max(0, nextSend - performance.now()));
    };
    const unsubscribe = deltaFrameStream.subscribe(schedule);
    void startCompanionDeltaStream(sessionId).then(schedule);
    return () => {
      disposed = true;
      if (videoSessionId === sessionId) videoSessionId = undefined;
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  };
  // The host sees only a one-use handle. The pixels stay in the capture process.
  const canStreamScreen = (sessionId: string) => !closing && nativeVideoSession === sessionId
    && !deps.computerUseRefusal?.(sessionId) && !yieldBarOwner && policy.get().companionEnabled
    && policy.isCompanionSession(sessionId);
  const subscribeScreenVideo = (sessionId: string, send: (ticket: string) => Promise<boolean>): (() => void) => {
    let disposed = false;
    let flushing = false;
    let pending = false;
    const allowed = () => !disposed && canStreamScreen(sessionId);
    const flush = async (): Promise<void> => {
      if (flushing) { pending = true; return; }
      flushing = true;
      try {
        const frame = deltaFrameStream.getFreshFrame(1500, true);
        if (!frame?.videoTicket || frame.windowId || frame.streamId !== 'companion:' + sessionId || !allowed()) return;
        const display = screen?.getAllDisplays?.().find(item => item.id === frame.displayId);
        if (!display || !await connector.captureForegroundContext(frame)) return;
        if (!allowed()) return;
        const latest = deltaFrameStream.getFreshFrame(1500, true);
        const targetFrame = (
          latest?.videoTicket
          && !latest.windowId
          && latest.streamId === 'companion:' + sessionId
          && latest.displayId === frame.displayId
          && latest.foregroundPid === frame.foregroundPid
        ) ? latest : (latest === frame ? frame : undefined);
        if (!targetFrame?.videoTicket) return;
        if (await send(targetFrame.videoTicket) && allowed()) connector.primeCompanionFrame(sessionId, targetFrame, display.bounds);
      } catch {
        if (!disposed) deps.log('delta-frame-stream', 'Screen frame delivery failed');
      } finally {
        flushing = false;
        if (pending && !disposed) { pending = false; void flush(); }
      }
    };
    nativeVideoSession = sessionId;
    const unsubscribe = deltaFrameStream.subscribe(() => { void flush(); });
    void stopCompanionDeltaStream().then(async () => {
      if (!allowed()) return;
      await startCompanionDeltaStream(sessionId);
      if (allowed()) await flush();
    }).catch(() => {});
    return () => {
      disposed = true;
      unsubscribe();
      if (nativeVideoSession === sessionId) {
        nativeVideoSession = undefined;
        void stopCompanionDeltaStream();
      }
    };
  };
  const dslOwners = new Map<string, string>();
  const activeGuideItemsBySession = new Map<string, Array<Record<string, unknown>>>();
  const streamingDslExecutor = new StreamingDslExecutor({
    executeAction: async (envelope: CompactDslDispatchEnvelope, signal: AbortSignal) => {
      const startedAt = Date.now();
      const action = envelope.action;
      const p = action.payload;
      const sessionId = dslOwners.get(envelope.responseId) ?? activeCompanionSessionId ?? 'companion-dsl';
      const dslTurnId = deps.currentTurn(sessionId) ?? turns.get(sessionId) ?? envelope.responseId ?? 'companion-dsl';
      const mapPt = (rawX: unknown, rawY: unknown): { x: number; y: number } => {
        const nx = Number(rawX ?? 0);
        const ny = Number(rawY ?? 0);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) return { x: 0, y: 0 };
        return connectorRef ? connectorRef.mapCompanionCoordinates(sessionId, nx, ny, dslTurnId) : { x: nx, y: ny };
      };
      const mapScale = (w: number, h: number, originX: number, originY: number): { width: number; height: number } => {
        const p0 = mapPt(originX, originY);
        const p1 = mapPt(originX + w, originY + h);
        const mw = Math.abs(p1.x - p0.x);
        const mh = Math.abs(p1.y - p0.y);
        return {
          width: mw >= 1 ? mw : Math.max(8, w),
          height: mh >= 1 ? mh : Math.max(8, h),
        };
      };
      if (action.kind !== 'guide' && action.kind !== 'canvas' && action.kind !== 'inspect' && action.kind !== 'task' && action.kind !== 'pointer_angle') {
        escapeWatcher.ensure(sessionId, dslTurnId);
      }
      if (action.kind === 'pointer_angle') {
        if (typeof p.x === 'number' && typeof p.y === 'number') {
          const pt = mapPt(p.x, p.y);
          await nativeOverlay.pointer({
            visible: true,
            x: pt.x,
            y: pt.y,
            phase: 'moving',
          }).catch(() => {});
        }
        deps.log('companion-dsl', `executed kind=pointer_angle session=${sessionId} durationMs=${Date.now() - startedAt}`);
        return;
      }
      if (action.kind === 'guide') {
        if (p.clear === true) {
          activeGuideItemsBySession.delete(sessionId);
          screenGuide.clear(sessionId, {});
          await nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
          deps.log('companion-dsl', `executed kind=guide op=clear session=${sessionId} durationMs=${Date.now() - startedAt}`);
          return;
        }
        const itemHitsCircle = (existing: Record<string, unknown>, cx: number, cy: number, rad: number): boolean => {
          const r2 = rad * rad;
          const dist2 = (ax: number, ay: number) => (ax - cx) * (ax - cx) + (ay - cy) * (ay - cy);
          if (Array.isArray(existing.points)) {
            return existing.points.some((pt: unknown) => {
              if (!pt || typeof pt !== 'object') return false;
              const rec = pt as Record<string, unknown>;
              return dist2(Number(rec.x ?? 0), Number(rec.y ?? 0)) <= r2;
            });
          }
          const ex = Number(existing.x ?? 0);
          const ey = Number(existing.y ?? 0);
          const ew = Number(existing.width ?? 0);
          const eh = Number(existing.height ?? 0);
          if (ew > 0 && eh > 0) {
            const clampedX = Math.max(ex, Math.min(cx, ex + ew));
            const clampedY = Math.max(ey, Math.min(cy, ey + eh));
            return dist2(clampedX, clampedY) <= r2;
          }
          const er = Number(existing.radius ?? 16);
          return Math.hypot(ex - cx, ey - cy) <= rad + er;
        };
        const itemHitsRect = (existing: Record<string, unknown>, rx0: number, ry0: number, rx1: number, ry1: number): boolean => {
          const ptIn = (ax: number, ay: number) => ax >= rx0 && ax <= rx1 && ay >= ry0 && ay <= ry1;
          if (Array.isArray(existing.points)) {
            return existing.points.some((pt: unknown) => {
              if (!pt || typeof pt !== 'object') return false;
              const rec = pt as Record<string, unknown>;
              return ptIn(Number(rec.x ?? 0), Number(rec.y ?? 0));
            });
          }
          const ex = Number(existing.x ?? 0);
          const ey = Number(existing.y ?? 0);
          const ew = Number(existing.width ?? 0);
          const eh = Number(existing.height ?? 0);
          if (ew > 0 && eh > 0) {
            return !(ex + ew < rx0 || ex > rx1 || ey + eh < ry0 || ey > ry1);
          }
          return ptIn(ex, ey);
        };
        if (typeof p.removeId === 'string' && p.removeId.length > 0) {
          const prev = activeGuideItemsBySession.get(sessionId) ?? [];
          const remaining = prev.filter(item => item.id !== p.removeId);
          if (remaining.length === 0) {
            activeGuideItemsBySession.delete(sessionId);
            await nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
          } else {
            activeGuideItemsBySession.set(sessionId, remaining);
            await nativeOverlay.guide({ visible: true, items: remaining }).catch(() => {});
          }
          deps.log('companion-dsl', `executed kind=guide op=remove session=${sessionId} durationMs=${Date.now() - startedAt}`);
          return;
        }
        if (Array.isArray(p.erasePoints) && p.erasePoints.length > 0) {
          const prev = activeGuideItemsBySession.get(sessionId) ?? [];
          const rawRad = typeof p.eraseRadius === 'number' && p.eraseRadius > 0 ? p.eraseRadius : 28;
          const mappedCenters = p.erasePoints
            .filter((v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
            .map((v: Record<string, unknown>) => {
              const center = mapPt(v.x, v.y);
              const edge = mapPt(Number(v.x ?? 0) + rawRad, Number(v.y ?? 0));
              return { x: center.x, y: center.y, r: Math.max(10, Math.hypot(edge.x - center.x, edge.y - center.y) || rawRad) };
            });
          const remaining = prev.filter(existing => !mappedCenters.some(c => itemHitsCircle(existing, c.x, c.y, c.r)));
          if (remaining.length === 0) {
            activeGuideItemsBySession.delete(sessionId);
            await nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
          } else {
            activeGuideItemsBySession.set(sessionId, remaining);
            await nativeOverlay.guide({ visible: true, items: remaining }).catch(() => {});
          }
          deps.log('companion-dsl', `executed kind=guide op=erase session=${sessionId} durationMs=${Date.now() - startedAt}`);
          return;
        }
        if (p.eraseRect && typeof p.eraseRect === 'object') {
          const er = p.eraseRect as Record<string, unknown>;
          const p0 = mapPt(er.minX, er.minY);
          const p1 = mapPt(er.maxX, er.maxY);
          const rx0 = Math.min(p0.x, p1.x);
          const ry0 = Math.min(p0.y, p1.y);
          const rx1 = Math.max(p0.x, p1.x);
          const ry1 = Math.max(p0.y, p1.y);
          const prev = activeGuideItemsBySession.get(sessionId) ?? [];
          const remaining = prev.filter(existing => !itemHitsRect(existing, rx0, ry0, rx1, ry1));
          if (remaining.length === 0) {
            activeGuideItemsBySession.delete(sessionId);
            await nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
          } else {
            activeGuideItemsBySession.set(sessionId, remaining);
            await nativeOverlay.guide({ visible: true, items: remaining }).catch(() => {});
          }
          deps.log('companion-dsl', `executed kind=guide op=erase_rect session=${sessionId} durationMs=${Date.now() - startedAt}`);
          return;
        }
        const nextItems: Array<Record<string, unknown>> = [];
        const rawItems = Array.isArray(p.items) ? p.items : [p];
        for (const entry of rawItems) {
          if (!entry || typeof entry !== 'object') continue;
          const item = entry as Record<string, unknown>;
          const itemId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined;
          const shape = typeof item.shape === 'string' ? item.shape : (typeof item.kind === 'string' ? item.kind : '');
          const color = typeof item.color === 'string' ? item.color : undefined;
          const label = typeof item.label === 'string' ? item.label : '';
          const opacity = typeof item.opacity === 'number' ? item.opacity : undefined;
          const width = typeof item.width === 'number' ? item.width : undefined;
          if (shape === 'ink_platter' && label) {
            const rawX = Number(item.x ?? 0);
            const rawY = Number(item.y ?? 0);
            const pt = mapPt(rawX, rawY);
            let fontSize = 20;
            if (typeof item.fontSizePx === 'number' && Number.isFinite(item.fontSizePx) && item.fontSizePx > 0) {
              const rawFontPx = item.fontSizePx;
              const edgeX = mapPt(rawX + rawFontPx, rawY);
              const edgeY = mapPt(rawX, rawY + rawFontPx);
              const mappedX = Math.abs(edgeX.x - pt.x);
              const mappedY = Math.abs(edgeY.y - pt.y);
              const mappedFont = (mappedX >= 1 && mappedY >= 1)
                ? Math.min(mappedX, mappedY)
                : (mappedY >= 1 ? mappedY : rawFontPx);
              fontSize = Math.max(9, Math.min(64, Math.round(mappedFont * 10) / 10));
            }
            nextItems.push({
              ...(itemId ? { id: itemId } : {}),
              kind: 'ink_platter',
              x: pt.x,
              y: pt.y,
              label,
              fontSize,
              ...(typeof item.textColor === 'string' ? { textColor: item.textColor } : {}),
              ...(typeof item.backgroundMode === 'string' ? { backgroundMode: item.backgroundMode } : {}),
              ...(typeof item.backgroundColor === 'string' ? { backgroundColor: item.backgroundColor } : {}),
            });
          } else if (shape === 'ring' || shape === 'circle') {
            const pt = mapPt(item.x, item.y);
            const rawR = Number(item.radius ?? 36);
            const edge = mapPt(Number(item.x ?? 0) + rawR, Number(item.y ?? 0));
            const mappedR = Math.max(6, Math.hypot(edge.x - pt.x, edge.y - pt.y) || rawR);
            nextItems.push({
              ...(itemId ? { id: itemId } : {}),
              kind: 'ring',
              x: pt.x,
              y: pt.y,
              radius: mappedR,
              ...(color ? { color } : {}),
              ...(width !== undefined ? { width } : {}),
              ...(opacity !== undefined ? { opacity } : {}),
              ...(label ? { label } : {}),
            });
          } else if (shape === 'box' || shape === 'marker') {
            const rx = Number(item.x ?? 0);
            const ry = Number(item.y ?? 0);
            const rw = Number(item.width ?? 120);
            const rh = Number(item.height ?? 48);
            const pt = mapPt(rx, ry);
            const sz = mapScale(rw, rh, rx, ry);
            nextItems.push({
              ...(itemId ? { id: itemId } : {}),
              kind: shape,
              x: pt.x,
              y: pt.y,
              width: sz.width,
              height: sz.height,
              ...(color ? { color } : {}),
              ...(typeof item.strokeWidth === 'number' ? { strokeWidth: item.strokeWidth } : {}),
              ...(opacity !== undefined ? { opacity } : {}),
              ...(label ? { label } : {}),
            });
          } else if (shape === 'stroke' || shape === 'arrow') {
            const pts = Array.isArray(item.points)
              ? item.points
                .filter((v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object'))
                .map((v: Record<string, unknown>) => mapPt(v.x, v.y))
              : [];
            if (pts.length >= 2) {
              const last = pts[pts.length - 1]!;
              nextItems.push({
                ...(itemId ? { id: itemId } : {}),
                kind: shape,
                points: pts,
                ...(color ? { color } : {}),
                ...(width !== undefined ? { width } : {}),
                ...(opacity !== undefined ? { opacity } : {}),
                ...(label ? { label, labelX: last.x, labelY: last.y } : {}),
              });
            }
          } else if (shape === 'label' && label) {
            const pt = mapPt(item.x, item.y);
            nextItems.push({
              ...(itemId ? { id: itemId } : {}),
              kind: 'ring',
              x: pt.x,
              y: pt.y,
              radius: 4,
              opacity: 0.85,
              ...(color ? { color } : {}),
              label,
              labelX: pt.x,
              labelY: pt.y,
            });
          }
        }
        if (nextItems.length > 0) {
          const base = p.replace === true ? [] : [...(activeGuideItemsBySession.get(sessionId) ?? [])];
          for (const next of nextItems) {
            if (typeof next.id === 'string' && next.id.length > 0) {
              const existingIdx = base.findIndex(entry => entry.id === next.id);
              if (existingIdx >= 0) {
                base[existingIdx] = next;
              } else {
                base.push(next);
              }
            } else {
              base.push(next);
            }
          }
          const merged = base.slice(-48);
          activeGuideItemsBySession.set(sessionId, merged);
          await nativeOverlay.guide({ visible: true, items: merged }).catch(() => {});
        }
        deps.log('companion-dsl', `executed kind=guide items=${nextItems.length} session=${sessionId} durationMs=${Date.now() - startedAt}`);
        return;
      }
      if (action.kind === 'canvas') {
        const visible = p.visible !== false;
        const rx = typeof p.x === 'number' ? p.x : undefined;
        const ry = typeof p.y === 'number' ? p.y : undefined;
        const mappedOrigin = rx !== undefined && ry !== undefined ? mapPt(rx, ry) : undefined;
        const mappedSize = rx !== undefined && ry !== undefined && typeof p.width === 'number' && typeof p.height === 'number'
          ? mapScale(p.width, p.height, rx, ry)
          : undefined;
        await nativeOverlay.utility('canvas', visible, {
          ...(typeof p.id === 'string' ? { id: p.id } : {}),
          ...(typeof p.title === 'string' ? { title: p.title } : {}),
          ...(mappedOrigin ? { x: mappedOrigin.x, y: mappedOrigin.y } : {}),
          ...(mappedSize ? { width: mappedSize.width, height: mappedSize.height } : {
            ...(typeof p.width === 'number' ? { width: p.width } : {}),
            ...(typeof p.height === 'number' ? { height: p.height } : {}),
          }),
          ...(typeof p.frosted === 'boolean' ? { frosted: p.frosted } : {}),
          ...(typeof p.tint === 'string' ? { tint: p.tint } : {}),
          ...(Array.isArray(p.ink) ? { ink: p.ink } : {}),
          ...(Array.isArray(p.shapes) ? { shapes: p.shapes } : {}),
        }).catch(() => {});
        deps.log('companion-dsl', `executed kind=canvas visible=${visible} session=${sessionId} durationMs=${Date.now() - startedAt}`);
        return;
      }
      if (action.kind === 'inspect') {
        if (canStreamScreen(sessionId) && deltaFrameStream.isActive() && !deltaFrameStream.isPaused()) {
          await deltaFrameStream.update({ forceKeyframe: true }).catch(() => {});
        }
        deps.log('companion-dsl', `executed kind=inspect session=${sessionId} durationMs=${Date.now() - startedAt}`);
        return;
      }
      if (action.kind === 'task') {
        deps.log('companion-dsl', `executed kind=task op=${String(p.taskOp ?? 'update')} session=${sessionId} durationMs=${Date.now() - startedAt}`);
        return;
      }
      if (!connectorRef) {
        throw new Error('Computer Use connector is not initialized');
      }
      if (
        action.kind !== 'move'
        && action.kind !== 'wait'
        && action.kind !== 'release_held'
        && action.kind !== 'mouse_up'
        && action.kind !== 'key_up'
        && action.kind !== 'confirm'
        && activeGuideItemsBySession.has(sessionId)
      ) {
        activeGuideItemsBySession.delete(sessionId);
        screenGuide.clear(sessionId, {});
        await nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
      }
      try {
        await connectorRef.executeCompanionDslAction(sessionId, action, signal, dslTurnId);
        deps.log('companion-dsl', `executed kind=${action.kind} session=${sessionId} durationMs=${Date.now() - startedAt}`);
      } catch (err) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const secretText = typeof p.text === 'string' && p.text.length > 0 ? p.text : undefined;
        const sanitized = (secretText ? rawErr.split(secretText).join('[redacted]') : rawErr)
          .replace(/[\r\n\t]+/g, ' ')
          .slice(0, 160);
        deps.log('companion-dsl', `failed kind=${action.kind} session=${sessionId} durationMs=${Date.now() - startedAt} error=${sanitized}`);
        throw err;
      }
    },
    confirmAction: async (envelope: CompactDslDispatchEnvelope, signal: AbortSignal) => {
      const p = envelope.action.payload;
      const sessionId = dslOwners.get(envelope.responseId) ?? activeCompanionSessionId ?? 'companion-dsl';
      const result = await confirmCoordinator.request({
        sessionId,
        turnId: deps.currentTurn(sessionId) ?? envelope.responseId,
        actionLabel: typeof p.label === 'string' ? p.label : envelope.action.rawLine,
        reason: `Compact DSL confirmation (${envelope.action.kind})`,
        riskCategory: 'explicit',
        targetPoint: { x: typeof p.x === 'number' ? p.x : 480, y: typeof p.y === 'number' ? p.y : 320 },
        timeoutMs: typeof p.timeoutMs === 'number' ? p.timeoutMs : 5000,
        mode: envelope.action.kind === 'confirm' && p.review !== true ? 'pacing' : 'confirm',
        autoApproveOnTimeout: false,
        signal,
      });
      return result.decision === 'allow';
    },
    onStatusChange: status => {
      if (status.phase === 'cancelled') dslOwners.delete(status.responseId);
      deps.log('companion-dsl', `${status.phase} response=${status.responseId}${status.actionId ? ` action=${status.actionId}` : ''}${status.reason ? ` reason=${status.reason}` : ''}`);
    },
  });
  let hotkeyDaemonSupervisor: HotkeyDaemonSupervisor | undefined;
  let hotkeyChange = Promise.resolve();
  function serializeHotkeyChange<T>(change: () => Promise<T>): Promise<T> {
    const next = hotkeyChange.then(change);
    hotkeyChange = next.then(() => {}, () => {});
    return next;
  }
  const owners = new Map<string, Owner>(), turns = new Map<string, string>(), background = new Set<Promise<unknown>>();
  const lastCompanionSteerAt = new Map<string, number>();
  const lastReceiptsBySession = new Map<string, QuickInputTurnReceipt>();
  const companionReplyBuffers = new Map<string, string>();
  const contextResetNeededSessions = new Set<string>();
  const activeStepLabels = new Map<string, string>();
  let latestReceipt: QuickInputTurnReceipt | undefined;
  let activeCompanionSessionId: string | undefined;
  const companionSessionsFile = join(deps.configRoot, 'companion-sessions.json');
  const knownCompanionSessions = new Set<string>();
  const persistKnownCompanionSessions = (): void => {
    try {
      mkdirSync(deps.configRoot, { recursive: true });
      const items = [...knownCompanionSessions].slice(-500);
      const tmp = `${companionSessionsFile}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, JSON.stringify({ sessions: items }), { encoding: 'utf8', mode: 0o600 });
      renameSync(tmp, companionSessionsFile);
    } catch {
      /* best-effort persistence */
    }
  };
  try {
    if (existsSync(companionSessionsFile)) {
      const parsed = JSON.parse(readFileSync(companionSessionsFile, 'utf8')) as { sessions?: unknown };
      if (Array.isArray(parsed?.sessions)) {
        for (const entry of parsed.sessions) {
          if (typeof entry === 'string' && entry.trim()) {
            knownCompanionSessions.add(entry.trim());
          }
        }
      }
    }
  } catch {
    /* ignore corrupt cache */
  }
  const hostOverlayTitles = new Set<string>([
    'Klaus Computer Use',
    'Klaus Computer Use Cursor',
    'Klaus Computer Use Confirm',
    'Klaus Computer Use Diagnostics',
    'Klaus Computer Use Yield',
    'Klaus Permission Guide',
    'Klaus Permission Veil',
    'Klaus Permission Arrow',
    'Klaus Screen Guide',
    'Klaus Screen Companion',
    'Klaus Quick Input',
    'Klaus Desktop Canvas',
    'Klaus Companion Notes',
    'Klaus Pet',
    'Klaus Voice Chat',
    'Klaus Skill Recording',
  ]);
  let explicitOverlayWindowIds: number[] = [];
  let lastMergedOverlaySignature = '';
  const extractWindowCgId = (win: BrowserWindow): number | undefined => {
    if (process.platform !== 'darwin' || win.isDestroyed()) return undefined;
    try {
      const mediaId = win.getMediaSourceId();
      const match = /^window:(\d+):/.exec(mediaId);
      if (!match) return undefined;
      const wid = Number(match[1]);
      return Number.isInteger(wid) && wid > 0 ? wid : undefined;
    } catch {
      return undefined;
    }
  };
  const syncMergedExcludedWindowIds = (): void => {
    const merged = new Set<number>(explicitOverlayWindowIds);
    try {
      if (typeof BrowserWindow?.getAllWindows === 'function') {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win || win.isDestroyed()) continue;
          const title = typeof win.getTitle === 'function' ? win.getTitle() : '';
          if (!hostOverlayTitles.has(title)) continue;
          const wid = extractWindowCgId(win);
          if (wid !== undefined) merged.add(wid);
        }
      }
    } catch {
      /* BrowserWindow may be unavailable in non-Electron Node unit tests */
    }
    const sorted = [...merged].sort((a, b) => a - b);
    const sig = sorted.join(',');
    if (sig === lastMergedOverlaySignature) return;
    lastMergedOverlaySignature = sig;
    native.setExcludedWindowIds(sorted);
  };
  const attachOverlayWindowListeners = (win: BrowserWindow): void => {
    try {
      const refresh = () => syncMergedExcludedWindowIds();
      win.on('show', refresh);
      win.on('hide', refresh);
      win.on('closed', refresh);
      win.on('page-title-updated', refresh);
      syncMergedExcludedWindowIds();
    } catch { /* ignore */ }
  };
  const onBrowserWindowCreated = (_event: unknown, win: BrowserWindow): void => {
    attachOverlayWindowListeners(win);
  };
  try {
    if (typeof app?.on === 'function') {
      app.on('browser-window-created', onBrowserWindowCreated);
    }
    if (typeof BrowserWindow?.getAllWindows === 'function') {
      for (const win of BrowserWindow.getAllWindows()) attachOverlayWindowListeners(win);
    }
  } catch { /* non-Electron test harness */ }

  const formatActiveStepLabel = (toolName: string, args: Record<string, unknown>, lang: 'zh' | 'en'): string => {
    const appName = typeof args.app === 'string' && args.app.trim() ? args.app.trim() : undefined;
    if (toolName === 'open_app') return lang === 'zh' ? (appName ? `执行中 · 打开 ${appName}` : '执行中 · 打开应用') : (appName ? `Working · Open ${appName}` : 'Working · Open app');
    if (toolName === 'get_desktop_screenshot' || toolName === 'get_app_state') return lang === 'zh' ? (appName ? `执行中 · 查看 ${appName}` : '执行中 · 查看屏幕') : (appName ? `Working · View ${appName}` : 'Working · View screen');
    if (toolName === 'desktop_click' || toolName === 'click') return lang === 'zh' ? '执行中 · 点击' : 'Working · Click';
    if (toolName === 'desktop_type_text' || toolName === 'type_text' || toolName === 'desktop_paste' || toolName === 'paste') return lang === 'zh' ? '执行中 · 输入' : 'Working · Type';
    if (toolName === 'desktop_press_key' || toolName === 'press_key') return lang === 'zh' ? '执行中 · 快捷键' : 'Working · Shortcut';
    if (toolName === 'desktop_scroll' || toolName === 'scroll') return lang === 'zh' ? '执行中 · 滚动' : 'Working · Scroll';
    if (toolName === 'batch_actions') return lang === 'zh' ? '执行中 · 连续操作' : 'Working · Batch';
    if (toolName === 'show_screen_guide') return lang === 'zh' ? '执行中 · 屏幕标注' : 'Working · Guide';
    if (toolName === 'list_apps') return lang === 'zh' ? '执行中 · 查找应用' : 'Working · Find app';
    return lang === 'zh' ? '执行中' : 'Working';
  };
  let occlusionPollTimer: NodeJS.Timeout | undefined;
  let occlusionPollInFlight = false;
  let closing = false, shutdownFlight: Promise<{ complete: boolean }> | undefined;
  // The local usage ledger and the admin-provisioned enterprise policy are both
  // data on disk; neither contacts a network.
  const telemetry = new ComputerUseTelemetry(deps.configRoot, { log: message => deps.log('computer-use-telemetry', message) });
  const actionLedger = new ComputerUseActionLedger(deps.configRoot, { log: message => deps.log('computer-use-ledger', message) });
  const taskNotes = new ComputerUseTaskNotes(deps.configRoot, { log: message => deps.log('computer-use-notes', message) });
  const taskLedger = new ComputerUseTaskLedger(deps.configRoot);
  const crashedTasks = taskLedger.reconcileCrashedTasks();
  if (crashedTasks.length > 0) {
    deps.log('computer-use-ledger', `reconciled ${crashedTasks.length} orphaned running task(s) from crashed process`);
  }
  const sessionArchive = new ComputerUseSessionArchive(deps.configRoot, {
    log: message => deps.log('computer-use-archive', message),
    resolveFps: () => policy.get().companionCaptureFps,
    videoRecorder: process.platform === 'darwin'
      ? {
          start: (outputPath, opts) => native.request({
            resourceId: 'review-recorder',
            operationId: randomUUID(),
            generation: 1,
            sequence: 1,
            method: 'startReviewRecording',
            args: { path: outputPath, width: opts.width, height: opts.height, fps: opts.fps },
          }, AbortSignal.timeout(3000)),
          appendFrame: () => native.request({
            resourceId: 'review-recorder',
            operationId: randomUUID(),
            generation: 1,
            sequence: 1,
            method: 'appendReviewFrame',
            args: {},
          }, AbortSignal.timeout(1500)),
          appendAudio: (pcmBase64, opts) => native.request({
            resourceId: 'review-recorder',
            operationId: randomUUID(),
            generation: 1,
            sequence: 1,
            method: 'appendReviewAudio',
            args: {
              pcmBase64,
              sampleRate: opts?.sampleRate ?? 24000,
              channels: opts?.channels ?? 1,
              direction: opts?.direction ?? 'uplink',
            },
          }, AbortSignal.timeout(1500)),
          stop: () => native.request({
            resourceId: 'review-recorder',
            operationId: randomUUID(),
            generation: 1,
            sequence: 1,
            method: 'stopReviewRecording',
            args: {},
          }, AbortSignal.timeout(5000)),
        }
      : undefined,
  });
  setBorrowedShortcutLedgerDir(deps.configRoot);
  if (process.platform === 'darwin') {
    setNativeSymbolicHotKeyHandler(async (op, symbolicId, enabled) => {
      if (!native.availability().available) {
        return { ok: false, error: 'Native helper unavailable for symbolic hotkey toggle.' };
      }
      try {
        const res = await native.request({
          resourceId: 'symbolic-hotkey',
          operationId: randomUUID(),
          generation: 1,
          sequence: 1,
          method: op === 'borrow' ? 'borrowSymbolicHotKey' : 'restoreSymbolicHotKey',
          args: op === 'borrow' ? { symbolicId } : { symbolicId, enabled: enabled !== false },
        }, AbortSignal.timeout(1500));
        const row = res && typeof res === 'object' ? res as Record<string, unknown> : {};
        if (row.ok !== true) deps.log('symbolic-hotkey', 'Native ' + op + ' failed: ' + String(row.cgError ?? 'unavailable'));
        return {
          ok: row.ok === true,
          wasEnabled: typeof row.wasEnabled === 'boolean' ? row.wasEnabled : undefined,
          isNowEnabled: typeof row.isNowEnabled === 'boolean' ? row.isNowEnabled : undefined,
          ...(row.ok !== true ? { error: `Native symbolic hotkey ${op} failed (${String(row.backend ?? row.cgError ?? 'unknown')})` } : {}),
        };
      } catch (error) {
        deps.log('symbolic-hotkey', String(error));
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
    void recoverStaleBorrowedShortcuts({ ledgerDir: deps.configRoot }).catch(() => {});
  }
  const diagnostics = new ComputerUseDiagnosticsCollector(deps.configRoot);
  const diagnosticsHud = new ComputerUseDiagnosticsHud({
    nativeOverlay,
    language: () => resolvedLanguage(),
    log: message => deps.log('computer-use-diagnostics-hud', message),
  });
  diagnostics.subscribe(snapshot => {
    diagnosticsHud.update(snapshot);
  });
  const fastTrack = deps.completeText
    ? new ComputerUseFastTrack({
        configRoot: deps.configRoot,
        completeText: deps.completeText,
        cancelTextCompletion: deps.cancelTextCompletion,
        completeMultimodal: deps.completeMultimodal,
        cancelMultimodalCompletion: deps.cancelMultimodalCompletion,
        log: message => deps.log('computer-use-fast-track', message),
      })
    : undefined;
  const managedPolicy = new ManagedComputerUsePolicyReader();
  let serverLaunchRecorded = false;
  const policy: ComputerUsePolicyService = new ComputerUsePolicyService({ configRoot: deps.configRoot, availability: () => backend.availability(),
    loginPassword: native.loginPassword, taskScope: deps.taskScope, managedPolicy: () => managedPolicy.read(), telemetry,
    enabledChanged: async (enabled, signal) => {
      if (!enabled && !policy.get().companionEnabled) {
        await Promise.all([...owners.keys()].filter(id => policy.taskScope(id) === undefined).map(releaseSession));
      }
      signal.throwIfAborted(); await deps.enabledChanged(signal);
    },
  });
  for (const id of knownCompanionSessions) {
    policy.markCompanionSession(id);
  }
  const desktopCanvases = new DesktopCanvasWindowManager({
    nativeOverlay,
    log: message => deps.log('desktop-canvas-windows', message),
    allowCapture: () => policy.get().companionAllowModelSeeUi,
  });
  const companionNotesWindow = new CompanionNotesWindow({
    nativeOverlay,
    log: message => deps.log('companion-notes-window', message),
    getState: () => {
      const current = policy.get();
      const targetSession = activeCompanionSessionId ?? overlayOwner ?? 'default';
      const rows = taskNotes.list(targetSession);
      return {
        language: resolvedLanguage(),
        alwaysOnTop: current.companionNotesAlwaysOnTop,
        taskNotes: rows.map(row => ({
          id: row.id,
          text: row.title ? `${row.title}: ${row.content}` : row.content,
          done: Boolean(row.done),
          updatedAtMs: Date.parse(row.updatedAt) || undefined,
        })),
        customRules: current.customRules,
      };
    },
    onAddNote: text => {
      const targetSession = activeCompanionSessionId ?? overlayOwner ?? 'default';
      const trimmed = text.trim();
      if (!trimmed) return;
      taskNotes.upsert({
        sessionId: targetSession,
        title: trimmed.slice(0, 48),
        content: trimmed,
        author: 'user',
      });
      companionNotesWindow.refresh();
    },
    onToggleNote: id => {
      taskNotes.toggleDone(id);
      companionNotesWindow.refresh();
    },
    onDeleteNote: id => {
      taskNotes.remove(id);
      companionNotesWindow.refresh();
    },
    onClearCompleted: () => {
      const protectedSessions = new Set<string>([...turns.keys()]);
      if (activeCompanionSessionId) protectedSessions.add(activeCompanionSessionId);
      taskNotes.clearCompleted(protectedSessions);
      companionNotesWindow.refresh();
    },
    onSaveCustomRules: rules => {
      void policy.setCustomRules({ customRules: rules }).then(() => companionNotesWindow.refresh()).catch(() => {});
    },
    onToggleAlwaysOnTop: pinned => {
      void policy.setWorkspaceOptions({ companionNotesAlwaysOnTop: pinned }).then(() => companionNotesWindow.refresh()).catch(() => {});
    },
  });
  let overlayOwner: string | undefined;
  let overlayTurn: string | undefined;
  let yieldBarOwner: { sessionId: string; turnId: string } | undefined;
  const resolvedLanguage = (): 'zh' | 'en' => {
    const lang = deps.language?.();
    return typeof lang === 'string' && lang.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  };
  let cursorDepartedTurn: string | undefined;
  const resolveIslandOrigin = (): { x: number; y: number } => {
    try {
      const displays = screenGuideOverlay.displays();
      const primary = displays[0];
      if (primary) {
        return {
          x: Math.round(primary.bounds.x + primary.bounds.width / 2),
          y: Math.round(primary.bounds.y + 38),
        };
      }
    } catch { /* headless fallback */ }
    return { x: 720, y: 38 };
  };
  const syncWorkspaceSettings = (): void => {
    const current = policy.get();
    sessionArchive.configure({
      enabled: current.reviewRecordingEnabled,
      ...(current.reviewRecordingDir ? { directory: current.reviewRecordingDir } : { directory: join(deps.configRoot, 'computer-use-archives') }),
      retentionMinutes: current.reviewRecordingRetentionMinutes,
      maxMb: current.reviewRecordingMaxMb,
    });
    diagnostics.configure({
      hudEnabled: current.diagnosticsHudEnabled,
      drawingTraceEnabled: current.drawingTraceEnabled,
    });
    softYield.updateQuietPeriods({
      pointer: current.softYieldPointerMs,
      keyboard: current.softYieldKeyboardMs,
      click: current.softYieldClickMs,
    });
    if (process.platform === 'darwin' && native.availability().available) {
      void native.request({
        resourceId: 'companion-gesture-tap',
        operationId: randomUUID(),
        generation: 1,
        sequence: 1,
        method: 'setCompanionGestureTap',
        args: { enabled: current.companionEnabled },
      }, AbortSignal.timeout(1500)).catch(() => {});
    }
    if (current.diagnosticsHudEnabled) diagnosticsHud.update(diagnostics.snapshot());
    else diagnosticsHud.hide();
  };
  const screenGuideOverlay = new ScreenGuideOverlay({
    log: message => deps.log('screen-guide-overlay', message),
    onDisplayTopologyChanged: displays => { screenGuide.reconcileDisplays(displays); },
    onDismissGroup: groupId => { screenGuide.dismissGroup(groupId); },
    onMovePlatter: (id, dx, dy) => { screenGuide.updatePlatterOffset(id, dx, dy); },
    nativeOverlay,
  });
  const syncOcclusionPoll = (): void => {
    const needsGuidePoll = screenGuide.hasWindowAnchoredAnnotations();
    const needsHudPoll = policy.get().diagnosticsHudEnabled;
    const shouldPoll = !closing && (needsGuidePoll || needsHudPoll) && metadataNative.availability().available;
    if (!shouldPoll) {
      if (occlusionPollTimer) {
        clearInterval(occlusionPollTimer);
        occlusionPollTimer = undefined;
      }
      return;
    }
    if (occlusionPollTimer) return;
    const sample = (): void => {
      const wantGuide = screenGuide.hasWindowAnchoredAnnotations();
      const wantHud = policy.get().diagnosticsHudEnabled;
      if (closing || occlusionPollInFlight || (!wantGuide && !wantHud)) {
        if (!wantGuide && !wantHud && occlusionPollTimer) {
          clearInterval(occlusionPollTimer);
          occlusionPollTimer = undefined;
        }
        return;
      }
      occlusionPollInFlight = true;
      const ac = new AbortController();
      const timeout = setTimeout(() => ac.abort(), 1500);
      timeout.unref?.();
      void metadataNative.request({
        resourceId: 'screen-guide-occlusion',
        operationId: randomUUID(),
        generation: 1,
        sequence: 1,
        method: 'foregroundWindow',
        args: {},
      }, ac.signal).then(raw => {
        if (closing) return;
        const row = object(raw);
        const pid = typeof row.pid === 'number' && Number.isSafeInteger(row.pid) && row.pid > 0 ? row.pid : undefined;
        const windowId = typeof row.windowId === 'number' && Number.isSafeInteger(row.windowId) && row.windowId > 0 ? row.windowId : undefined;
        const bundleId = typeof row.bundleId === 'string' && row.bundleId.trim() ? row.bundleId.trim() : undefined;
        const appName = typeof row.appName === 'string' && row.appName.trim()
          ? row.appName.trim()
          : typeof row.name === 'string' && row.name.trim()
            ? row.name.trim()
            : undefined;
        const rawBounds = row.bounds && typeof row.bounds === 'object' && !Array.isArray(row.bounds)
          ? row.bounds as Record<string, unknown>
          : undefined;
        const fgBounds = rawBounds
          && typeof rawBounds.x === 'number' && typeof rawBounds.y === 'number'
          && typeof rawBounds.width === 'number' && typeof rawBounds.height === 'number'
          && rawBounds.width > 0 && rawBounds.height > 0
          ? { x: rawBounds.x, y: rawBounds.y, width: rawBounds.width, height: rawBounds.height }
          : undefined;
        const secureInputActive = typeof row.secureInputActive === 'boolean' ? row.secureInputActive : undefined;
        const secureInputPid = typeof row.secureInputPid === 'number' && Number.isSafeInteger(row.secureInputPid) && row.secureInputPid > 0
          ? row.secureInputPid
          : undefined;
        if (screenGuide.hasWindowAnchoredAnnotations()) {
          screenGuide.updateWindowOcclusion(
            pid !== undefined || bundleId !== undefined || windowId !== undefined
              ? {
                  ...(windowId !== undefined ? { windowId } : {}),
                  ...(bundleId !== undefined ? { bundleId } : {}),
                  ...(pid !== undefined ? { pid } : {}),
                  ...(fgBounds ? { bounds: fgBounds } : {}),
                  coordinateSpace: process.platform === 'win32' ? 'physical' : 'logical',
                }
              : null,
          );
        }
        diagnostics.recordForeground({
          appName,
          bundleId,
          pid,
          windowId,
          bounds: fgBounds,
          windowTitle: typeof row.title === 'string' ? row.title : undefined,
          ...(secureInputActive !== undefined ? { secureInputActive } : {}),
          ...(secureInputPid !== undefined ? { secureInputPid } : {}),
        });
      }).catch(() => {
        // Best-effort live occlusion refresh; helper unavailability never breaks guides.
      }).finally(() => {
        clearTimeout(timeout);
        occlusionPollInFlight = false;
      });
    };
    occlusionPollTimer = setInterval(sample, 700);
    occlusionPollTimer.unref?.();
  };
  const screenGuide = new ScreenGuideService({
    displays: () => screenGuideOverlay.displays(),
    convertPoint: (point, space) => screenGuideOverlay.convertPoint(point, space),
    onChange: (annotations, nowMs) => {
      const overlayAnnotations = annotations.filter(item => !item.canvasId);
      const canvasGroups = new Map<string, typeof annotations[number][]>();
      for (const item of annotations) {
        if (!item.canvasId) continue;
        const list = canvasGroups.get(item.canvasId) ?? [];
        list.push(item);
        canvasGroups.set(item.canvasId, list);
      }
      for (const existingId of desktopCanvases.listIds()) {
        if (!canvasGroups.has(existingId)) desktopCanvases.closeCanvas(existingId);
      }
      for (const [canvasId, items] of canvasGroups.entries()) {
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const it of items) {
          minX = Math.min(minX, it.x);
          minY = Math.min(minY, it.y);
          maxX = Math.max(maxX, it.x + (it.width ?? 260));
          maxY = Math.max(maxY, it.y + (it.height ?? 160));
        }
        const pad = 24;
        desktopCanvases.upsert({
          id: canvasId,
          title: items.find(it => it.label)?.label?.slice(0, 32) ?? `Canvas ${canvasId}`,
          bounds: {
            x: Math.round(Number.isFinite(minX) ? minX - pad : 120),
            y: Math.round(Number.isFinite(minY) ? minY - pad : 120),
            width: Math.max(220, Math.round((Number.isFinite(maxX - minX) ? maxX - minX : 280) + pad * 2)),
            height: Math.max(140, Math.round((Number.isFinite(maxY - minY) ? maxY - minY : 180) + pad * 2)),
          },
          frosted: true,
          annotations: items,
        });
      }
      screenGuideOverlay.render(overlayAnnotations, nowMs);
      syncOcclusionPoll();
      deps.onControlStateChange?.();
    },
    onDismissed: event => {
      deps.log('screen-guide-dismissed', JSON.stringify(event));
      deps.onControlStateChange?.();
    },
  });
  let confirmCoordinator!: InPlaceConfirmCoordinator;
  const confirmCard = new ComputerUseConfirmCard({
    language: () => deps.language?.(),
    log: message => deps.log('computer-use-confirm-card', message),
    isVoiceConfirmSurfaceFocused: () => deps.isSelfCompanionFocused?.() === true,
    canConfirmByVoice: deps.canConfirmByVoice,
    nativeOverlay,
    onDecision: (requestId, decision, method) => {
      confirmCoordinator.respond(requestId, decision, method);
    },
  });
  confirmCoordinator = new InPlaceConfirmCoordinator({
    present: card => {
      confirmCard.present(card);
    },
    dismiss: requestId => {
      confirmCard.dismiss(requestId);
    },
    displays: () => confirmCard.displays(),
    voicePromptVisible: requestId => !nativeOverlay?.available || confirmCard.voicePromptVisible(requestId),
    convertPoint: (point, space) => confirmCard.convertPoint(point, space),
    onStateChange: () => { deps.onControlStateChange?.(); },
  });
  const aiCursorOverlay = new AiCursorOverlay({
    log: message => deps.log('ai-cursor-overlay', message),
    convertPoint: (point, space) => screenGuideOverlay.convertPoint(point, space),
    style: () => policy.get().companionCursorStyle,
    nativeOverlay,
  });
  const softYield = new SoftYieldController({
    isSelfCompanionFocused: () => deps.isSelfCompanionFocused?.() === true,
    onEscalateHardPause: (sessionId, turnId, source) => {
      const normalized = source === 'keyboard' ? 'keyboard' : source === 'wheel' ? 'wheel' : 'mouse';
      pauseActiveControl(sessionId, turnId, normalized);
    },
    onStateChange: () => {
      const target = resolveActiveControlSession();
      const activeYield = target ? softYield.snapshot(target) : undefined;
      diagnostics.recordSoftYield(
        activeYield && activeYield.active
          ? `yielding:${activeYield.category ?? 'input'}`
          : 'idle',
      );
      if (deltaFrameStream.isActive()) {
        if (activeYield?.active && !deltaFrameStream.isPaused()) {
          void deltaFrameStream.pause().catch(() => {});
        } else if (!activeYield?.active && deltaFrameStream.isPaused()) {
          void deltaFrameStream.resume(true).catch(() => {});
        }
      }
      deps.onControlStateChange?.();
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
  syncWorkspaceSettings();
  let pendingScreenshots = Promise.resolve();
  const connector = new ComputerUseConnector({ policy, backend,
    onActionStarted: deps.onActionStarted,
    screenGuide,
    screenGuideCoordinateSpace: process.platform === 'win32' ? 'physical' : 'logical',
    // The full-desktop surface stitches every visible display and drives global
    // input on both macOS and Windows.
    desktopAvailable: process.platform === 'win32' || process.platform === 'darwin',
    escapeStopMessage: process.platform === 'win32' ? ESCAPE_STOP_MESSAGES.windows : ESCAPE_STOP_MESSAGES.macos,
    currentModelCapabilities: deps.activeModelCapabilities,
    availableModelsForSource: deps.availableModelsForSource,
    fastTrack,
    requestInPlaceConfirm: request => confirmCoordinator.request(request),
    waitIfSoftYielding: (sessionId, signal) => softYield.waitIfYielding(sessionId, signal),
    isFrameFresh: (sessionId, capturedAtMs) => softYield.isFrameFresh(sessionId, capturedAtMs),
    recentSoftYieldResume: sessionId => softYield.recentResumeGrace(sessionId),
    shouldRestoreTargetFocus: sessionId => {
      const steeredAt = lastCompanionSteerAt.get(sessionId);
      if (steeredAt === undefined) return false;
      if (Date.now() - steeredAt > 3_000) {
        lastCompanionSteerAt.delete(sessionId);
        return false;
      }
      return true;
    },
    onPointerActivity: event => {
      if (event.kind === 'click' || event.kind === 'drag') {
        const logicalPoint = event.space === 'physical' && process.platform === 'win32'
          ? screen.screenToDipPoint({ x: Math.round(event.point.x), y: Math.round(event.point.y) })
          : event.point;
        deps.dodgeCompanionIsland?.(logicalPoint);
      }
      const pointerSpeed = policy.get().pointerSpeed;
      const turnKey = `${overlayOwner ?? activeCompanionSessionId ?? ''}:${overlayTurn ?? ''}`;
      if (turnKey !== ':' && cursorDepartedTurn !== turnKey) {
        cursorDepartedTurn = turnKey;
        aiCursorOverlay.departFromIsland(resolveIslandOrigin(), event.point, {
          space: event.space,
          phase: event.kind === 'click' ? 'clicking' : 'moving',
          button: event.button ?? 'left',
          pointerSpeed,
        });
        return;
      }
      if (event.kind === 'click') {
        aiCursorOverlay.showAt(event.point, { space: event.space, phase: 'clicking', button: event.button ?? 'left', pointerSpeed });
      } else if (event.kind === 'drag' && event.to) {
        aiCursorOverlay.animateDrag(event.point, event.to, { space: event.space, pointerSpeed });
      } else {
        aiCursorOverlay.showAt(event.point, { space: event.space, phase: 'moving', pointerSpeed });
      }
    },
    openUrl: async url => {
      await shell.openExternal(url);
    },
    inspectDisplays: () => {
      const primary = screen.getPrimaryDisplay().id;
      const pointer = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id;
      return screen.getAllDisplays().map(({ id, bounds }) => ({
        display_id: id >>> 0, bounds, primary: id === primary, pointer: id === pointer,
      }));
    },
    onLedgerEntry: entry => { actionLedger.record(entry); },
    taskNotes,
    sessionArchive,
    diagnostics,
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
    queueCompanionScreenshot: (data, mime) => {
      pendingScreenshots = pendingScreenshots
        .then(() => storeScreenshotCopy(Buffer.from(data, 'base64'), mime, deps.configRoot))
        .catch(error => deps.log('computer-use-screenshot', String(error)));
    },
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
  connectorRef = connector;
  const overlay = new ComputerUseOverlay({ nativeOverlay, language: () => deps.language?.(), log: message => deps.log('computer-use-overlay', message) });
  // The banner belongs to the session whose call armed it, independent of whether the
  // escape watch itself could arm; that session's turn end or release hides it.
  let lastShownReceiptKey = '';
  let lastVoicePhase: 'idle' | 'listening' | 'speaking' | undefined;
  const syncNativeIslandInternal = (options?: { voicePhase?: 'idle' | 'listening' | 'speaking' }): void => {
    if (!nativeOverlay.available) return;
    if (options && 'voicePhase' in options) lastVoicePhase = options.voicePhase;
    const voicePhase = options?.voicePhase ?? lastVoicePhase;
    const quickInputOpen = deps.isCompanionIslandVisible?.() === true;
    const nativePanelActive = deps.isNativeCompanionPanelActive?.() === true;
    const state = currentControlState();
    const isControl = state.mode === 'control-companion';
    const active = isControl || voicePhase === 'listening' || voicePhase === 'speaking';
    const receipt = state.lastReceipt;
    const expanded = deps.isNativeCompanionComposerActive?.() === true;
    if (quickInputOpen && !nativePanelActive) {
      void nativeOverlay.companionIsland({ visible: false });
      return;
    }
    if (!quickInputOpen && !active) {
      if (deps.syncNativeCompanionIsland) deps.syncNativeCompanionIsland({ visible: false });
      else void nativeOverlay.companionIsland({ visible: false });
    }
    if (receipt && receipt.stepCount > 0 && policy.isCompanionSession(receipt.sessionId)) {
      const key = JSON.stringify([receipt.sessionId, receipt.completedAt, receipt.stepCount]);
      if (key !== lastShownReceiptKey) {
        lastShownReceiptKey = key;
        if (!expanded && !deps.isCompanionVoiceBusy?.()) {
          void nativeOverlay.receiptCard({
            visible: true,
            title: resolvedLanguage() === 'zh'
              ? `${receipt.stepCount} 步 · ${(receipt.totalDurationMs / 1000).toFixed(1)} 秒`
              : `${receipt.stepCount} ${receipt.stepCount === 1 ? 'step' : 'steps'} · ${(receipt.totalDurationMs / 1000).toFixed(1)}s`,
            summary: receipt.summaryText || receipt.appName || (resolvedLanguage() === 'zh' ? '已完成' : 'Completed'),
            foldProgress: 1, animate: true, autoDismissMs: 5000,
          });
        }
      }
      return;
    }
    if (quickInputOpen || !active) return;
    const phase = state.status === 'paused'
      ? 'paused'
      : voicePhase === 'listening'
        ? 'listening'
        : voicePhase === 'speaking'
          ? 'thinking'
          : 'controlling';
    const label = state.activeStepLabel || state.appName || (resolvedLanguage() === 'zh' ? '屏幕协作中' : 'Screen Companion');
    void nativeOverlay.receiptCard({ visible: false });
    if (deps.syncNativeCompanionIsland) {
      // Single source of truth through QuickInputRuntime so main-window-initiated control
      // keeps nativeVisible & expanded composer state synchronized (D2-FIX-07).
      deps.syncNativeCompanionIsland({ visible: true, phase, label });
    } else {
      void nativeOverlay.companionIsland({
        visible: true,
        form: 'collapsed',
        phase,
        label,
        companionModelSpeed: state.companionModelSpeed,
        audioLevel: voicePhase === 'listening' ? 0.65 : voicePhase === 'speaking' ? 0.52 : 0.28,
        animate: phase === 'listening' || phase === 'thinking',
      });
    }
  };
  const syncControlBannerVisibility = (): void => {
    const islandVisible = deps.isCompanionIslandVisible?.() === true;
    if (nativeOverlay.available) {
      // On macOS with the native AppKit/Metal overlay active, never spawn overlapping
      // transparent Electron BrowserWindows for yieldBar or control banner; route both
      // control and soft-yield pause states to the native CompanionIsland surface.
      overlay.hide();
      yieldBar.hide();
      syncNativeIslandInternal();
      return;
    }
    if (yieldBarOwner) {
      overlay.hide();
      // Keep the compact yield resume/stop bar visible whenever paused by user intervention
      // so the user always has an immediate Resume / Stop affordance.
      yieldBar.show();
      return;
    }
    yieldBar.hide();
    if (overlayOwner) {
      const showOverlay = shouldShowComputerUseBanner({
        isCompanionSession: policy.isCompanionSession(overlayOwner),
        isCompanionIslandVisible: islandVisible,
      });
      if (showOverlay) overlay.show();
      else overlay.hide();
      return;
    }
    overlay.hide();
  };
  let idleOverlayDisposeTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleIdleOverlayDisposal = (): void => {
    if (idleOverlayDisposeTimer) clearTimeout(idleOverlayDisposeTimer);
    if (overlayOwner || yieldBarOwner || screenGuide.list().length > 0) return;
    idleOverlayDisposeTimer = setTimeout(() => {
      idleOverlayDisposeTimer = undefined;
      if (closing || overlayOwner || yieldBarOwner || screenGuide.list().length > 0) return;
      // Release idle Chromium overlay renderers after 60s of inactivity to keep background RSS low.
      aiCursorOverlay.hide();
    }, 60_000);
    idleOverlayDisposeTimer.unref?.();
  };
  const hideOverlayFor = (id: string): void => {
    let changed = false;
    softYield.clearSession(id);
    if (overlayOwner === id) {
      overlayOwner = undefined;
      overlayTurn = undefined;
      cursorDepartedTurn = undefined;
      overlay.hide();
      aiCursorOverlay.returnToIsland(resolveIslandOrigin());
      void sessionArchive.stopVideoSegment(id);
      changed = true;
    }
    if (yieldBarOwner?.sessionId === id) { yieldBarOwner = undefined; yieldBar.hide(); changed = true; }
    if (changed) {
      deps.onControlStateChange?.();
      scheduleIdleOverlayDisposal();
    }
  };
  const resolveActiveControlSession = (requested?: string): string | undefined => {
    if (requested && (owners.has(requested) || activeCompanionSessionId === requested)) return requested;
    if (yieldBarOwner?.sessionId) return yieldBarOwner.sessionId;
    if (overlayOwner) return overlayOwner;
    const activeGuides = screenGuide.list();
    if (activeGuides[0]?.sessionId) return activeGuides[0].sessionId;
    return activeCompanionSessionId;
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
    softYield.clearSession(sessionId);
    softYield.markPictureRequiredAfter(sessionId, Date.now());
    confirmCoordinator.cancelSession(sessionId, 'cancel');
    cursorDepartedTurn = undefined;
    aiCursorOverlay.returnToIsland(resolveIslandOrigin());
    void userYieldWatcher.stop();
    if (deltaFrameStream.isActive()) {
      void deltaFrameStream.pause().catch(() => {});
    }
    overlay.hide();
    yieldBarOwner = { sessionId, turnId };
    syncControlBannerVisibility();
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
    syncControlBannerVisibility();
    if (overlayTurn && !connector.turnStopped(targetSessionId, overlayTurn)) {
      escapeWatcher.ensure(targetSessionId, overlayTurn);
      if (policy.yieldOnInputEnabled() && !lockedUseWatcher.watching) {
        userYieldWatcher.ensure(targetSessionId, overlayTurn);
      }
    }
    if (deltaFrameStream.isActive()) {
      void deltaFrameStream.resume(true).catch(() => {});
    }
    deps.onControlStateChange?.();
    const feedback = resolvedLanguage() === 'zh' ? '已继续控制' : 'Control resumed';
    return { ok: true, resumed: true, sessionId: targetSessionId, feedback };
  };
  const stopActiveControl = (requestedSessionId?: string): { ok: boolean; stopped: boolean; sessionId?: string; feedback?: string } => {
    const targetSessionId = resolveActiveControlSession(requestedSessionId);
    const clearedGuides = targetSessionId
      ? screenGuide.clearSession(targetSessionId, { preserveInterrupt: true })
      : screenGuide.clearAll();
    const turnId = targetSessionId
      ? (yieldBarOwner?.sessionId === targetSessionId ? yieldBarOwner.turnId : undefined)
        ?? (overlayOwner === targetSessionId ? overlayTurn : undefined)
        ?? turns.get(targetSessionId)
        ?? connector.activeControlSummary(targetSessionId)?.turnId
      : undefined;
    if (targetSessionId && turnId) {
      connector.stopTurn(targetSessionId, turnId);
    }
    const hadCompanionSession = Boolean(activeCompanionSessionId && (!targetSessionId || activeCompanionSessionId === targetSessionId));
    const prevCompanionSessionId = activeCompanionSessionId;
    if (hadCompanionSession && activeCompanionSessionId) {
      const interruptId = activeCompanionSessionId;
      activeCompanionSessionId = undefined;
      try { void Promise.resolve(deps.interruptSession?.(interruptId)).catch(() => {}); } catch { /* ignore */ }
    }
    const cancelledDsl = streamingDslExecutor.cancelAll('stop');
    if (cancelledDsl > 0 || hadCompanionSession) {
      void deps.onCancelStreamingDsl?.(targetSessionId ?? prevCompanionSessionId ?? 'companion-dsl', 'stop');
    }
    void stopCompanionDeltaStream();
    if (targetSessionId) softYield.clearSession(targetSessionId);
    else softYield.clearAll();
    confirmCoordinator.cancelSession(targetSessionId, 'cancel');
    cursorDepartedTurn = undefined;
    aiCursorOverlay.returnToIsland(resolveIslandOrigin());
    if (targetSessionId) void sessionArchive.stopVideoSegment(targetSessionId);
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
    const stopped = Boolean((targetSessionId && turnId) || clearedGuides > 0 || hadCompanionSession || cancelledDsl > 0);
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
    activeStepLabel?: string;
    pointerSpeed?: 'slow' | 'medium' | 'fast';
    keepActiveOnHide?: boolean;
    companionEnabled?: boolean;
    companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
    companionDefaultInput?: 'voice' | 'text';
    companionAutoVoice?: boolean;
    companionSoundCue?: boolean;
    companionTtsSummary?: boolean;
    companionFocusLock?: boolean;
    companionWaveformPreset?: 'calm' | 'balanced' | 'reactive' | 'vivid';
    companionHaloBrightenMs?: number;
    companionHaloDimMs?: number;
    companionWaveformFallSpeed?: number;
    lastReceipt?: QuickInputTurnReceipt;
    notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>;
  } => {
    const targetSessionId = resolveActiveControlSession(requestedSessionId);
    const guides = targetSessionId ? screenGuide.list(targetSessionId) : screenGuide.list();
    const guideCount = guides.length;
    const summary = targetSessionId ? connector.activeControlSummary(targetSessionId) : undefined;
    const settingsSnap = policy.get();
    const receipt = (requestedSessionId ? lastReceiptsBySession.get(requestedSessionId) : undefined)
      ?? (targetSessionId ? lastReceiptsBySession.get(targetSessionId) : undefined)
      ?? latestReceipt;
    const activeStepLabel = (targetSessionId ? activeStepLabels.get(targetSessionId) : undefined)
      ?? (activeCompanionSessionId ? activeStepLabels.get(activeCompanionSessionId) : undefined);
    const notes = taskNotes.list().slice(0, 6).map(entry => ({
      id: entry.id,
      title: entry.title,
      preview: entry.content.replace(/\s+/g, ' ').trim().slice(0, 160),
      updatedAt: entry.updatedAt,
    }));
    const companionPrefs = {
      pointerSpeed: settingsSnap.pointerSpeed,
      keepActiveOnHide: settingsSnap.keepActiveOnHide,
      companionEnabled: settingsSnap.companionEnabled,
      companionModelSpeed: settingsSnap.companionModelSpeed,
      companionDefaultInput: settingsSnap.companionDefaultInput,
      companionAutoVoice: settingsSnap.companionAutoVoice,
      companionSoundCue: settingsSnap.companionSoundCue,
      companionTtsSummary: settingsSnap.companionTtsSummary,
      companionFocusLock: settingsSnap.companionFocusLock,
      companionWaveformPreset: settingsSnap.companionWaveformPreset,
      companionHaloBrightenMs: settingsSnap.companionHaloBrightenMs,
      companionHaloDimMs: settingsSnap.companionHaloDimMs,
      companionWaveformFallSpeed: settingsSnap.companionWaveformFallSpeed,
      ...(notes.length > 0 ? { notes } : {}),
    };
    const paused = Boolean(
      (yieldBarOwner && (!targetSessionId || yieldBarOwner.sessionId === targetSessionId))
      || summary?.paused,
    );
    const controlling = Boolean(overlayOwner && (!targetSessionId || overlayOwner === targetSessionId));
    const companionSessionActive = Boolean(activeCompanionSessionId && (!targetSessionId || activeCompanionSessionId === targetSessionId));
    if (!paused && !controlling && guideCount === 0 && !companionSessionActive) {
      return {
        mode: 'new-conversation',
        guideCount: 0,
        ...companionPrefs,
        ...(receipt ? { lastReceipt: receipt } : {}),
      };
    }
    const status = paused
      ? 'paused'
      : controlling || (companionSessionActive && settingsSnap.enabled)
        ? 'controlling'
        : 'guiding';
    return {
      mode: 'control-companion',
      ...(targetSessionId ? { sessionId: targetSessionId } : {}),
      status,
      guideCount,
      ...(summary?.appName ? { appName: summary.appName } : {}),
      ...(activeStepLabel ? { activeStepLabel } : {}),
      ...companionPrefs,
      ...(receipt && status !== 'controlling' && !companionSessionActive ? { lastReceipt: receipt } : {}),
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
    if (payload.text === '__receipt_undo__') {
      const lang = resolvedLanguage();
      const sessionId = payload.sessionId ?? latestReceipt?.sessionId ?? activeCompanionSessionId;
      const entries = actionLedger.list(sessionId ? { sessionId, limit: 1 } : { limit: 1 });
      const latest = entries[0];
      if (!latest || latest.undoHint === 'none') {
        return {
          handled: true,
          reason: 'no-target',
          feedback: lang === 'zh' ? '当前没有可撤销的操作' : 'Nothing to undo',
        };
      }
      const undone = await undoLedgerEntry(latest.id);
      return {
        handled: true,
        reason: undone.ok ? 'executed' : 'failed',
        feedback: undone.message || (undone.ok ? (lang === 'zh' ? '已撤销上一步操作' : 'Undid last action') : (lang === 'zh' ? '无法撤销上一步操作' : 'Could not undo last action')),
      };
    }
    const targetSessionId = resolveActiveControlSession(payload.sessionId);
    const guideCount = (targetSessionId ? screenGuide.list(targetSessionId) : screenGuide.list()).length;
    const summary = targetSessionId ? connector.activeControlSummary(targetSessionId) : undefined;
    const controlActive = Boolean(
      (overlayOwner && (!targetSessionId || overlayOwner === targetSessionId))
      || (yieldBarOwner && (!targetSessionId || yieldBarOwner.sessionId === targetSessionId))
      || summary?.paused,
    );
    const guidesVisible = guideCount > 0;
    const confirmPending = confirmCoordinator.pending;
    if (!controlActive && !guidesVisible && !confirmPending) return { handled: false, reason: 'inactive' };
    const isPretranscription = payload.source === 'pretranscription';
    const matched = isPretranscription
      ? matchPretranscriptionFastCommand(payload.text, { controlActive, guidesVisible, confirmPending, silenceMs: payload.silenceMs })
      : matchFastCommand(payload.text, { controlActive, guidesVisible, confirmPending });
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
      case 'confirm_allow':
      case 'confirm_deny': {
        const allow = matched.kind === 'confirm_allow';
        const owner = payload.sessionId ?? targetSessionId;
        const resolved = !isPretranscription && owner && confirmCoordinator.resolveByVoice(allow ? 'allow' : 'deny', owner);
        if (!resolved) return { handled: false, action: matched.kind, reason: 'no-target' };
        recordPretranscriptionIfNeeded(true);
        return {
          handled: true,
          action: matched.kind,
          reason: 'executed',
          feedback: fastCommandFeedback(matched.kind, lang),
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
    nativeOverlay,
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
      streamingDslExecutor.cancelAll('escape_stop');
      void deps.onCancelStreamingDsl?.(sessionId, 'escape_stop');
      void stopCompanionDeltaStream();
      screenGuide.clearAll();
      softYield.clearAll();
      confirmCoordinator.cancelSession(undefined, 'escape');
      aiCursorOverlay.hide();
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
      streamingDslExecutor.cancelAll('physical_input');
      void deps.onCancelStreamingDsl?.(sessionId, 'physical_input');
      void stopCompanionDeltaStream();
      screenGuide.clearAll();
      softYield.clearAll();
      confirmCoordinator.cancelSession(undefined, 'cancel');
      aiCursorOverlay.hide();
      connector.stopTurn(sessionId, turnId, relocked ? LOCK_PAUSE_MESSAGES.relocked : LOCK_PAUSE_MESSAGES.relockFailed);
      overlayOwner = undefined; overlayTurn = undefined; yieldBarOwner = undefined;
      overlay.hide(); yieldBar.hide();
      void lockedUseWatcher.stop();
      void userYieldWatcher.stop();
      deps.onControlStateChange?.();
    },
    onIdleStop: sessionId => { screenGuide.clearSession(sessionId); hideOverlayFor(sessionId); } });
  // Unlocked collaborative yield watcher: routes physical pointer/keyboard/click
  // events through the three-tier soft-yield silence controller so brief human
  // nudges pause only for their quiet period and auto-resume, while sustained
  // takeover escalates cleanly into a hard pause.
  const userYieldWatcher = new ComputerUseUserYieldWatcher({ command: deps.command,
    available: () => backend.availability().available,
    continuous: true,
    log: message => deps.log('computer-use-yield', message),
    onPhysicalInput: (sessionId, turnId, source) => {
      if (!policy.yieldOnInputEnabled()) return;
      if (confirmCoordinator.pending) return;
      const decision = softYield.recordInput(sessionId, turnId, source);
      if (decision.outcome !== 'ignored_self_focus') {
        softYield.markPictureRequiredAfter(sessionId, Date.now());
      }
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
      try {
        const s = policy.get();
        return s.enabled || s.companionEnabled;
      } catch { return false; }
    },
    tools: (sessionId?: string) => {
      try {
        const isCompanion = Boolean(sessionId && policy.isCompanionSession(sessionId));
        if (isCompanion) {
          const settings = policy.get();
          if (settings.enabled) return [...COMPANION_CORE_TOOLS];
          if (settings.companionEnabled) {
            return COMPANION_CORE_TOOLS.filter(tool => COMPANION_READONLY_TOOLS.has(tool.name));
          }
          return [...COMPANION_CORE_TOOLS];
        }
        if (policy.get().enabled) {
          return [...connector.tools, ...RECORDING_TOOLS];
        }
        for (const id of owners.keys()) {
          try { if (policy.taskScope(id) && policy.sessionSettings(id).enabled) return [...connector.tools, ...RECORDING_TOOLS]; } catch { /* ignore */ }
        }
        if (policy.get().companionEnabled) {
          return connector.tools.filter(tool => COMPANION_READONLY_TOOLS.has(tool.name));
        }
      } catch { /* fall through */ }
      return [...connector.tools, ...RECORDING_TOOLS];
    },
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
        if (name !== 'inspect') telemetry.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.toolCalled, toolName: name,
          durationMs: Math.round(performance.now() - started), terminalStatus,
          errorPresent: terminalStatus !== 'completed', sessionId: context.sessionId, turnId: context.turnId,
          ...(typeof row.app === 'string' ? { app: row.app } : {}) });
      }
    },
  });
  async function dispatchToolCall(name: string, args: Record<string, unknown>, context: HostMcpCallContext): Promise<unknown> {
    context.assertCurrent();
    const scoped = policy.taskScope(context.sessionId) !== undefined;
    if (scoped) {
      policy.guardSession(context.sessionId);
      if (recordingNames.has(name)) throw new Error('Friend tasks cannot record computer activity');
    } else if (!policy.get().enabled) {
      if (!policy.get().companionEnabled || !COMPANION_READONLY_TOOLS.has(name)) {
        throw new Error('Computer Use is disabled; enable Computer Use to operate applications.');
      }
      if (name === 'get_desktop_screenshot' && !connector.turnStopped(context.sessionId, context.turnId)) {
        escapeWatcher.ensure(context.sessionId, context.turnId);
      }
      return connector.call(name, args, context);
    }
    if (recordingNames.has(name)) return recordingConnector.call(name, args, context);
    // Read-only screen guide overlays never inject input and must not trigger
    // the active-control banner. Any already-armed Escape watch still clears
    // them immediately through onEscape and connector.stopTurn.
    if (name === 'inspect' || name === 'show_screen_guide' || name === 'clear_screen_guide' || name === 'write_task_note' || name === 'read_task_notes') {
      return connector.call(name, args, context);
    }
    // The in-use banner and physical watchers share the turn's lifetime; an
    // Escape-stopped or yield-paused turn must not re-arm them until resumed.
    if (!connector.turnStopped(context.sessionId, context.turnId) && !connector.turnPaused(context.sessionId, context.turnId)) {
      escapeWatcher.ensure(context.sessionId, context.turnId);
      if (policy.yieldOnInputEnabled() && !lockedUseWatcher.watching) {
        userYieldWatcher.ensure(context.sessionId, context.turnId);
      }
      overlayOwner = context.sessionId; overlayTurn = context.turnId; syncControlBannerVisibility();
      quotaGuard.startSession(context.sessionId, context.turnId, true);
      deps.onControlStateChange?.();
    }
    const stepLabel = formatActiveStepLabel(name, args, resolvedLanguage());
    activeStepLabels.set(context.sessionId, stepLabel);
    taskLedger.recordTaskStart({ sessionId: context.sessionId, turnId: context.turnId, summary: stepLabel });
    if (name === 'batch_actions') taskLedger.recordInputStat('batches');
    else if (name.includes('click')) taskLedger.recordInputStat('clicks');
    else if (name.includes('type') || name.includes('key') || name.includes('paste')) taskLedger.recordInputStat('keystrokes');
    else if (name.includes('screenshot')) taskLedger.recordInputStat('screenshots');
    deps.onControlStateChange?.();
    try {
      const result = await connector.call(name, args, context);
      if (name === 'set_computer_use_policy') await recording.updatePolicy();
      taskLedger.recordTaskStatus({ sessionId: context.sessionId, turnId: context.turnId, status: 'completed' });
      return result;
    } catch (error) {
      taskLedger.recordTaskStatus({ sessionId: context.sessionId, turnId: context.turnId, status: 'error' });
      throw error;
    } finally {
      if (activeStepLabels.get(context.sessionId) === stepLabel) {
        activeStepLabels.delete(context.sessionId);
        deps.onControlStateChange?.();
      }
    }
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
    onWorkspaceOptionsUpdated: () => {
      syncWorkspaceSettings();
      syncOcclusionPoll();
      const current = policy.get();
      if (!current.companionEnabled) screenGuide.clearAll();
      if (!current.enabled && !current.companionEnabled) {
        report(Promise.all([...owners.keys()].filter(id => policy.taskScope(id) === undefined).map(releaseSession)));
      }
      report(deps.enabledChanged(new AbortController().signal));
      deps.onWorkspaceOptionsChanged?.();
      deps.onControlStateChange?.();
    },
    taskNotesList: sessionId => taskNotes.list(sessionId),
    taskNotesUpsert: payload => {
      const saved = taskNotes.upsert({
        sessionId: payload.sessionId,
        ...(payload.id ? { id: payload.id } : {}),
        title: payload.title,
        content: payload.content,
        author: 'user',
      });
      return { note: saved.note, clamped: saved.truncated };
    },
    taskNotesRemove: noteId => ({ ok: taskNotes.remove(noteId) }),
    clearCompletedHistory: () => {
      const protectedSessions = new Set<string>();
      for (const id of turns.keys()) protectedSessions.add(id);
      if (overlayOwner) protectedSessions.add(overlayOwner);
      if (yieldBarOwner) protectedSessions.add(yieldBarOwner.sessionId);
      if (activeCompanionSessionId) protectedSessions.add(activeCompanionSessionId);
      const notesResult = taskNotes.clearCompleted(protectedSessions);
      const ledgerResult = actionLedger.clearCompleted(protectedSessions);
      void Promise.resolve(deps.onClearCompletedHistory?.(protectedSessions)).catch(() => {});
      const archiveResult = sessionArchive.prune(protectedSessions);
      return {
        ok: true,
        removedNotes: notesResult.removedNotes,
        keptNotes: notesResult.keptNotes,
        removedLedgerEntries: ledgerResult.removedEntries,
        keptLedgerEntries: ledgerResult.keptEntries,
        prunedArchiveSessions: archiveResult.removedSessions,
      };
    },
    diagnosticsGet: () => ({
      ...diagnostics.snapshot(),
      hourlyInputStats: taskLedger.getHourlyStats(24),
    }),
    clearHourlyStats: () => {
      const before = taskLedger.getHourlyStats(24).length;
      taskLedger.clearHourlyStats();
      return { ok: true, clearedBuckets: before };
    },
    resetOnboardingAndTcc: () => deps.resetOnboardingAndTcc
      ? deps.resetOnboardingAndTcc()
      : Promise.resolve({ ok: true, resetServices: [] }),
    diagnosticsOpenDir: async () => {
      try {
        const dir = diagnostics.directory();
        const err = await shell.openPath(dir);
        return err ? { ok: false, path: dir, error: err } : { ok: true, path: dir };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
    archiveList: () => sessionArchive.listSessions(),
    archivePickDir: () => deps.pickArchiveDirectory ? deps.pickArchiveDirectory() : Promise.resolve({ ok: false, canceled: true }),
    shortcutConflicts: () => deps.shortcutConflicts ? deps.shortcutConflicts() : [],
    applySafeShortcut: (slot, accelerator) => deps.applySafeShortcut
      ? deps.applySafeShortcut(slot, accelerator)
      : Promise.resolve({ ok: false, error: 'Shortcut update is unavailable' }),
    borrowShortcut: source => deps.borrowShortcut
      ? deps.borrowShortcut(source)
      : Promise.resolve({ ok: false, error: 'Shortcut borrow is unavailable' }),
    restoreShortcut: source => deps.restoreShortcut
      ? deps.restoreShortcut(source)
      : Promise.resolve({ ok: true, restored: [] }),
    openCompanion: () => {
      if (!policy.get().companionEnabled) {
        return Promise.resolve({ ok: false, error: 'Screen Companion is disabled' });
      }
      return deps.openCompanion ? deps.openCompanion() : Promise.resolve({ ok: false, error: 'Quick input is unavailable' });
    },
  });
  registerRecordingHandlers(registry, panel);

  async function releaseSession(id: string): Promise<void> {
    for (const [responseId, sid] of dslOwners) {
      if (sid !== id) continue;
      streamingDslExecutor.cancelResponse(responseId, 'session_closed');
      dslOwners.delete(responseId);
    }
    if (activeCompanionSessionId === id) {
      activeCompanionSessionId = undefined;
      void stopCompanionDeltaStream();
      deps.onControlStateChange?.();
    } else if (policy.isCompanionSession(id)) {
      void stopCompanionDeltaStream();
    }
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
  nativeOverlay.onAction(ev => {
    if (ev.surface === 'guide' && ev.action === 'dismissPlatter' && typeof ev.requestId === 'string' && ev.requestId.length > 0) {
      for (const [sid, list] of activeGuideItemsBySession.entries()) {
        const filtered = list.filter(entry => entry.id !== ev.requestId);
        if (filtered.length === 0) activeGuideItemsBySession.delete(sid);
        else if (filtered.length !== list.length) activeGuideItemsBySession.set(sid, filtered);
      }
      return;
    }
    if (ev.surface === 'receiptCard' && (ev.action === 'dismiss' || ev.action === 'autoDismiss')) {
      deps.onControlStateChange?.();
      return;
    }
    if (ev.surface !== 'companionIsland') return;
    if (ev.action === 'setSpeed' && ev.companionModelSpeed && !closing) {
      report((async () => {
        await policy.setWorkspaceOptions({ companionModelSpeed: ev.companionModelSpeed });
        if (!closing) deps.onControlStateChange?.();
      })());
    } else if (ev.action === 'stop') {
      stopActiveControl();
    } else if (ev.action === 'pause') {
      const sid = resolveActiveControlSession();
      const tid = sid ? ((overlayOwner === sid ? overlayTurn : undefined) ?? turns.get(sid)) : undefined;
      if (sid && tid) pauseActiveControl(sid, tid, 'command');
    } else if (ev.action === 'resume') {
      resumeActiveControl();
    }
  });
  return {
    policy, recording, actionLedger, taskNotes, sessionArchive, diagnostics, quotaGuard, fastTrack, nativeOverlay,
    openVoiceChannel: native.openVoiceChannel.bind(native),
    syncNativeCompanionIsland(options?: { voicePhase?: 'idle' | 'listening' | 'speaking' }): void {
      syncNativeIslandInternal(options);
    },
    clearCompanionReceipt(sessionId?: string): void {
      if (sessionId) lastReceiptsBySession.delete(sessionId);
      if (latestReceipt) lastReceiptsBySession.delete(latestReceipt.sessionId);
      latestReceipt = undefined;
      if (nativeOverlay.available) void nativeOverlay.receiptCard({ visible: false });
    },
    clearCompanionGuides(sessionId?: string): void {
      if (sessionId) {
        activeGuideItemsBySession.delete(sessionId);
        screenGuide.clear(sessionId, {});
      } else {
        for (const sid of activeGuideItemsBySession.keys()) {
          screenGuide.clear(sid, {});
        }
        activeGuideItemsBySession.clear();
      }
      if (nativeOverlay.available) {
        void nativeOverlay.guide({ visible: false, clear: true }).catch(() => {});
      }
    },
    releaseCompanionCapture(): void {
      void stopCompanionDeltaStream();
      native.invalidateCapture();
    },
    controlState: currentControlState,
    hasVoiceReview(sessionId: string): boolean { return confirmCoordinator.activeSessionId === sessionId; },
    beginVoiceInput(sessionId: string, itemId?: string): void {
      if (deps.canConfirmByVoice?.(sessionId)) confirmCoordinator.beginVoiceInput(sessionId, itemId);
    },
    finishVoiceInput(sessionId: string, transcript: string, itemId?: string): boolean {
      return confirmCoordinator.finishVoiceInput(sessionId, deps.canConfirmByVoice?.(sessionId) ? transcript : '', itemId);
    },
    fastCommand: dispatchFastCommand,
    pauseTurn(requestedSessionId?: string): boolean {
      const targetSessionId = resolveActiveControlSession(requestedSessionId);
      const turnId = targetSessionId
        ? (overlayOwner === targetSessionId ? overlayTurn : undefined) ?? turns.get(targetSessionId)
        : undefined;
      if (!targetSessionId || !turnId) return false;
      return pauseActiveControl(targetSessionId, turnId, 'command');
    },
    resumeTurn: resumeActiveControl,
    stopTurn: stopActiveControl,
    onCompanionFocusChanged(focused: boolean): void {
      confirmCard.onVoiceSurfaceFocusChanged(focused);
    },
    noteCompanionSteer(sessionId: string): void {
      if (sessionId) lastCompanionSteerAt.set(sessionId, Date.now());
    },
    markCompanionSession(sessionId: string): void {
      if (!sessionId) return;
      policy.markCompanionSession(sessionId);
      if (!knownCompanionSessions.has(sessionId)) {
        knownCompanionSessions.add(sessionId);
        persistKnownCompanionSessions();
      }
    },
    isCompanionSession(sessionId: string): boolean {
      if (!sessionId) return false;
      return knownCompanionSessions.has(sessionId) || policy.isCompanionSession(sessionId) || activeCompanionSessionId === sessionId;
    },
    syncBannerVisibility(): void {
      syncControlBannerVisibility();
    },
    appendReviewAudio(sessionId: string, pcmBase64: string, options?: { sampleRate?: number; channels?: number; direction?: 'uplink' | 'downlink' }): Promise<boolean> {
      return sessionArchive.appendVideoAudio(sessionId, pcmBase64, options);
    },
    hourlyInputStats(hours = 24) {
      return taskLedger.getHourlyStats(hours);
    },
    clearHourlyInputStats(): void {
      taskLedger.clearHourlyStats();
    },
    async querySystemSettingsBounds(): Promise<{ x: number; y: number; width: number; height: number } | undefined> {
      if (process.platform !== 'darwin' || !backend.availability().available) return undefined;
      try {
        const res = await native.request({
          resourceId: 'permission-guide',
          operationId: randomUUID(),
          generation: 1,
          sequence: 1,
          method: 'systemSettingsWindowBounds',
          args: {},
        }, AbortSignal.timeout(1200));
        if (res && typeof res === 'object' && !Array.isArray(res)) {
          const row = res as Record<string, unknown>;
          if (row.found === true && row.bounds && typeof row.bounds === 'object') {
            const b = row.bounds as Record<string, unknown>;
            if (typeof b.x === 'number' && typeof b.y === 'number' && typeof b.width === 'number' && typeof b.height === 'number') {
              return { x: b.x, y: b.y, width: b.width, height: b.height };
            }
          }
        }
      } catch { /* non-fatal when helper unavailable */ }
      return undefined;
    },
    toggleNotesWindow(): boolean {
      return companionNotesWindow.toggle();
    },
    openNotesWindow(): void {
      companionNotesWindow.show();
    },
    clearCanvases(): void {
      desktopCanvases.clearAll();
    },
    setUserBusy(next: { composing?: boolean; menuOpen?: boolean }): void {
      softYield.setUserBusy(next);
    },
    preemptPendingActions(
      sessionId: string,
      turnId?: string,
      options?: { notifyEngine?: boolean },
    ): boolean {
      const cancelledDsl = streamingDslExecutor.cancelAll('preempt');
      if (
        options?.notifyEngine !== false
        && (cancelledDsl > 0 || (sessionId && activeCompanionSessionId === sessionId))
      ) {
        void deps.onCancelStreamingDsl?.(sessionId, 'preempt');
      }
      return connector.preemptBatch(sessionId, turnId) || cancelledDsl > 0;
    },
    deltaFrameStream,
    subscribeCompanionVideo,
    subscribeScreenVideo,
    async refreshScreenVideo(sessionId: string): Promise<void> {
      if (!canStreamScreen(sessionId) || !deltaFrameStream.isActive() || deltaFrameStream.isPaused()) return;
      await deltaFrameStream.update({ forceKeyframe: true });
    },
    ensureCompanionDeltaStream(sessionId: string): Promise<void> {
      return startCompanionDeltaStream(sessionId);
    },
    pauseCompanionDeltaStream(): Promise<void> {
      return deltaFrameStream.isActive() ? deltaFrameStream.pause().then(() => {}).catch(() => {}) : Promise.resolve();
    },
    resumeCompanionDeltaStream(): Promise<void> {
      return deltaFrameStream.isActive() ? deltaFrameStream.resume(true).then(() => {}).catch(() => {}) : Promise.resolve();
    },
    retargetCompanionDeltaStream(target: { displayId?: number; windowId?: number }): Promise<void> {
      return deltaFrameStream.isActive() ? deltaFrameStream.retarget(target).then(() => {}).catch(() => {}) : Promise.resolve();
    },
    stopCompanionDeltaStream(): Promise<void> {
      return stopCompanionDeltaStream();
    },
    streamingDslExecutor,
    handleRealtimeDslEvent(sessionId: string, event: Record<string, unknown>): boolean {
      const targetSession = sessionId || activeCompanionSessionId || 'companion-dsl';
      const evType = typeof event.type === 'string' ? event.type : '';
      const responseId = typeof event.responseId === 'string'
        ? event.responseId
        : (typeof event.response_id === 'string' ? event.response_id : 'default');
      const owner = dslOwners.get(responseId);
      if (owner && owner !== targetSession) return false;
      if (
        evType === 'companion.dsl.action'
        || evType === 'response.output_text.delta'
        || evType === 'response.text.delta'
        || evType === 'response.companion_dsl.delta'
        || evType === 'conversation.output_transcript.delta'
      ) {
        if (!owner && dslOwners.size >= 32) return false;
        dslOwners.set(responseId, targetSession);
        activeCompanionSessionId = targetSession;
        const turnId = deps.currentTurn(targetSession) ?? turns.get(targetSession) ?? responseId;
        escapeWatcher.ensure(targetSession, turnId);
      }
      const handled = streamingDslExecutor.handleEngineRealtimeEvent(event);
      if (evType === 'companion.dsl.completed' || evType === 'response.completed' || evType === 'response.done') {
        void streamingDslExecutor.waitForResponse(responseId).finally(() => dslOwners.delete(responseId));
      }
      return handled;
    },
    async startHotkeyDaemon(options?: { stateDir?: string; hotkey?: string }): Promise<HotkeyDaemonStatus | null> {
      const helperExecutable = deps.command?.executable;
      if (process.platform !== 'darwin' || !helperExecutable) return null;
      return serializeHotkeyChange(async () => {
        if (closing) return null;
        const hotkey = options?.hotkey ?? 'Alt+Space';
        const language = resolvedLanguage();
        if (hotkeyDaemonSupervisor?.matches(hotkey, language)) return hotkeyDaemonSupervisor.status();
        await hotkeyDaemonSupervisor?.stop();
        hotkeyDaemonSupervisor = undefined;
        const supervisor = new HotkeyDaemonSupervisor({
          helperExecutable, hostExecutable: deps.backgroundHostExecutable,
          stateDir: options?.stateDir ?? join(deps.configRoot, 'hotkey-daemon'),
          hotkey, language,
          onHotkeyTriggered: async event => {
            if (closing) return;
            deps.log('hotkey-daemon', `triggered hotkey=${event.hotkey} coldStart=${event.coldStart} consumed=${event.consumed === true}`);
            if (deps.onCompanionHotkeyTriggered) {
              await deps.onCompanionHotkeyTriggered(event);
            } else {
              await deps.openCompanion?.();
            }
          },
          onBorrowedRecoveryNeeded: async () => {
            await recoverStaleBorrowedShortcuts().catch(() => {});
          },
          log: deps.log,
        });
        await supervisor.start();
        hotkeyDaemonSupervisor = supervisor;
        return supervisor.status();
      });
    },
    async stopHotkeyDaemon(): Promise<void> {
      await serializeHotkeyChange(async () => {
        if (hotkeyDaemonSupervisor) {
          await hotkeyDaemonSupervisor.stop();
          hotkeyDaemonSupervisor = undefined;
        } else if (deps.backgroundHostExecutable && deps.command?.executable) {
          // A policy or shortcut can change while the app is closed.
          await new HotkeyDaemonSupervisor({
            helperExecutable: deps.command.executable, hostExecutable: deps.backgroundHostExecutable,
            stateDir: join(deps.configRoot, 'hotkey-daemon'),
          }).stopParked();
        }
      });
    },
    hotkeyDaemonStatus(): HotkeyDaemonStatus | null {
      return hotkeyDaemonSupervisor?.status() ?? null;
    },
    async setHotkeyDaemonSuppressed(suppressed: boolean): Promise<void> {
      await hotkeyDaemonSupervisor?.setSuppressed(suppressed).catch(() => {});
    },
    recordVoiceSoftYield(sessionId: string, turnId?: string, quietMs = 1800): boolean {
      if (confirmCoordinator.activeSessionId === sessionId) return false;
      const target = resolveActiveControlSession(sessionId);
      if (!target) return false;
      const state = currentControlState(target);
      if (state.mode !== 'control-companion' || (state.status !== 'controlling' && state.status !== 'guiding')) {
        return false;
      }
      softYield.recordVoiceYield(target, turnId ?? deps.currentTurn(target) ?? 'voice-soft-yield', quietMs);
      return true;
    },
    captureForegroundContext(): Promise<{ appName: string; bundleId?: string; windowTitle?: string } | undefined> {
      return connector.captureForegroundContext();
    },
    onForegroundChanged(listener: ForegroundListener): () => void {
      foregroundListeners.add(listener);
      return () => { foregroundListeners.delete(listener); };
    },
    async setForegroundWatch(enabled: boolean): Promise<{ enabled: boolean; watching?: boolean }> {
      if (process.platform !== 'darwin' || closing) {
        foregroundWatchActive = false;
        return { enabled: false, watching: false };
      }
      if (enabled === foregroundWatchRequested) return { enabled, watching: foregroundWatchActive };
      // A stop must reach the helper even if the start acknowledgement is still in flight.
      const revision = ++foregroundWatchRevision;
      foregroundWatchRequested = enabled;
      foregroundWatchActive = false;
      if (!enabled) connector.setCachedForegroundContext(undefined);
      try {
        const res = await native.request({
          resourceId: 'cu-fg-watch',
          operationId: `fg-watch-${Date.now()}`,
          generation: 1,
          sequence: 1,
          method: 'setForegroundWatch',
          args: { enabled },
        }, AbortSignal.timeout(1500)) as { watching?: boolean; current?: ForegroundChangedEvent } | undefined;
        if (closing || revision !== foregroundWatchRevision) return { enabled: false, watching: false };
        foregroundWatchActive = enabled && res?.watching === true;
        foregroundWatchRequested = foregroundWatchActive;
        if (foregroundWatchActive && res?.current) {
          handleNativeForegroundChanged(res.current);
        }
        return { enabled, watching: foregroundWatchActive };
      } catch (err) {
        if (revision === foregroundWatchRevision) foregroundWatchRequested = false;
        deps.log('foreground-watch', `setForegroundWatch(${String(enabled)}) failed: ${String(err)}`);
        return { enabled: false, watching: false };
      }
    },
    async captureFastCompanionFirstFrame(sessionId: string): Promise<{
      path: string;
      mimeType: string;
      base64: string;
      width: number;
      height: number;
      summary: string;
      usedDeltaStream?: boolean;
      zeroSyncDiskWrite?: boolean;
      appName?: string;
      bundleId?: string;
      windowTitle?: string;
    } | undefined> {
      const fresh = deltaFrameStream.getFreshFrame(1500);
      // A single delta stream has no overview strip. Request a composite on multi-display desktops.
      if (fresh && fresh.imageBase64 && (screen?.getAllDisplays?.().length ?? 1) <= 1) {
        // Re-read policy and full foreground identity at use time, even when
        // the stream has not produced another frame since a policy change.
        const foreground = await connector.captureForegroundContext(fresh);
        const latest = deltaFrameStream.getFreshFrame(1500);
        if (!foreground || closing || !latest || latest.streamId !== fresh.streamId ||
            latest.foregroundPid !== fresh.foregroundPid || latest.windowId !== fresh.windowId ||
            latest.displayId !== fresh.displayId || Date.now() - fresh.capturedAtMs > 1500) return undefined;
        const mimeType = fresh.mimeType || 'image/jpeg';
        if (!fresh.windowId) {
          const display = screen?.getAllDisplays?.().find(item => item.id === fresh.displayId);
          if (display) connector.primeCompanionFrame(sessionId, fresh, display.bounds);
        }
        return {
          appName: foreground.appName,
          bundleId: foreground.bundleId,
          windowTitle: foreground.windowTitle,
          path: '',
          mimeType,
          base64: fresh.imageBase64,
          width: fresh.width,
          height: fresh.height,
          summary: `delta-stream frame seq=${fresh.seq} (${fresh.width}x${fresh.height})`,
          usedDeltaStream: true,
          zeroSyncDiskWrite: true,
        };
      }
      return connector.captureFastCompanionFirstFrame(sessionId);
    },
    isControlling(sessionId?: string): boolean {
      const target = resolveActiveControlSession(sessionId);
      if (!target) return false;
      const state = currentControlState(target);
      return state.mode === 'control-companion' && (state.status === 'controlling' || state.status === 'guiding');
    },
    consumeContextResetNeeded(sessionId: string): boolean {
      if (!contextResetNeededSessions.has(sessionId)) return false;
      contextResetNeededSessions.delete(sessionId);
      return true;
    },
    registerCompanionSession(sessionId: string): void {
      if (!sessionId) return;
      policy.markCompanionSession(sessionId);
      if (!knownCompanionSessions.has(sessionId)) {
        knownCompanionSessions.add(sessionId);
        persistKnownCompanionSessions();
      }
      lastReceiptsBySession.delete(sessionId);
      latestReceipt = undefined;
      activeCompanionSessionId = sessionId;
      if (policy.get().reviewRecordingEnabled) {
        void sessionArchive.startVideoSegment(sessionId);
      }
      void startCompanionDeltaStream(sessionId);
      deps.onControlStateChange?.();
    },
    setExcludedWindowIds(windowIds: readonly number[]): void {
      explicitOverlayWindowIds = [...new Set(windowIds.filter(id => Number.isInteger(id) && id > 0))].sort((a, b) => a - b);
      lastMergedOverlaySignature = '';
      syncMergedExcludedWindowIds();
    },
    clearCompanionSession(sessionId?: string, options?: { keepDeltaStream?: boolean }): void {
      if (!activeCompanionSessionId) return;
      if (sessionId && activeCompanionSessionId !== sessionId) return;
      activeCompanionSessionId = undefined;
      if (!options?.keepDeltaStream) {
        void stopCompanionDeltaStream();
      }
      deps.onControlStateChange?.();
    },
    async setCompanionGestureTap(enabled: boolean): Promise<boolean> {
      if (process.platform !== 'darwin' || !native.availability().available) return false;
      try {
        await native.request({
          resourceId: 'companion-gesture-tap',
          operationId: randomUUID(),
          generation: 1,
          sequence: 1,
          method: 'setCompanionGestureTap',
          args: { enabled },
        }, AbortSignal.timeout(1500));
        return true;
      } catch {
        return false;
      }
    },
    async captureAppshot(sourceId?: string, signal = new AbortController().signal, applicationToken?: string, soundEnabled = true) {
      if (closing) throw new Error('Application capture is shutting down');
      const match = sourceId?.match(/^window:(\d+)(?::\d+)?$/), windowId = match ? Number(match[1]) : undefined;
      if (sourceId && !windowId) throw new Error('Application capture requires a window source');
      const processId = applicationToken && /^\d+$/.test(applicationToken) ? Number(applicationToken) : undefined;
      if (applicationToken && (!processId || !Number.isSafeInteger(processId))) throw new Error('The original foreground application is unavailable');
      return petAppshot(await native.request({ resourceId: randomUUID(), operationId: randomUUID(), generation: 1, sequence: 1, method: 'appshot', args: { ...(windowId ? { windowId } : {}), ...(processId ? { processId } : {}), soundEnabled } }, signal));
    },
    ownerAppsAvailable: () => restrictedNative.availability(),
    async hostCapabilities(id: string, options?: { alwaysLoad?: boolean }): Promise<Record<string, Json>> {
      if (closing) throw new Error('Computer Use is shutting down');
      const initialScope = policy.taskScopeIdentity(id);
      const sessionPolicy = policy.sessionSettings(id);
      if (!sessionPolicy.enabled && !sessionPolicy.companionEnabled) return { mcpServers: [], runtimeCapabilityRoots: [] };
      if (owners.get(id)?.retiring) await releaseSession(id);
      if (closing) throw new Error('Computer Use is shutting down');
      let owner = owners.get(id);
      if (!owner) { connector.attachSession(id); owner = { retiring: false }; owners.set(id, owner); }
      try {
        const alwaysLoad = options?.alwaysLoad === true || policy.isCompanionSession(id);
        const capabilities = await mcp.hostCapabilities(id, { alwaysLoad });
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
        if (!id || (!owners.has(id) && activeCompanionSessionId !== id)) continue;
        const prior = turns.get(id), turn = typeof event.turnId === 'string' ? event.turnId : prior;
        if (event.type === 'stream_mode' && event.mode === 'requesting' && turn) {
          if (prior && prior !== turn) mcp.cancelTurn(id, prior); turns.set(id, turn);
          if (policy.isCompanionSession(id)) {
            if (nativeOverlay.available) void nativeOverlay.receiptCard({ visible: false });
            companionReplyBuffers.set(id, '');
            lastReceiptsBySession.delete(id);
            latestReceipt = undefined;
            deps.onControlStateChange?.();
          }
        } else if (policy.isCompanionSession(id) && event.type === 'text_delta' && typeof event.text === 'string') {
          const prev = companionReplyBuffers.get(id) ?? '';
          if (prev.length < 1200) companionReplyBuffers.set(id, (prev + event.text).slice(0, 1200));
        } else if (event.type === 'done' || event.type === 'interrupted' || (event.type === 'api_error' && event.terminal === true)) {
          if (turn) mcp.cancelTurn(id, turn); turns.delete(id);
          activeStepLabels.delete(id);
          const wasCompanion = activeCompanionSessionId === id || policy.isCompanionSession(id);
          if (activeCompanionSessionId === id) activeCompanionSessionId = undefined;
          if (wasCompanion && !videoSessionId) {
            void stopCompanionDeltaStream();
          }
          quotaGuard.stopSession(id);
          if (event.type === 'done') {
            if (policy.isCompanionSession(id) && deps.getSessionContextPercent) {
              void Promise.resolve(deps.getSessionContextPercent(id))
                .then(pct => {
                  if (typeof pct === 'number' && Number.isFinite(pct) && pct >= DEFAULT_CONTEXT_RESET_PERCENT) {
                    contextResetNeededSessions.add(id);
                  }
                })
                .catch(() => {});
            }
            const rawReply = stripCompanionActionDsl(companionReplyBuffers.get(id) ?? '').replace(/\s+/g, ' ').trim();
            companionReplyBuffers.delete(id);
            const summaryText = rawReply ? rawReply.slice(0, 240) : undefined;
            const rawReceipt = actionLedger.summarizeTurnReceipt(id, turn, wasCompanion);
            const ledgerRows = actionLedger.list({ sessionId: id, limit: 1 });
            const canUndo = Boolean(ledgerRows[0] && ledgerRows[0].undoHint !== 'none');
            const receipt: QuickInputTurnReceipt | undefined = rawReceipt
              ? { ...rawReceipt, ...(summaryText ? { summaryText } : {}), ...(canUndo ? { canUndo } : {}) }
              : (summaryText && policy.isCompanionSession(id)
                ? {
                    sessionId: id,
                    completedAt: new Date().toISOString(),
                    stepCount: 0,
                    totalDurationMs: 0,
                    summaryText,
                    steps: [],
                  }
                : undefined);
            if (receipt) {
              lastReceiptsBySession.set(id, receipt);
              latestReceipt = receipt;
            }
            const protectedSessions = new Set<string>([...turns.keys()]);
            if (overlayOwner && overlayOwner !== id) protectedSessions.add(overlayOwner);
            if (yieldBarOwner && yieldBarOwner.sessionId !== id) protectedSessions.add(yieldBarOwner.sessionId);
            sessionArchive.prune(protectedSessions);
          } else {
            companionReplyBuffers.delete(id);
          }
          // Preserve persistent screen guides across normal turn completion (`done`)
          // until explicitly cleared or dismissed by the user; interrupted/terminal
          // errors still clear everything.
          screenGuide.clearSession(
            id,
            event.type === 'done'
              ? { preservePersistent: true }
              : event.type === 'interrupted'
                ? { preserveInterrupt: true }
                : undefined,
          );
          void sessionArchive.stopVideoSegment(id);
          escapeWatcher.stopFor(id); lockedUseWatcher.stopFor(id); userYieldWatcher.stopFor(id); hideOverlayFor(id);
          deps.onControlStateChange?.();
          if (wasCompanion && event.type === 'done') syncNativeIslandInternal();
        }
      }
    },
    shutdown(): Promise<{ complete: boolean }> {
      if (shutdownFlight) return shutdownFlight;
      closing = true;
      try {
        if (typeof app?.off === 'function') {
          app.off('browser-window-created', onBrowserWindowCreated);
        } else if (typeof app?.removeListener === 'function') {
          app.removeListener('browser-window-created', onBrowserWindowCreated);
        }
      } catch { /* ignore */ }
      setNativeSymbolicHotKeyHandler(null);
      if (occlusionPollTimer) { clearInterval(occlusionPollTimer); occlusionPollTimer = undefined; }
      foregroundWatchActive = false;
      foregroundListeners.clear();
      lastCompanionSteerAt.clear();
      const tasks = [releaseAll(), mcp.shutdown()];
      const task = (async () => {
        const results = await Promise.allSettled(tasks);
        await Promise.allSettled([...background]);
        const reports = await Promise.allSettled([panel.shutdown(), connector.close(), audio.close(), escapeWatcher.close(), lockedUseWatcher.close(), userYieldWatcher.close()]);
        await pendingScreenshots;
        if (idleOverlayDisposeTimer) { clearTimeout(idleOverlayDisposeTimer); idleOverlayDisposeTimer = undefined; }
        await deltaFrameStream.stop().catch(() => {});
        streamingDslExecutor.cancelAll('shutdown');
        if (activeCompanionSessionId) {
          void deps.onCancelStreamingDsl?.(activeCompanionSessionId, 'shutdown');
        }
        await hotkeyChange;
        await hotkeyDaemonSupervisor?.park().catch(error => deps.log('hotkey-daemon', String(error)));
        hotkeyDaemonSupervisor = undefined;
        await sessionArchive.stopVideoSegment().catch(() => {});
        taskLedger.close();
        quotaGuard.close();
        softYield.clearAll();
        confirmCoordinator.cancelSession(undefined, 'aborted');
        confirmCard.destroy();
        diagnosticsHud.destroy();
        desktopCanvases.destroy();
        companionNotesWindow.destroy();
        aiCursorOverlay.destroy();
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
