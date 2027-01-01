import { randomUUID } from 'node:crypto';
import type { BrowserWindow, Rectangle } from 'electron';
import { IpcHandlerError } from '../ipc/registry';

export const COMPANION_TOP_OFFSET_PT = 12;

export type QuickInputHorizontalAnchor = 'left' | 'center' | 'right';

export type QuickInputGlassForm = 'collapsed' | 'expanded';

export type QuickInputPositionOffset = {
  /** Horizontal offset ratio relative to available workArea slack (0 = left edge, 0.5 = centered, 1 = right edge). */
  xRatio: number;
  /** Vertical offset ratio relative to available workArea slack (0 = top edge, 1 = bottom edge). */
  yRatio: number;
  /** Optional top-edge horizontal snap anchor (`left` | `center` | `right`). */
  anchor?: QuickInputHorizontalAnchor;
};

export type QuickInputTurnReceipt = {
  sessionId: string;
  completedAt: string;
  stepCount: number;
  totalDurationMs: number;
  appName?: string;
  /** Natural-language answer or completion summary captured from the companion reply. */
  summaryText?: string;
  /** Whether the most recent action in this session can be safely undone. */
  canUndo?: boolean;
  steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
};

export type QuickInputTaskNotePreview = {
  id: string;
  title: string;
  preview: string;
  updatedAt: string;
};

export type QuickInputCompanionState = {
  mode: 'new-conversation' | 'control-companion';
  sessionId?: string;
  status?: 'controlling' | 'guiding' | 'paused';
  guideCount: number;
  appName?: string;
  /** Live single-line status subtitle describing the step currently in flight. */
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
  summonShortcut?: string;
  stopShortcut?: string;
  preferredForm?: QuickInputGlassForm;
  lastReceipt?: QuickInputTurnReceipt;
  notes?: QuickInputTaskNotePreview[];
};

/**
 * Compute target window bounds size for each Dynamic Island visual form so
 * rounded corners, detached inline notices, and bottom slide-out receipts fit
 * cleanly without clipping or oversized transparent hitboxes.
 */
export function computeQuickInputFormSize(options: {
  form: QuickInputGlassForm;
  isCompanion?: boolean;
  hasNotice?: boolean;
  hasReceipt?: boolean;
}): { width: number; height: number } {
  if (options.form === 'collapsed') {
    const baseHeight = 56;
    const noticeHeight = options.hasNotice ? 42 : 0;
    const receiptHeight = options.hasReceipt ? 168 : 0;
    return { width: 452, height: baseHeight + noticeHeight + receiptHeight };
  }
  const baseHeight = options.isCompanion ? 152 : 108;
  const noticeHeight = options.hasNotice ? 44 : 0;
  const receiptHeight = options.hasReceipt ? 168 : 0;
  return { width: 540, height: baseHeight + noticeHeight + receiptHeight };
}

/**
 * Compute clamped Quick Input window bounds for the current display work area,
 * defaulting to top-center 12pt below the menu bar / safe area, honoring
 * persisted top-edge horizontal anchors (`left` | `center` | `right`) or drag
 * offsets across screen changes.
 */
export function computeQuickInputBounds(
  area: Rectangle,
  size: { width: number; height: number },
  _mode: 'new-conversation' | 'control-companion',
  savedOffset?: QuickInputPositionOffset,
): Rectangle {
  const width = Math.min(size.width, Math.max(1, area.width));
  const height = Math.min(size.height, Math.max(1, area.height));
  const slackX = Math.max(0, area.width - width);
  const slackY = Math.max(0, area.height - height);
  const topY = Math.round(Math.max(area.y, Math.min(area.y + area.height - height, area.y + COMPANION_TOP_OFFSET_PT)));
  if (savedOffset?.anchor === 'left' || savedOffset?.anchor === 'center' || savedOffset?.anchor === 'right') {
    const edgePad = Math.min(16, slackX);
    const x = savedOffset.anchor === 'left'
      ? Math.round(area.x + edgePad)
      : savedOffset.anchor === 'right'
        ? Math.round(area.x + slackX - edgePad)
        : Math.round(area.x + slackX / 2);
    return { width, height, x, y: topY };
  }
  if (savedOffset && Number.isFinite(savedOffset.xRatio) && Number.isFinite(savedOffset.yRatio)) {
    const rx = Math.max(0, Math.min(1, savedOffset.xRatio));
    const ry = Math.max(0, Math.min(1, savedOffset.yRatio));
    return {
      width,
      height,
      x: Math.round(area.x + slackX * rx),
      y: Math.round(area.y + slackY * ry),
    };
  }
  return {
    width,
    height,
    x: Math.round(area.x + slackX / 2),
    y: topY,
  };
}

export function computeQuickInputDodgeBounds(
  area: Rectangle,
  bounds: Rectangle,
  point: { x: number; y: number },
  margin = 14,
): Rectangle | undefined {
  const hit =
    point.x >= bounds.x - margin &&
    point.x <= bounds.x + bounds.width + margin &&
    point.y >= bounds.y - margin &&
    point.y <= bounds.y + bounds.height + margin;
  if (!hit) return undefined;
  const targetAnchor: QuickInputHorizontalAnchor =
    point.x < area.x + area.width / 2 ? 'right' : 'left';
  const candidate = computeQuickInputBounds(
    area,
    { width: bounds.width, height: bounds.height },
    'control-companion',
    { xRatio: targetAnchor === 'right' ? 1 : 0, yRatio: 0, anchor: targetAnchor },
  );
  const stillHits =
    point.x >= candidate.x - margin &&
    point.x <= candidate.x + candidate.width + margin &&
    point.y >= candidate.y - margin &&
    point.y <= candidate.y + candidate.height + margin;
  if (stillHits) {
    candidate.y = Math.round(area.y + Math.max(0, area.height - candidate.height - 16));
  }
  return candidate;
}

export function extractQuickInputOffset(area: Rectangle, bounds: Rectangle): QuickInputPositionOffset {
  const slackX = Math.max(1, area.width - bounds.width);
  const slackY = Math.max(1, area.height - bounds.height);
  const xRatio = Math.max(0, Math.min(1, (bounds.x - area.x) / slackX));
  const yRatio = Math.max(0, Math.min(1, (bounds.y - area.y) / slackY));
  if (bounds.y - area.y <= 140) {
    const anchor: QuickInputHorizontalAnchor = xRatio < 0.28 ? 'left' : xRatio > 0.72 ? 'right' : 'center';
    return { xRatio, yRatio: 0, anchor };
  }
  return { xRatio, yRatio };
}

export type QuickInputFocusPayload = {
  language: 'zh' | 'en';
  preserveDraft: boolean;
  activationId: string;
  companion?: QuickInputCompanionState;
};

export type QuickInputSubmitResult = {
  ok: boolean;
  error?: string;
  handledFastCommand?: boolean;
  steered?: boolean;
  backgroundLaunched?: boolean;
  sessionId?: string;
  action?: string;
  feedback?: string;
};

export type QuickInputSurface = 'quick-input' | 'companion';

export interface NativeCompanionVoiceTelemetry {
  phase: 'inactive' | 'connecting' | 'active' | 'dictating' | 'error';
  muted: boolean;
  activity?: 'idle' | 'listening' | 'speaking' | 'thinking';
  audioLevel?: number;
  bars?: number[];
  transcript?: string;
  dictationText?: string;
  slowConnection?: boolean;
  error?: string;
}

export interface NativeCompanionPanelAdapter {
  /** Whether the native non-activating AppKit glass panel is currently available. */
  readonly available: boolean;
  /** Sync or hide the native glass companion panel without spawning an Electron BrowserWindow. */
  sync(args: {
    visible: boolean;
    form?: QuickInputGlassForm;
    phase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
    label?: string;
    language?: 'zh' | 'en';
    audioLevel?: number;
    bars?: number[];
    meterOnly?: boolean;
    answerOnly?: boolean;
    spoken?: boolean;
    connecting?: boolean;
    slowConnection?: boolean;
    animate?: boolean;
    voiceActive?: boolean;
    muted?: boolean;
    companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
    canPause?: boolean;
    canStop?: boolean;
    canUndo?: boolean;
    placeholder?: string;
    draftText?: string;
    replyText?: string;
    dockFlight?: boolean;
    submitPulse?: boolean;
    focusInput?: boolean;
    xRatio?: number;
    yRatio?: number;
    anchor?: QuickInputHorizontalAnchor;
  }): Promise<unknown>;
  /** Optional native dodge helper when a non-passthrough caller explicitly requests moving aside. */
  dodgePoint?(point: { x: number; y: number }): void;
}

export interface QuickInputDependencies {
  createWindow(): BrowserWindow;
  pageUrl: string;
  workArea(): Rectangle;
  language(): string | undefined;
  registerOwner(window: BrowserWindow): void;
  unregisterOwner(ownerId: number): void;
  /** Reject pending pushes on navigation, renderer loss and destruction. */
  invalidateDelivery(ownerId: number): void;
  attachVoiceOwner(ownerId: number): void | Promise<void>;
  detachVoiceOwner(ownerId: number, deadlineMs: number): Promise<{ complete: boolean }>;
  deliverFocus(ownerId: number, value: QuickInputFocusPayload): Promise<void>;
  /** Optional non-focusing push channel for live companion state & receipt updates. */
  deliverState?(ownerId: number, value: QuickInputCompanionState): Promise<void> | void;
  /** Optional collaborative control state for companion mode. */
  companionState?(): QuickInputCompanionState;
  /** Optional zero-LLM fast-command router evaluated before main-window submission. */
  fastCommand?(value: { text: string; sessionId?: string }): Promise<{ handled: boolean; action?: string; reason?: string; feedback?: string }>;
  /**
   * Optional live-steering channel evaluated during `control-companion` mode after
   * fast commands. Delivers mid-turn guidance straight to the active control session
   * without raising the main window or hard-pausing the active turn.
   */
  steerActiveSession?(
    value: { sessionId: string; text: string; submissionId: string },
    signal: AbortSignal,
  ): Promise<{ steered: boolean; feedback?: string }>;
  /**
   * Optional host-side background launcher for Screen Companion idle prompts.
   * Creates or reuses a dedicated companion session directly in the host
   * without raising/focusing the main window or writing to its composer.
   */
  submitCompanionBackground?(
    value: { text: string; submissionId: string },
    signal: AbortSignal,
  ): Promise<{ sessionId: string; feedback?: string }>;
  /** Show the main window, wait for its subscriber, then acknowledge ipc:quick-input:submit.
   * Deduplicate submissionId before creating a conversation; never retry automatically.
   */
  submitToMain(value: { text: string; submissionId: string }, signal: AbortSignal): Promise<void>;
  /** Optional hook invoked when quick-input gains or loses focus. */
  onFocusChange?(focused: boolean): void;
  /** Optional hook invoked when live steering delivers guidance during companion mode. */
  onSteerDelivered?(sessionId: string): void;
  /** Read/write persisted relative position offset per mode (`new-conversation` / `control-companion`). */
  readPositionOffset?(mode: 'new-conversation' | 'control-companion'): QuickInputPositionOffset | undefined;
  savePositionOffset?(mode: 'new-conversation' | 'control-companion', offset: QuickInputPositionOffset): void;
  /** Invoked when the user hides the companion bar while `keepActiveOnHide === false`. */
  onHidePauseRequested?(sessionId: string): void;
  /** Invoked when the island is summoned (used to pre-warm a standby companion session). */
  onShow?(explicitCompanionOpen?: boolean): void;
  /** Invoked when a quick-input owner window hides or closes (used to release active realtime calls). */
  onHide?(ownerId: number): void;
  /** Invoked when the macOS native companion capsule hides (releases active companion voice and stale buffers). */
  onNativeHide?(): void;
  /** A local stop command has ended control; release the voice route without hiding the panel. */
  onNativeCommandStop?(): void;
  onNativeInputStart?(): void;
  interruptSpeech?(): void;
  /** Invoked whenever the island window transitions between visible and hidden so secondary banners stay suppressed or re-arm safely. */
  onVisibilityChange?(visible: boolean): void;
  /** Invoked whenever the set of visible macOS host overlay CGWindowIDs changes for SCContentFilter exclusion. */
  onExcludedWindowIdsChange?(windowIds: number[]): void;
  /** Returns true while a continuous voice session is active so blur collapses instead of hiding. */
  isVoiceActive?(): boolean;
  /** Returns true when microphone input is currently muted for the companion voice session. */
  isVoiceMuted?(): boolean;
  isSpeakerEnabled?(): boolean;
  autoStartCall?(): boolean;
  /** Optional native non-activating glass panel adapter (used on macOS to eliminate the auxiliary Electron renderer). */
  nativePanel?: NativeCompanionPanelAdapter;
  log(message: string): void;
  platform?: NodeJS.Platform;
  deadlineMs?: number;
}
interface Ready { promise: Promise<void>; resolve(): void; reject(error: Error): void }
interface Owner {
  window: BrowserWindow; id: number; generation: number; attached: boolean;
  ready: Ready; loaded: boolean; resume: boolean; destroyed: boolean; preserveDraft: boolean;
  navigationSeen: boolean;
  activationId?: string;
  focusing: boolean;
  focus?: Ready;
  detach?: Promise<{ complete: boolean }>;
}
interface Submission { text: string; id: string; owner: Owner; activationId?: string; abort: AbortController; done: Promise<QuickInputSubmitResult> }
function readiness(): Ready {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  void promise.catch(() => {}); return { promise, resolve, reject };
}
const SENTINEL_QUICK_INPUT_ERRORS = new Set([
  'empty',
  'too-long',
  'quick-input-submit-busy',
  'quick-input-cancelled',
  'quick-input-deadline',
  'quick-input-submission-unconfirmed',
]);

const INTERNAL_ERROR_PREFIXES = [
  /^channel '[^']+' failed:\s*/i,
  /^app-server rpc error -?\d+:\s*/i,
  /^administrator approval requirements failed:\s*/i,
];

const AUTH_EXPIRED_PATTERN =
  /OAuth token refresh failed|OAuth refresh failed|refresh_token_invalidated|login_expired|Your session has ended|credential (?:is )?(?:missing|invalid|no longer stored)|requires (?:re-?)?login|not (?:logged in|authenticated|signed in)/i;
const NETWORK_FAILURE_PATTERN =
  /timed? ?out|\btimeout\b|connection (?:refused|reset|closed|failed)|network (?:is )?unreachable|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN|dns (?:lookup )?(?:failed|error)/i;
const MODEL_MISSING_PATTERN =
  /no (?:active )?(?:model|provider)|model (?:is )?not configured|select a model|no model source/i;

export function formatNativeReplyPreview(text: string, maxChars = 260): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1').trim();
  if (!normalized) return '';
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function stripInternalWrappers(raw: string): string {
  let text = raw.trim();
  let changed = true;
  while (changed && text.length > 0) {
    changed = false;
    for (const pattern of INTERNAL_ERROR_PREFIXES) {
      const next = text.replace(pattern, '').trim();
      if (next !== text) {
        text = next;
        changed = true;
      }
    }
  }
  return text;
}

/**
 * Extract an actionable, human-readable error message from any thrown value,
 * including bare engine `RpcError` records (`{ kind: 'server' | 'io' | 'timeout' | 'closed' }`).
 * Never degrades real errors into an opaque `quick-input-failed` code.
 */
export function extractQuickInputErrorText(error: unknown, lang: 'zh' | 'en' = 'en'): string {
  let raw = '';
  if (error instanceof Error) {
    raw = error.message;
  } else if (typeof error === 'string') {
    raw = error;
  } else if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    if (rec.kind === 'timeout') {
      return lang === 'zh'
        ? '引擎响应超时，请稍后重试'
        : 'Engine request timed out. Please retry.';
    }
    if (rec.kind === 'closed') {
      return lang === 'zh'
        ? '引擎连接已断开，请稍后重试'
        : 'Engine connection closed. Please retry.';
    }
    for (const field of ['message', 'error', 'detail', 'reason']) {
      if (typeof rec[field] === 'string' && rec[field].trim()) {
        raw = rec[field].trim();
        break;
      }
    }
  }

  const trimmed = raw.trim();
  if (SENTINEL_QUICK_INPUT_ERRORS.has(trimmed)) return trimmed;

  const cleaned = stripInternalWrappers(trimmed);
  if (cleaned) {
    if (AUTH_EXPIRED_PATTERN.test(cleaned)) {
      return lang === 'zh'
        ? '模型源登录已失效，请在「设置 → 模型」重新登录或切换'
        : 'Model sign-in expired — re-sign in or switch in Settings → Models';
    }
    if (NETWORK_FAILURE_PATTERN.test(cleaned)) {
      return lang === 'zh'
        ? '网络连接失败，请检查代理或网络设置后重试'
        : 'Network connection failed — check proxy or network settings';
    }
    if (MODEL_MISSING_PATTERN.test(cleaned)) {
      return lang === 'zh'
        ? '尚未配置可用模型，请先在「设置 → 模型」登录或配置'
        : 'No model configured — sign in or configure one in Settings → Models';
    }
    return cleaned;
  }

  return lang === 'zh'
    ? '请求未能送达，请查看日志后重试'
    : 'Could not complete request — check logs and retry';
}
function errorText(error: unknown, lang: 'zh' | 'en' = 'en'): string {
  return extractQuickInputErrorText(error, lang);
}
async function wait<T>(task: Promise<T>, signal: AbortSignal, timeout: number): Promise<T> {
  if (signal.aborted) throw new Error('quick-input-cancelled');
  let timer: NodeJS.Timeout | undefined, abort: () => void = () => {};
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      abort = () => reject(new Error('quick-input-cancelled'));
      signal.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => reject(new Error('quick-input-deadline')), timeout);
    })]);
  } finally { if (timer) clearTimeout(timer); signal.removeEventListener('abort', abort); }
}

/** One transient window, with separate renderer and visible voice-owner lifetimes. */
/**
 * Decide whether a passive/background island refresh should stay non-activating
 * (`showInactive`) so keyboard focus stays in the active target app.
 * When `companionFocusLock` is enabled (the default), passive companion updates
 * never steal focus; disabling it lets background updates focus the island.
 */
export function shouldShowQuickInputInactive(options: {
  inactive?: boolean;
  isCompanion: boolean;
  companionFocusLock?: boolean;
}): boolean {
  return options.inactive === true && options.isCompanion && options.companionFocusLock !== false;
}

export class QuickInputRuntime {
  private current: Owner | undefined;
  private readonly owners = new Set<Owner>();
  private readonly work = new Set<Promise<unknown>>();
  private closing = false;
  private generation = 0;
  private showing: { abort: AbortController; done: Promise<{ ok: boolean; error?: string }> } | undefined;
  private submission: Submission | undefined;
  private retry: { text: string; id: string; owner: Owner } | undefined;
  private settingBounds = false;
  private lastMode: 'new-conversation' | 'control-companion' = 'new-conversation';
  private currentForm: QuickInputGlassForm = 'expanded';
  private hasNotice = false;
  private hasReceipt = false;
  private nativeVisible = false;
  private manuallyHidden = false;
  private panelEpoch = 0;
  private activeSurface: QuickInputSurface = 'quick-input';
  private nativeDraftText = '';
  private nativeReplyText = '';
  private clearedTranscript?: string;
  private connectionTimer?: NodeJS.Timeout;
  private slowConnection = false;
  private nativeVoiceTelemetry: NativeCompanionVoiceTelemetry | undefined;
  private nativeSubmitting = false;
  private nativeSubmitAbort: AbortController | undefined;
  private nativeRetry: { text: string; id: string } | undefined;
  private readonly timeout: number;

  constructor(private readonly deps: QuickInputDependencies) { this.timeout = Math.max(1, Math.min(60_000, deps.deadlineMs ?? 10_000)); }
  /**
   * True when the macOS native non-activating AppKit glass panel is available for
   * Screen Companion mode without spawning an auxiliary Electron BrowserWindow.
   */
  isNativePanelAvailable(): boolean {
    if ((this.deps.platform ?? process.platform) !== 'darwin') return false;
    if (!this.deps.nativePanel?.available) return false;
    const companion = this.deps.companionState?.();
    return companion?.companionEnabled !== false;
  }
  /**
   * True when the active surface (or requested surface) is routed to the macOS
   * native glass Screen Companion panel. Ordinary Quick Input (`surface: 'quick-input'`)
   * intentionally stays on the Electron Quick Input window so IME, dictation, and
   * clipboard file workflows remain intact (D2-FIX-03).
   */
  isUsingNativePanel(surface?: QuickInputSurface): boolean {
    return this.isNativePanelAvailable() && (surface ?? this.activeSurface) === 'companion';
  }
  isNativePanelVisible(): boolean {
    return this.nativeVisible && this.isNativePanelAvailable();
  }
  isNativeComposerExpanded(): boolean {
    return this.isNativePanelAvailable() && this.nativeVisible && this.currentForm === 'expanded';
  }
  private buildNativeSyncArgs(options?: {
    visible?: boolean;
    dockFlight?: boolean;
    submitPulse?: boolean;
    clearDraft?: boolean;
    focusInput?: boolean;
    overrideLabel?: string;
    overridePhase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
  }): Parameters<NativeCompanionPanelAdapter['sync']>[0] {
    const visible = options?.visible ?? this.nativeVisible;
    if (!visible) {
      return options?.dockFlight ? { visible: false, dockFlight: true } : { visible: false };
    }
    const lang = this.language();
    const companion = this.deps.companionState?.();
    const isControl = companion?.mode === 'control-companion';
    const voiceTel = this.nativeVoiceTelemetry;
    const voiceActive = Boolean(
      voiceTel && (voiceTel.phase === 'active' || voiceTel.phase === 'connecting' || voiceTel.phase === 'dictating'),
    ) || this.deps.isVoiceActive?.() === true;
    const muted = voiceTel ? Boolean(voiceTel.muted) : (this.deps.isVoiceMuted?.() === true);
    const voiceSpeaking = voiceTel?.activity === 'speaking';
    const voiceListening = voiceActive && !muted && !voiceSpeaking;
    // A reserved voice session stays in control mode even between actions.
    const working = isControl && (!voiceActive || Boolean(companion?.activeStepLabel));
    const phase: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused' = options?.overridePhase
      ?? (companion?.status === 'paused'
        ? 'paused'
        : this.nativeSubmitting || voiceTel?.activity === 'thinking'
          ? 'thinking'
          : working
            ? 'controlling'
            : voiceSpeaking
              ? 'thinking'
              : voiceListening
                ? 'listening'
                : 'idle');
    const label = options?.overrideLabel
      || companion?.activeStepLabel
      || (phase === 'paused'
        ? (lang === 'zh' ? '已暂停' : 'Paused')
        : phase === 'thinking'
          ? (voiceSpeaking ? (lang === 'zh' ? '播报中' : 'Speaking') : (lang === 'zh' ? '处理中…' : 'Working…'))
          : phase === 'controlling'
            ? (companion?.appName ? (lang === 'zh' ? `执行中 · ${companion.appName}` : `Working · ${companion.appName}`) : (lang === 'zh' ? '执行中' : 'Working'))
            : phase === 'listening'
              ? (voiceTel?.phase === 'dictating'
                ? (lang === 'zh' ? '听写中' : 'Dictating')
                : (lang === 'zh' ? '聆听中' : 'Listening'))
              : voiceActive && muted
                ? (lang === 'zh' ? '已静音' : 'Muted')
                : (lang === 'zh' ? '屏幕协作' : 'Screen Companion'));
    const receiptSummary = companion?.lastReceipt?.summaryText?.trim() || '';
    const liveTranscript = voiceActive && voiceTel?.transcript?.trim() ? voiceTel.transcript.trim() : '';
    const replyText = this.nativeReplyText || (liveTranscript === this.clearedTranscript ? '' : liveTranscript)
      || (voiceActive ? '' : receiptSummary);
    const audioLevel = typeof voiceTel?.audioLevel === 'number' && Number.isFinite(voiceTel.audioLevel) && voiceActive
      ? Math.max(0, Math.min(1, voiceTel.audioLevel))
      : phase === 'listening'
        ? 0.58
        : phase === 'controlling' || phase === 'thinking'
          ? 0.34
          : 0.0;
    const bars = Array.isArray(voiceTel?.bars) && voiceTel.bars.length > 0 && voiceActive ? voiceTel.bars : undefined;
    return {
      visible: true,
      form: this.currentForm,
      connecting: voiceTel?.phase === 'connecting',
      slowConnection: this.slowConnection || voiceTel?.slowConnection === true,
      spoken: this.deps.isSpeakerEnabled?.() === true,
      phase,
      label,
      language: lang,
      audioLevel,
      ...(bars ? { bars } : {}),
      animate: phase === 'listening' || phase === 'thinking' || phase === 'controlling',
      voiceActive,
      muted,
      companionModelSpeed: companion?.companionModelSpeed,
      canPause: isControl,
      canStop: isControl || voiceActive || this.nativeSubmitting,
      canUndo: Boolean(companion?.lastReceipt?.canUndo),
      ...(options?.clearDraft ? { draftText: '' } : (this.nativeDraftText ? { draftText: this.nativeDraftText } : {})),
      replyText,
      dockFlight: options?.dockFlight === true,
      submitPulse: options?.submitPulse === true,
      ...(options?.focusInput ? { focusInput: true } : {}),
    };
  }
  private pushNativeSync(options?: {
    visible?: boolean;
    dockFlight?: boolean;
    submitPulse?: boolean;
    clearDraft?: boolean;
    focusInput?: boolean;
    overrideLabel?: string;
    overridePhase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
  }): Promise<unknown> {
    if (!this.deps.nativePanel?.available) return Promise.resolve(null);
    return this.track(Promise.resolve(this.deps.nativePanel.sync(this.buildNativeSyncArgs(options))).catch(error => {
      this.deps.log(errorText(error));
      return null;
    }));
  }
  snapshot(): { visible: boolean; focused: boolean; preparing: boolean; submitting: boolean; closing: boolean } {
    if (this.nativeVisible && this.isNativePanelAvailable()) {
      return {
        visible: true,
        focused: false,
        preparing: Boolean(this.showing),
        submitting: this.nativeSubmitting || Boolean(this.submission),
        closing: this.closing,
      };
    }
    const window = this.current && !this.current.destroyed ? this.current.window : undefined;
    return { visible: Boolean(window?.isVisible()), focused: Boolean(window?.isFocused()), preparing: Boolean(this.showing), submitting: Boolean(this.submission), closing: this.closing };
  }
  language(ownerId?: number): 'zh' | 'en' {
    if (ownerId !== undefined) this.requireOwner(ownerId, false);
    return this.deps.language() === 'zh' ? 'zh' : 'en';
  }
  private track<T>(task: Promise<T>): Promise<T> {
    this.work.add(task); void task.finally(() => this.work.delete(task)).catch(() => {}); return task;
  }
  private requireOwner(id: number, visible = true): Owner {
    const owner = this.current;
    if (this.closing || !owner || owner.id !== id || owner.destroyed || visible && (!owner.attached || !owner.window.isVisible())) {
      throw new IpcHandlerError('RESOURCE_NOT_OWNED', 'Quick input caller is not active');
    }
    return owner;
  }
  private detach(owner: Owner, milliseconds = this.timeout): Promise<{ complete: boolean }> {
    owner.attached = false;
    if (owner.detach) return owner.detach;
    // Invoke immediately so no IPC call can start voice work while closure is queued.
    let pending: Promise<{ complete: boolean }>;
    try { pending = this.deps.detachVoiceOwner(owner.id, milliseconds); }
    catch (error) { pending = Promise.reject(error); }
    const done = pending.then(result => {
      if (result.complete && owner.destroyed) this.owners.delete(owner);
      return result;
    }).finally(() => { if (owner.detach === done) owner.detach = undefined; });
    owner.detach = done; return this.track(done);
  }
  private invalidate(owner: Owner, reason: string): void {
    owner.generation = ++this.generation;
    owner.activationId = undefined;
    this.showing?.abort.abort();
    this.deps.invalidateDelivery(owner.id);
    if (this.submission?.owner === owner) this.submission.abort.abort(new Error(reason));
    if (this.retry?.owner === owner) this.retry = undefined;
    if (!owner.window.isDestroyed()) owner.window.hide();
    try { this.deps.onHide?.(owner.id); } catch { /* ignore */ }
    try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
    this.notifyExcludedWindowIds();
    void this.detach(owner).then(result => {
      if (!result.complete) this.deps.log('Quick input voice owner has not drained');
    }).catch(error => this.deps.log(errorText(error)));
  }
  private notifyExcludedWindowIds(): void {
    if (!this.deps.onExcludedWindowIdsChange) return;
    const ids: number[] = [];
    for (const owner of this.owners) {
      if (owner.destroyed || owner.window.isDestroyed()) continue;
      try {
        const mediaId = typeof owner.window.getMediaSourceId === 'function' ? owner.window.getMediaSourceId() : '';
        const match = /^window:(\d+):/.exec(mediaId);
        if (match) {
          const wid = Number(match[1]);
          if (Number.isInteger(wid) && wid > 0) ids.push(wid);
        }
      } catch { /* ignore */ }
    }
    try { this.deps.onExcludedWindowIdsChange(ids); } catch { /* ignore */ }
  }
  private create(): Owner {
    const window = this.deps.createWindow();
    const owner: Owner = { window, id: window.webContents.id, generation: ++this.generation, attached: false,
      ready: readiness(), loaded: false, resume: false, destroyed: false, preserveDraft: false, navigationSeen: false, focusing: false };
    this.current = owner; this.owners.add(owner);
    try { this.deps.registerOwner(window); }
    catch (error) { window.destroy(); this.current = undefined; this.owners.delete(owner); throw error; }
    if ((this.deps.platform ?? process.platform) === 'darwin') {
      window.setAlwaysOnTop(true, 'floating');
      window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    }
    this.notifyExcludedWindowIds();
    window.on('show', () => this.notifyExcludedWindowIds());
    window.on('closed', () => this.notifyExcludedWindowIds());
    window.on('blur', () => {
      this.deps.onFocusChange?.(false);
      // AppKit may deliver the previous hide's blur after show/focus has completed.
      if (owner.destroyed || owner.focusing || !window.isVisible() || window.isFocused()) return;
      // Keep top-docked collapsed activity capsule pinned while working in other apps.
      if (this.currentForm === 'collapsed') return;
      const companion = this.deps.companionState?.();
      if (companion?.mode === 'control-companion' || this.hasReceipt || this.deps.isVoiceActive?.()) {
        this.currentForm = 'collapsed';
        this.applyCurrentBounds(owner);
        if (companion && this.deps.deliverState) {
          void this.track(Promise.resolve(this.deps.deliverState(owner.id, { ...companion, preferredForm: 'collapsed' })))
            .catch(error => this.deps.log(errorText(error)));
        }
        return;
      }
      void this.hide(owner.id, owner.activationId, 'quick-input').catch(error => this.deps.log(errorText(error)));
    });
    window.on('focus', () => {
      if (!owner.destroyed && window.isFocused()) {
        owner.focus?.resolve();
        this.deps.onFocusChange?.(true);
      }
    });
    window.on('hide', () => {
      this.deps.onFocusChange?.(false);
      if (owner.destroyed || window.isVisible()) return;
      this.showing?.abort.abort();
      try { this.deps.onHide?.(owner.id); } catch { /* ignore */ }
      try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
      this.notifyExcludedWindowIds();
      if (owner.attached) void this.detach(owner).catch(error => this.deps.log(errorText(error)));
    });
    window.on('moved', () => {
      if (owner.destroyed || this.settingBounds || !window.isVisible()) return;
      try {
        const bounds = window.getBounds();
        const area = this.deps.workArea();
        const offset = extractQuickInputOffset(area, bounds);
        // Magnetic top-edge snap: when dragged near the top edge, smoothly snap to left/center/right anchor.
        if (offset.anchor && Math.abs(bounds.y - (area.y + 12)) <= 28) {
          const snapped = computeQuickInputBounds(area, { width: bounds.width, height: bounds.height }, this.lastMode, offset);
          if (Math.abs(snapped.x - bounds.x) <= 36 && (snapped.x !== bounds.x || snapped.y !== bounds.y)) {
            this.settingBounds = true;
            try { window.setBounds(snapped, true); } finally { this.settingBounds = false; }
          }
        }
        this.deps.savePositionOffset?.(this.lastMode, offset);
      } catch {
        // Ignore transient bounds query errors during display transitions.
      }
    });
    window.webContents.on('did-start-navigation', details => {
      if (!details.isMainFrame || details.isSameDocument) return;
      if (!owner.navigationSeen) { owner.navigationSeen = true; return; }
      owner.resume = window.isVisible();
      owner.ready.reject(new Error('quick-input-navigated')); owner.ready = readiness(); owner.loaded = false;
      this.invalidate(owner, 'quick-input-navigated');
    });
    window.webContents.on('did-finish-load', () => {
      owner.loaded = true; owner.ready.resolve();
      if (owner.resume && !this.closing && !owner.destroyed) {
        owner.resume = false;
        // The previous show may still be unwinding from navigation cancellation.
        void (this.showing?.done ?? Promise.resolve()).then(() => this.show()).catch(error => this.deps.log(errorText(error)));
      }
    });
    window.webContents.on('render-process-gone', () => {
      owner.ready.reject(new Error('quick-input-renderer-exited'));
      this.invalidate(owner, 'quick-input-renderer-exited'); window.destroy();
    });
    window.on('closed', () => {
      owner.destroyed = true; owner.ready.reject(new Error('quick-input-window-closed'));
      this.invalidate(owner, 'quick-input-window-closed'); this.deps.unregisterOwner(owner.id);
      try { this.deps.onHide?.(owner.id); } catch { /* ignore */ }
      try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
      if (this.current === owner) this.current = undefined;
    });
    void window.loadURL(this.deps.pageUrl).catch(error => {
      owner.ready.reject(error instanceof Error ? error : new Error('quick-input-load-failed'));
      this.deps.log(errorText(error)); if (!window.isDestroyed()) window.destroy();
    });
    return owner;
  }
  ownsWebContents(ownerId: number): boolean {
    for (const owner of this.owners) {
      if (owner.id === ownerId && !owner.destroyed && !owner.window.isDestroyed()) return true;
    }
    return false;
  }
  setBackgroundThrottling(throttled: boolean): void {
    const owner = this.current;
    if (!owner || owner.destroyed || owner.window.isDestroyed()) return;
    try {
      (owner.window.webContents as unknown as { setBackgroundThrottling?: (allowed: boolean) => void }).setBackgroundThrottling?.(throttled);
    } catch { /* ignore unsupported mocks or closing webContents */ }
  }
  isVisible(): boolean {
    if (this.nativeVisible && this.isNativePanelAvailable()) return true;
    const owner = this.current;
    return Boolean(owner && !owner.destroyed && !owner.window.isDestroyed() && owner.window.isVisible());
  }
  /**
   * Idempotently pre-load the hidden Quick Input renderer in the background
   * without showing, focusing, or opening any microphone/voice session.
   * When the macOS native glass panel is available for Screen Companion, skips
   * prewarming any idle auxiliary Electron BrowserWindow (0 extra renderers).
   */
  async prewarmWindow(): Promise<boolean> {
    if (this.closing) return false;
    if (this.isNativePanelAvailable()) return true;
    const existing = this.current;
    if (existing && !existing.destroyed && !existing.window.isDestroyed()) {
      if (!existing.loaded) {
        try { await this.track(existing.ready.promise); } catch { return false; }
      }
      return !this.closing && this.current === existing && !existing.destroyed && !existing.window.isDestroyed();
    }
    const owner = this.create();
    try {
      await this.track(owner.ready.promise);
      return !this.closing && this.current === owner && !owner.destroyed && !owner.window.isDestroyed();
    } catch {
      return false;
    }
  }
  show(options?: { inactive?: boolean; surface?: QuickInputSurface; focusInput?: boolean }): Promise<{ ok: boolean; error?: string }> {
    if (this.closing) return Promise.resolve({ ok: false, error: 'quick-input-closed' });
    const surface: QuickInputSurface = options?.surface ?? 'quick-input';
    if (surface === 'companion' && this.isNativePanelAvailable()) {
      // 0x10020c4bc: only an explicit summon clears a manual hide.
      if (this.manuallyHidden && options?.inactive) return Promise.resolve({ ok: true });
      this.activeSurface = 'companion';
      const companion = this.deps.companionState?.();
      const isCompanion = companion?.mode === 'control-companion';
      this.lastMode = isCompanion ? 'control-companion' : 'new-conversation';
      this.currentForm = options?.inactive === true || (options?.focusInput !== true && this.deps.autoStartCall?.())
        ? 'collapsed' : 'expanded';
      this.manuallyHidden = false;
      ++this.panelEpoch;
      this.nativeVisible = true;
      try { this.deps.onShow?.(!options?.inactive); } catch { /* ignore best-effort prewarm */ }
      try { this.deps.onVisibilityChange?.(true); } catch { /* ignore */ }
      return this.pushNativeSync({
        visible: true,
        dockFlight: !options?.inactive,
        focusInput: options?.focusInput === true,
      }).then(() => ({ ok: true }));
    }
    this.activeSurface = 'quick-input';
    if (this.showing) return this.showing.done;
    try { this.deps.onShow?.(); } catch { /* ignore best-effort prewarm */ }
    const abort = new AbortController();
    const done = this.track(this.summon(abort, options).catch(error => ({ ok: false, error: errorText(error, this.language()) })));
    this.showing = { abort, done };
    void done.finally(() => { if (this.showing?.done === done) this.showing = undefined; });
    return done;
  }
  private applyCurrentBounds(owner: Owner): void {
    if (owner.destroyed || owner.window.isDestroyed()) return;
    const area = this.deps.workArea();
    const isCompanion = this.lastMode === 'control-companion';
    const size = computeQuickInputFormSize({
      form: this.currentForm,
      isCompanion,
      hasNotice: this.hasNotice,
      hasReceipt: this.hasReceipt,
    });
    const savedOffset = this.deps.readPositionOffset?.(this.lastMode);
    const bounds = computeQuickInputBounds(area, size, this.lastMode, savedOffset);
    this.settingBounds = true;
    try { owner.window.setBounds(bounds); } finally { this.settingBounds = false; }
  }
  /** Resize and re-anchor the floating island when switching between collapsed / expanded forms. */
  setForm(
    ownerId: number,
    payload: { form?: unknown; hasNotice?: unknown; hasReceipt?: unknown },
  ): { ok: true; form: QuickInputGlassForm } {
    const owner = this.requireOwner(ownerId, false);
    if (payload.form === 'collapsed' || payload.form === 'expanded') {
      this.currentForm = payload.form;
    }
    if (typeof payload.hasNotice === 'boolean') this.hasNotice = payload.hasNotice;
    if (typeof payload.hasReceipt === 'boolean') this.hasReceipt = payload.hasReceipt;
    if (owner.window.isVisible()) this.applyCurrentBounds(owner);
    return { ok: true, form: this.currentForm };
  }
  /**
   * Temporarily relocate the floating island away from a target pointer coordinate
   * without overwriting the user's saved position preference so clicks underneath
   * the island always reach the underlying app.
   */
  dodgePoint(point: { x: number; y: number }): boolean {
    if (this.nativeVisible && this.isNativePanelAvailable()) {
      this.deps.nativePanel?.dodgePoint?.(point);
      return true;
    }
    const owner = this.current;
    if (this.closing || !owner || owner.destroyed || !owner.window.isVisible()) return false;
    try {
      const bounds = owner.window.getBounds();
      const area = this.deps.workArea();
      const next = computeQuickInputDodgeBounds(area, bounds, point);
      if (!next) return false;
      this.settingBounds = true;
      try {
        owner.window.setBounds(next, false);
      } finally {
        this.settingBounds = false;
      }
      return true;
    } catch {
      return false;
    }
  }
  /** Push refreshed companion status to an already-visible Quick Input window without clearing the draft. */
  refreshCompanionState(): void {
    if (this.nativeVisible && this.isNativePanelAvailable()) {
      if (this.closing) return;
      const companion = this.deps.companionState?.();
      if (companion) {
        this.lastMode = companion.mode === 'control-companion' ? 'control-companion' : 'new-conversation';
        this.hasReceipt = Boolean(companion.lastReceipt && (companion.lastReceipt.stepCount > 0 || Boolean(companion.lastReceipt.summaryText)));
      }
      void this.pushNativeSync({ visible: true });
      return;
    }
    const owner = this.current;
    if (this.closing || !owner || owner.destroyed || !owner.attached || !owner.activationId || !owner.window.isVisible()) return;
    const companion = this.deps.companionState?.();
    if (!companion) return;
    const nextMode: 'new-conversation' | 'control-companion' = companion.mode === 'control-companion' ? 'control-companion' : 'new-conversation';
    const nextReceipt = Boolean(companion.lastReceipt && (companion.lastReceipt.stepCount > 0 || Boolean(companion.lastReceipt.summaryText)));
    const geometryChanged = nextMode !== this.lastMode || nextReceipt !== this.hasReceipt;
    this.lastMode = nextMode;
    this.hasReceipt = nextReceipt;
    if (geometryChanged) this.applyCurrentBounds(owner);
    if (this.deps.deliverState) {
      void this.track(Promise.resolve(this.deps.deliverState(owner.id, companion)))
        .catch(error => this.deps.log(errorText(error)));
      return;
    }
    void this.track(this.deps.deliverFocus(owner.id, {
      language: this.language(),
      preserveDraft: true,
      activationId: owner.activationId,
      companion,
    })).catch(error => this.deps.log(errorText(error)));
  }
  private async summon(abort: AbortController, options?: { inactive?: boolean }): Promise<{ ok: boolean; error?: string }> {
    const signal = abort.signal;
    for (const retired of this.owners) {
      if (retired.destroyed && !(await wait(this.detach(retired), signal, this.timeout)).complete) throw new Error('quick-input-owner-still-closing');
    }
    const owner = this.current ?? this.create();
    try {
      // loadURL starts navigation synchronously; the newly created readiness belongs to it.
      if (!owner.loaded) await wait(owner.ready.promise, signal, this.timeout);
      const generation = owner.generation;
      if (!(await wait(this.detach(owner), signal, this.timeout)).complete) throw new Error('quick-input-owner-still-closing');
      if (signal.aborted || this.closing || owner.destroyed || owner !== this.current || generation !== owner.generation) throw new Error('quick-input-cancelled');
      const attachment = this.track(Promise.resolve(this.deps.attachVoiceOwner(owner.id)).then(async () => {
        owner.attached = true;
        if (signal.aborted || this.closing || owner.destroyed || owner !== this.current || generation !== owner.generation) {
          await this.detach(owner); throw new Error('quick-input-cancelled');
        }
      }));
      await wait(attachment, signal, this.timeout);
      owner.activationId = randomUUID();
      const companion = this.deps.companionState?.();
      const isCompanion = companion?.mode === 'control-companion';
      const mode: 'new-conversation' | 'control-companion' = isCompanion ? 'control-companion' : 'new-conversation';
      this.lastMode = mode;
      this.hasReceipt = Boolean(companion?.lastReceipt && (companion.lastReceipt.stepCount > 0 || Boolean(companion.lastReceipt.summaryText)));
      this.hasNotice = false;
      this.currentForm = options?.inactive === true && isCompanion ? 'collapsed' : 'expanded';
      this.applyCurrentBounds(owner);
      const keepInactive = shouldShowQuickInputInactive({
        inactive: options?.inactive,
        isCompanion,
        companionFocusLock: companion?.companionFocusLock,
      });
      if (keepInactive) {
        owner.window.showInactive();
      } else {
        owner.focus = readiness(); owner.focusing = true;
        owner.window.show(); owner.window.focus();
        if (owner.window.isFocused()) owner.focus.resolve();
        // Windows can acknowledge focus after the previous hide's blur notification.
        await wait(owner.focus.promise, signal, this.timeout); owner.focusing = false;
      }
      try { this.deps.onVisibilityChange?.(true); } catch { /* ignore */ }
      const focusPayload: QuickInputFocusPayload = {
        language: this.language(),
        preserveDraft: owner.preserveDraft,
        activationId: owner.activationId,
        ...(companion ? { companion } : {}),
      };
      await wait(this.track(this.deps.deliverFocus(owner.id, focusPayload)), signal, this.timeout);
      if (signal.aborted || owner.destroyed || !owner.attached || !owner.window.isVisible()) throw new Error('quick-input-cancelled');
      owner.preserveDraft = false; return { ok: true };
    } catch (error) {
      // A deadline is cancellation too: a late physical attach must immediately detach.
      abort.abort(); owner.focusing = false;
      if (!owner.destroyed) owner.window.hide();
      try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
      await this.detach(owner); throw error;
    }
  }
  toggle(options?: { surface?: QuickInputSurface }): Promise<{ ok: boolean; error?: string }> {
    const surface: QuickInputSurface = options?.surface ?? 'quick-input';
    if (surface === 'companion' && this.isNativePanelAvailable()) {
      return this.nativeVisible
        ? this.hide(undefined, undefined, 'companion').then(() => ({ ok: true }))
        : this.show({ surface: 'companion' });
    }
    const owner = this.current;
    return owner && !owner.destroyed && owner.window.isVisible() && owner.window.isFocused()
      ? this.hide(owner.id, owner.activationId, 'quick-input').then(() => ({ ok: true }))
      : this.show({ surface: 'quick-input' });
  }
  async hide(ownerId?: number, activationId?: unknown, surface?: QuickInputSurface): Promise<{ ok: true; complete: boolean }> {
    const hideNative = surface === 'companion'
      || (surface === undefined && ownerId === undefined && this.activeSurface === 'companion');
    if (hideNative) {
      // A delayed native close must never cancel a separate Electron summon.
      // 0x10021238c: commit the hide before control callbacks can synchronously refresh.
      this.manuallyHidden = true;
      if (!this.nativeVisible) return { ok: true, complete: true };
      const epoch = ++this.panelEpoch;
      this.nativeVisible = false;
      const companion = this.deps.companionState?.();
      if (companion?.mode === 'control-companion' && companion.keepActiveOnHide === false && companion.sessionId && companion.status === 'controlling') {
        try { this.deps.onHidePauseRequested?.(companion.sessionId); } catch { /* ignore */ }
      }
      this.nativeDraftText = '';
      this.nativeReplyText = '';
      this.nativeVoiceTelemetry = undefined;
      clearTimeout(this.connectionTimer);
      this.slowConnection = false;
      this.clearedTranscript = undefined;
      // 0x1004d780c / 0x1004d7938: release capture on intent, not on the
      // later acknowledgement of the visual transition.
      const hidden = this.pushNativeSync({ visible: false, dockFlight: !this.closing });
      try { this.deps.onNativeHide?.(); } catch { /* ignore */ }
      const reply = await hidden;
      if (this.panelEpoch !== epoch) return { ok: true, complete: true };
      this.logPanelReceipt(reply, false);
      try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
      return { ok: true, complete: true };
    }
    const owner = ownerId === undefined ? this.current : this.requireOwner(ownerId, false);
    // Renderer blur/visibility messages can arrive after a subsequent summon.
    if (ownerId !== undefined && (!owner?.activationId || activationId !== owner.activationId)) return { ok: true, complete: true };
    this.showing?.abort.abort();
    if (!owner) return { ok: true, complete: true };
    owner.resume = false;
    const companion = this.deps.companionState?.();
    if (companion?.mode === 'control-companion' && companion.keepActiveOnHide === false && companion.sessionId && companion.status === 'controlling') {
      try { this.deps.onHidePauseRequested?.(companion.sessionId); } catch { /* ignore */ }
    }
    if (!owner.destroyed) owner.window.hide();
    try { this.deps.onHide?.(owner.id); } catch { /* ignore */ }
    try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
    return { ok: true, ...await this.detach(owner) };
  }
  submit(ownerId: number, value: unknown): Promise<QuickInputSubmitResult> {
    const owner = this.requireOwner(ownerId), text = typeof value === 'string' ? value.trim() : '';
    if (!text) return Promise.resolve({ ok: false, error: 'empty' });
    if (text.length > 8000) return Promise.resolve({ ok: false, error: 'too-long' });
    if (this.submission) return Promise.resolve({ ok: false, error: 'quick-input-submit-busy' });
    const id = this.retry?.owner === owner && this.retry.text === text ? this.retry.id : randomUUID();
    const abort = new AbortController();
    const submission: Submission = { text, id, owner, activationId: owner.activationId, abort, done: Promise.resolve({ ok: false }) };
    // Keep the same id after an ambiguous failure so an explicit user retry is deduplicable.
    this.retry = { text, id, owner }; this.submission = submission; owner.preserveDraft = true;
    const done = this.track(Promise.resolve().then(async (): Promise<QuickInputSubmitResult> => {
      if (abort.signal.aborted) throw new Error('quick-input-cancelled');
      const companion = this.deps.companionState?.();
      if (companion?.mode === 'control-companion') {
        if (this.deps.fastCommand) {
          const fast = await this.deps.fastCommand({ text, ...(companion.sessionId ? { sessionId: companion.sessionId } : {}) });
          if (abort.signal.aborted || owner.destroyed) throw new Error('quick-input-cancelled');
          if (fast.handled) {
            this.retry = undefined; owner.preserveDraft = false;
            if (fast.action === 'stop' && owner.activationId === submission.activationId) await this.hide(owner.id, owner.activationId, 'quick-input');
            return { ok: true, handledFastCommand: true, ...(fast.action ? { action: fast.action } : {}), ...(fast.feedback ? { feedback: fast.feedback } : {}) };
          }
        }
        if (companion.sessionId && this.deps.steerActiveSession) {
          const steered = await this.deps.steerActiveSession({ sessionId: companion.sessionId, text, submissionId: id }, abort.signal);
          if (abort.signal.aborted || owner.destroyed) throw new Error('quick-input-cancelled');
          if (steered.steered) {
            this.retry = undefined; owner.preserveDraft = false;
            this.deps.onSteerDelivered?.(companion.sessionId);
            return { ok: true, steered: true, ...(steered.feedback ? { feedback: steered.feedback } : {}) };
          }
        }
      }
      if (companion?.companionEnabled !== false && this.deps.submitCompanionBackground) {
        const launched = await this.deps.submitCompanionBackground({ text, submissionId: id }, abort.signal);
        if (abort.signal.aborted || owner.destroyed) throw new Error('quick-input-cancelled');
        this.retry = undefined; owner.preserveDraft = false;
        return {
          ok: true,
          backgroundLaunched: true,
          sessionId: launched.sessionId,
          ...(launched.feedback ? { feedback: launched.feedback } : {}),
        };
      }
      await this.deps.submitToMain({ text, submissionId: id }, abort.signal);
      if (abort.signal.aborted || owner.destroyed) throw new Error('quick-input-cancelled');
      this.retry = undefined; owner.preserveDraft = false;
      if (owner.activationId === submission.activationId) await this.hide(owner.id, owner.activationId, 'quick-input');
      return { ok: true };
    }).catch(error => {
      const message = extractQuickInputErrorText(error, this.language());
      this.deps.log?.(`quick-input-submit-failed: ${JSON.stringify({
        submissionId: id,
        message,
        raw: error instanceof Error ? error.message : (typeof error === 'object' && error !== null ? error : String(error)),
      })}`);
      // Only preserve retry deduplication for genuinely ambiguous delivery loss;
      // deterministic failures must allow the user to retry identical text cleanly.
      if (message !== 'quick-input-submission-unconfirmed' && this.retry?.id === id) {
        this.retry = undefined;
      }
      return { ok: false, error: message };
    }).finally(() => {
      if (this.submission === submission) this.submission = undefined;
    }));
    submission.done = done; return done;
  }
  private logPanelReceipt(reply: unknown, expectedVisible: boolean): void {
    const result = reply as { ok?: boolean; visible?: boolean; showsStop?: boolean } | null;
    this.deps.log('composer receipt expectedVisible=' + expectedVisible + ' visible=' + (result?.visible ?? 'missing')
      + ' stop=' + (result?.showsStop ?? 'missing') + ' ok=' + (result?.ok === true && result.visible === expectedVisible));
  }

  // 0x1001d9dd4 / 0x1003a18d0: stop work independently of visibility.
  // 0x1003a1b04 / 0x1003a20b4: restore an existing editor without taking focus
  // from a different application; a late hangup must not resurrect a hidden panel.
  async nativeSessionAction(action: 'stopSession' | 'hangup' | 'close' | 'doubleEscape',
    inputFocused: boolean, stop: () => void): Promise<void> {
    if (!this.nativeVisible || this.closing) return;
    const hide = action === 'close' || action === 'doubleEscape';
    const keep = action === 'close' && this.deps.companionState?.().keepActiveOnHide === true;
    this.deps.log('composer action=' + action + ' focused=' + inputFocused + ' keepTask=' + keep);
    if (!keep) {
      this.nativeSubmitAbort?.abort();
      this.nativeSubmitAbort = undefined;
      this.nativeSubmitting = false;
    }
    if (hide) {
      // 0x1004ca91c / 0x1004d7938: keep-on-hide applies to background work,
      // not to a capture device. onNativeHide always releases the latter.
      const hidden = this.hide(undefined, undefined, 'companion');
      if (!keep) stop();
      await hidden;
    } else {
      stop();
      await this.restoreNativeInput(inputFocused);
    }
    this.deps.log('composer settled action=' + action + ' visible=' + this.nativeVisible + ' hidden=' + this.manuallyHidden
      + ' form=' + this.currentForm + ' phase=' + (this.nativeVoiceTelemetry?.phase ?? 'inactive'));
  }

  // 0x1003a20b4: a local stop command and the stop button return to the same editor.
  private async restoreNativeInput(inputFocused: boolean): Promise<void> {
    if (this.manuallyHidden || !this.nativeVisible || this.closing) return;
    this.lastMode = 'new-conversation';
    this.nativeReplyText = '';
    this.currentForm = 'expanded';
    this.setNativeVoiceTelemetry({ phase: 'inactive', muted: true, activity: 'idle' });
    const reply = await this.pushNativeSync({ visible: true, focusInput: inputFocused, overridePhase: 'idle' });
    this.logPanelReceipt(reply, true);
  }

  setNativeForm(form: QuickInputGlassForm, options?: { focusInput?: boolean }): void {
    if (!this.isNativePanelAvailable() || this.closing) return;
    this.activeSurface = 'companion';
    this.currentForm = form;
    if (this.nativeVisible) {
      try { this.deps.onVisibilityChange?.(true); } catch { /* ignore */ }
      void this.pushNativeSync({
        visible: true,
        focusInput: form === 'expanded' && options?.focusInput === true,
      });
    }
  }
  /**
   * Single-source-of-truth synchronization invoked by computer-use control lifecycle
   * so main-window-initiated control keeps QuickInputRuntime's native visibility and
   * expanded form synchronized (D2-FIX-07).
   */
  syncFromCompanionControl(params: {
    visible: boolean;
    phase?: 'idle' | 'listening' | 'thinking' | 'controlling' | 'paused';
    label?: string;
  }): void {
    if (!this.isNativePanelAvailable() || this.closing) return;
    if (this.manuallyHidden) return;
    if (!params.visible) {
      if (this.nativeVisible && this.lastMode === 'control-companion') {
        this.nativeVisible = false;
        void this.pushNativeSync({ visible: false });
        try { this.deps.onVisibilityChange?.(false); } catch { /* ignore */ }
      }
      return;
    }
    this.activeSurface = 'companion';
    this.lastMode = 'control-companion';
    const wasVisible = this.nativeVisible;
    if (!wasVisible) {
      this.currentForm = 'collapsed';
    }
    this.nativeVisible = true;
    void this.pushNativeSync({
      visible: true,
      ...(params.phase ? { overridePhase: params.phase } : {}),
      ...(params.label ? { overrideLabel: params.label } : {}),
    });
    if (!wasVisible) {
      try { this.deps.onVisibilityChange?.(true); } catch { /* ignore */ }
    }
  }
  setNativeVoiceTelemetry(telemetry: NativeCompanionVoiceTelemetry): void {
    if (this.manuallyHidden && !this.nativeVisible) return;
    const previous = this.nativeVoiceTelemetry;
    this.nativeVoiceTelemetry = telemetry;
    if (previous?.phase !== telemetry.phase) {
      clearTimeout(this.connectionTimer);
      this.slowConnection = false;
      if (telemetry.phase === 'connecting') {
        this.connectionTimer = setTimeout(() => {
          if (!this.nativeVisible || this.closing || this.nativeVoiceTelemetry?.phase !== 'connecting') return;
          this.slowConnection = true;
          void this.pushNativeSync({ visible: true });
        }, 4000);
        this.connectionTimer.unref?.();
      }
    }
    if (telemetry.error && !this.nativeReplyText) {
      this.nativeReplyText = formatNativeReplyPreview(telemetry.error);
    }
    if (!this.nativeVisible || this.closing || !this.deps.nativePanel?.available) return;
    // Meter packets cannot open or reconfigure a window. Keep policy, locale
    // and geometry reads off the 50 ms audio path.
    if (previous && (telemetry.phase === 'active' || telemetry.phase === 'dictating')
      && previous.phase === telemetry.phase && previous.muted === telemetry.muted
      && previous.activity === telemetry.activity && previous.slowConnection === telemetry.slowConnection
      && previous.dictationText === telemetry.dictationText && !telemetry.error && !previous.error) {
      if (this.currentForm === 'collapsed' && previous.transcript !== telemetry.transcript) {
        if (!this.nativeReplyText) {
          const text = telemetry.transcript?.trim();
          this.pushNativeAnswer(text && text !== this.clearedTranscript ? text : '');
        }
        return;
      }
      if (previous.transcript === telemetry.transcript && telemetry.bars?.length === 12 && Number.isFinite(telemetry.audioLevel)) {
        this.track(Promise.resolve(this.deps.nativePanel.sync({
          visible: true, meterOnly: true, audioLevel: telemetry.audioLevel, bars: telemetry.bars,
        })).catch(error => this.deps.log(errorText(error))));
        return;
      }
    }
    if (this.isNativePanelAvailable()) void this.pushNativeSync({ visible: true });
  }
  nativeVoiceSnapshot(): NativeCompanionVoiceTelemetry | undefined {
    return this.nativeVoiceTelemetry;
  }
  beginNativeInput(): void {
    this.clearedTranscript = this.nativeVoiceTelemetry?.transcript?.trim();
    this.nativeReplyText = '';
    this.deps.onNativeInputStart?.();
    if (this.nativeVisible && !this.closing) void this.pushNativeSync({ visible: true });
  }
  private pushNativeAnswer(replyText: string): void {
    if (!this.deps.nativePanel?.available) return;
    this.track(Promise.resolve(this.deps.nativePanel.sync({ visible: true, answerOnly: true, replyText }))
      .catch(error => this.deps.log(errorText(error))));
  }
  setNativeReplyText(text: string): void {
    const next = formatNativeReplyPreview(text);
    if (next === this.nativeReplyText) return;
    this.nativeReplyText = next;
    if (!this.nativeVisible || this.closing || !this.deps.nativePanel?.available) return;
    if (this.currentForm === 'collapsed') {
      this.pushNativeAnswer(next);
    } else if (this.isNativePanelAvailable()) {
      void this.pushNativeSync({ visible: true });
    }
  }
  submitNativeText(value: unknown): Promise<QuickInputSubmitResult> {
    const text = typeof value === 'string' ? value.trim() : '';
    if (!text) return Promise.resolve({ ok: false, error: 'empty' });
    if (text.length > 8000) return Promise.resolve({ ok: false, error: 'too-long' });
    if (this.nativeSubmitting) return Promise.resolve({ ok: false, error: 'quick-input-submit-busy' });
    this.deps.interruptSpeech?.();
    this.beginNativeInput();
    const id = this.nativeRetry?.text === text ? this.nativeRetry.id : randomUUID();
    const abort = new AbortController();
    this.nativeRetry = { text, id };
    this.nativeSubmitting = true;
    this.nativeSubmitAbort = abort;
    this.nativeDraftText = '';
    this.nativeReplyText = '';
    void this.pushNativeSync({ visible: true, submitPulse: true, clearDraft: true });
    return this.track(Promise.resolve().then(async (): Promise<QuickInputSubmitResult> => {
      if (abort.signal.aborted) throw new Error('quick-input-cancelled');
      const companion = this.deps.companionState?.();
      if (companion?.mode === 'control-companion') {
        if (this.deps.fastCommand) {
          const fast = await this.deps.fastCommand({ text, ...(companion.sessionId ? { sessionId: companion.sessionId } : {}) });
          if (abort.signal.aborted) throw new Error('quick-input-cancelled');
          if (fast.handled) {
            this.nativeRetry = undefined;
            if (fast.feedback) this.nativeReplyText = fast.feedback;
            if (fast.action === 'stop') {
              this.deps.onNativeCommandStop?.();
              await this.restoreNativeInput(true);
            }
            return { ok: true, handledFastCommand: true, ...(fast.action ? { action: fast.action } : {}), ...(fast.feedback ? { feedback: fast.feedback } : {}) };
          }
        }
        if (companion.sessionId && this.deps.steerActiveSession) {
          const steered = await this.deps.steerActiveSession({ sessionId: companion.sessionId, text, submissionId: id }, abort.signal);
          if (abort.signal.aborted) throw new Error('quick-input-cancelled');
          if (steered.steered) {
            this.nativeRetry = undefined;
            if (steered.feedback) this.nativeReplyText = steered.feedback;
            this.deps.onSteerDelivered?.(companion.sessionId);
            return { ok: true, steered: true, ...(steered.feedback ? { feedback: steered.feedback } : {}) };
          }
        }
      }
      if (companion?.companionEnabled !== false && this.deps.submitCompanionBackground) {
        const launched = await this.deps.submitCompanionBackground({ text, submissionId: id }, abort.signal);
        if (abort.signal.aborted) throw new Error('quick-input-cancelled');
        this.nativeRetry = undefined;
        if (!this.nativeDraftText) this.currentForm = 'collapsed';
        if (launched.feedback) this.nativeReplyText = launched.feedback;
        return {
          ok: true,
          backgroundLaunched: true,
          sessionId: launched.sessionId,
          ...(launched.feedback ? { feedback: launched.feedback } : {}),
        };
      }
      await this.deps.submitToMain({ text, submissionId: id }, abort.signal);
      if (abort.signal.aborted) throw new Error('quick-input-cancelled');
      this.nativeRetry = undefined;
      await this.hide(undefined, undefined, 'companion');
      return { ok: true };
    }).catch(error => {
      if (abort.signal.aborted || this.nativeSubmitAbort !== abort) return { ok: false, error: 'quick-input-cancelled' };
      const message = extractQuickInputErrorText(error, this.language());
      this.deps.log?.(`quick-input-native-submit-failed: ${JSON.stringify({ submissionId: id, message })}`);
      if (message !== 'quick-input-submission-unconfirmed' && this.nativeRetry?.id === id) {
        this.nativeRetry = undefined;
      }
      this.nativeReplyText = message;
      return { ok: false, error: message };
    }).finally(() => {
      if (this.nativeSubmitAbort === abort) {
        this.nativeSubmitting = false;
        this.nativeSubmitAbort = undefined;
      }
      if (this.nativeVisible && !this.closing) {
        void this.pushNativeSync({ visible: true });
      }
    }));
  }
  async shutdown(milliseconds = this.timeout): Promise<{ complete: boolean }> {
    this.closing = true; this.showing?.abort.abort(); this.submission?.abort.abort(); this.nativeSubmitAbort?.abort();
    if (this.nativeVisible) {
      this.nativeVisible = false;
      await this.pushNativeSync({ visible: false }).catch(() => {});
    }
    const resources = [...this.owners];
    for (const owner of resources) if (!owner.window.isDestroyed()) owner.window.destroy();
    const detached = resources.map(owner => this.detach(owner, milliseconds));
    const reports = Promise.allSettled(detached);
    const settled = Promise.all([Promise.allSettled([...this.work]), reports]);
    try {
      const [, result] = await wait(settled, new AbortController().signal, Math.max(1, Math.min(60_000, milliseconds)));
      return { complete: result.every(row => row.status === 'fulfilled' && row.value.complete) && this.owners.size === 0 };
    } catch { return { complete: false }; }
  }
}
