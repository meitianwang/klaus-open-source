import { savedImageMarkdown } from '../media';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { ComputerUsePolicyService, computerUseSafetyForbidden, type ComputerUseOperation } from './policy';
import { appGuidanceFor, appGuidancePrefix, userRulesPrefix } from './app-guides';
import {
  classifyToolAction,
  isSensitiveTargetElement,
  summarizeTextInput,
  type ComputerUseLedgerInput,
} from './action-ledger';
import { actionLabel, stateText } from './format';
import type {
  AccessibilityScreeningResult,
  ComputerUseFastTrack,
  SameSourceCatalogModel,
  VisualScreeningResult,
} from './fast-track';
import { evaluatePrivacyProtection } from './privacy-guard';
import {
  buildFrameFingerprint,
  evaluateFrameGate,
  parseLumaGrid,
  type FrameGateState,
} from './frame-gate';
import { COMPANION_CORE_TOOLS, COMPUTER_USE_TOOLS } from './tools';
import type { CapturedAudio } from './audio';
import { isSymbolicHotkeyChord, normalizeKeyChord } from './keys';
import {
  mapAppScreenshotPoint,
  mapDesktopScreenshotPoint,
  type ScreenGuideAnchor,
  type ScreenGuideClearResult,
  type ScreenGuideCoordinateSpace,
  type ScreenGuideForegroundWindow,
  type ScreenGuideShowResult,
} from './screen-guide';
import {
  classifyHighRiskAction,
  optionalConfirmReason,
  type InPlaceConfirmRequest,
  type InPlaceConfirmResult,
} from './in-place-confirm';
import {
  hasMalformedKeyChord,
  isHighRiskKeyCombo,
  isSafeHttpUrl,
} from './streaming-dsl-executor';
import type { ComputerUseTaskNotes } from './task-notes';
import type { ComputerUseSessionArchive } from './session-archive';
import type { ComputerUseDiagnosticsCollector } from './diagnostics-trace';
import { appIdentity, deadline, number, object, sameApp, string, type AppIdentity, type AppSnapshot, type Bounds,
  type ComputerUseBackend, type ComputerUseContext, type ComputerUseImageDetail, type ComputerUseResult, type CropRegion,
  type DesktopDisplayInfo, type DesktopSnapshot, type Element, type NativeRequest, type Row } from './types';
export { COMPUTER_USE_TOOLS } from './tools';

interface Owner {
  history?: Array<{ action: string; status: string; timestamp: string }>;
  resourceId: string; generation: number; sequence: number; closing: boolean;
  controllers: Set<AbortController>; pending: Set<Promise<unknown>>;
  states: Map<string, { turnId: string; snapshot: AppSnapshot }>;
  taskScope: string;
  /** System audio permission belongs to this session, independently of app access. */
  audioApproved?: boolean;
  audioApproval?: Promise<void>;
  /** Bundle identifiers whose first-visit guidance this session already received. */
  guidesSent: Set<string>;
  /** Custom rules revision last injected into this session's observation text. */
  customRulesRevisionSent?: number;
  /** Most recent focused app selector observed in this session (for restore_focus undo). */
  lastFocusedAppSelector?: string;
  /** In-flight drag release cleanup promise, awaited on close or test verification. */
  dragRelease?: Promise<void>;
  /** Turn id whose active batch_actions call was preempted by live user steering. */
  steerPreemptedTurnId?: string;
  /** Abort controller woken immediately when live user steering preempts an active batch wait. */
  batchSteerAbort?: AbortController;
  /** A newer capture supersedes an unanswered prompt, even within the same turn. */
  desktopApproval?: AbortController;
  /** Single-slot cache of the latest full-desktop observation geometry and identity. */
  desktop?: { turnId: string; app: AppIdentity | null; screenshot: { width: number; height: number; bounds?: Bounds };
    virtualBounds: Bounds; source: { width: number; height: number }; secureInputActive?: boolean;
    activeDisplayId?: number; pointerDisplayId?: number; capturedAtMs?: number };
  /** Lightweight parallel first-frame observation captured right before a companion turn starts. */
  pendingPreFrame?: {
    capturedAtMs: number;
    desktop: {
      app: AppIdentity | null;
      screenshot: { width: number; height: number; bounds?: Bounds };
      virtualBounds: Bounds;
      source: { width: number; height: number };
      secureInputActive?: boolean;
      activeDisplayId?: number;
      pointerDisplayId?: number;
    };
  };
  /** Last observed pointer display id across multi-display captures for cross-display focus notices. */
  lastPointerDisplayId?: number;
  /** Most recently captured app key and capture kind for anchoring read-only screen guides. */
  lastAppKey?: string;
  lastCaptureKind?: 'app' | 'desktop';
  /** Left-button drag held across calls; x and y are physical desktop pixels. */
  desktopDrag?: { dragging: boolean; x: number; y: number };
  /** Sticky after a failed drag cleanup: the desktop input surface stays closed. */
  desktopClosed?: boolean;
  /** The turn a physical stop (Escape, or a locked-use takeover) refused; a new turn starts clean. */
  escStopped?: string;
  /** Verbatim refusal wording of a stopped turn; absent means the Escape stop wording. */
  stopMessage?: string;
  /** Soft-pause state triggered by physical user input or a fast pause command. */
  yieldPaused?: { turnId: string; source: UserYieldPauseSource; pausedAtMs: number; message: string };
  /** Per-app frame gate baselines for omitting unchanged duplicate screenshots within a turn. */
  appFrameGates: Map<string, FrameGateState>;
  /** Full-desktop frame gate baseline within a turn. */
  desktopFrameGate?: FrameGateState;
  /** Whether shared task notes have been injected once for this session. */
  taskNotesSent?: boolean;
  /** Last full-desktop capture round-trip duration in milliseconds. */
  lastDesktopRttMs?: number;
  /** Modifiers currently held by desktop actions; cleared on cross-display switch. */
  heldModifiers?: Set<string>;
  /** Number of confirmed commands executed in this session. */
  confirmedCommandCount?: number;
  /** Low-frequency epoch counter throttling secondary-display thumbnail strip attachment. */
  thumbnailCaptureEpoch?: number;
}
export type UserYieldPauseSource = 'mouse' | 'keyboard' | 'wheel' | 'command';
export interface ActiveControlSummary {
  sessionId: string;
  turnId?: string;
  paused: boolean;
  pauseSource?: UserYieldPauseSource;
  hasScrollTarget: boolean;
  appName?: string;
}
export interface ScreenGuideConnectorBridge {
  show(sessionId: string, args: Row, anchor: ScreenGuideAnchor): ScreenGuideShowResult;
  clear(sessionId: string, args: Row): ScreenGuideClearResult;
  clearSession(sessionId: string): void;
  consumeDismissalNotice?(sessionId: string): string | undefined;
  updateWindowOcclusion?(foreground: ScreenGuideForegroundWindow | null): boolean;
}
export interface ComputerUsePointerActivity {
  kind: 'move' | 'click' | 'drag';
  point: { x: number; y: number };
  to?: { x: number; y: number };
  button?: 'left' | 'right' | 'middle';
  space: ScreenGuideCoordinateSpace;
}
export interface ComputerUseDependencies {
  policy: ComputerUsePolicyService; backend: ComputerUseBackend;
  inspectDisplays?(): Array<{ display_id: number; bounds: Bounds; primary: boolean; pointer: boolean }>;
  saveScreenshot(data: string, mimeType: string): string;
  queueCompanionScreenshot?(data: string, mimeType: string): void;
  /** Read-only click-through screen guide service; undefined disables guide rendering. */
  screenGuide?: ScreenGuideConnectorBridge;
  /** Coordinate space of window captures for screen guide anchoring. */
  screenGuideCoordinateSpace?: ScreenGuideCoordinateSpace;
  /** The full-desktop surface exists only where the native helper stitches displays; undefined elsewhere. */
  desktopAvailable?: boolean;
  /** Platform-specific wording a physical Escape stop delivers to the model. */
  escapeStopMessage?: string;
  /** An input action actually auto-unlocked the screen; the host arms the locked-use surface. */
  onAutoUnlocked?(sessionId: string, turnId: string): void;
  /** System audio capture spanning a start and a stop call; undefined where unavailable. */
  audio?: {
    start(sessionId: string, maxDurationMs: number, signal: AbortSignal): Promise<void>;
    stop(sessionId: string, signal: AbortSignal): Promise<CapturedAudio>;
  };
  /** Take the presentation epoch before metadata lookup or an approval await. */
  beginOperation?(sessionId: string): unknown;
  approvedWindow?(sessionId: string, epoch: unknown, surface: Row, signal: AbortSignal): Promise<void>;
  /** Recording and other host-exclusive interaction owners may reject input here. */
  guardInteraction?(sessionId: string, signal: AbortSignal): Promise<void>;
  /**
   * Reports why Computer Use is refused right now, e.g. the screen is locked and
   * the user has not allowed locked-screen control. Undefined means allowed.
   */
  refusal?(sessionId: string): string | undefined;
  /**
   * Active session model capability lookup. When `supportsVision === false`,
   * screenshot image blocks are omitted and replaced with an accessibility/text
   * fallback notice so non-vision models never fail on image payloads.
   */
  currentModelCapabilities?(sessionId: string): { source: string; modelId: string; supportsVision: boolean } | undefined;
  /** Read-only same-source model catalog lookup used by visual fast-track routing. */
  availableModelsForSource?(source: string): Promise<readonly SameSourceCatalogModel[]> | readonly SameSourceCatalogModel[];
  /** Privacy-minimized local action ledger sink. */
  onLedgerEntry?(entry: ComputerUseLedgerInput): void;
  onActionStarted?(sessionId: string, dsl: boolean): (() => void) | undefined;
  /** Optional fast-track text/AX screening helper (`feature_models.computer_use_fast`). */
  fastTrack?: Pick<ComputerUseFastTrack, 'configuredTarget' | 'screenAccessibilityTargets'>
    & Partial<Pick<ComputerUseFastTrack, 'hasMultimodalTrack' | 'screenVisualTargets'>>;
  /** Optional in-place coordinate confirmation gate for high-risk actions (delete/send/pay/overwrite). */
  requestInPlaceConfirm?(request: InPlaceConfirmRequest): Promise<InPlaceConfirmResult>;
  /** Optional soft-yield silence barrier: waits until brief physical user input finishes before sending OS input. */
  waitIfSoftYielding?(sessionId: string, signal: AbortSignal): Promise<void>;
  /** Stale-frame barrier: returns false when user intervention occurred after the last observed frame. */
  isFrameFresh?(sessionId: string, capturedAtMs: number): boolean;
  /** Whether in-process native `batchExecute` RPC should be used as the primary desktop batch path (default: darwin). */
  nativeBatchEnabled?: boolean;
  /** Optional recent soft-yield auto-resume metadata to align Windows native presence floor after pointer quiet periods. */
  recentSoftYieldResume?(sessionId: string): { category: 'pointer' | 'keyboard' | 'click'; resumedAtMs: number } | undefined;
  /** Optional signal indicating companion live steering just delivered guidance and target focus may be restored if Klaus is still frontmost. */
  shouldRestoreTargetFocus?(sessionId: string): boolean;
  /** Optional visual AI cursor observer notified on pointer moves, clicks, and drags. */
  onPointerActivity?(event: ComputerUsePointerActivity): void;
  /** Optional per-task shared notes store (`write_task_note` / `read_task_notes`). */
  taskNotes?: ComputerUseTaskNotes;
  /** Optional opt-in privacy-filtered session review archive. */
  sessionArchive?: ComputerUseSessionArchive;
  /** Optional live diagnostics & drawing trace collector. */
  diagnostics?: ComputerUseDiagnosticsCollector;
  /** Optional safe external http(s) URL opener (defaults to rejecting when unprovided). */
  openUrl?(url: string): Promise<void>;
}
const writes = new Set(['click', 'perform_secondary_action', 'set_value', 'select_text', 'scroll', 'drag', 'press_key', 'type_text', 'paste']);
const desktopWrites = new Set(['desktop_click', 'desktop_drag', 'desktop_drag_handle', 'desktop_move', 'desktop_scroll',
  'desktop_type_text', 'desktop_press_key', 'desktop_paste']);
const guideTools = new Set(['show_screen_guide', 'clear_screen_guide']);
const noteTools = new Set(['write_task_note', 'read_task_notes']);
export const BATCH_ACTIONS_MAX_STEPS = 16;
export const BATCH_WAIT_MAX_MS = 5000;
const BATCH_AX_ACTIONS = new Set(['click', 'drag', 'type_text', 'set_value', 'select_text', 'press_key', 'paste', 'scroll', 'window_frame', 'focus_app', 'wait', 'confirm']);
const BATCH_DESKTOP_ACTIONS = new Set(['desktop_click', 'desktop_move', 'desktop_drag', 'desktop_scroll', 'desktop_type_text', 'desktop_press_key', 'desktop_paste', 'window_frame', 'focus_app', 'wait', 'confirm']);
const BATCH_DESKTOP_COMPACT_ALIASES: Readonly<Record<string, string>> = {
  click: 'desktop_click',
  move: 'desktop_move',
  drag: 'desktop_drag',
  scroll: 'desktop_scroll',
  type_text: 'desktop_type_text',
  press_key: 'desktop_press_key',
  paste: 'desktop_paste',
};
const MODIFIER_TOKENS = new Set(['cmd', 'command', 'super', 'meta', 'ctrl', 'control', 'alt', 'option', 'shift', 'fn']);
function extractChordModifiers(key?: string): string[] {
  if (!key) return [];
  return key.toLowerCase().split('+').map(part => part.trim()).filter(part => MODIFIER_TOKENS.has(part));
}
function recordHeldModifiers(owner: Owner, mods: string[]): void {
  if (!mods.length) return;
  if (!owner.heldModifiers) owner.heldModifiers = new Set();
  for (const mod of mods) owner.heldModifiers.add(mod);
}
function clearHeldModifiers(owner: Owner, mods?: string[]): void {
  if (!owner.heldModifiers) return;
  if (!mods || !mods.length) {
    owner.heldModifiers.clear();
    return;
  }
  for (const mod of mods) owner.heldModifiers.delete(mod);
}
const RISKY_SUBMIT_KEYS = new Set(['return', 'enter', 'kp_enter', 'numpadenter', 'space']);
const RISKY_SUBMIT_LABEL_PATTERN = /^(submit|confirm|send|save|delete|remove|pay|buy|ok|yes|apply|continue|next|提交|确认|发送|保存|删除|支付|确定)$/i;

type BatchStopReason =
  | 'completed'
  | 'focus_changed'
  | 'risky_boundary'
  | 'yield_paused'
  | 'steer_preempted'
  | 'esc_stopped'
  | 'refusal'
  | 'cancelled'
  | 'error';

const LOCALIZED_APP_ALIASES: Readonly<Record<string, string>> = {
  '微信': 'WeChat',
  '企业微信': 'WeCom',
  '钉钉': 'DingTalk',
  '飞书': 'Lark',
  '访达': 'Finder',
  '备忘录': 'Notes',
  '日历': 'Calendar',
  '提醒事项': 'Reminders',
  '计算器': 'Calculator',
  '系统设置': 'System Settings',
  '系统偏好设置': 'System Settings',
  '邮件': 'Mail',
  '信息': 'Messages',
  '音乐': 'Music',
  '照片': 'Photos',
  '预览': 'Preview',
  '地图': 'Maps',
  '天气': 'Weather',
  '浏览器': 'Safari',
};

interface ValidatedBatchStep {
  index: number;
  action: string;
  raw: Row;
  validated?: Row;
  waitMs?: number;
}

interface BatchStepSummary {
  index: number;
  action: string;
  status: 'completed' | 'stopped' | 'error';
  summary?: string;
  redactedInput?: boolean;
  durationMs: number;
  stopReason?: BatchStopReason;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

const DESTRUCTIVE_KEY_CHORDS = new Set([
  'cmd+backspace', 'super+backspace', 'meta+backspace', 'command+backspace',
  'cmd+delete', 'super+delete', 'meta+delete', 'shift+delete',
  'cmd+return', 'super+return', 'ctrl+return', 'control+return',
  'cmd+q', 'super+q', 'cmd+w', 'super+w', 'alt+f4',
]);

function isDestructiveKeyChord(action: string, validated: Row): boolean {
  if (action !== 'press_key' && action !== 'desktop_press_key') return false;
  const rawKey = typeof validated.key === 'string' ? validated.key.trim().toLowerCase() : '';
  if (!rawKey) return false;
  const normalized = rawKey.split('+').map(part => part.trim()).filter(Boolean).join('+');
  return DESTRUCTIVE_KEY_CHORDS.has(normalized)
    || isHighRiskKeyCombo(normalized)
    || hasMalformedKeyChord(normalized);
}

function isRiskyKeyStep(action: string, validated: Row): boolean {
  if (action !== 'press_key' && action !== 'desktop_press_key') return false;
  const rawKey = typeof validated.key === 'string' ? validated.key.trim().toLowerCase() : '';
  if (!rawKey) return false;
  const parts = rawKey.split('+').map(part => part.trim()).filter(Boolean);
  const baseKey = parts[parts.length - 1] ?? '';
  return RISKY_SUBMIT_KEYS.has(baseKey);
}

function isRiskySubmitElement(element?: Element): boolean {
  if (!element) return false;
  const label = (element.name || element.title || element.label || '').trim();
  if (!label) return false;
  return RISKY_SUBMIT_LABEL_PATTERN.test(label);
}

function validateBatchSteps(mode: 'ax' | 'desktop', stepsValue: unknown): ValidatedBatchStep[] {
  if (!Array.isArray(stepsValue) || stepsValue.length < 1 || stepsValue.length > BATCH_ACTIONS_MAX_STEPS) {
    throw new Error(`batch_actions requires between 1 and ${BATCH_ACTIONS_MAX_STEPS} steps`);
  }
  const allowlist = mode === 'ax' ? BATCH_AX_ACTIONS : BATCH_DESKTOP_ACTIONS;
  return stepsValue.map((item, index) => {
    const row = object(item, `batch_actions.steps[${index}]`);
    const rawAction = string(row.action, `batch_actions.steps[${index}].action`, 64).trim();
    const action = mode === 'desktop' ? (BATCH_DESKTOP_COMPACT_ALIASES[rawAction] ?? rawAction) : rawAction;
    if (!allowlist.has(action)) {
      throw new Error(`Disallowed batch_actions step "${rawAction}" for mode "${mode}" at index ${index}`);
    }
    if (action === 'wait') {
      const rawWait = row.duration_ms ?? row.ms;
      const waitMs = number(rawWait, `batch_actions.steps[${index}].duration_ms`, 1, BATCH_WAIT_MAX_MS, true);
      return { index, action, raw: row, waitMs };
    }
    if (action === 'confirm') {
      const rawConfirm = row.duration_ms ?? row.ms;
      const waitMs = rawConfirm === undefined
        ? 3500
        : number(rawConfirm, `batch_actions.steps[${index}].duration_ms`, 500, 15000, true);
      return { index, action, raw: row, waitMs };
    }
    if (action === 'focus_app') {
      const app = string(row.app, `batch_actions.steps[${index}].app`, 256).trim();
      if (!app) throw new Error(`batch_actions.steps[${index}].app must be non-empty`);
      return { index, action, raw: row, validated: { app } };
    }
    if (action === 'window_frame') {
      const validated: Row = {};
      if (row.x !== undefined) validated.x = number(row.x, `batch_actions.steps[${index}].x`, -16384, 16384);
      if (row.y !== undefined) validated.y = number(row.y, `batch_actions.steps[${index}].y`, -16384, 16384);
      if (row.width !== undefined) validated.width = number(row.width, `batch_actions.steps[${index}].width`, 120, 16384);
      if (row.height !== undefined) validated.height = number(row.height, `batch_actions.steps[${index}].height`, 80, 16384);
      if (row.app !== undefined) validated.app = string(row.app, `batch_actions.steps[${index}].app`, 256).trim();
      if (row.focus !== undefined) {
        if (typeof row.focus !== 'boolean') throw new Error(`Invalid batch_actions.steps[${index}].focus`);
        validated.focus = row.focus;
      }
      if (row.raise !== undefined) {
        if (typeof row.raise !== 'boolean') throw new Error(`Invalid batch_actions.steps[${index}].raise`);
        validated.raise = row.raise;
      }
      if (validated.x === undefined && validated.y === undefined && validated.width === undefined && validated.height === undefined && !validated.focus && !validated.raise) {
        throw new Error(`batch_actions.steps[${index}] window_frame requires x/y, width/height, focus, or raise`);
      }
      return { index, action, raw: row, validated };
    }
    const stepArgs: Row = {};
    for (const [k, v] of Object.entries(row)) {
      if (k !== 'action') stepArgs[k] = v;
    }
    const validated = mode === 'ax' ? validateAction(action, stepArgs) : validateDesktopAction(action, stepArgs);
    return { index, action, raw: row, validated };
  });
}

function summarizeBatchStepPayload(
  action: string,
  raw: Row,
  sensitive: boolean,
  elementLabel?: string,
): { summary: string; redactedInput: boolean } {
  if (action === 'wait') {
    return { summary: `wait(${String(raw.duration_ms ?? raw.ms ?? 0)}ms)`, redactedInput: false };
  }
  if (action === 'confirm') {
    return { summary: `confirm(${String(raw.duration_ms ?? raw.ms ?? 3500)}ms)`, redactedInput: false };
  }
  if (action === 'focus_app') {
    return { summary: `focus_app:${String(raw.app ?? '')}`, redactedInput: false };
  }
  if (action === 'window_frame') {
    return { summary: `window_frame(${String(raw.x ?? '_')},${String(raw.y ?? '_')} ${String(raw.width ?? '_')}x${String(raw.height ?? '_')})`, redactedInput: false };
  }
  if (
    action === 'type_text' || action === 'set_value' || action === 'paste'
    || action === 'desktop_type_text' || action === 'desktop_paste'
  ) {
    const textValue = typeof raw.text === 'string' ? raw.text : typeof raw.value === 'string' ? raw.value : undefined;
    return summarizeTextInput(textValue, sensitive);
  }
  if (action === 'press_key' || action === 'desktop_press_key') {
    return { summary: `key:${String(raw.key ?? '')}`, redactedInput: false };
  }
  if (elementLabel) {
    return { summary: elementLabel, redactedInput: false };
  }
  if (typeof raw.element_index === 'string') {
    return { summary: `element:#${raw.element_index}`, redactedInput: false };
  }
  if (typeof raw.x === 'number' && typeof raw.y === 'number') {
    return { summary: `(${Math.round(raw.x)},${Math.round(raw.y)})`, redactedInput: false };
  }
  return { summary: action, redactedInput: false };
}
const DESKTOP_PLATFORM_ERROR = 'The full desktop surface is available only on macOS and Windows';
const POST_ACTION_SETTLE_MS = 0;
const SECURE_INPUT_BLOCK_ERROR = 'macOS Secure Input is currently active (for example in a password field); keyboard input is blocked until Secure Input ends.';
const SECURE_DESKTOP_BLOCK_ERROR = 'Windows Secure Desktop (UAC or lock screen) is currently active; Computer Use cannot observe or control a secure desktop.';
const DESKTOP_TURN_GATE = 'Call get_desktop_screenshot in this assistant turn before sending input';
const COMPANION_PREFRAME_TTL_MS = 15_000;
const PURE_APP_LAUNCH_ZH_RE = /^(?:帮我|请|麻烦)?(?:打开|启动|切到|切换到|切回|打开一下|开一下)[\s\u3000]*[\u4e00-\u9fffA-Za-z0-9 ._-]{1,28}[。！!]?$/;
const PURE_APP_LAUNCH_EN_RE = /^(?:please\s+)?(?:open|launch|switch\s+to|focus)\s+[A-Za-z0-9 ._-]{1,32}[.!]?$/i;
const PURE_LOCAL_CLOCK_ZH_RE = /^(?:请问|告诉我|帮我查一下)?(?:今天|现在)?(?:是)?(?:几月几号|几号|什么日期|星期几|周几|礼拜几|几点(?:了|钟)?|什么时间|日期和?时间)[？?。！!]?$/;
const PURE_LOCAL_CLOCK_EN_RE = /^(?:what(?:'s| is)\s+(?:today(?:'s)?\s+date|the\s+(?:date|time|day(?:\s+of\s+the\s+week)?))|what\s+time\s+is\s+it|what\s+day\s+is\s+(?:it|today))[?.!]*$/i;
const PURE_FOREGROUND_RE = /^(?:(?:当前|现在)(?:前台|正在使用的)?(?:应用|程序|窗口)(?:是哪个|是什么)|(?:哪个|什么)(?:应用|窗口)在前台|what (?:app|window) is (?:active|in (?:the )?foreground))[？?。！!]*$/i;
const VISUAL_INTENT_RE = /(?:屏幕|画面|窗口|截屏|截图|右上角|左上角|菜单栏|看看|看下|帮我看|点击|打开|切换|screen|window|screenshot|look|click|open|check)/i;
const COMPOUND_ACTION_RE = /(?:并|并且|然后|再去|再帮|给他|给她|给|发送|发消息|点击|点一下|输入|搜索|查找|看看|帮我看|回复|删除|关闭|截图|\band\b|\bthen\b|\bclick\b|\bsend\b|\bsearch\b|\btype\b|\breply\b)/i;

/**
 * Decide whether a Screen Companion request benefits from a parallel lightweight
 * first-frame desktop screenshot. Skips pure single-app launch commands and pure
 * local clock/date questions (already answered directly from `<screen_context local_time>`).
 */
export function shouldCaptureCompanionFirstFrame(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (PURE_FOREGROUND_RE.test(trimmed)) return false;
  if (/(?:定位服务|定位权限|定位开关|打开定位|location services|location permissions)/i.test(trimmed)) return true;
  if (!COMPOUND_ACTION_RE.test(trimmed) && (PURE_APP_LAUNCH_ZH_RE.test(trimmed) || PURE_APP_LAUNCH_EN_RE.test(trimmed))) {
    return false;
  }
  if (!VISUAL_INTENT_RE.test(trimmed) && (PURE_LOCAL_CLOCK_ZH_RE.test(trimmed) || PURE_LOCAL_CLOCK_EN_RE.test(trimmed))) {
    return false;
  }
  return true;
}
const DESKTOP_IDENTITY_REQUIRED = 'Desktop input needs a foreground application; focus one and call get_desktop_screenshot again';
const DESKTOP_CLOSED = 'The desktop input session is closed after a failed cleanup; stop and report the error';
/** Model-readable physical-stop wording per platform; pinned by contract vectors. */
export const ESCAPE_STOP_MESSAGES = {
  macos: "This application session has been explicitly stopped by the user for this turn. Stop your work and send a final message noting they stopped the session and you're ready to continue if they want you to. Computer Use can be used again in the next assistant turn.",
  windows: 'Computer Use was stopped by the user with the physical Escape key. Stop your work, do not call further Computer Use tools in this turn, and send a final message noting that the user stopped Computer Use.',
} as const;
/** Model-readable locked-use takeover wording; pinned by the lockscreen contract vectors. */
export const LOCK_PAUSE_MESSAGES = {
  relocked: 'Physical keyboard or mouse input was detected, so the screen was re-locked and this Computer Use turn is paused. Ask the user to unlock the Mac manually; work can continue in a new turn.',
  relockFailed: 'Physical keyboard or mouse input was detected and this Computer Use turn is paused, but the screen could not be re-locked automatically. Ask the user to lock the Mac manually; work can continue in a new turn.',
} as const;
/** Model-readable soft-pause wording when unlocked physical user input takes over. */
export const YIELD_PAUSE_MESSAGE = 'Computer Use paused because the user took control of the mouse or keyboard. Wait for the user to resume or send new instructions; do not call further Computer Use input tools while paused.';
/** Tag prepended when the active session model does not accept image inputs. */
export const VISION_UNAVAILABLE_FALLBACK_TAG = '[vision_unavailable_fallback]';
export const VISION_UNAVAILABLE_FALLBACK_NOTICE =
  `${VISION_UNAVAILABLE_FALLBACK_TAG} The active model does not accept image inputs, so the screenshot was omitted. Continue using the accessibility element list and read-only screen guides, or ask the user to switch to a vision-capable model for image-only views.\n`;
const text = (value: string): ComputerUseResult => ({ content: [{ type: 'text', text: value }] });
const keyOf = (app: AppIdentity) => `${app.path}\0${app.pid ?? 0}`;
function bounds(value: unknown): Bounds {
  const row = object(value, 'window bounds');
  return { x: number(row.x, 'x', -1_000_000, 1_000_000), y: number(row.y, 'y', -1_000_000, 1_000_000),
    width: number(row.width, 'width', 1, 100_000), height: number(row.height, 'height', 1, 100_000) };
}
/**
 * Reads the pixel geometry from a JPEG start-of-frame segment. The declared width and
 * height drive the screenshot-to-window coordinate mapping, so the encoded frame must
 * agree with them exactly; a truncated or inconsistent payload is rejected.
 */
function jpegFrame(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return undefined;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return undefined;
    const marker = bytes[offset + 1];
    if (marker === undefined) return undefined;
    if (marker === 0xff) { offset += 1; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8 || marker === 0xd9) { offset += 2; continue; }
    if (marker === 0xda) return undefined;
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8 || offset + 9 > bytes.length) return undefined;
      return { height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return undefined;
}
export function snapshot(value: unknown, expected: AppIdentity): AppSnapshot {
  const row = object(value, 'state'), app = appIdentity(row.app);
  if (!sameApp(expected, app) || !app.pid) throw new Error('Computer Use application identity changed');
  if (!Array.isArray(row.elements) || row.elements.length > 500) throw new Error('Computer Use accessibility tree exceeds its limit');
  let textBytes = 0; const indexes = new Set<string>(), paths = new Set<string>();
  const elements = row.elements.map((item): Element => {
    const element = object(item, 'element');
    if (typeof element.settable !== 'boolean') throw new Error('Computer Use settable attribute must be a boolean');
    const result: Element = { index: string(element.index, 'element index', 16),
      path: string(element.path, 'element path', 256), depth: number(element.depth, 'element depth', 0, 8, true),
      settable: element.settable === true, actions: [] };
    if (indexes.has(result.index) || paths.has(result.path)) throw new Error('Computer Use accessibility identities are ambiguous');
    indexes.add(result.index); paths.add(result.path);
    for (const key of ['role', 'subrole', 'roleDescription', 'name', 'title', 'label', 'identifier', 'value', 'description', 'help'] as const) {
      if (element[key] != null) { result[key] = string(element[key], key, 4096, true); textBytes += Buffer.byteLength(result[key]!); }
    }
    if (textBytes > 512 * 1024) throw new Error('Computer Use accessibility text exceeds its limit');
    for (const key of ['enabled', 'focused'] as const) if (typeof element[key] === 'boolean') result[key] = element[key];
    if (!Array.isArray(element.actions) || element.actions.length > 64) throw new Error('Computer Use element actions are invalid');
    result.actions = element.actions.map(value => {
      const action = object(value, 'element action'); return { raw: string(action.raw, 'action', 128), description: string(action.description, 'action description', 512, true) };
    });
    if (element.bounds != null) result.bounds = bounds(element.bounds);
    return result;
  });
  const screenshot = object(row.screenshot, 'screenshot'), data = string(screenshot.data, 'image data', 20 * 1024 * 1024);
  const width = number(screenshot.width, 'image width', 1, 4096, true), height = number(screenshot.height, 'image height', 1, 4096, true);
  // The scan window only has to reach the start-of-frame segment; profile or metadata
  // segments precede it, entropy data never does.
  const frame = jpegFrame(Buffer.from(data.slice(0, 65_536), 'base64'));
  if (screenshot.mimeType !== 'image/jpeg' || width * height > 8_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    || frame === undefined || frame.width !== width || frame.height !== height) throw new Error('Computer Use screenshot is invalid');
  const windowBounds = bounds(row.bounds), imageBounds = screenshot.bounds == null ? undefined : bounds(screenshot.bounds);
  if (imageBounds && (imageBounds.x < windowBounds.x || imageBounds.y < windowBounds.y
    || imageBounds.x + imageBounds.width > windowBounds.x + windowBounds.width
    || imageBounds.y + imageBounds.height > windowBounds.y + windowBounds.height)) throw new Error('Computer Use screenshot bounds extend outside the approved window');
  const lumaGrid = typeof screenshot.lumaGrid === 'string' && parseLumaGrid(screenshot.lumaGrid) ? screenshot.lumaGrid : undefined;
  const windowTitle = typeof row.windowTitle === 'string' && row.windowTitle.trim()
    ? row.windowTitle.slice(0, 1024)
    : app.windowTitle;
  const normalizedApp = windowTitle && !app.windowTitle ? { ...app, windowTitle } : app;
  const rawAxComp = row.axCompression && typeof row.axCompression === 'object' && !Array.isArray(row.axCompression)
    ? row.axCompression as Row : undefined;
  const axCompression = rawAxComp
    && typeof rawAxComp.rawNodeCount === 'number' && typeof rawAxComp.compressedNodeCount === 'number'
    ? {
        rawNodeCount: Math.max(0, Math.round(rawAxComp.rawNodeCount)),
        compressedNodeCount: Math.max(0, Math.round(rawAxComp.compressedNodeCount)),
        removedCount: typeof rawAxComp.removedCount === 'number' ? Math.max(0, Math.round(rawAxComp.removedCount)) : 0,
        compressionRatio: typeof rawAxComp.compressionRatio === 'number' ? rawAxComp.compressionRatio : 1,
      }
    : undefined;
  const rawAxDiff = row.axDiff && typeof row.axDiff === 'object' && !Array.isArray(row.axDiff)
    ? row.axDiff as Row : undefined;
  const axDiff = rawAxDiff && typeof rawAxDiff.revision === 'number'
    ? {
        revision: Math.max(0, Math.round(rawAxDiff.revision)),
        incremental: rawAxDiff.incremental === true,
        ...(rawAxDiff.cacheHit === true ? { cacheHit: true } : {}),
        changedCount: typeof rawAxDiff.changedCount === 'number' ? Math.max(0, Math.round(rawAxDiff.changedCount)) : 0,
        removedCount: typeof rawAxDiff.removedCount === 'number' ? Math.max(0, Math.round(rawAxDiff.removedCount)) : 0,
      }
    : undefined;
  return { app: normalizedApp, elements, windowId: number(row.windowId, 'window identifier', 1, Number.MAX_SAFE_INTEGER, true), bounds: windowBounds,
    ...(typeof row.treeTruncated === 'boolean' ? { treeTruncated: row.treeTruncated } : {}),
    ...(typeof row.loading === 'boolean' ? { loading: row.loading } : {}),
    ...(typeof row.observationChanged === 'boolean' ? { observationChanged: row.observationChanged } : {}),
    ...(windowTitle ? { windowTitle } : {}),
    ...(typeof row.secureInputActive === 'boolean' ? { secureInputActive: row.secureInputActive } : {}),
    ...(typeof row.secureInputPid === 'number' && Number.isSafeInteger(row.secureInputPid) && row.secureInputPid > 0 ? { secureInputPid: row.secureInputPid } : {}),
    ...(typeof row.axRevision === 'number' && Number.isSafeInteger(row.axRevision) ? { axRevision: row.axRevision } : {}),
    ...(axCompression ? { axCompression } : {}),
    ...(axDiff ? { axDiff } : {}),
    screenshot: { data, mimeType: 'image/jpeg', width, height, ...(imageBounds ? { bounds: imageBounds } : {}), ...(lumaGrid ? { lumaGrid } : {}) } };
}
function enumValue(value: unknown, label: string, values: string[], fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !values.includes(value)) throw new Error(`Invalid Computer Use ${label}`); return value;
}
export function validateAction(name: string, args: Row): Row {
  const result: Row = { name };
  if (['perform_secondary_action', 'set_value', 'select_text'].includes(name) || (args.element_index != null && args.element_index !== '')) result.element_index = string(args.element_index, 'element_index', 16);
  if (name === 'click') {
    result.click_count = args.click_count === undefined ? 1 : number(args.click_count, 'click_count', 1, 5, true);
    const rawButton = args.mouse_button !== undefined ? args.mouse_button : args.button;
    const button = typeof rawButton === 'string' ? rawButton.trim().toLowerCase() : rawButton;
    result.mouse_button = enumValue(typeof button === 'string' ? ({ l: 'left', r: 'right', m: 'middle' } as Record<string, string>)[button] ?? button : button, 'mouse_button', ['left', 'right', 'middle'], 'left');
    if (args.key !== undefined) result.key = normalizeKeyChord(string(args.key, 'click key', 128));
    const confirmReason = optionalConfirmReason(args);
    if (confirmReason) result.confirm_reason = confirmReason;
    if (!result.element_index) { result.x = number(args.x, 'x', 0, 4096); result.y = number(args.y, 'y', 0, 4096); }
  }
  if (name === 'drag') for (const key of ['from_x', 'from_y', 'to_x', 'to_y']) result[key] = number(args[key], key, 0, 4096);
  if (name === 'perform_secondary_action') result.action = string(args.action, 'action', 512);
  if (name === 'set_value') result.value = string(args.value, 'value', 50_000, true);
  if (name === 'type_text') result.text = string(args.text, 'text', 50_000, true);
  if (name === 'select_text') {
    result.text = string(args.text, 'text', 50_000);
    result.prefix = args.prefix === undefined ? '' : string(args.prefix, 'prefix', 50_000, true);
    result.suffix = args.suffix === undefined ? '' : string(args.suffix, 'suffix', 50_000, true);
    result.selection = enumValue(args.selection, 'selection', ['text', 'cursor_before', 'cursor_after'], 'text');
  }
  if (name === 'scroll') {
    const direction = typeof args.direction === 'string' ? args.direction.trim().toLowerCase() : args.direction;
    result.direction = enumValue(typeof direction === 'string' ? ({ u: 'up', d: 'down', l: 'left', r: 'right' } as Record<string, string>)[direction] ?? direction : direction, 'direction', ['up', 'down', 'left', 'right'], 'down');
    result.pages = args.pages === undefined ? 1 : number(args.pages, 'pages', 0.1, 10);
    if (!result.element_index) { result.x = number(args.x, 'x', 0, 4096); result.y = number(args.y, 'y', 0, 4096); }
  }
  if (name === 'press_key') {
    result.key = normalizeKeyChord(string(args.key, 'key', 128));
    const confirmReason = optionalConfirmReason(args);
    if (confirmReason) result.confirm_reason = confirmReason;
  }
  if (name === 'paste') {
    result.text = string(args.text, 'text', 50_000, true);
    result.format = enumValue(args.format, 'format', ['text', 'md', 'html'], 'text');
  }
  if ((name === 'click' || name === 'press_key') && args.duration !== undefined) result.duration = number(args.duration, 'duration', 0, 30);
  return result;
}
function coordinates(state: AppSnapshot, x: unknown, y: unknown): { x: number; y: number } {
  const px = number(x, 'screenshot x', 0, state.screenshot.width - Number.EPSILON * state.screenshot.width);
  const py = number(y, 'screenshot y', 0, state.screenshot.height - Number.EPSILON * state.screenshot.height);
  return mapAppScreenshotPoint(state, px, py);
}
/**
 * Validates one stitched full-desktop observation. The encoded frame must agree with
 * the declared geometry exactly, like the windowed capture, because the screenshot
 * size drives the model-to-physical coordinate mapping for every desktop input.
 */
function parseImageDetail(value: unknown): ComputerUseImageDetail {
  if (value === undefined) return 'standard';
  if (value === 'standard' || value === 'fast' || value === 'original') return value;
  throw new Error('Invalid Computer Use image_detail');
}

function parseCropRegion(value: unknown): CropRegion | undefined {
  if (value === undefined) return undefined;
  const row = object(value, 'crop_region');
  return {
    x: number(row.x, 'crop_region.x', 0, 4096),
    y: number(row.y, 'crop_region.y', 0, 4096),
    width: number(row.width, 'crop_region.width', 1, 4096),
    height: number(row.height, 'crop_region.height', 1, 4096),
  };
}

function cropFractionFromPrevious(
  crop: CropRegion,
  prevScreenshot: { width: number; height: number; bounds?: Bounds },
  fullBounds: Bounds,
): { x: number; y: number; width: number; height: number } {
  const prevImage = prevScreenshot.bounds ?? fullBounds;
  if (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0
    || crop.x + crop.width > prevScreenshot.width + 0.5
    || crop.y + crop.height > prevScreenshot.height + 0.5) {
    throw new Error('Invalid Computer Use crop_region: rectangle must fit inside the previous screenshot');
  }
  const clampedW = Math.min(crop.width, prevScreenshot.width - crop.x);
  const clampedH = Math.min(crop.height, prevScreenshot.height - crop.y);
  const srcX = prevImage.x + (crop.x / prevScreenshot.width) * prevImage.width;
  const srcY = prevImage.y + (crop.y / prevScreenshot.height) * prevImage.height;
  const srcW = (clampedW / prevScreenshot.width) * prevImage.width;
  const srcH = (clampedH / prevScreenshot.height) * prevImage.height;
  const fx = Math.max(0, Math.min(1, (srcX - fullBounds.x) / fullBounds.width));
  const fy = Math.max(0, Math.min(1, (srcY - fullBounds.y) / fullBounds.height));
  const fw = Math.max(0.001, Math.min(1 - fx, srcW / fullBounds.width));
  const fh = Math.max(0.001, Math.min(1 - fy, srcH / fullBounds.height));
  return { x: fx, y: fy, width: fw, height: fh };
}

const DISPLAY_RESUME = 'Continue the unfinished tasks silently using the new picture. Earlier commands may already have taken effect; do not repeat them blindly.';

function thumbnailOrder(displays: DesktopSnapshot['thumbnailDisplays']): string {
  if (!displays?.length) return '';
  const items = displays.map(({ displayId, desktopBounds: b }) =>
    `${displayId}(${b.x},${b.y},${b.x + b.width},${b.y + b.height})`);
  return `\nDisplay IDs in thumbnail order (left,top,right,bottom in desktop points): [${items.join(', ')}]`;
}

/**
 * Build a compact per-frame telemetry header attached to desktop observations
 * so the model tracks real wall-clock time, monotonic elapsed ms, capture/RTT
 * latency, held modifiers, and confirmed command count across turns.
 */
export function buildDesktopFrameTelemetryHeader(options: {
  thumbnailDisplays?: DesktopSnapshot['thumbnailDisplays'];
  capturedAtMs: number;
  monotonicMs: number;
  frameDurationMs: number;
  lastRttMs?: number;
  heldModifiers?: readonly string[];
  confirmedCommands?: number;
  activeDisplayId?: number;
  pointerDisplayId?: number;
}): string {
  const iso = new Date(options.capturedAtMs).toISOString();
  const mono = `${Math.round(options.monotonicMs)}ms`;
  const frame = `${Math.max(0, Math.round(options.frameDurationMs))}ms`;
  const rtt = options.lastRttMs !== undefined ? `${Math.max(0, Math.round(options.lastRttMs))}ms` : 'n/a';
  const mods = options.heldModifiers && options.heldModifiers.length > 0 ? options.heldModifiers.join('+') : 'none';
  const confirmed = options.confirmedCommands ?? 0;
  const displayPart = options.activeDisplayId !== undefined || options.pointerDisplayId !== undefined
    ? ` | ActiveDisplay: ${options.activeDisplayId ?? 'auto'} | PointerDisplay: ${options.pointerDisplayId ?? 'auto'}`
    : '';
  return `[frame_telemetry] Date/Time: ${iso} | Monotonic: ${mono} | FrameTime: ${frame} | RTT: ${rtt} | HeldModifiers: ${mods} | ConfirmedCommands: ${confirmed}${displayPart}${thumbnailOrder(options.thumbnailDisplays)}`;
}

export function desktopSnapshot(value: unknown): DesktopSnapshot {
  const row = object(value, 'desktop state');
  const app = row.app == null ? null : appIdentity(row.app);
  if (app && !app.pid) throw new Error('Computer Use desktop application identity is incomplete');
  const screenshot = object(row.screenshot, 'screenshot'), data = string(screenshot.data, 'image data', 20 * 1024 * 1024);
  const width = number(screenshot.width, 'image width', 1, 4096, true), height = number(screenshot.height, 'image height', 1, 4096, true);
  const frame = jpegFrame(Buffer.from(data.slice(0, 65_536), 'base64'));
  if (screenshot.mimeType !== 'image/jpeg' || width * height > 8_000_000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)
    || frame === undefined || frame.width !== width || frame.height !== height) throw new Error('Computer Use desktop screenshot is invalid');
  const virtualBounds = bounds(row.virtualBounds);
  const imageBounds = screenshot.bounds == null ? undefined : bounds(screenshot.bounds);
  if (imageBounds && (imageBounds.x < virtualBounds.x - 1 || imageBounds.y < virtualBounds.y - 1
    || imageBounds.x + imageBounds.width > virtualBounds.x + virtualBounds.width + 1
    || imageBounds.y + imageBounds.height > virtualBounds.y + virtualBounds.height + 1)) {
    throw new Error('Computer Use desktop screenshot bounds extend outside the virtual desktop');
  }
  const sourceWidth = number(row.sourceWidth, 'source width', 1, 100_000, true), sourceHeight = number(row.sourceHeight, 'source height', 1, 100_000, true);
  if (sourceWidth * sourceHeight > 32_000_000) throw new Error('Computer Use desktop geometry exceeds its limit');
  if (!Array.isArray(row.displays) || !row.displays.length || row.displays.length > 16) throw new Error('Computer Use desktop display list is invalid');
  const displays = row.displays.map((item, idx): DesktopDisplayInfo => {
    const display = object(item, 'display');
    return {
      ...(typeof display.id === 'number' && Number.isSafeInteger(display.id) ? { id: display.id } : {}),
      ...(typeof display.index === 'number' && Number.isSafeInteger(display.index) ? { index: display.index } : { index: idx }),
      bounds: bounds(display.bounds),
      width: number(display.width, 'display width', 1, 100_000, true),
      height: number(display.height, 'display height', 1, 100_000, true),
      ...(typeof display.scaleFactor === 'number' && Number.isFinite(display.scaleFactor) && display.scaleFactor > 0 ? { scaleFactor: display.scaleFactor } : {}),
      ...(typeof display.isPrimary === 'boolean' ? { isPrimary: display.isPrimary } : {}),
      ...(typeof display.isPointerDisplay === 'boolean' ? { isPointerDisplay: display.isPointerDisplay } : {}),
    };
  });
  const lumaGrid = typeof screenshot.lumaGrid === 'string' && parseLumaGrid(screenshot.lumaGrid) ? screenshot.lumaGrid : undefined;
  const windowTitle = typeof row.windowTitle === 'string' && row.windowTitle.trim()
    ? row.windowTitle.slice(0, 1024)
    : app?.windowTitle;
  const normalizedApp = app && windowTitle && !app.windowTitle ? { ...app, windowTitle } : app;
  const foregroundWindowBounds = row.foregroundWindowBounds && typeof row.foregroundWindowBounds === 'object'
    ? bounds(row.foregroundWindowBounds)
    : undefined;
  const rawPointer = row.pointer && typeof row.pointer === 'object' && !Array.isArray(row.pointer)
    ? row.pointer as Row
    : undefined;
  const pointer = rawPointer
    && typeof rawPointer.screenX === 'number' && Number.isFinite(rawPointer.screenX)
    && typeof rawPointer.screenY === 'number' && Number.isFinite(rawPointer.screenY)
    ? {
        screenX: rawPointer.screenX,
        screenY: rawPointer.screenY,
        ...(typeof rawPointer.pixelX === 'number' && Number.isFinite(rawPointer.pixelX) ? { pixelX: Math.round(rawPointer.pixelX) } : {}),
        ...(typeof rawPointer.pixelY === 'number' && Number.isFinite(rawPointer.pixelY) ? { pixelY: Math.round(rawPointer.pixelY) } : {}),
        composited: rawPointer.composited === true,
      }
    : undefined;
  return {
    app: normalizedApp,
    screenshot: { data, mimeType: 'image/jpeg', width, height, ...(imageBounds ? { bounds: imageBounds } : {}), ...(lumaGrid ? { lumaGrid } : {}) },
    virtualBounds,
    displays,
    ...(Array.isArray(row.thumbnailDisplays) && row.thumbnailDisplays.length > 1 ? {
      thumbnailDisplays: row.thumbnailDisplays.slice(0, displays.length).map(entry => {
        const thumb = object(entry);
        const displayId = number(thumb.displayId, 'displayId', 0, 0xffffffff, true);
        const desktopBounds = bounds(thumb.desktopBounds);
        const thumbnailPixelRect = bounds(thumb.thumbnailPixelRect);
        const target = row.multiDisplayCompositedInFrame === false && row.thumbnailStrip ? object(row.thumbnailStrip) : { width, height };
        if (!displays.some(d => d.id === displayId) || thumbnailPixelRect.x < 0 || thumbnailPixelRect.y < 0
          || thumbnailPixelRect.x + thumbnailPixelRect.width > Number(target.width)
          || thumbnailPixelRect.y + thumbnailPixelRect.height > Number(target.height)) {
          throw new Error('Invalid display thumbnail');
        }
        return { displayId, desktopBounds, thumbnailPixelRect };
      }),
    } : {}),
    ...(typeof row.activeDisplayId === 'number' && Number.isSafeInteger(row.activeDisplayId) ? { activeDisplayId: row.activeDisplayId } : {}),
    ...(typeof row.pointerDisplayId === 'number' && Number.isSafeInteger(row.pointerDisplayId) ? { pointerDisplayId: row.pointerDisplayId } : {}),
    ...(typeof row.pointerDisplayIndex === 'number' && Number.isSafeInteger(row.pointerDisplayIndex) ? { pointerDisplayIndex: row.pointerDisplayIndex } : {}),
    ...(pointer ? { pointer } : {}),
    sourceWidth,
    sourceHeight,
    ...(windowTitle ? { windowTitle } : {}),
    ...(typeof row.foregroundWindowId === 'number' && Number.isSafeInteger(row.foregroundWindowId) && row.foregroundWindowId > 0 ? { foregroundWindowId: row.foregroundWindowId } : {}),
    ...(foregroundWindowBounds ? { foregroundWindowBounds } : {}),
    ...(typeof row.secureInputActive === 'boolean' ? { secureInputActive: row.secureInputActive } : {}),
    ...(typeof row.secureInputPid === 'number' && Number.isSafeInteger(row.secureInputPid) && row.secureInputPid > 0 ? { secureInputPid: row.secureInputPid } : {}),
    ...(typeof row.secureDesktopActive === 'boolean' ? { secureDesktopActive: row.secureDesktopActive } : {}),
    ...(typeof row.redactedWindowCount === 'number' && Number.isSafeInteger(row.redactedWindowCount) && row.redactedWindowCount >= 0 ? { redactedWindowCount: row.redactedWindowCount } : {}),
    ...(typeof row.usedResidentBuffer === 'boolean' ? { usedResidentBuffer: row.usedResidentBuffer } : {}),
    ...(typeof row.frameSequence === 'number' && Number.isSafeInteger(row.frameSequence) ? { frameSequence: row.frameSequence } : {}),
    ...(typeof row.frameAgeMs === 'number' && Number.isFinite(row.frameAgeMs) ? { frameAgeMs: row.frameAgeMs } : {}),
    ...(typeof row.captureMs === 'number' && Number.isFinite(row.captureMs) ? { captureMs: row.captureMs } : {}),
    ...(typeof row.displayChanged === 'boolean' ? { displayChanged: row.displayChanged } : {}),
    ...(typeof row.previousPointerDisplayId === 'number' && Number.isSafeInteger(row.previousPointerDisplayId) ? { previousPointerDisplayId: row.previousPointerDisplayId } : {}),
    ...(typeof row.selectedText === 'string' && row.selectedText.trim() ? { selectedText: row.selectedText.slice(0, 1000) } : {}),
    ...(row.thumbnailStrip && typeof row.thumbnailStrip === 'object' && !Array.isArray(row.thumbnailStrip)
      && typeof (row.thumbnailStrip as Row).data === 'string' && typeof (row.thumbnailStrip as Row).width === 'number'
      && typeof (row.thumbnailStrip as Row).height === 'number'
      ? {
          thumbnailStrip: {
            data: (row.thumbnailStrip as Row).data as string,
            mimeType: 'image/jpeg' as const,
            width: Math.round((row.thumbnailStrip as Row).width as number),
            height: Math.round((row.thumbnailStrip as Row).height as number),
            ...(typeof (row.thumbnailStrip as Row).activeDisplayId === 'number' ? { activeDisplayId: (row.thumbnailStrip as Row).activeDisplayId as number } : {}),
          },
        }
      : {}),
  };
}
type DesktopCache = { turnId: string; app: AppIdentity | null; screenshot: { width: number; height: number; bounds?: Bounds };
  virtualBounds: Bounds; source: { width: number; height: number }; secureInputActive?: boolean;
  activeDisplayId?: number; pointerDisplayId?: number };
export function validateDesktopAction(name: string, args: Row): Row {
  const point = (source: Row, labelX = 'x', labelY = 'y') => ({ x: number(source.x, labelX, 0, 4096), y: number(source.y, labelY, 0, 4096) });
  switch (name) {
    case 'desktop_click': {
      const result: Row = point(args);
      result.click_count = args.click_count === undefined ? 1 : number(args.click_count, 'click_count', 1, 3, true);
      const rawButton = args.mouse_button !== undefined ? args.mouse_button : args.button;
      const button = typeof rawButton === 'string' ? rawButton.trim().toLowerCase() : rawButton;
      result.mouse_button = enumValue(typeof button === 'string' ? ({ l: 'left', r: 'right', m: 'middle' } as Record<string, string>)[button] ?? button : button, 'mouse_button', ['left', 'right', 'middle'], 'left');
      if (args.duration !== undefined) result.duration = number(args.duration, 'duration', 0, 30);
      const confirmReason = optionalConfirmReason(args);
      if (confirmReason) result.confirm_reason = confirmReason;
      return result;
    }
    case 'desktop_move': return point(args);
    case 'desktop_scroll': {
      const result: Row = point(args);
      if (args.delta_x !== undefined) result.delta_x = number(args.delta_x, 'delta_x', -12000, 12000, true);
      if (args.delta_y !== undefined) result.delta_y = number(args.delta_y, 'delta_y', -12000, 12000, true);
      if (!result.delta_x && !result.delta_y) throw new Error('The desktop scroll needs a non-zero delta_x or delta_y');
      return result;
    }
    case 'desktop_type_text': return { text: string(args.text, 'text', 50_000, true) };
    case 'desktop_press_key': {
      const rawKey = string(args.key, 'key', 128).trim();
      const key = rawKey.toLowerCase().startsWith('symbolic:')
        ? `symbolic:${rawKey.slice('symbolic:'.length).trim().toLowerCase()}`
        : normalizeKeyChord(rawKey);
      const result: Row = { key };
      if (args.duration !== undefined) result.duration = number(args.duration, 'duration', 0, 30);
      const confirmReason = optionalConfirmReason(args);
      if (confirmReason) result.confirm_reason = confirmReason;
      return result;
    }
    case 'desktop_paste': return { text: string(args.text, 'text', 50_000, true), format: enumValue(args.format, 'format', ['text', 'md', 'html'], 'text') };
    case 'desktop_drag': {
      const rawPath = Array.isArray(args.path)
        ? args.path
        : (args.from_x !== undefined && args.from_y !== undefined && args.to_x !== undefined && args.to_y !== undefined)
          ? [{ x: args.from_x, y: args.from_y }, { x: args.to_x, y: args.to_y }]
          : undefined;
      if (!Array.isArray(rawPath) || rawPath.length < 2 || rawPath.length > 16) throw new Error('The desktop drag path needs between 2 and 16 points');
      return { path: rawPath.map(item => point(object(item, 'drag path point'), 'path x', 'path y')) };
    }
    case 'desktop_drag_handle': {
      const op = enumValue(args.op, 'drag handle op', ['start', 'move_to', 'end'], '');
      if (!op) throw new Error('The desktop drag handle needs op start, move_to or end');
      return op === 'end' ? { op } : { op, ...point(args) };
    }
    default: throw new Error('Unknown desktop input tool');
  }
}
/** Maps validated screenshot-pixel input onto physical virtual-desktop coordinates. */
function desktopActionValues(name: string, action: Row, cached: DesktopCache): Row {
  const app = cached.app!;
  // The exclusive edge mirrors the windowed mapping: a screenshot pixel coordinate
  // addresses pixel interiors, so the physical point stays inside the desktop.
  const map = (x: unknown, y: unknown) => {
    const px = number(x, 'desktop screenshot x', 0, cached.screenshot.width - Number.EPSILON * cached.screenshot.width);
    const py = number(y, 'desktop screenshot y', 0, cached.screenshot.height - Number.EPSILON * cached.screenshot.height);
    return mapDesktopScreenshotPoint(cached, px, py);
  };
  const point = () => map(action.x, action.y);
  switch (name) {
    case 'desktop_click': return { name: 'click', app, ...point(), click_count: action.click_count, mouse_button: action.mouse_button, pointerBackend: 'auto',
      ...(action.duration === undefined ? {} : { duration: action.duration }) };
    case 'desktop_move': return { name: 'move', app, ...point(), pointerBackend: 'auto' };
    case 'desktop_scroll': return { name: 'scroll', app, ...point(), pointerBackend: 'auto',
      ...(action.delta_x === undefined ? {} : { delta_x: action.delta_x }), ...(action.delta_y === undefined ? {} : { delta_y: action.delta_y }) };
    case 'desktop_type_text': return { name: 'type_text', app, text: action.text };
    case 'desktop_press_key': return { name: 'press_key', app, key: action.key, ...(action.duration === undefined ? {} : { duration: action.duration }) };
    case 'desktop_paste': return { name: 'paste', app, text: action.text, format: action.format };
    case 'desktop_drag': return { name: 'drag', app,
      path: (action.path as Row[]).map(item => map(number(item.x, 'path x', 0, 4096), number(item.y, 'path y', 0, 4096))) };
    case 'desktop_drag_handle':
      if (action.op === 'start') return { name: 'mouse_down', app, ...point() };
      if (action.op === 'move_to') return { name: 'mouse_move', ...point() };
      // The caller substitutes the held physical point before releasing.
      return { name: 'mouse_up', x: 0, y: 0 };
    default: throw new Error('Unknown desktop input tool');
  }
}

export interface CompanionForeground {
  appName: string;
  bundleId?: string;
  windowTitle?: string;
  pid?: number;
}
type ForegroundCandidate = CompanionForeground & { secureInputActive?: boolean; path?: string };

/** The host authenticates calls; this object owns all session state and serializes desktop actions. */
export class ComputerUseConnector {
  readonly tools = COMPUTER_USE_TOOLS;
  private readonly owners = new Map<string, Owner>();
  private readonly pending = new Set<Promise<unknown>>();
  private tail: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private closing = false;
  private lastCapturedForegroundSelector?: string;
  private foregroundRevision = 0;
  private cachedForeground?: CompanionForeground & { atMs: number };
  constructor(private readonly deps: ComputerUseDependencies) {}
  private async dispatch(
    sessionId: string, request: NativeRequest, signal: AbortSignal, dsl = false,
  ): Promise<unknown> {
    signal.throwIfAborted();
    const action = request.method === 'activate' || request.method === 'windowFrame'
      || request.method === 'desktopAction' || request.method === 'action'
      || (request.method === 'batchExecute' && Array.isArray(request.args.steps)
        && request.args.steps.some(step => object(step).kind !== 'wait'));
    const done = action ? this.deps.onActionStarted?.(sessionId, dsl) : undefined;
    try {
      const result = await this.deps.backend.request(request, signal);
      if (dsl && request.method === 'batchExecute') {
        const row = object(result);
        if (row.displayChanged === true || row.ok === false ||
          (Array.isArray(row.steps) && row.steps.some(step => object(step).aborted === true || object(step).ok === false))) {
          throw new Error('Desktop action did not complete; check the current display before continuing');
        }
      }
      return result;
    } finally {
      done?.();
    }
  }
  peekCachedForeground(): CompanionForeground | undefined {
    if (!this.cachedForeground) return undefined;
    const { atMs: _atMs, ...snapshot } = this.cachedForeground;
    return snapshot;
  }
  setCachedForegroundContext(fg?: ForegroundCandidate): CompanionForeground | undefined {
    ++this.foregroundRevision;
    return this.acceptForegroundContext(fg);
  }
  private acceptForegroundContext(fg?: ForegroundCandidate): CompanionForeground | undefined {
    this.cachedForeground = undefined;
    this.lastCapturedForegroundSelector = undefined;
    if (!fg || fg.secureInputActive) return undefined;
    const bundleId = fg.bundleId?.trim() || undefined;
    const appName = fg.appName?.trim() || bundleId;
    const windowTitle = fg.windowTitle?.trim();
    // A private browsing marker can be at the very end of a long title.
    if (!appName || !this.deps.policy.canShareForeground({ input: appName, name: appName, bundleId, path: fg.path, windowTitle })) return undefined;
    const snapshot = {
      appName,
      ...(bundleId ? { bundleId } : {}),
      ...(windowTitle ? { windowTitle: windowTitle.slice(0, 160) } : {}),
      ...(fg.pid && fg.pid > 0 ? { pid: fg.pid } : {}),
    };
    this.cachedForeground = { ...snapshot, atMs: Date.now() };
    this.lastCapturedForegroundSelector = bundleId ? `bundle:${bundleId}` : appName;
    return snapshot;
  }
  private persistScreenshotIfNeeded(sessionId: string, data: string, mimeType: string): string {
    if (this.deps.policy.isCompanionSession(sessionId)) {
      // Return pixels inline. The audit copy has no usable path until publication.
      this.deps.queueCompanionScreenshot?.(data, mimeType);
      return '';
    }
    return this.deps.saveScreenshot(data, mimeType);
  }
  private savedImageNotice(path: string, mode: 'leading' | 'trailing'): string {
    if (!path) return '';
    const line = `Saved: ${JSON.stringify(path)}\nEmbed: ${savedImageMarkdown(path)}`;
    return mode === 'leading' ? `\n${line}` : `${line}\n`;
  }
  attachSession(sessionId: string): void {
    string(sessionId, 'sessionId');
    if (this.closing || this.owners.has(sessionId)) throw new Error('Computer Use previous session owner must finish closing');
    if (this.owners.size >= 256) throw new Error('Computer Use session capacity exceeded');
    this.deps.policy.attachSession(sessionId);
    this.owners.set(sessionId, { resourceId: randomUUID(), generation: ++this.generation, sequence: 0, closing: false,
      controllers: new Set(), pending: new Set(), states: new Map(), guidesSent: new Set(), appFrameGates: new Map(),
      taskScope: this.deps.policy.taskScopeIdentity(sessionId) });
  }
  call(name: string, payload: unknown, context: ComputerUseContext): Promise<ComputerUseResult> {
    // A locked screen refuses new work before any tool state is touched, so a
    // remote turn cannot drive apps while the user is away.
    const refused = this.deps.refusal?.(context.sessionId);
    if (refused) return Promise.reject(new Error(refused));
    const owner = this.owners.get(context.sessionId);
    const fullTool = this.tools.find(tool => tool.name === name);
    const companionTool = COMPANION_CORE_TOOLS.find(tool => tool.name === name);
    const tool = fullTool ?? companionTool;
    if (this.closing || !owner || owner.closing) return Promise.reject(new Error('Computer Use session owner is unavailable'));
    if (!tool) return Promise.reject(new Error('Unknown Computer Use tool'));
    if (owner.pending.size >= 8 || this.pending.size >= 64) return Promise.reject(new Error('Computer Use tool queue is full'));
    const args = { ...object(payload) }, allowed = new Set([
      ...Object.keys(tool.inputSchema.properties),
      ...(companionTool ? Object.keys(companionTool.inputSchema.properties) : []),
    ]);
    // Older sessions may still submit the retired member from their tool catalog.
    if (name === 'set_computer_use_policy' && 'restricted_to_apps' in args) {
      if ('always_allowed_apps' in args) throw new Error('Supply only one saved app list');
      args.always_allowed_apps = args.restricted_to_apps;
      delete args.restricted_to_apps;
    }
    for (const key of Object.keys(args)) if (!allowed.has(key)) throw new Error(`Unknown Computer Use argument: ${key}`);
    let taskScope: string, restricted: boolean;
    try { taskScope = this.deps.policy.taskScopeIdentity(context.sessionId); restricted = this.deps.policy.taskScope(context.sessionId) !== undefined; }
    catch (error) { owner.states.clear(); for (const active of owner.controllers) active.abort(error); return Promise.reject(error); }
    if (owner.taskScope !== taskScope) {
      owner.states.clear(); owner.audioApproved = false; owner.audioApproval = undefined; owner.taskScope = taskScope;
    }
    const controller = new AbortController(), abort = () => controller.abort(context.signal.reason);
    context.signal.addEventListener('abort', abort, { once: true }); if (context.signal.aborted) abort(); owner.controllers.add(controller);
    const current = () => {
      controller.signal.throwIfAborted();
      if (this.closing || owner.closing || this.owners.get(context.sessionId) !== owner) throw new Error('Computer Use session owner is unavailable');
      try { this.deps.policy.assertTaskScopeCurrent(context.sessionId, taskScope); }
      catch (error) { owner.states.clear(); throw error; }
    };
    const invoke = async (method: NativeRequest['method'], values: Row, signal = controller.signal): Promise<unknown> => {
      current(); signal.throwIfAborted();
      const result = await this.dispatch(context.sessionId, { resourceId: owner.resourceId, operationId: randomUUID(), generation: owner.generation,
        sequence: ++owner.sequence, method, args: { ...values, ...(restricted ? { friendTaskRestricted: true } : {}) } }, signal);
      current(); signal.throwIfAborted(); return result;
    };
    const startedAt = performance.now();
    const modelCaps = this.deps.currentModelCapabilities?.(context.sessionId);
    const ledgerMeta: {
      appSelector?: string;
      targetSummary?: string;
      redactedInput?: boolean;
      frameSkipped?: boolean;
      previousFocusApp?: string;
      sensitiveElement?: boolean;
      skipParentLedger?: boolean;
    } = {
      ...(typeof args.app === 'string' && args.app.trim() ? { appSelector: args.app.trim() } : {}),
    };
    const remember = (action: string, status: string) => {
      const history = owner.history ??= [];
      history.unshift({ action, status, timestamp: new Date().toISOString() });
      if (history.length > 5) history.pop();
    };
    const emitLedger = (status: 'completed' | 'error' | 'cancelled' | 'paused'): void => {
      if (name === 'inspect' || ledgerMeta.skipParentLedger) return;
      remember(name, status);
      if (!this.deps.onLedgerEntry) return;
      const hasPreviousFocus = Boolean(ledgerMeta.previousFocusApp);
      const classified = classifyToolAction(name, hasPreviousFocus);
      let targetSummary = ledgerMeta.targetSummary;
      let redactedInput = ledgerMeta.redactedInput === true;
      if (
        name === 'type_text' || name === 'set_value' || name === 'paste'
        || name === 'desktop_type_text' || name === 'desktop_paste'
      ) {
        const rawText = typeof args.text === 'string'
          ? args.text
          : typeof args.value === 'string'
            ? args.value
            : undefined;
        const summarized = summarizeTextInput(rawText, ledgerMeta.sensitiveElement === true);
        targetSummary = summarized.summary;
        redactedInput = summarized.redactedInput;
      } else if (!targetSummary && typeof args.key === 'string') {
        targetSummary = `key:${args.key}`;
      } else if (!targetSummary && typeof args.element_index === 'string') {
        targetSummary = `element:#${args.element_index}`;
      } else if (!targetSummary && name === 'show_screen_guide') {
        const items = Array.isArray(args.items) ? args.items.length : 1;
        targetSummary = `guide(${items})`;
      }
      this.deps.onLedgerEntry({
        sessionId: context.sessionId,
        turnId: typeof context.turnId === 'string' ? context.turnId : '',
        toolName: name,
        actionKind: classified.actionKind,
        ...(ledgerMeta.appSelector ? { appSelector: ledgerMeta.appSelector } : {}),
        ...(targetSummary ? { targetSummary } : {}),
        ...(redactedInput || ledgerMeta.sensitiveElement === true ? { redactedInput: true } : {}),
        ...(modelCaps?.source ? { modelSource: modelCaps.source } : {}),
        ...(modelCaps?.modelId ? { modelId: modelCaps.modelId } : {}),
        track: 'strong',
        ...(typeof ledgerMeta.frameSkipped === 'boolean' ? { frameSkipped: ledgerMeta.frameSkipped } : {}),
        durationMs: Math.round(performance.now() - startedAt),
        status,
        undoHint: classified.undoHint,
        ...(hasPreviousFocus && ledgerMeta.previousFocusApp ? { previousFocusApp: ledgerMeta.previousFocusApp } : {}),
      });
      this.deps.sessionArchive?.recordEvent({
        sessionId: context.sessionId,
        turnId: typeof context.turnId === 'string' ? context.turnId : '',
        toolName: name,
        actionSummary: targetSummary ?? name,
        status: status === 'completed' ? 'ok' : status === 'paused' ? 'paused' : status === 'cancelled' ? 'refused' : 'error',
        redactedInput: redactedInput || ledgerMeta.sensitiveElement === true,
        durationMs: Math.round(performance.now() - startedAt),
      });
    };
    const customRulesPrefixForOwner = (): string => {
      const rules = this.deps.policy.customRulesSnapshot();
      if (owner.customRulesRevisionSent === rules.revision) return '';
      owner.customRulesRevisionSent = rules.revision;
      return userRulesPrefix(rules.text);
    };
    const taskNotesPrefixForOwner = (): string => {
      if (owner.taskNotesSent || !this.deps.taskNotes) return '';
      owner.taskNotesSent = true;
      const summary = this.deps.taskNotes.formatPromptSummary(context.sessionId);
      return summary ? `${summary}\n` : '';
    };
    const task = Promise.resolve().then(async () => {
      current();
      const turnId = string(context.turnId, 'turnId');
      // A physical Escape stop refuses the rest of this turn; the next turn starts clean.
      if (owner.escStopped === turnId) throw new Error(owner.stopMessage ?? this.escapeStopMessage());
      if (owner.yieldPaused && owner.yieldPaused.turnId !== turnId) owner.yieldPaused = undefined;
      if (owner.yieldPaused?.turnId === turnId && name !== 'clear_screen_guide' && name !== 'get_computer_use_policy') {
        throw new Error(owner.yieldPaused.message);
      }
      if (restricted) this.deps.policy.guardSession(context.sessionId);
      if (name === 'inspect') {
        if (restricted || !this.deps.policy.isCompanionSession(context.sessionId)) throw new Error('Companion session required');
        this.deps.policy.guardCompanionSession(context.sessionId);
        const scope = enumValue(args.scope, 'scope', ['all', 'foreground', 'displays', 'ax', 'history'], 'all');
        const limit = args.max_ax_nodes === undefined ? 40 : number(args.max_ax_nodes, 'max_ax_nodes', 1, 100, true);
        const now = new Date();
        const report: Row = {
          localTime: now.toLocaleString('sv-SE'), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        };
        if (scope === 'all' || scope === 'displays') report.displays = this.deps.inspectDisplays?.() ?? [];
        if (scope === 'all' || scope === 'history') report.history = owner.history ?? [];
        const readFocus = async () => {
          const row = object(await invoke('foregroundWindow', { contextOnly: true }));
          const name = typeof row.appName === 'string' ? row.appName : '';
          const app = {
            input: name, name, bundleId: typeof row.bundleId === 'string' ? row.bundleId : undefined,
            windowTitle: typeof row.windowTitle === 'string' ? row.windowTitle : undefined,
            path: typeof row.path === 'string' ? row.path : undefined,
          };
          report.secureInputActive = row.secureInputActive ?? null;
          if (report.secureInputActive !== false || !name || typeof row.pid !== 'number' || !this.deps.policy.canShareForeground(app)) return;
          return { name, pid: row.pid, windowId: row.windowId, windowTitle: app.windowTitle, bundleId: app.bundleId };
        };
        let focus = await readFocus().catch(() => undefined);
        if (focus && (scope === 'all' || scope === 'ax')) {
          const ax = await invoke('axState', { pid: focus.pid, inspectWindowId: focus.windowId, inspectLimit: limit }).catch(() => undefined);
          const after = await readFocus().catch(() => undefined);
          if (!after || after.pid !== focus.pid || after.windowId !== focus.windowId || after.windowTitle !== focus.windowTitle) {
            focus = undefined;
          } else if (ax) {
            const tree = object(ax);
            if (tree.redacted === true) {
              focus = undefined;
            } else if (tree.pid === focus.pid && Array.isArray(tree.elements)) {
              report.ax = tree.elements.slice(0, limit).map(item => {
                const node = object(item);
                return { role: node.role, label: String(node.title || node.label || '').slice(0, 100), bounds: node.bounds };
              });
            }
          }
        }
        current();
        this.deps.policy.guardCompanionSession(context.sessionId);
        report.redacted = !focus;
        if (scope === 'all' || scope === 'foreground') {
          report.foreground = focus ? { ...focus, windowTitle: focus.windowTitle?.slice(0, 160) } : { redacted: true };
        }
        return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report };
      }
      if (noteTools.has(name)) {
        const store = this.deps.taskNotes;
        if (!store) throw new Error('Task shared notes are unavailable');
        if (name === 'read_task_notes') {
          const notes = store.list(context.sessionId);
          const text = notes.length === 0
            ? 'No shared working notes recorded for this task.'
            : notes.map((note, idx) => `${idx + 1}. [${note.title}] (${note.wordCount} words): ${note.content}`).join('\n');
          return { content: [{ type: 'text', text }], structuredContent: { notes } };
        }
        const title = string(args.title, 'title', 120);
        const contentText = string(args.content, 'content', 8000);
        const saved = store.upsert({ sessionId: context.sessionId, title, content: contentText, author: 'model' });
        owner.taskNotesSent = true;
        return {
          content: [{
            type: 'text',
            text: `Saved shared task note "${saved.note.title}" (${saved.note.wordCount} words${saved.truncated ? ', clamped to word limit' : ''}).`,
          }],
          structuredContent: { note: saved.note, clamped: saved.truncated },
        };
      }
      if (guideTools.has(name)) {
        const guide = this.deps.screenGuide;
        if (!guide) throw new Error('Screen guide overlay is unavailable on this computer');
        const settings = this.deps.policy.sessionSettings(context.sessionId);
        if ((!settings.enabled && !settings.companionEnabled) || !settings.availableOnThisPlatform) {
          throw new Error('Screen Companion is unavailable or disabled');
        }
        if (name === 'clear_screen_guide' || args.clear === true) {
          const cleared = guide.clear(context.sessionId, args);
          this.deps.diagnostics?.recordDrawingTrace({
            sessionId: context.sessionId,
            kind: 'clear',
            count: cleared.clearedCount,
            summary: `clear remaining=${cleared.remainingCount}`,
          });
          return {
            content: [{ type: 'text', text: cleared.text }],
            structuredContent: { clearedCount: cleared.clearedCount, remainingCount: cleared.remainingCount },
          };
        }
        const sourceArg = args.source;
        if (sourceArg !== undefined && sourceArg !== 'app' && sourceArg !== 'desktop') {
          throw new Error('Invalid screen guide source: expected app or desktop');
        }
        const appArg = args.app === undefined ? undefined : string(args.app, 'app', 4096).trim();
        const findAppSnapshot = (): AppSnapshot | undefined => {
          const turnEntries = [...owner.states.entries()].filter(([, entry]) => entry.turnId === turnId);
          if (!turnEntries.length) return undefined;
          if (appArg) {
            const needle = appArg.toLowerCase();
            const bareBundle = needle.replace(/^bundle:/, '');
            const matched = turnEntries.find(([, entry]) => {
              const app = entry.snapshot.app;
              return app.input.toLowerCase() === needle
                || app.name.toLowerCase() === needle
                || app.path.toLowerCase() === needle
                || (typeof app.bundleId === 'string' && (app.bundleId.toLowerCase() === needle || app.bundleId.toLowerCase() === bareBundle));
            });
            return matched?.[1].snapshot;
          }
          if (owner.lastAppKey) {
            const latest = owner.states.get(owner.lastAppKey);
            if (latest && latest.turnId === turnId) return latest.snapshot;
          }
          return turnEntries[turnEntries.length - 1]![1].snapshot;
        };
        const currentDesktop = this.resolveTurnDesktop(context.sessionId, owner, turnId);
        const currentApp = findAppSnapshot();
        const chosenSource: 'app' | 'desktop' = sourceArg
          ?? (appArg ? 'app'
            : (this.deps.desktopAvailable && currentDesktop && (!currentApp || owner.lastCaptureKind === 'desktop') ? 'desktop' : 'app'));
        let anchor: ScreenGuideAnchor;
        if (chosenSource === 'desktop') {
          if (!this.deps.desktopAvailable) throw new Error(DESKTOP_PLATFORM_ERROR);
          if (restricted) throw new Error('Friend tasks cannot show guides on the full desktop');
          if (!currentDesktop) throw new Error('Call get_desktop_screenshot in this assistant turn before showing a desktop screen guide');
          anchor = { kind: 'desktop', desktop: currentDesktop, coordinateSpace: this.deps.screenGuideCoordinateSpace ?? 'physical' };
        } else {
          if (!currentApp) {
            throw new Error(appArg
              ? `Call get_app_state for ${appArg} in this assistant turn before showing a screen guide`
              : (this.deps.desktopAvailable
                ? 'Call get_app_state or get_desktop_screenshot in this assistant turn before showing a screen guide'
                : 'Call get_app_state in this assistant turn before showing a screen guide'));
          }
          anchor = {
            kind: 'app',
            snapshot: currentApp,
            coordinateSpace: this.deps.screenGuideCoordinateSpace ?? (this.deps.desktopAvailable ? 'physical' : 'logical'),
          };
        }
        const shown = guide.show(context.sessionId, args, anchor);
        this.deps.diagnostics?.recordDrawingTrace({
          sessionId: context.sessionId,
          kind: 'show',
          count: shown.count,
          summary: `show source=${chosenSource} items=${shown.count}`,
        });
        return {
          content: [{ type: 'text', text: shown.text }],
          structuredContent: { ids: shown.ids, count: shown.count, expiresAtMs: shown.expiresAtMs, clipped: shown.clipped },
        };
      }
      if (name === 'get_computer_use_policy') {
        const description = await this.deps.policy.describeSessionPolicy(context.sessionId, controller.signal); current(); return text(description);
      }
      if (name === 'set_computer_use_policy') {
        if (restricted) throw new Error('Friend tasks cannot change global Computer Use policy');
        const result = await this.deps.policy.setAppPolicy(args, controller.signal); current();
        return text(`${result.notes.join(' ')}\n\n${await this.deps.policy.describePolicy(controller.signal)}`);
      }
      if (name === 'start_audio_recording' || name === 'stop_audio_recording') {
        if (restricted) throw new Error('Friend tasks cannot record system audio');
        const audio = this.deps.audio;
        if (!audio) throw new Error('System audio recording is unavailable on this computer');
        if (name === 'start_audio_recording') {
          const limit = args.max_duration_ms === undefined ? 60000 : number(args.max_duration_ms, 'max_duration_ms', 100, 300000, true);
          this.deps.policy.guardSession(context.sessionId);
          if (!owner.audioApproved) {
            if (!owner.audioApproval) {
              const approval = (async () => {
                const response = object(await context.elicit({
                  message: 'Allow Klaus to record computer audio?',
                  requestedSchema: { type: 'object', properties: {} },
                  _meta: { persist: ['session'] },
                }, controller.signal));
                current(); this.deps.policy.guardSession(context.sessionId);
                if (response.action !== 'accept') {
                  throw new Error(`Computer Use audio recording was ${typeof response.action === 'string' ? response.action : 'cancelled'}`);
                }
                owner.audioApproved = true;
              })();
              owner.audioApproval = approval;
              const settled = () => { if (owner.audioApproval === approval) owner.audioApproval = undefined; };
              void approval.then(settled, settled);
            }
            let abort: () => void = () => {};
            try {
              await Promise.race([owner.audioApproval, new Promise<never>((_resolve, reject) => {
                abort = () => reject(controller.signal.reason ?? new Error('Computer Use audio approval was cancelled'));
                controller.signal.addEventListener('abort', abort, { once: true });
                if (controller.signal.aborted) abort();
              })]);
            } finally { controller.signal.removeEventListener('abort', abort); }
          }
          current(); this.deps.policy.guardSession(context.sessionId);
          await audio.start(context.sessionId, limit, controller.signal); current();
          return text(`Recording system audio. Capture stops automatically after ${limit} ms; call stop_audio_recording to retrieve the recording.`);
        }
        const captured = await audio.stop(context.sessionId, controller.signal); current();
        return { content: [{ type: 'text', text: `System audio recording stopped: ${(captured.recording.durationMs / 1000).toFixed(1)} s at ${captured.recording.sampleRate} Hz, ${captured.recording.channels} channels${captured.recording.limitReached ? '; the duration limit was reached' : ''}.` },
          { type: 'audio', data: captured.data.toString('base64'), mimeType: 'audio/wav' }] };
      }
      if (name === 'get_desktop_screenshot' || desktopWrites.has(name)) {
        if (!this.deps.desktopAvailable) throw new Error(DESKTOP_PLATFORM_ERROR);
        if (restricted) throw new Error('Friend tasks cannot control the full desktop');
        if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
        const settings = this.deps.policy.sessionSettings(context.sessionId);
        const allowReadOnlyCompanion = name === 'get_desktop_screenshot' && settings.companionEnabled;
        if ((!settings.enabled && !allowReadOnlyCompanion) || !settings.availableOnThisPlatform) {
          throw new Error('Computer Use is unavailable or disabled');
        }
        if (name === 'get_desktop_screenshot') {
          if (args.force_screenshot !== undefined && typeof args.force_screenshot !== 'boolean') {
            throw new Error('Invalid Computer Use force_screenshot');
          }
          if (args.screen_targets !== undefined && typeof args.screen_targets !== 'boolean') {
            throw new Error('Invalid Computer Use screen_targets');
          }
          if (args.include_cursor !== undefined && typeof args.include_cursor !== 'boolean') {
            throw new Error('Invalid Computer Use include_cursor');
          }
          if (args.include_ax_tree !== undefined && typeof args.include_ax_tree !== 'boolean') {
            throw new Error('Invalid Computer Use include_ax_tree');
          }
          const includeCursor = args.include_cursor !== false;
          const imageDetail = parseImageDetail(args.image_detail);
          const cropRegion = parseCropRegion(args.crop_region);
          const displayId = args.display_id === undefined ? undefined : number(args.display_id, 'display_id', 0, 0xffffffff, true);
          const rawViewMode = args.view_mode === undefined
            ? undefined
            : enumValue(args.view_mode, 'view_mode', ['active_display', 'all_displays', 'active_window', 'full'], 'all_displays');
          const viewMode = rawViewMode === 'active_window'
            ? 'active_display'
            : rawViewMode === 'full'
              ? 'all_displays'
              : rawViewMode;
          let cropFraction: { x: number; y: number; width: number; height: number } | undefined;
          if (cropRegion) {
            if (!owner.desktop) throw new Error('crop_region requires a previous desktop screenshot in this session');
            cropFraction = cropFractionFromPrevious(cropRegion, owner.desktop.screenshot, owner.desktop.virtualBounds);
          }
          const configuredDisplayId = settings.companionDisplayId && settings.companionDisplayId !== 'auto' && /^\d+$/.test(settings.companionDisplayId)
            ? Number(settings.companionDisplayId)
            : undefined;
          const effectiveDisplayId = displayId ?? (viewMode === undefined ? configuredDisplayId : undefined);
          const nextThumbEpoch = (owner.thumbnailCaptureEpoch ?? 0) + 1;
          owner.thumbnailCaptureEpoch = nextThumbEpoch;
          const desktopArgs: Row = {
            ...(imageDetail !== 'standard' ? { imageDetail } : {}),
            ...(cropFraction ? { cropFraction } : {}),
            ...(effectiveDisplayId !== undefined ? { displayId: effectiveDisplayId } : {}),
            ...(args.force_screenshot === true ? { requireNewFrame: true } : {}),
            ...(viewMode ? { viewMode } : {}),
            ...(settings.companionAllowModelSeeUi ? { includeHostUi: true } : {}),
            ...(nextThumbEpoch === 1 || nextThumbEpoch % 2 === 1 ? { includeThumbnailStrip: true } : {}),
            captureFps: settings.companionCaptureFps,
            includeCursor,
          };
          const captureStartedMs = performance.now();
          // Only the native capture needs exclusive access. Approval concerns the
          // identity in this exact frame and must not hold up other sessions.
          const capture = this.tail.then(async () => {
            current();
            await this.deps.guardInteraction?.(context.sessionId, controller.signal); current();
            if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
            this.deps.policy.guardCompanionSession(context.sessionId);
            const state = desktopSnapshot(await invoke('desktopState', desktopArgs));
            current();
            owner.desktopApproval?.abort(new Error(DESKTOP_TURN_GATE));
            owner.desktopApproval = controller;
            owner.desktop = undefined;
            return state;
          });
          this.tail = capture.then(() => {}, () => {});
          const state = await capture;
          const frameDurationMs = Math.max(0, performance.now() - captureStartedMs);
          let lease: ComputerUseOperation | undefined;
          try {
            current();
            if (state.secureDesktopActive) {
              this.deps.diagnostics?.recordForeground({
                secureDesktopActive: true,
                secureInputActive: state.secureInputActive === true,
                secureInputPid: state.secureInputPid,
              });
              throw new Error(SECURE_DESKTOP_BLOCK_ERROR);
            }
            const desktopPrivacy = evaluatePrivacyProtection({ ...(state.app ?? {}), windowTitle: state.windowTitle ?? state.app?.windowTitle });
            if (desktopPrivacy) throw new Error(desktopPrivacy.reason);
            if (settings.enabled) {
              if (state.app) {
                lease = await this.deps.policy.approve(state.app, { ...context, toolName: name, signal: controller.signal });
                current();
                this.deps.policy.assertCurrent(lease);
              } else this.deps.policy.guardSession(context.sessionId);
            } else {
              // Companion-only read-only screen observation: skip active-control app
              // approval while still enforcing companion session & privacy guards.
              this.deps.policy.guardCompanionSession(context.sessionId);
            }
            if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
            const image = state.screenshot.bounds ?? state.virtualBounds;
            const cropOffset = state.screenshot.bounds
              ? { x: image.x - state.virtualBounds.x, y: image.y - state.virtualBounds.y }
              : undefined;
            const mapping = {
              screenshotPixelWidth: state.screenshot.width,
              screenshotPixelHeight: state.screenshot.height,
              screenshotScreenX: image.x,
              screenshotScreenY: image.y,
              screenshotScreenWidth: image.width,
              screenshotScreenHeight: image.height,
            };
            const observation = {
              imageDetail,
              scaleX: image.width / state.screenshot.width,
              scaleY: image.height / state.screenshot.height,
              ...(cropOffset ? { cropOffset } : {}),
            };
            // Only geometry and identity are needed for the next input. Retaining
            // base64 frames here would multiply image memory by sessions.
            const path = this.persistScreenshotIfNeeded(context.sessionId, state.screenshot.data, state.screenshot.mimeType);
            current();
            owner.desktop = {
              turnId,
              app: state.app,
              screenshot: {
                width: state.screenshot.width,
                height: state.screenshot.height,
                ...(state.screenshot.bounds ? { bounds: state.screenshot.bounds } : {}),
              },
              virtualBounds: state.virtualBounds,
              source: { width: state.sourceWidth, height: state.sourceHeight },
              ...(state.secureInputActive !== undefined ? { secureInputActive: state.secureInputActive } : {}),
              ...(state.activeDisplayId !== undefined ? { activeDisplayId: state.activeDisplayId } : {}),
              ...(state.pointerDisplayId !== undefined ? { pointerDisplayId: state.pointerDisplayId } : {}),
              capturedAtMs: Date.now(),
            };
            owner.lastCaptureKind = 'desktop';
            this.deps.screenGuide?.updateWindowOcclusion?.(
              state.app
                ? {
                    ...(state.foregroundWindowId !== undefined ? { windowId: state.foregroundWindowId } : {}),
                    bundleId: state.app.bundleId,
                    pid: state.app.pid,
                    ...(state.foregroundWindowBounds ? { bounds: state.foregroundWindowBounds } : {}),
                    coordinateSpace: this.deps.screenGuideCoordinateSpace ?? 'logical',
                  }
                : null,
            );
            this.deps.diagnostics?.recordForeground({
              appName: state.app?.name,
              bundleId: state.app?.bundleId,
              windowTitle: state.windowTitle ?? state.app?.windowTitle,
              pid: state.app?.pid,
              windowId: state.foregroundWindowId,
              bounds: state.foregroundWindowBounds,
              secureInputActive: state.secureInputActive === true,
              secureInputPid: state.secureInputPid,
              secureDesktopActive: false,
            });
            const prevPointerDisplayId = owner.lastPointerDisplayId;
            if (state.pointerDisplayId !== undefined) {
              owner.lastPointerDisplayId = state.pointerDisplayId;
            }
            const displaySwitchNotice = state.displays.length > 1
              && prevPointerDisplayId !== undefined
              && state.pointerDisplayId !== undefined
              && prevPointerDisplayId !== state.pointerDisplayId
              ? `\n[display_focus_changed] Pointer moved from display ${prevPointerDisplayId} to display ${state.pointerDisplayId}; use view_mode="active_display" or display_id=${state.pointerDisplayId} to inspect that monitor at full resolution.`
              : '';
            const multiDisplaySummary = state.displays.length > 1
              ? `\n[displays] ${state.displays.map((d, idx) => {
                  const idLabel = d.id !== undefined ? `id=${d.id}` : `index=${d.index ?? idx}`;
                  const flags = [
                    d.isPrimary ? 'primary' : '',
                    d.isPointerDisplay ? 'pointer' : '',
                    state.activeDisplayId !== undefined && d.id === state.activeDisplayId ? 'anchored' : '',
                  ].filter(Boolean).join(',');
                  return `${idLabel} (${Math.round(d.bounds.x)},${Math.round(d.bounds.y)} ${d.width}x${d.height}${d.scaleFactor ? ` @${d.scaleFactor}x` : ''}${flags ? ` ${flags}` : ''})`;
                }).join(' | ')}`
              : '';
            const guideDismissalRaw = this.deps.screenGuide?.consumeDismissalNotice?.(context.sessionId);
            const guideDismissalPrefix = guideDismissalRaw ? `[screen_guide_dismissed] ${guideDismissalRaw}\n` : '';
            const fingerprint = buildFrameFingerprint({
              jpegBase64: state.screenshot.data,
              width: state.screenshot.width,
              height: state.screenshot.height,
              bounds: image,
              lumaGrid: state.screenshot.lumaGrid,
            });
            const gate = evaluateFrameGate({
              previous: owner.desktopFrameGate,
              current: fingerprint,
              turnId,
              forceScreenshot: args.force_screenshot === true || displayId !== undefined || Boolean(cropRegion) || imageDetail === 'original',
            });
            owner.desktopFrameGate = gate.nextState;
            this.deps.diagnostics?.recordFrameGate(gate.skipImage);
            this.deps.sessionArchive?.recordFrame({
              sessionId: context.sessionId,
              turnId,
              source: 'desktop',
              imageBase64: state.screenshot.data,
              mimeType: state.screenshot.mimeType,
              width: state.screenshot.width,
              height: state.screenshot.height,
              appName: state.app?.name,
              bundleId: state.app?.bundleId,
              windowTitle: state.app?.windowTitle,
              sensitive: state.secureInputActive === true,
              redactedWindowCount: state.redactedWindowCount,
            });
            const visionFallback = modelCaps?.supportsVision === false;
            const omitImage = gate.skipImage || visionFallback;
            ledgerMeta.frameSkipped = gate.skipImage;
            if (state.app) {
              const nextSelector = state.app.bundleId ? `bundle:${state.app.bundleId}` : state.app.name;
              if (owner.lastFocusedAppSelector && owner.lastFocusedAppSelector !== nextSelector) {
                ledgerMeta.previousFocusApp = owner.lastFocusedAppSelector;
              }
              owner.lastFocusedAppSelector = nextSelector;
              ledgerMeta.appSelector = nextSelector;
            }
            const focus = state.app ? `; input goes to ${state.app.name}` : '; no foreground application identity is available, so desktop input stays closed until an application window has focus';
            const omittedNote = !visionFallback && gate.skipImage
              ? '\nThe visible desktop matches the previous screenshot in this turn, so the duplicate image was omitted to save context. Call get_desktop_screenshot with force_screenshot: true to inspect the full image.'
              : '';
            const rulesPrefix = customRulesPrefixForOwner();
            const notesPrefix = taskNotesPrefixForOwner();
            const visionPrefix = visionFallback ? VISION_UNAVAILABLE_FALLBACK_NOTICE : '';
            const secureInputNotice = state.secureInputActive
              ? '\n[security_notice] macOS Secure Input is active; keyboard input is blocked until Secure Input ends.'
              : '';
            const redactedNotice = state.redactedWindowCount && state.redactedWindowCount > 0
              ? `\n[privacy_redaction] ${state.redactedWindowCount} protected window(s) were masked in this desktop screenshot.`
              : '';
            const selectedTextNotice = state.selectedText
              ? `\n[selected_text] ${state.selectedText}`
              : '';
            const displaySwitchResumeNotice = state.displayChanged === true || displaySwitchNotice
              ? '\n[display_switch_resume] ' + DISPLAY_RESUME
              : '';
            let visualFastTrackResult: VisualScreeningResult | undefined;
            let visualFastTrackPrefix = '';
            if (
              args.screen_targets === true
              && !visionFallback
              && modelCaps?.source
              && modelCaps?.modelId
              && this.deps.fastTrack?.hasMultimodalTrack?.()
              && this.deps.fastTrack.screenVisualTargets
              && !owner.closing
              && !controller.signal.aborted
            ) {
              const availableModels = await this.deps.availableModelsForSource?.(modelCaps.source);
              visualFastTrackResult = await this.deps.fastTrack.screenVisualTargets({
                appName: state.app?.name ?? 'Desktop',
                instruction: `Identify the primary actionable visual UI targets in this ${state.screenshot.width}x${state.screenshot.height} desktop screenshot.`,
                images: [{ mimeType: state.screenshot.mimeType, base64: state.screenshot.data, detail: 'low' }],
                activeSource: modelCaps.source,
                activeModelId: modelCaps.modelId,
                ...(availableModels ? { availableModels } : {}),
                signal: controller.signal,
              });
              if (visualFastTrackResult.usedFastTrack && ((visualFastTrackResult.targets?.length ?? 0) > 0 || visualFastTrackResult.guidanceText)) {
                const parts: string[] = [];
                if (visualFastTrackResult.targets?.length) {
                  parts.push(`targets=${visualFastTrackResult.targets.map(c => `${c.label ?? 'target'}@(${c.x},${c.y})`).join('; ')}`);
                }
                if (visualFastTrackResult.guidanceText) parts.push(`guidance=${visualFastTrackResult.guidanceText}`);
                visualFastTrackPrefix = `[fast_track_visual ${parts.join(' ')}]\n`;
              }
            }
            const visualFastTrackMeta = visualFastTrackResult
              ? {
                  used: visualFastTrackResult.usedFastTrack,
                  reason: visualFastTrackResult.reason,
                  durationMs: visualFastTrackResult.durationMs,
                  ...(visualFastTrackResult.source ? { source: visualFastTrackResult.source } : {}),
                  ...(visualFastTrackResult.modelId ? { modelId: visualFastTrackResult.modelId } : {}),
                  ...(visualFastTrackResult.targets ? { targets: visualFastTrackResult.targets } : {}),
                }
              : undefined;
            const sourceUnits = (this.deps.screenGuideCoordinateSpace ?? 'physical') === 'logical'
              ? 'logical points'
              : 'physical pixels';
            const pointerNote = state.pointer && state.pointer.pixelX !== undefined && state.pointer.pixelY !== undefined
              ? `\nMouse cursor is at screenshot pixel (${state.pointer.pixelX}, ${state.pointer.pixelY})${state.pointer.composited ? ' (rendered on image)' : ''}.`
              : '';
            const telemetryLine = buildDesktopFrameTelemetryHeader({
              capturedAtMs: Date.now(),
              monotonicMs: performance.now(),
              frameDurationMs,
              lastRttMs: owner.lastDesktopRttMs,
              heldModifiers: owner.heldModifiers ? [...owner.heldModifiers] : undefined,
              confirmedCommands: owner.confirmedCommandCount ?? 0,
              activeDisplayId: state.activeDisplayId,
              pointerDisplayId: state.pointerDisplayId,
              thumbnailDisplays: state.thumbnailDisplays,
            });
            owner.lastDesktopRttMs = frameDurationMs;
            if (prevPointerDisplayId !== undefined && state.pointerDisplayId !== undefined && prevPointerDisplayId !== state.pointerDisplayId) {
              owner.heldModifiers?.clear();
            }
            let axFallbackNotice = '';
            let axStatePayload: Row | undefined;
            if ((visionFallback || args.include_ax_tree === true) && state.app?.pid && process.platform === 'darwin') {
              try {
                const rawAx = await invoke('axState', { pid: state.app.pid });
                if (rawAx && typeof rawAx === 'object' && !Array.isArray(rawAx)) {
                  axStatePayload = rawAx as Row;
                  const elements = Array.isArray(axStatePayload.elements) ? axStatePayload.elements as Row[] : [];
                  const comp = axStatePayload.axCompression && typeof axStatePayload.axCompression === 'object' ? axStatePayload.axCompression as Row : undefined;
                  const diff = axStatePayload.axDiff && typeof axStatePayload.axDiff === 'object' ? axStatePayload.axDiff as Row : undefined;
                  const profile = axStatePayload.appAxProfile && typeof axStatePayload.appAxProfile === 'object' ? axStatePayload.appAxProfile as Row : undefined;
                  const profileFamily = typeof profile?.family === 'string' && profile.family.trim() ? profile.family.trim() : 'standard';
                  const voiceOverFlag = axStatePayload.voiceOverActive === true ? 'on' : 'off';
                  const webMarkdown = typeof axStatePayload.webMarkdown === 'string' ? axStatePayload.webMarkdown.trim() : '';
                  const markdownExcerpt = webMarkdown ? `\n[web_markdown]\n${webMarkdown.slice(0, 2400)}` : '';
                  const topLines = elements.slice(0, 60).map(el => `[${String(el.ref ?? el.index ?? '')}] ${String(el.role ?? '')} ${String(el.title ?? el.label ?? el.value ?? '')}`.trim()).join('\n');
                  axFallbackNotice = `\n[ax_state rev=${String(axStatePayload.axRevision ?? 0)} profile=${profileFamily} voiceover=${voiceOverFlag}${comp ? ` nodes=${String(comp.compressedNodeCount ?? elements.length)}/${String(comp.rawNodeCount ?? elements.length)} ratio=${String(comp.compressionRatio ?? 1)}` : ''}${diff ? ` incremental=${String(diff.incremental === true)} cacheHit=${String(diff.cacheHit === true)} changed=${String(diff.changedCount ?? 0)}` : ''}]\n${topLines}${markdownExcerpt}`;
                }
              } catch { /* non-fatal when helper lacks axState */ }
            }
            const attachThumbnailStrip = !omitImage
              && Boolean(state.thumbnailStrip?.data)
              && (state.displays.length > 1 || state.displayChanged === true);
            const thumbnailNote = attachThumbnailStrip && state.thumbnailStrip
              ? `\n[multi_display_thumbnail] Attached secondary overview strip (${state.thumbnailStrip.width}x${state.thumbnailStrip.height}); display #${state.thumbnailStrip.activeDisplayId} (active pointer display) is outlined in red.`
              : '';
            const content: Array<Row> = [{
              type: 'text',
              text: `${telemetryLine}\n${rulesPrefix}${notesPrefix}${visionPrefix}${guideDismissalPrefix}${visualFastTrackPrefix}${this.savedImageNotice(path, 'trailing')}Full desktop across ${state.displays.length} display(s): ${state.sourceWidth}x${state.sourceHeight} ${sourceUnits}, screenshot ${state.screenshot.width}x${state.screenshot.height}${focus}. Desktop input tools use screenshot pixel coordinates.${pointerNote}${multiDisplaySummary}${displaySwitchNotice}${thumbnailNote}${secureInputNotice}${redactedNotice}${selectedTextNotice}${displaySwitchResumeNotice}${omittedNote}${axFallbackNotice}`,
            }];
            if (!omitImage) {
              content.push({ type: 'image', data: state.screenshot.data, mimeType: state.screenshot.mimeType });
            }
            if (attachThumbnailStrip && state.thumbnailStrip) {
              content.push({ type: 'image', data: state.thumbnailStrip.data, mimeType: state.thumbnailStrip.mimeType });
            }
            return {
              content,
              structuredContent: {
                ...(path ? { path } : {}),
                mimeType: state.screenshot.mimeType,
                saved: Boolean(path),
                ...(omitImage ? { imageOmitted: true } : {}),
                ...(visionFallback ? { visionFallback: true } : {}),
                ...(gate.skipImage ? { unchanged: true, diffRatio: gate.diffRatio } : {}),
                ...(state.pointer ? { pointer: state.pointer } : {}),
                ...(state.thumbnailStrip ? { thumbnailStrip: { width: state.thumbnailStrip.width, height: state.thumbnailStrip.height, activeDisplayId: state.thumbnailStrip.activeDisplayId, attached: attachThumbnailStrip } } : {}),
                ...(axStatePayload ? {
                  axState: {
                    axRevision: axStatePayload.axRevision,
                    axCompression: axStatePayload.axCompression,
                    axDiff: axStatePayload.axDiff,
                    appAxProfile: axStatePayload.appAxProfile,
                    voiceOverActive: axStatePayload.voiceOverActive === true,
                    ...(typeof axStatePayload.webMarkdown === 'string' && axStatePayload.webMarkdown.trim()
                      ? { webMarkdown: axStatePayload.webMarkdown.trim().slice(0, 2400) }
                      : {}),
                  },
                } : {}),
                ...(state.secureInputActive ? { secureInputActive: true } : {}),
                ...(state.redactedWindowCount ? { redactedWindowCount: state.redactedWindowCount } : {}),
                ...(visualFastTrackMeta ? { fastTrack: visualFastTrackMeta } : {}),
              },
              _meta: {
                klaus: {
                  computerUse: {
                    app: state.app,
                    screenshotMode: 'desktop',
                    displayCount: state.displays.length,
                    ...(state.activeDisplayId !== undefined ? { activeDisplayId: state.activeDisplayId } : {}),
                    ...(state.pointerDisplayId !== undefined ? { pointerDisplayId: state.pointerDisplayId } : {}),
                    ...(state.pointer ? { pointer: state.pointer } : {}),
                    mapping,
                    observation,
                    ...(visionFallback ? { visionFallback: true } : {}),
                    ...(state.secureInputActive ? { secureInputActive: true } : {}),
                    ...(state.redactedWindowCount ? { redactedWindowCount: state.redactedWindowCount } : {}),
                    ...(visualFastTrackMeta ? { fastTrack: visualFastTrackMeta } : {}),
                    frameGate: {
                      skipped: gate.skipImage,
                      reason: gate.reason,
                      diffRatio: gate.diffRatio,
                      consecutiveSkipped: gate.consecutiveSkipped,
                    },
                  },
                },
              },
            };
          } finally {
            if (owner.desktopApproval === controller) owner.desktopApproval = undefined;
            if (lease) this.deps.policy.release(lease);
          }
        }
        const action = validateDesktopAction(name, args);
        const pinned = this.resolveTurnDesktop(context.sessionId, owner, turnId);
        if (!pinned || pinned.turnId !== turnId) throw new Error(DESKTOP_TURN_GATE);
        if (!pinned.app) throw new Error(DESKTOP_IDENTITY_REQUIRED);
        const app = pinned.app;
        const lease = await this.deps.policy.approve(app, { ...context, toolName: name, signal: controller.signal });
        let enteredNative = false, completed = false;
        try {
          const check = () => { current(); this.deps.policy.assertCurrent(lease); };
          const native = async (method: NativeRequest['method'], values: Row) => { check(); const result = await invoke(method, values, lease.signal); check(); return result; };
          const previous = this.tail;
          const operation = previous.catch(() => {}).then(async () => {
            check();
            await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
            await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal); check();
            // A screenshot queued earlier in this turn may have replaced the cache;
            // input only proceeds against the exact pinned observation.
            if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
            if (owner.desktop !== pinned) throw new Error(DESKTOP_TURN_GATE);
            if (this.deps.isFrameFresh && !this.deps.isFrameFresh(context.sessionId, pinned.capturedAtMs ?? 0)) {
              throw new Error('A fresh screenshot is required after user intervention. Call get_desktop_screenshot before acting.');
            }
            const values = desktopActionValues(name, action, pinned);
            const desktopRisk = classifyHighRiskAction({
              action: name,
              key: typeof action.key === 'string' ? action.key : undefined,
              confirmReason: typeof action.confirm_reason === 'string' ? action.confirm_reason : undefined,
            });
            const pointerSpace = this.deps.screenGuideCoordinateSpace ?? 'physical';
            if (desktopRisk.highRisk && this.deps.requestInPlaceConfirm) {
              const targetPoint = typeof values.x === 'number' && typeof values.y === 'number'
                ? { x: values.x, y: values.y, space: pointerSpace }
                : { x: pinned.virtualBounds.x + pinned.virtualBounds.width / 2, y: pinned.virtualBounds.y + pinned.virtualBounds.height / 2, space: pointerSpace };
              const decision = await this.deps.requestInPlaceConfirm({
                sessionId: context.sessionId,
                turnId,
                actionLabel: desktopRisk.actionLabel,
                reason: desktopRisk.reason,
                riskCategory: desktopRisk.category,
                targetPoint,
                mode: 'confirm',
                signal: lease.signal,
              });
              if (decision.decision !== 'allow') {
                throw new Error(`In-place confirmation denied (${decision.method}): ${desktopRisk.reason}. No input was sent. This local review did not trigger a system authorization dialog.`);
              }
              check();
              await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
              if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
              if (owner.desktop !== pinned) throw new Error(DESKTOP_TURN_GATE);
              values.confirmedByUser = true;
              values.confirmedAtMs = Date.now();
              values.restoreTargetFocus = true;
              owner.confirmedCommandCount = (owner.confirmedCommandCount ?? 0) + 1;
            }
            if (values.confirmedByUser !== true && this.deps.shouldRestoreTargetFocus?.(context.sessionId)) {
              values.restoreTargetFocus = true;
              values.steerAtMs = Date.now();
            }
            if (name === 'desktop_click' && typeof values.x === 'number' && typeof values.y === 'number') {
              this.deps.onPointerActivity?.({
                kind: 'click',
                point: { x: values.x, y: values.y },
                button: (values.mouse_button as 'left' | 'right' | 'middle' | undefined) ?? 'left',
                space: pointerSpace,
              });
            } else if (name === 'desktop_move' && typeof values.x === 'number' && typeof values.y === 'number') {
              this.deps.onPointerActivity?.({ kind: 'move', point: { x: values.x, y: values.y }, space: pointerSpace });
            } else if (name === 'desktop_drag' && Array.isArray(values.path) && values.path.length >= 2) {
              const pts = values.path as Array<{ x: number; y: number }>;
              this.deps.onPointerActivity?.({ kind: 'drag', point: pts[0]!, to: pts[pts.length - 1]!, space: pointerSpace });
            }
            if (name === 'desktop_click' || name === 'desktop_move' || name === 'desktop_drag') {
              values.pointerSpeed = this.deps.policy.pointerSpeed();
            }
            if (name === 'desktop_type_text' || name === 'desktop_press_key' || name === 'desktop_paste') {
              if (pinned.secureInputActive) {
                ledgerMeta.sensitiveElement = true;
                throw new Error(SECURE_INPUT_BLOCK_ERROR);
              }
            }
            if (name === 'desktop_type_text') {
              values.textEventDelayMs = this.deps.policy.textEventDelayMs();
              values.preventDoubleSpacePeriod = true;
            }
            if (name === 'desktop_press_key') {
              const keyStr = String(action.key);
              if (keyStr.startsWith('symbolic:')) {
                if (!this.deps.policy.symbolicHotkeysEnabled()) {
                  throw new Error(`System symbolic hotkey '${keyStr}' is blocked by default for safety. Enable symbolic hotkeys in Computer Use policy before using OS-level shortcuts.`);
                }
                if (owner.desktopDrag?.dragging) {
                  throw new Error(`Cannot trigger system symbolic hotkey '${keyStr}' while a mouse button is held down; release the drag first.`);
                }
                enteredNative = true;
                await native('triggerSymbolicHotKey', { name: keyStr.slice('symbolic:'.length) });
                completed = true;
                return this.deps.policy.isCompanionSession(context.sessionId)
                  ? text(`Applied ${keyStr}.`)
                  : text(`Applied ${keyStr}. Call get_desktop_screenshot to observe the result.`);
              }
              const symbolic = isSymbolicHotkeyChord(keyStr);
              if (symbolic.symbolic) {
                if (!this.deps.policy.symbolicHotkeysEnabled()) {
                  throw new Error(`System symbolic hotkey '${keyStr}' (${symbolic.description}) is blocked by default for safety. Enable symbolic hotkeys in Computer Use policy before using OS-level shortcuts.`);
                }
                if (owner.desktopDrag?.dragging) {
                  throw new Error(`Cannot trigger system symbolic hotkey '${keyStr}' while a mouse button is held down; release the drag first.`);
                }
                values.allowSymbolicHotkeys = true;
              }
            }
            if (name === 'desktop_drag_handle') {
              const drag = owner.desktopDrag, dragging = drag?.dragging === true;
              if (action.op === 'start' && dragging) throw new Error('drag handle can only be started once');
              if (action.op === 'move_to' && !dragging) throw new Error('drag handle must be started before moving');
              if (action.op === 'end') {
                if (!dragging) throw new Error('drag handle must be started before ending');
                values.x = drag!.x; values.y = drag!.y;
              }
              // Register the hold before the native call: a cancel between posting
              // the press and its response must still find a drag to release.
              if (action.op === 'start') {
                owner.desktopDrag = { dragging: true, x: Number(values.x), y: Number(values.y) };
                recordHeldModifiers(owner, ['mouse_left']);
              }
            }
            const actionMods = extractChordModifiers(typeof action.key === 'string' ? action.key : undefined);
            if (actionMods.length > 0) recordHeldModifiers(owner, actionMods);
            enteredNative = true;
            try {
              await native('desktopAction', values);
              completed = true;
            } finally {
              if (actionMods.length > 0) {
                clearHeldModifiers(owner, actionMods);
              }
            }
            if (name === 'desktop_drag_handle') {
              owner.desktopDrag = { dragging: action.op !== 'end', x: Number(values.x), y: Number(values.y) };
              if (action.op === 'end') clearHeldModifiers(owner, ['mouse_left']);
            }
            return this.deps.policy.isCompanionSession(context.sessionId)
              ? text(`Applied ${name}.`)
              : text(`Applied ${name}. Call get_desktop_screenshot to observe the result.`);
          });
          this.tail = operation.catch(() => {}); return await operation;
        } catch (error) {
          if (enteredNative && !completed && owner.desktopDrag?.dragging) {
            await this.releaseDesktopDrag(owner);
          }
          // A user stop or soft pause surfaces its own wording; it is never an uncertain action.
          if (owner.escStopped === turnId) throw new Error(owner.stopMessage ?? this.escapeStopMessage());
          if (owner.yieldPaused?.turnId === turnId) throw new Error(owner.yieldPaused.message);
          if (enteredNative && !completed) {
            owner.desktop = undefined;
            if (error instanceof Error && 'computerUseActionStarted' in error && error.computerUseActionStarted === false)
              throw new Error(`No input was sent. Call get_desktop_screenshot before trying again. ${error.message}`);
            throw new Error(`The desktop input may have executed, but its completion was not confirmed. Call get_desktop_screenshot before deciding whether to try again. ${error instanceof Error ? error.message : 'Computer Use failed'}`);
          }
          throw error;
        } finally { this.deps.policy.release(lease); }
      }
      if (name === 'batch_actions') {
        const mode = args.mode === undefined ? 'desktop' : args.mode;
        if (mode !== 'ax' && mode !== 'desktop') {
          throw new Error('Invalid batch_actions mode: expected ax or desktop');
        }
        if (args.stop_on_focus_change !== undefined && typeof args.stop_on_focus_change !== 'boolean') {
          throw new Error('Invalid batch_actions stop_on_focus_change');
        }
        if (args.observe_after !== undefined && typeof args.observe_after !== 'boolean') {
          throw new Error('Invalid batch_actions observe_after');
        }
        if (args.include_cursor !== undefined && typeof args.include_cursor !== 'boolean') {
          throw new Error('Invalid batch_actions include_cursor');
        }
        if (args.include_ax_tree !== undefined && typeof args.include_ax_tree !== 'boolean') {
          throw new Error('Invalid batch_actions include_ax_tree');
        }
        const stopOnFocusChange = args.stop_on_focus_change !== false;
        const observeAfter = args.observe_after !== false;
        const includeCursor = args.include_cursor !== false;
        const isCompanion = this.deps.policy.isCompanionSession(context.sessionId);
        const imageDetail = args.image_detail === undefined && isCompanion
          ? 'fast'
          : parseImageDetail(args.image_detail);
        const steps = validateBatchSteps(mode, args.steps);
        const batchId = `batch-${randomUUID()}`;
        const emitStepLedger = (
          stepAction: string,
          stepIndex: number,
          stepStatus: 'completed' | 'error' | 'cancelled' | 'paused',
          stepDurationMs: number,
          summary: string,
          redactedInput: boolean,
          appSelector?: string,
        ): void => {
          remember(stepAction, stepStatus);
          if (!this.deps.onLedgerEntry) return;
          const classified = classifyToolAction(stepAction === 'wait' ? 'fast_command' : stepAction, false);
          this.deps.onLedgerEntry({
            sessionId: context.sessionId,
            turnId,
            toolName: stepAction,
            actionKind: classified.actionKind,
            ...(appSelector ? { appSelector } : {}),
            targetSummary: summary,
            ...(redactedInput ? { redactedInput: true } : {}),
            ...(modelCaps?.source ? { modelSource: modelCaps.source } : {}),
            ...(modelCaps?.modelId ? { modelId: modelCaps.modelId } : {}),
            track: 'strong',
            durationMs: Math.round(stepDurationMs),
            status: stepStatus,
            undoHint: classified.undoHint,
            batchId,
            batchStepIndex: stepIndex,
          });
        };
        const formatBatchHeader = (
          completedCount: number,
          totalCount: number,
          stopReason: BatchStopReason,
          stoppedAtIndex: number | undefined,
          executed: BatchStepSummary[],
          extraNotice?: string,
          displayChanged = false,
        ): string => {
          const lines = [
            `Batch ${batchId} (${mode}): ${completedCount}/${totalCount} steps executed (stop_reason=${stopReason}${stoppedAtIndex !== undefined ? `, stopped_at=${stoppedAtIndex}` : ''}).`,
          ];
          if (extraNotice) lines.push(extraNotice);
          if (displayChanged) {
            lines.push(DISPLAY_RESUME);
          } else if (stopReason !== 'completed' && completedCount < totalCount) {
            lines.push('Earlier commands may already have taken effect. Use this picture to decide what to do next. Do not repeat those actions blindly.');
          }
          for (const step of executed) {
            lines.push(`  [${step.index}] ${step.action} -> ${step.status}${step.summary ? ` (${step.summary})` : ''}${step.stopReason ? ` [${step.stopReason}]` : ''}`);
          }
          return lines.join('\n');
        };
        const checkMidBatchInterrupt = (): { stopReason: BatchStopReason; notice: string } | undefined => {
          if (owner.escStopped === turnId) {
            return { stopReason: 'esc_stopped', notice: owner.stopMessage ?? this.escapeStopMessage() };
          }
          if (owner.steerPreemptedTurnId === turnId) {
            return { stopReason: 'steer_preempted', notice: 'Batch actions interrupted by live user guidance. Follow the user\'s latest instruction.' };
          }
          if (owner.yieldPaused?.turnId === turnId) {
            return { stopReason: 'yield_paused', notice: owner.yieldPaused.message };
          }
          const refusal = this.deps.refusal?.(context.sessionId);
          if (refusal) {
            return { stopReason: 'refusal', notice: refusal };
          }
          if (owner.closing || controller.signal.aborted || context.signal.aborted) {
            return { stopReason: 'cancelled', notice: 'Batch cancelled.' };
          }
          return undefined;
        };
        const batchSteerAbort = new AbortController();
        owner.batchSteerAbort = batchSteerAbort;
        const batchWaitSignal = AbortSignal.any([controller.signal, batchSteerAbort.signal]);
        const clearBatchSteerAbort = (): void => {
          if (owner.batchSteerAbort === batchSteerAbort) owner.batchSteerAbort = undefined;
          if (owner.steerPreemptedTurnId === turnId) owner.steerPreemptedTurnId = undefined;
        };

        if (mode === 'desktop') {
          if (args.app !== undefined) throw new Error('batch_actions in desktop mode does not accept app');
          if (!this.deps.desktopAvailable) throw new Error(DESKTOP_PLATFORM_ERROR);
          if (restricted) throw new Error('Friend tasks cannot operate on the full desktop');
          const pinned = this.resolveTurnDesktop(context.sessionId, owner, turnId);
          if (!pinned || pinned.turnId !== turnId) throw new Error(DESKTOP_TURN_GATE);
          if (!pinned.app) throw new Error(DESKTOP_IDENTITY_REQUIRED);
          const targetApp = pinned.app;
          const appSelector = targetApp.bundleId ? `bundle:${targetApp.bundleId}` : targetApp.name;
          const lease = await this.deps.policy.approve(targetApp, { ...context, toolName: name, signal: controller.signal });
          const executed: BatchStepSummary[] = [];
          let stopReason: BatchStopReason = 'completed';
          let stoppedAtIndex: number | undefined;
          let extraNotice: string | undefined;
          let displayChanged = false;
          let enteredAny = false;
          try {
            const check = () => { current(); this.deps.policy.assertCurrent(lease); };
            const previous = this.tail;
            const operation = previous.catch(() => {}).then(async (): Promise<ComputerUseResult> => {
              check();
              await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
              await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal); check();
              if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
              if (owner.desktop !== pinned) throw new Error(DESKTOP_TURN_GATE);
              if (this.deps.isFrameFresh && !this.deps.isFrameFresh(context.sessionId, pinned.capturedAtMs ?? 0)) {
                throw new Error('A fresh screenshot is required after user intervention. Call get_desktop_screenshot before acting.');
              }

              const pointerSpace = this.deps.screenGuideCoordinateSpace ?? 'physical';
              let batchConfirmedAtMs: number | undefined;
              if (this.deps.requestInPlaceConfirm) {
                // Pre-flight check every batch step before any step sends OS input,
                // so denying a later high-risk step rejects the whole batch cleanly.
                for (let idx = 0; idx < steps.length; idx++) {
                  const candidate = steps[idx]!;
                  if (candidate.action === 'wait' || !candidate.validated) continue;
                  const stepRisk = classifyHighRiskAction({
                    action: candidate.action,
                    key: typeof candidate.validated.key === 'string' ? candidate.validated.key : undefined,
                    confirmReason: typeof candidate.validated.confirm_reason === 'string' ? candidate.validated.confirm_reason : undefined,
                  });
                  if (!stepRisk.highRisk) continue;
                  const candidateValues = desktopActionValues(candidate.action, candidate.validated, pinned);
                  const targetPoint = typeof candidateValues.x === 'number' && typeof candidateValues.y === 'number'
                    ? { x: candidateValues.x, y: candidateValues.y, space: pointerSpace }
                    : { x: pinned.virtualBounds.x + pinned.virtualBounds.width / 2, y: pinned.virtualBounds.y + pinned.virtualBounds.height / 2, space: pointerSpace };
                  const decision = await this.deps.requestInPlaceConfirm({
                    sessionId: context.sessionId,
                    turnId,
                    actionLabel: stepRisk.actionLabel,
                    reason: stepRisk.reason,
                    riskCategory: stepRisk.category,
                    targetPoint,
                    mode: 'confirm',
                    signal: lease.signal,
                  });
                  if (decision.decision !== 'allow') {
                    throw new Error(`In-place confirmation denied (${decision.method}) for batch step [${idx}] ${candidate.action}: ${stepRisk.reason}. No input was sent. This local review did not trigger a system authorization dialog.`);
                  }
                  batchConfirmedAtMs = Date.now();
                  owner.confirmedCommandCount = (owner.confirmedCommandCount ?? 0) + 1;
                }
                if (batchConfirmedAtMs !== undefined) {
                  check();
                  await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
                  if (owner.desktopClosed) throw new Error(DESKTOP_CLOSED);
                  if (owner.desktop !== pinned) throw new Error(DESKTOP_TURN_GATE);
                }
              }

              const NATIVE_BATCH_ACTIONS = new Set([
                'desktop_click', 'desktop_move', 'desktop_scroll', 'desktop_type_text',
                'desktop_press_key', 'desktop_paste', 'desktop_drag', 'wait',
              ]);
              const hasMidBatchRiskyKey = steps.some((s, idx) =>
                idx < steps.length - 1
                && s.action !== 'wait'
                && s.validated
                && isDestructiveKeyChord(s.action, s.validated),
              );
              const hasSymbolicKeyStep = steps.some(s =>
                s.action === 'desktop_press_key'
                && typeof s.validated?.key === 'string'
                && (s.validated.key.startsWith('symbolic:') || isSymbolicHotkeyChord(s.validated.key).symbolic),
              );
              const useNativeBatch = (this.deps.nativeBatchEnabled ?? (process.platform === 'darwin'))
                && steps.length > 0
                && !pinned.secureInputActive
                && !hasMidBatchRiskyKey
                && !hasSymbolicKeyStep
                && (!stopOnFocusChange || isCompanion)
                && steps.every(s => NATIVE_BATCH_ACTIONS.has(s.action));

              let nativeBatchObservation: Row | undefined;
              let ranNativeBatch = false;
              if (useNativeBatch) {
                const preInterrupt = checkMidBatchInterrupt();
                if (!preInterrupt) {
                  const nativeSteps: Row[] = [];
                  for (let i = 0; i < steps.length; i++) {
                    const step = steps[i]!;
                    if (step.action === 'wait') {
                      const waitMs = step.waitMs ?? 200;
                      nativeSteps.push({ kind: 'wait', name: 'wait', action: 'wait', durationMs: waitMs, ms: waitMs });
                    } else {
                      const vals = desktopActionValues(step.action, step.validated!, pinned);
                      if (step.action === 'desktop_click' && typeof vals.x === 'number' && typeof vals.y === 'number') {
                        this.deps.onPointerActivity?.({
                          kind: 'click',
                          point: { x: vals.x, y: vals.y },
                          button: (vals.mouse_button as 'left' | 'right' | 'middle' | undefined) ?? 'left',
                          space: pointerSpace,
                        });
                      } else if (step.action === 'desktop_move' && typeof vals.x === 'number' && typeof vals.y === 'number') {
                        this.deps.onPointerActivity?.({ kind: 'move', point: { x: vals.x, y: vals.y }, space: pointerSpace });
                      } else if (step.action === 'desktop_drag' && Array.isArray(vals.path) && vals.path.length >= 2) {
                        const pts = vals.path as Array<{ x: number; y: number }>;
                        this.deps.onPointerActivity?.({ kind: 'drag', point: pts[0]!, to: pts[pts.length - 1]!, space: pointerSpace });
                      }
                      const stepMods = extractChordModifiers(typeof step.validated?.key === 'string' ? step.validated.key : undefined);
                      if (stepMods.length > 0) recordHeldModifiers(owner, stepMods);
                      nativeSteps.push({
                        ...vals,
                        action: step.action,
                        ...(step.action === 'desktop_type_text' ? { textEventDelayMs: this.deps.policy.textEventDelayMs(), preventDoubleSpacePeriod: true } : {}),
                      });
                    }
                  }
                  const nativeStarted = performance.now();
                  try {
                    enteredAny = true;
                    const batchResult = object(await invoke('batchExecute', {
                      steps: nativeSteps,
                      pointerBackend: 'auto',
                      isolateCursor: true,
                      guardDisplaySwitch: true,
                      pointerSpeed: this.deps.policy.pointerSpeed(),
                      clickPacingMs: 4,
                      textEventDelayMs: this.deps.policy.textEventDelayMs(),
                      observeAfter: observeAfter && !owner.desktopClosed,
                      settleMs: POST_ACTION_SETTLE_MS,
                      eventDrivenCapMs: 120,
                      imageDetail,
                      captureFps: this.deps.policy.get().companionCaptureFps,
                      tailCaptureFps: 60,
                      includeCursor,
                      ...(batchConfirmedAtMs !== undefined ? { confirmedByUser: true, confirmedAtMs: batchConfirmedAtMs } : {}),
                    }, lease.signal), 'batchExecute result');
                    if (typeof batchResult.executedCount !== 'number' && !Array.isArray(batchResult.steps)) {
                      enteredAny = false;
                      throw new Error('unsupported batchExecute response');
                    }
                    ranNativeBatch = true;
                    clearHeldModifiers(owner);
                    const rawSteps = Array.isArray(batchResult.steps) ? batchResult.steps as Row[] : [];
                    const avgDur = Math.max(1, Math.round((performance.now() - nativeStarted) / Math.max(1, rawSteps.length || steps.length)));
                    for (let i = 0; i < steps.length; i++) {
                      const step = steps[i]!;
                      const summarized = summarizeBatchStepPayload(step.action, step.raw, false);
                      const rawEntry = rawSteps[i];
                      const ok = rawEntry ? rawEntry.ok === true : (i < Number(batchResult.executedCount ?? 0));
                      if (ok) {
                        executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: avgDur });
                        emitStepLedger(step.action, i, 'completed', avgDur, summarized.summary, summarized.redactedInput, appSelector);
                      } else if (batchResult.displayChanged === true) {
                        displayChanged = true;
                        stopReason = 'focus_changed';
                        stoppedAtIndex = i;
                        extraNotice = `${typeof batchResult.notice === 'string' && batchResult.notice
                          ? batchResult.notice
                          : 'The pointer changed displays. Wait for a fresh picture.'}\n[display_switch_resume] Re-observe before retrying any pending step; do not replay previous click coordinates.`;
                        executed.push({ index: i, action: step.action, status: 'stopped', summary: summarized.summary, durationMs: avgDur, stopReason });
                        emitStepLedger(step.action, i, 'cancelled', avgDur, summarized.summary, summarized.redactedInput, appSelector);
                        owner.desktop = undefined;
                        owner.heldModifiers?.clear();
                        break;
                      } else {
                        stopReason = 'error';
                        stoppedAtIndex = i;
                        extraNotice = typeof rawEntry?.error === 'string' ? rawEntry.error : 'Native batch execution stopped early.';
                        executed.push({ index: i, action: step.action, status: 'error', summary: summarized.summary, durationMs: avgDur, stopReason });
                        emitStepLedger(step.action, i, 'error', avgDur, summarized.summary, summarized.redactedInput, appSelector);
                        owner.desktop = undefined;
                        break;
                      }
                    }
                    ledgerMeta.skipParentLedger = true;
                    if (batchResult.observation && typeof batchResult.observation === 'object' && !Array.isArray(batchResult.observation)) {
                      nativeBatchObservation = batchResult.observation as Row;
                    }
                  } catch (batchErr) {
                    clearHeldModifiers(owner);
                    const msg = batchErr instanceof Error ? batchErr.message : String(batchErr);
                    // Gracefully fall back to per-step desktopAction when running against
                    // a platform/mock backend that does not implement native batchExecute.
                    if (!/Unknown Computer Use native method|not supported|unsupported/i.test(msg)) {
                      throw batchErr;
                    }
                    ranNativeBatch = false;
                  }
                }
              }

              for (let i = 0; !ranNativeBatch && i < steps.length; i++) {
                const step = steps[i]!;
                const interrupt = checkMidBatchInterrupt();
                if (interrupt) {
                  if (!enteredAny) throw new Error(interrupt.notice);
                  stopReason = interrupt.stopReason;
                  stoppedAtIndex = i;
                  extraNotice = interrupt.notice;
                  break;
                }
                try {
                  this.deps.policy.assertCurrent(lease);
                  await this.deps.guardInteraction?.(context.sessionId, lease.signal);
                } catch (guardErr) {
                  if (!enteredAny) throw guardErr;
                  stopReason = lease.signal.aborted ? 'cancelled' : 'error';
                  stoppedAtIndex = i;
                  extraNotice = guardErr instanceof Error ? guardErr.message : String(guardErr);
                  break;
                }

                const stepStarted = performance.now();
                const summarized = summarizeBatchStepPayload(step.action, step.raw, false);
                if (step.action === 'wait') {
                  try {
                    await abortableSleep(step.waitMs!, AbortSignal.any([lease.signal, batchWaitSignal]));
                  } catch {
                    const afterInterrupt = checkMidBatchInterrupt();
                    stopReason = afterInterrupt?.stopReason ?? 'cancelled';
                    stoppedAtIndex = i;
                    extraNotice = afterInterrupt?.notice ?? 'Wait step interrupted.';
                    executed.push({
                      index: i,
                      action: step.action,
                      status: 'stopped',
                      summary: summarized.summary,
                      durationMs: Math.round(performance.now() - stepStarted),
                      stopReason,
                    });
                    emitStepLedger(step.action, i, stopReason === 'yield_paused' ? 'paused' : 'cancelled', performance.now() - stepStarted, summarized.summary, false, appSelector);
                    ledgerMeta.skipParentLedger = true;
                    break;
                  }
                  const dur = Math.round(performance.now() - stepStarted);
                  executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                  emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  continue;
                }
                if (step.action === 'confirm') {
                  if (this.deps.requestInPlaceConfirm) {
                    const rawX = typeof step.raw.x === 'number' && Number.isFinite(step.raw.x)
                      ? step.raw.x
                      : pinned.virtualBounds.x + pinned.virtualBounds.width / 2;
                    const rawY = typeof step.raw.y === 'number' && Number.isFinite(step.raw.y)
                      ? step.raw.y
                      : pinned.virtualBounds.y + pinned.virtualBounds.height / 2;
                    const pacingDecision = await this.deps.requestInPlaceConfirm({
                      sessionId: context.sessionId,
                      turnId,
                      actionLabel: typeof step.raw.confirm_reason === 'string' && step.raw.confirm_reason.trim()
                        ? step.raw.confirm_reason.trim().slice(0, 60)
                        : 'Confirm next step',
                      reason: typeof step.raw.confirm_reason === 'string' && step.raw.confirm_reason.trim()
                        ? step.raw.confirm_reason.trim()
                        : 'Review upcoming action before continuing',
                      riskCategory: 'explicit',
                      targetPoint: { x: rawX, y: rawY, space: pointerSpace },
                      timeoutMs: step.waitMs ?? 3500,
                      mode: 'pacing',
                      autoApproveOnTimeout: step.raw.auto_approve !== false,
                      signal: lease.signal,
                    });
                    if (pacingDecision.decision !== 'allow') {
                      stopReason = 'cancelled';
                      stoppedAtIndex = i;
                      extraNotice = `Pacing confirmation cancelled (${pacingDecision.method}).`;
                      executed.push({ index: i, action: step.action, status: 'stopped', summary: summarized.summary, durationMs: Math.round(performance.now() - stepStarted), stopReason });
                      emitStepLedger(step.action, i, 'cancelled', performance.now() - stepStarted, summarized.summary, false, appSelector);
                      ledgerMeta.skipParentLedger = true;
                      break;
                    }
                    owner.confirmedCommandCount = (owner.confirmedCommandCount ?? 0) + 1;
                  }
                  const dur = Math.round(performance.now() - stepStarted);
                  executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                  emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  continue;
                }
                if (step.action === 'focus_app') {
                  const targetInput = string(step.validated!.app, 'app');
                  this.deps.policy.guardInput(context.sessionId, targetInput);
                  await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
                  let targetResolved: AppIdentity;
                  try {
                    targetResolved = appIdentity(await invoke('resolve', { input: targetInput }, lease.signal));
                  } catch (primaryErr) {
                    const alias = LOCALIZED_APP_ALIASES[targetInput] ?? LOCALIZED_APP_ALIASES[targetInput.replace(/[。！!.,]+$/u, '').trim()];
                    if (!alias || alias.toLowerCase() === targetInput.toLowerCase()) throw primaryErr;
                    this.deps.policy.guardInput(context.sessionId, alias);
                    targetResolved = appIdentity(await invoke('resolve', { input: alias }, lease.signal));
                  }
                  await invoke('activate', { app: targetResolved, inputAction: false }, lease.signal);
                  enteredAny = true;
                  const dur = Math.round(performance.now() - stepStarted);
                  executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                  emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, targetResolved.bundleId ? `bundle:${targetResolved.bundleId}` : targetResolved.name);
                  ledgerMeta.skipParentLedger = true;
                  continue;
                }
                if (step.action === 'window_frame') {
                  const frameArgs: Row = { ...step.validated!, inputAction: false };
                  if (typeof frameArgs.app === 'string' && frameArgs.app) {
                    this.deps.policy.guardInput(context.sessionId, frameArgs.app);
                    const targetResolved = appIdentity(await invoke('resolve', { input: frameArgs.app }, lease.signal));
                    frameArgs.app = targetResolved;
                  }
                  await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
                  await invoke('windowFrame', frameArgs, lease.signal);
                  enteredAny = true;
                  const dur = Math.round(performance.now() - stepStarted);
                  executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                  emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  continue;
                }

                const values = desktopActionValues(step.action, step.validated!, pinned);
                await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
                if (batchConfirmedAtMs !== undefined) {
                  values.confirmedByUser = true;
                  values.confirmedAtMs = batchConfirmedAtMs;
                  values.restoreTargetFocus = true;
                } else if (this.deps.shouldRestoreTargetFocus?.(context.sessionId)) {
                  values.restoreTargetFocus = true;
                  values.steerAtMs = Date.now();
                }
                if (step.action === 'desktop_click' && typeof values.x === 'number' && typeof values.y === 'number') {
                  this.deps.onPointerActivity?.({
                    kind: 'click',
                    point: { x: values.x, y: values.y },
                    button: (values.mouse_button as 'left' | 'right' | 'middle' | undefined) ?? 'left',
                    space: pointerSpace,
                  });
                } else if (step.action === 'desktop_move' && typeof values.x === 'number' && typeof values.y === 'number') {
                  this.deps.onPointerActivity?.({
                    kind: 'move',
                    point: { x: values.x, y: values.y },
                    space: pointerSpace,
                  });
                }
                if (step.action === 'desktop_click' || step.action === 'desktop_move') {
                  values.pointerSpeed = this.deps.policy.pointerSpeed();
                }
                if (step.action === 'desktop_type_text' || step.action === 'desktop_press_key' || step.action === 'desktop_paste') {
                  if (pinned.secureInputActive) {
                    ledgerMeta.sensitiveElement = true;
                    throw new Error(SECURE_INPUT_BLOCK_ERROR);
                  }
                }
                if (step.action === 'desktop_type_text') {
                  values.textEventDelayMs = this.deps.policy.textEventDelayMs();
                  values.preventDoubleSpacePeriod = true;
                }
                if (step.action === 'desktop_press_key') {
                  const symbolic = isSymbolicHotkeyChord(String(step.validated!.key));
                  if (symbolic.symbolic) {
                    if (!this.deps.policy.symbolicHotkeysEnabled()) {
                      throw new Error(`System symbolic hotkey '${String(step.validated!.key)}' (${symbolic.description}) is blocked by default for safety. Enable symbolic hotkeys in Computer Use policy before using OS-level shortcuts.`);
                    }
                    if (owner.desktopDrag?.dragging) {
                      throw new Error(`Cannot trigger system symbolic hotkey '${String(step.validated!.key)}' while a mouse button is held down; release the drag first.`);
                    }
                    values.allowSymbolicHotkeys = true;
                  }
                }
                enteredAny = true;
                try {
                  const desktopActionArgs = values.pointerBackend ? values : { ...values, pointerBackend: 'auto' };
                  const res = await invoke('desktopAction', desktopActionArgs, lease.signal);
                  const dur = Math.round(performance.now() - stepStarted);
                  executed.push({
                    index: i,
                    action: step.action,
                    status: 'completed',
                    summary: summarized.summary,
                    ...(summarized.redactedInput ? { redactedInput: true } : {}),
                    durationMs: dur,
                  });
                  emitStepLedger(step.action, i, 'completed', dur, summarized.summary, summarized.redactedInput, appSelector);
                  ledgerMeta.skipParentLedger = true;

                  const afterInterrupt = checkMidBatchInterrupt();
                  if (afterInterrupt && i < steps.length - 1) {
                    stopReason = afterInterrupt.stopReason;
                    stoppedAtIndex = i;
                    extraNotice = afterInterrupt.notice;
                    break;
                  }
                  if (stopOnFocusChange && res && typeof res === 'object') {
                    const row = res as Row;
                    const reportedApp = row.app && typeof row.app === 'object' ? appIdentity(row.app) : undefined;
                    const changed = row.focusChanged === true || row.windowChanged === true
                      || (reportedApp !== undefined && !sameApp(reportedApp, targetApp));
                    if (changed && i < steps.length - 1) {
                      stopReason = 'focus_changed';
                      stoppedAtIndex = i;
                      extraNotice = 'Foreground focus changed mid-batch; remaining steps were skipped.';
                      break;
                    }
                  }
                  if (isRiskyKeyStep(step.action, step.validated!) && i < steps.length - 1) {
                    stopReason = 'risky_boundary';
                    stoppedAtIndex = i;
                    extraNotice = `Stopped after risky submit/dialog key (${String(step.validated!.key)}) before subsequent steps.`;
                    break;
                  }
                } catch (stepErr) {
                  const dur = Math.round(performance.now() - stepStarted);
                  const afterInterrupt = checkMidBatchInterrupt();
                  if (afterInterrupt) {
                    stopReason = afterInterrupt.stopReason;
                    stoppedAtIndex = i;
                    extraNotice = afterInterrupt.notice;
                    executed.push({ index: i, action: step.action, status: 'stopped', summary: summarized.summary, durationMs: dur, stopReason });
                    emitStepLedger(step.action, i, stopReason === 'yield_paused' ? 'paused' : 'cancelled', dur, summarized.summary, summarized.redactedInput, appSelector);
                    ledgerMeta.skipParentLedger = true;
                    break;
                  }
                  stopReason = 'error';
                  stoppedAtIndex = i;
                  extraNotice = stepErr instanceof Error ? stepErr.message : String(stepErr);
                  executed.push({ index: i, action: step.action, status: 'error', summary: summarized.summary, durationMs: dur, stopReason });
                  emitStepLedger(step.action, i, 'error', dur, summarized.summary, summarized.redactedInput, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  owner.desktop = undefined;
                  break;
                }
              }

              const completedCount = executed.filter(s => s.status === 'completed').length;
              const header = formatBatchHeader(completedCount, steps.length, stopReason, stoppedAtIndex, executed, extraNotice, displayChanged);
              const canObserve = observeAfter
                && stopReason !== 'esc_stopped'
                && stopReason !== 'yield_paused'
                && stopReason !== 'cancelled'
                && stopReason !== 'refusal'
                && !owner.desktopClosed;
              if (!canObserve) {
                return {
                  content: [{ type: 'text', text: header }],
                  structuredContent: {
                    batchId,
                    mode,
                    completedCount,
                    totalCount: steps.length,
                    ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}),
                    stopReason,
                    executed,
                  },
                };
              }

              if (!nativeBatchObservation && completedCount > 0 && stopReason === 'completed') {
                await abortableSleep(POST_ACTION_SETTLE_MS, lease.signal);
                check();
              }
              const postDesktopArgs: Row = {
                ...(imageDetail !== 'standard' ? { imageDetail } : {}),
                captureFps: this.deps.policy.get().companionCaptureFps,
                includeCursor,
              };
              const postState = desktopSnapshot(nativeBatchObservation ?? await invoke('desktopState', postDesktopArgs, lease.signal));
              const postPrivacy = postState.app
                ? evaluatePrivacyProtection({ ...postState.app, windowTitle: postState.windowTitle ?? postState.app.windowTitle })
                : undefined;
              const sameFocus = postState.app !== null && sameApp(postState.app, targetApp);
              const canSyncSnapshot = !postState.secureDesktopActive && !postPrivacy && (sameFocus || (isCompanion && postState.app !== null));
              const image = postState.screenshot.bounds ?? postState.virtualBounds;
              const mapping = {
                screenshotPixelWidth: postState.screenshot.width,
                screenshotPixelHeight: postState.screenshot.height,
                screenshotScreenX: image.x,
                screenshotScreenY: image.y,
                screenshotScreenWidth: image.width,
                screenshotScreenHeight: image.height,
              };
              const observation = {
                imageDetail,
                scaleX: image.width / postState.screenshot.width,
                scaleY: image.height / postState.screenshot.height,
              };
              const shotPath = this.persistScreenshotIfNeeded(context.sessionId, postState.screenshot.data, postState.screenshot.mimeType);
              if (canSyncSnapshot) {
                owner.desktop = {
                  turnId,
                  app: postState.app,
                  screenshot: {
                    width: postState.screenshot.width,
                    height: postState.screenshot.height,
                    ...(postState.screenshot.bounds ? { bounds: postState.screenshot.bounds } : {}),
                  },
                  virtualBounds: postState.virtualBounds,
                  source: { width: postState.sourceWidth, height: postState.sourceHeight },
                  ...(postState.secureInputActive !== undefined ? { secureInputActive: postState.secureInputActive } : {}),
                  ...(postState.activeDisplayId !== undefined ? { activeDisplayId: postState.activeDisplayId } : {}),
                  ...(postState.pointerDisplayId !== undefined ? { pointerDisplayId: postState.pointerDisplayId } : {}),
                  capturedAtMs: Date.now(),
                };
                owner.lastCaptureKind = 'desktop';
                if (postState.app) {
                  owner.lastFocusedAppSelector = postState.app.bundleId ? `bundle:${postState.app.bundleId}` : postState.app.name;
                }
              } else {
                owner.desktop = undefined;
              }
              const fingerprint = buildFrameFingerprint({
                jpegBase64: postState.screenshot.data,
                width: postState.screenshot.width,
                height: postState.screenshot.height,
                bounds: image,
                lumaGrid: postState.screenshot.lumaGrid,
              });
              const gate = evaluateFrameGate({
                previous: owner.desktopFrameGate,
                current: fingerprint,
                turnId,
                forceScreenshot: imageDetail === 'original',
              });
              owner.desktopFrameGate = gate.nextState;
              const visionFallback = modelCaps?.supportsVision === false;
              const omitImage = gate.skipImage || visionFallback || Boolean(postPrivacy) || postState.secureDesktopActive === true;
              const focusNote = sameFocus
                ? ''
                : canSyncSnapshot && postState.app
                  ? `\nForeground switched to ${postState.app.name}; desktop observation synced.`
                  : '\nForeground application changed after batch; call get_desktop_screenshot before further desktop input.';
              const pointerNote = !omitImage && postState.pointer && postState.pointer.pixelX !== undefined && postState.pointer.pixelY !== undefined
                ? `\nMouse cursor is at screenshot pixel (${postState.pointer.pixelX}, ${postState.pointer.pixelY})${postState.pointer.composited ? ' (rendered on image)' : ''}.`
                : '';
              let batchAxNotice = '';
              let batchAxPayload: Row | undefined;
              if ((visionFallback || args.include_ax_tree === true) && postState.app?.pid && process.platform === 'darwin') {
                try {
                  const rawAx = await invoke('axState', { pid: postState.app.pid });
                  if (rawAx && typeof rawAx === 'object' && !Array.isArray(rawAx)) {
                    batchAxPayload = rawAx as Row;
                    const elements = Array.isArray(batchAxPayload.elements) ? batchAxPayload.elements as Row[] : [];
                    const topLines = elements.slice(0, 60).map(el => `[${String(el.ref ?? el.index ?? '')}] ${String(el.role ?? '')} ${String(el.title ?? el.label ?? el.value ?? '')}`.trim()).join('\n');
                    batchAxNotice = `\n[ax_state rev=${String(batchAxPayload.axRevision ?? 0)} nodes=${elements.length}]\n${topLines}`;
                  }
                } catch { /* non-fatal when helper lacks axState */ }
              }
              const textBody = `${header}${thumbnailOrder(postState.thumbnailDisplays)}${focusNote}${pointerNote}${batchAxNotice}${this.savedImageNotice(shotPath, 'leading')}`;
              return {
                content: omitImage
                  ? [{ type: 'text', text: textBody }]
                  : [{ type: 'text', text: textBody }, { type: 'image', data: postState.screenshot.data, mimeType: postState.screenshot.mimeType }],
                structuredContent: {
                  batchId,
                  mode,
                  completedCount,
                  totalCount: steps.length,
                  ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}),
                  stopReason,
                  executed,
                  focusChangedAfterBatch: !sameFocus,
                  desktopSynced: canSyncSnapshot,
                  ...(shotPath ? { path: shotPath } : {}),
                  mimeType: postState.screenshot.mimeType,
                  saved: Boolean(shotPath),
                  ...(postState.pointer ? { pointer: postState.pointer } : {}),
                  ...(batchAxPayload ? { axState: batchAxPayload } : {}),
                  ...(omitImage ? { imageOmitted: true } : {}),
                },
                _meta: {
                  klaus: {
                    computerUse: {
                      app: postState.app,
                      screenshotMode: 'desktop',
                      displayCount: postState.displays.length,
                      mapping,
                      observation,
                      batch: { batchId, completedCount, totalCount: steps.length, stopReason, ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}) },
                      frameGate: {
                        skipped: gate.skipImage,
                        reason: gate.reason,
                        diffRatio: gate.diffRatio,
                        consecutiveSkipped: gate.consecutiveSkipped,
                      },
                    },
                  },
                },
              };
            });
            this.tail = operation.catch(() => {});
            return await operation;
          } finally {
            clearBatchSteerAbort();
            this.deps.policy.release(lease);
          }
        }

        // mode === 'ax'
        const input = string(args.app, 'app').trim();
        this.deps.policy.guardInput(context.sessionId, input);
        const epoch = this.deps.beginOperation?.(context.sessionId);
        const resolved = appIdentity(await invoke('resolve', { input }));
        const lease = await this.deps.policy.approve(resolved, { ...context, toolName: name, signal: controller.signal });
        const executed: BatchStepSummary[] = [];
        let stopReason: BatchStopReason = 'completed';
        let stoppedAtIndex: number | undefined;
        let extraNotice: string | undefined;
        let enteredAny = false;
        try {
          const check = () => { current(); this.deps.policy.assertCurrent(lease); };
          const native = async (method: NativeRequest['method'], values: Row) => { check(); const result = await invoke(method, values, lease.signal); check(); return result; };
          const previous = this.tail;
          const operation = previous.catch(() => {}).then(async (): Promise<ComputerUseResult> => {
            check();
            await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
            const exact = owner.states.get(keyOf(resolved));
            const cached = exact?.turnId === turnId ? exact : [...owner.states.values()].find(
              entry => entry.turnId === turnId && sameApp(entry.snapshot.app, resolved),
            );
            if (!cached || cached.turnId !== turnId) {
              throw new Error(`Call get_app_state for ${input} in this assistant turn before sending input`);
            }
            const axSpace = this.deps.screenGuideCoordinateSpace ?? 'logical';
            let axBatchConfirmedAtMs: number | undefined;
            if (this.deps.requestInPlaceConfirm) {
              // Pre-flight every batch step before activating or sending any input,
              // ensuring a denied high-risk step blocks the entire batch cleanly.
              for (let idx = 0; idx < steps.length; idx++) {
                const candidate = steps[idx]!;
                if (candidate.action === 'wait' || !candidate.validated) continue;
                const candAction = candidate.validated;
                const candElement = candAction.element_index
                  ? cached.snapshot.elements.find(el => el.index === candAction.element_index)
                  : undefined;
                const stepRisk = classifyHighRiskAction({
                  action: candidate.action,
                  element: candElement,
                  key: typeof candAction.key === 'string' ? candAction.key : undefined,
                  confirmReason: typeof candAction.confirm_reason === 'string' ? candAction.confirm_reason : undefined,
                });
                if (!stepRisk.highRisk) continue;
                const targetPoint = candElement?.bounds
                  ? { x: candElement.bounds.x + candElement.bounds.width / 2, y: candElement.bounds.y + candElement.bounds.height / 2, space: axSpace }
                  : typeof candAction.x === 'number' && typeof candAction.y === 'number'
                    ? { ...coordinates(cached.snapshot, candAction.x, candAction.y), space: axSpace }
                    : { x: cached.snapshot.bounds.x + cached.snapshot.bounds.width / 2, y: cached.snapshot.bounds.y + cached.snapshot.bounds.height / 2, space: axSpace };
                const decision = await this.deps.requestInPlaceConfirm({
                  sessionId: context.sessionId,
                  turnId,
                  actionLabel: stepRisk.actionLabel,
                  reason: stepRisk.reason,
                  riskCategory: stepRisk.category,
                  targetPoint,
                  ...(candElement?.bounds ? { targetBounds: candElement.bounds } : {}),
                  signal: lease.signal,
                });
                if (decision.decision !== 'allow') {
                  throw new Error(`In-place confirmation denied (${decision.method}) for batch step [${idx}] ${candidate.action}: ${stepRisk.reason}. No input was sent. This local review did not trigger a system authorization dialog.`);
                }
                axBatchConfirmedAtMs = Date.now();
                owner.confirmedCommandCount = (owner.confirmedCommandCount ?? 0) + 1;
              }
              if (axBatchConfirmedAtMs !== undefined) {
                check();
                await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
              }
            }
            const activateResult = await native('activate', {
              app: resolved,
              inputAction: true,
              windowId: cached.snapshot.windowId,
              ...(axBatchConfirmedAtMs !== undefined ? { confirmedByUser: true, confirmedAtMs: axBatchConfirmedAtMs } : {}),
            });
            if (object(activateResult).autoUnlocked === true) this.deps.onAutoUnlocked?.(context.sessionId, turnId);
            const active = appIdentity(activateResult);
            if (!sameApp(resolved, active)) throw new Error('Computer Use activated application identity changed');
            const appSelector = active.bundleId ? `bundle:${active.bundleId}` : active.name;

            for (let i = 0; i < steps.length; i++) {
              const step = steps[i]!;
              const interrupt = checkMidBatchInterrupt();
              if (interrupt) {
                if (!enteredAny) throw new Error(interrupt.notice);
                stopReason = interrupt.stopReason;
                stoppedAtIndex = i;
                extraNotice = interrupt.notice;
                break;
              }
              try {
                this.deps.policy.assertCurrent(lease);
                await this.deps.guardInteraction?.(context.sessionId, lease.signal);
              } catch (guardErr) {
                if (!enteredAny) throw guardErr;
                stopReason = lease.signal.aborted ? 'cancelled' : 'error';
                stoppedAtIndex = i;
                extraNotice = guardErr instanceof Error ? guardErr.message : String(guardErr);
                break;
              }

              const stepStarted = performance.now();
              if (step.action === 'wait') {
                const summarized = summarizeBatchStepPayload(step.action, step.raw, false);
                try {
                  await abortableSleep(step.waitMs!, AbortSignal.any([lease.signal, batchWaitSignal]));
                } catch {
                  const afterInterrupt = checkMidBatchInterrupt();
                  stopReason = afterInterrupt?.stopReason ?? 'cancelled';
                  stoppedAtIndex = i;
                  extraNotice = afterInterrupt?.notice ?? 'Wait step interrupted.';
                  executed.push({
                    index: i,
                    action: step.action,
                    status: 'stopped',
                    summary: summarized.summary,
                    durationMs: Math.round(performance.now() - stepStarted),
                    stopReason,
                  });
                  emitStepLedger(step.action, i, stopReason === 'yield_paused' ? 'paused' : 'cancelled', performance.now() - stepStarted, summarized.summary, false, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  break;
                }
                const dur = Math.round(performance.now() - stepStarted);
                executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                ledgerMeta.skipParentLedger = true;
                continue;
              }
              if (step.action === 'focus_app') {
                const summarized = summarizeBatchStepPayload(step.action, step.raw, false);
                const targetInput = string(step.validated!.app, 'app');
                this.deps.policy.guardInput(context.sessionId, targetInput);
                await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
                const targetResolved = appIdentity(await invoke('resolve', { input: targetInput }, lease.signal));
                await invoke('activate', { app: targetResolved, inputAction: false }, lease.signal);
                enteredAny = true;
                const dur = Math.round(performance.now() - stepStarted);
                executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                ledgerMeta.skipParentLedger = true;
                continue;
              }
              if (step.action === 'window_frame') {
                const summarized = summarizeBatchStepPayload(step.action, step.raw, false);
                const frameArgs: Row = { ...step.validated!, app: active, windowId: cached.snapshot.windowId, inputAction: false };
                await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
                await invoke('windowFrame', frameArgs, lease.signal);
                enteredAny = true;
                const dur = Math.round(performance.now() - stepStarted);
                executed.push({ index: i, action: step.action, status: 'completed', summary: summarized.summary, durationMs: dur });
                emitStepLedger(step.action, i, 'completed', dur, summarized.summary, false, appSelector);
                ledgerMeta.skipParentLedger = true;
                continue;
              }

              const stepAction = step.validated!;
              const values: Row = {
                ...stepAction,
                app: active,
                windowId: cached.snapshot.windowId,
                windowBounds: cached.snapshot.bounds,
              };
              let sensitive = false;
              let elementLabel: string | undefined;
              let clickedElement: Element | undefined;
              if (stepAction.element_index) {
                const element = cached.snapshot.elements.find(el => el.index === stepAction.element_index);
                if (!element) {
                  if (!enteredAny) throw new Error(`Unknown element_index: ${String(stepAction.element_index)}`);
                  stopReason = 'error';
                  stoppedAtIndex = i;
                  extraNotice = `Unknown element_index: ${String(stepAction.element_index)}`;
                  executed.push({ index: i, action: step.action, status: 'error', summary: `element:#${String(stepAction.element_index)}`, durationMs: 0, stopReason });
                  emitStepLedger(step.action, i, 'error', 0, `element:#${String(stepAction.element_index)}`, false, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  break;
                }
                values.element = element;
                clickedElement = element;
                sensitive = isSensitiveTargetElement(element);
                elementLabel = element.name || element.title || element.label || `element:#${element.index}`;
              } else if (step.action === 'click' || (step.action === 'scroll' && !stepAction.element_index)) {
                values.point = coordinates(cached.snapshot, stepAction.x, stepAction.y);
              }
              if (step.action === 'drag') {
                values.from = coordinates(cached.snapshot, stepAction.from_x, stepAction.from_y);
                values.to = coordinates(cached.snapshot, stepAction.to_x, stepAction.to_y);
              }
              if (step.action === 'click' || step.action === 'drag') values.pointerSpeed = this.deps.policy.pointerSpeed();
              if (step.action === 'press_key' || step.action === 'type_text' || step.action === 'paste') {
                const focused = cached.snapshot.elements.find(el => el.focused);
                values.focusedElement = focused;
                if (isSensitiveTargetElement(focused)) sensitive = true;
                if (cached.snapshot.secureInputActive) {
                  sensitive = true;
                  throw new Error(SECURE_INPUT_BLOCK_ERROR);
                }
              }
              if (step.action === 'type_text') {
                values.textEventDelayMs = this.deps.policy.textEventDelayMs();
                values.preventDoubleSpacePeriod = true;
              }
              if (step.action === 'press_key') {
                const symbolic = isSymbolicHotkeyChord(String(stepAction.key));
                if (symbolic.symbolic) {
                  if (!this.deps.policy.symbolicHotkeysEnabled()) {
                    throw new Error(`System symbolic hotkey '${String(stepAction.key)}' (${symbolic.description}) is blocked by default for safety. Enable symbolic hotkeys in Computer Use policy before using OS-level shortcuts.`);
                  }
                  values.allowSymbolicHotkeys = true;
                }
              }
              const summarized = summarizeBatchStepPayload(step.action, step.raw, sensitive, elementLabel);
              await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal);
              if (axBatchConfirmedAtMs !== undefined) {
                values.confirmedByUser = true;
                values.confirmedAtMs = axBatchConfirmedAtMs;
                values.restoreTargetFocus = true;
              }
              if (step.action === 'click') {
                const pt = clickedElement?.bounds
                  ? { x: clickedElement.bounds.x + clickedElement.bounds.width / 2, y: clickedElement.bounds.y + clickedElement.bounds.height / 2 }
                  : (values.point as { x: number; y: number } | undefined);
                if (pt) {
                  this.deps.onPointerActivity?.({
                    kind: 'click',
                    point: pt,
                    button: (values.mouse_button as 'left' | 'right' | 'middle' | undefined) ?? 'left',
                    space: axSpace,
                  });
                }
              }
              enteredAny = true;
              try {
                const actionResult = await invoke('action', values, lease.signal);
                const dur = Math.round(performance.now() - stepStarted);
                const resultObj = actionResult && typeof actionResult === 'object' ? (actionResult as Row) : {};
                if (resultObj.autoUnlocked === true) this.deps.onAutoUnlocked?.(context.sessionId, turnId);
                executed.push({
                  index: i,
                  action: step.action,
                  status: 'completed',
                  summary: summarized.summary,
                  ...(summarized.redactedInput ? { redactedInput: true } : {}),
                  durationMs: dur,
                });
                emitStepLedger(step.action, i, 'completed', dur, summarized.summary, summarized.redactedInput, appSelector);
                ledgerMeta.skipParentLedger = true;

                const afterInterrupt = checkMidBatchInterrupt();
                if (afterInterrupt && i < steps.length - 1) {
                  stopReason = afterInterrupt.stopReason;
                  stoppedAtIndex = i;
                  extraNotice = afterInterrupt.notice;
                  break;
                }
                if (stopOnFocusChange) {
                  const reportedApp = resultObj.activeApp && typeof resultObj.activeApp === 'object'
                    ? appIdentity(resultObj.activeApp)
                    : resultObj.app && typeof resultObj.app === 'object'
                      ? appIdentity(resultObj.app)
                      : undefined;
                  const windowChanged = resultObj.windowChanged === true
                    || (typeof resultObj.windowId === 'number' && resultObj.windowId !== cached.snapshot.windowId);
                  const focusChanged = resultObj.focusChanged === true
                    || windowChanged
                    || (reportedApp !== undefined && !sameApp(reportedApp, active));
                  if (focusChanged && i < steps.length - 1) {
                    stopReason = 'focus_changed';
                    stoppedAtIndex = i;
                    extraNotice = 'Window or foreground focus changed mid-batch; remaining steps were skipped.';
                    break;
                  }
                }
                const riskyBoundary = isRiskyKeyStep(step.action, stepAction)
                  || (step.action === 'click' && isRiskySubmitElement(clickedElement));
                if (riskyBoundary && i < steps.length - 1) {
                  stopReason = 'risky_boundary';
                  stoppedAtIndex = i;
                  extraNotice = `Stopped after risky submit/dialog boundary (${summarized.summary}) before subsequent steps.`;
                  break;
                }
              } catch (stepErr) {
                const dur = Math.round(performance.now() - stepStarted);
                const afterInterrupt = checkMidBatchInterrupt();
                if (afterInterrupt) {
                  stopReason = afterInterrupt.stopReason;
                  stoppedAtIndex = i;
                  extraNotice = afterInterrupt.notice;
                  executed.push({ index: i, action: step.action, status: 'stopped', summary: summarized.summary, durationMs: dur, stopReason });
                  emitStepLedger(step.action, i, stopReason === 'yield_paused' ? 'paused' : 'cancelled', dur, summarized.summary, summarized.redactedInput, appSelector);
                  ledgerMeta.skipParentLedger = true;
                  break;
                }
                stopReason = 'error';
                stoppedAtIndex = i;
                extraNotice = stepErr instanceof Error ? stepErr.message : String(stepErr);
                executed.push({ index: i, action: step.action, status: 'error', summary: summarized.summary, durationMs: dur, stopReason });
                emitStepLedger(step.action, i, 'error', dur, summarized.summary, summarized.redactedInput, appSelector);
                ledgerMeta.skipParentLedger = true;
                for (const [k, entry] of owner.states) {
                  if (entry.turnId === turnId && (k === keyOf(resolved) || sameApp(entry.snapshot.app, resolved))) owner.states.delete(k);
                }
                break;
              }
            }

            const completedCount = executed.filter(s => s.status === 'completed').length;
            const header = formatBatchHeader(completedCount, steps.length, stopReason, stoppedAtIndex, executed, extraNotice);
            const canObserve = observeAfter
              && stopReason !== 'esc_stopped'
              && stopReason !== 'yield_paused'
              && stopReason !== 'cancelled'
              && stopReason !== 'refusal';
            if (!canObserve) {
              return {
                content: [{ type: 'text', text: header }],
                structuredContent: {
                  batchId,
                  mode,
                  completedCount,
                  totalCount: steps.length,
                  ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}),
                  stopReason,
                  executed,
                },
              };
            }

            const postState = snapshot(await native('state', {
              app: active,
              ...(imageDetail !== 'standard' ? { imageDetail } : {}),
            }), active);
            const image = postState.screenshot.bounds ?? postState.bounds;
            const mapping = {
              screenshotPixelWidth: postState.screenshot.width,
              screenshotPixelHeight: postState.screenshot.height,
              screenshotScreenX: image.x,
              screenshotScreenY: image.y,
              screenshotScreenWidth: image.width,
              screenshotScreenHeight: image.height,
            };
            const observation = {
              imageDetail,
              scaleX: image.width / postState.screenshot.width,
              scaleY: image.height / postState.screenshot.height,
            };
            await this.deps.approvedWindow?.(context.sessionId, epoch, { app: postState.app, windowId: postState.windowId, mapping }, lease.signal); check();
            const shotPath = this.persistScreenshotIfNeeded(context.sessionId, postState.screenshot.data, postState.screenshot.mimeType);
            check();
            for (const [k, entry] of owner.states) {
              if (sameApp(entry.snapshot.app, postState.app)) owner.states.delete(k);
            }
            const stateKey = keyOf(postState.app);
            owner.states.set(stateKey, { turnId, snapshot: { ...postState, screenshot: { ...postState.screenshot, data: '' } } });
            owner.lastAppKey = stateKey;
            owner.lastCaptureKind = 'app';
            const fingerprint = buildFrameFingerprint({
              jpegBase64: postState.screenshot.data,
              width: postState.screenshot.width,
              height: postState.screenshot.height,
              bounds: image,
              windowId: postState.windowId,
              lumaGrid: postState.screenshot.lumaGrid,
            });
            const gate = evaluateFrameGate({
              previous: owner.appFrameGates.get(stateKey),
              current: fingerprint,
              turnId,
              forceScreenshot: imageDetail === 'original',
            });
            owner.appFrameGates.set(stateKey, gate.nextState);
            const visionFallback = modelCaps?.supportsVision === false;
            const omitImage = gate.skipImage || visionFallback;
            const observationText = `${header}${this.savedImageNotice(shotPath, 'leading')}\n${stateText(postState, cached.snapshot, { imageOmitted: omitImage })}`;
            return {
              content: omitImage
                ? [{ type: 'text', text: observationText }]
                : [{ type: 'text', text: observationText }, { type: 'image', data: postState.screenshot.data, mimeType: postState.screenshot.mimeType }],
              structuredContent: {
                batchId,
                mode,
                completedCount,
                totalCount: steps.length,
                ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}),
                stopReason,
                executed,
                ...(shotPath ? { path: shotPath } : {}),
                mimeType: postState.screenshot.mimeType,
                saved: Boolean(shotPath),
                ...(omitImage ? { imageOmitted: true } : {}),
              },
              _meta: {
                klaus: {
                  computerUse: {
                    app: postState.app,
                    windowId: postState.windowId,
                    screenshotMode: 'alwaysInclude',
                    elementCount: postState.elements.length,
                    mapping,
                    observation,
                    batch: { batchId, completedCount, totalCount: steps.length, stopReason, ...(stoppedAtIndex !== undefined ? { stoppedAtIndex } : {}) },
                    frameGate: {
                      skipped: gate.skipImage,
                      reason: gate.reason,
                      diffRatio: gate.diffRatio,
                      consecutiveSkipped: gate.consecutiveSkipped,
                    },
                  },
                },
              },
            };
          });
          this.tail = operation.catch(() => {});
          return await operation;
        } finally {
          clearBatchSteerAbort();
          this.deps.policy.release(lease);
        }
      }
      if (name === 'list_apps') {
        if (restricted) {
          const scope = this.deps.policy.taskScope(context.sessionId)!;
          const apps = [];
          for (const selector of scope.apps) {
            current();
            const app = appIdentity(await invoke('resolve', { input: selector.slice(selector.startsWith('bundle:') ? 7 : 5) }));
            this.deps.policy.guardResolvedApp(context.sessionId, app); current();
            apps.push(`${app.name} (${app.path})`);
          }
          return text(apps.join('\n'));
        }
        const settings = this.deps.policy.sessionSettings(context.sessionId);
        if (!settings.enabled || !settings.availableOnThisPlatform) throw new Error('Computer Use is unavailable or disabled');
        const result = object(await invoke('listApps', {}));
        if (!Array.isArray(result.apps) || result.apps.length > 80) throw new Error('Computer Use app list is invalid');
        // System UI, authentication surfaces, password managers, and terminals are never offered as targets.
        const visible = result.apps.filter(item => {
          const row = object(item);
          const bundleId = typeof row.bundleId === 'string' ? row.bundleId : undefined;
          const nameValue = typeof row.name === 'string' ? row.name : undefined;
          const pathValue = typeof row.path === 'string' ? row.path : undefined;
          if (bundleId && computerUseSafetyForbidden({ input: bundleId, bundleId })) return false;
          if (evaluatePrivacyProtection({
            input: bundleId ?? nameValue ?? pathValue ?? '',
            name: nameValue,
            bundleId,
            path: pathValue,
          })) return false;
          return true;
        });
          return text(visible.map(item => {
          const app = object(item); return `${string(app.name, 'app name')} (${string(app.path, 'app path')})${app.running === true ? ' [running]' : ''}${typeof app.bundleId === 'string' && app.bundleId ? `, bundle ID ${string(app.bundleId, 'bundle identifier')}` : ''}${typeof app.pid === 'number' ? `, pid ${number(app.pid, 'pid', 1, 0x7fffffff, true)}` : ''}${typeof app.lastUsed === 'string' ? `, last used ${string(app.lastUsed, 'last used', 128)}` : ''}${typeof app.useCount === 'number' ? `, uses ${number(app.useCount, 'use count', 0, Number.MAX_SAFE_INTEGER, true)}` : ''}`;
        }).join('\n') || 'No applications are available.');
      }
      if (name === 'open_url') {
        const rawUrl = string(args.url, 'url', 4096).trim();
        let parsed: URL;
        try {
          parsed = new URL(rawUrl);
        } catch {
          throw new Error(`Invalid URL: ${rawUrl}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error(`Unsupported URL protocol "${parsed.protocol}": only http and https URLs are allowed`);
        }
        const settings = this.deps.policy.sessionSettings(context.sessionId);
        if ((!settings.enabled && !settings.companionEnabled) || !settings.availableOnThisPlatform) {
          throw new Error('Computer Use is unavailable or disabled');
        }
        if (restricted) throw new Error('Friend tasks cannot open arbitrary URLs');
        const safeUrl = parsed.toString();
        if (!this.deps.openUrl) {
          throw new Error('External URL opener is unavailable on this host');
        }
        const done = this.deps.onActionStarted?.(context.sessionId, false);
        try {
          await this.deps.openUrl(safeUrl);
          owner.desktop = undefined;
          owner.pendingPreFrame = undefined;
        } finally { done?.(); }
        ledgerMeta.targetSummary = `open_url ${safeUrl.slice(0, 100)}`;
        return {
          content: [{ type: 'text', text: `Opened ${safeUrl} in the default browser.` }],
          structuredContent: { opened: true, url: safeUrl },
        };
      }
      if (name === 'open_app') {
        const input = string(args.app, 'app').trim();
        if (!input) throw new Error('An application name, bundle ID, or path is required');
        if (args.observe_after !== undefined && typeof args.observe_after !== 'boolean') {
          throw new Error('Invalid open_app observe_after');
        }
        if (args.include_cursor !== undefined && typeof args.include_cursor !== 'boolean') {
          throw new Error('Invalid open_app include_cursor');
        }
        const observeAfter = args.observe_after !== false;
        const includeCursor = args.include_cursor !== false;
        const openImageDetail = args.image_detail === undefined ? 'fast' : parseImageDetail(args.image_detail);
        this.deps.policy.guardInput(context.sessionId, input);
        const epoch = this.deps.beginOperation?.(context.sessionId);
        let resolved: AppIdentity;
        try {
          resolved = appIdentity(await invoke('resolve', { input }));
        } catch (primaryError) {
          const alias = LOCALIZED_APP_ALIASES[input] ?? LOCALIZED_APP_ALIASES[input.replace(/[。！!.,]+$/u, '').trim()];
          if (!alias || alias.toLowerCase() === input.toLowerCase()) throw primaryError;
          this.deps.policy.guardInput(context.sessionId, alias);
          resolved = appIdentity(await invoke('resolve', { input: alias }));
        }
        const lease = await this.deps.policy.approve(resolved, { ...context, toolName: name, signal: controller.signal });
        try {
          const check = () => { current(); this.deps.policy.assertCurrent(lease); };
          const previous = this.tail;
          const operation = previous.catch(() => {}).then(async () => {
            check();
            await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
            const freshCachedFg = this.cachedForeground && (Date.now() - this.cachedForeground.atMs) <= 5000
              ? this.cachedForeground
              : undefined;
            const prevForeground = freshCachedFg ?? await this.captureForegroundContext();
            const previousCandidate = prevForeground
              ? (prevForeground.bundleId ? `bundle:${prevForeground.bundleId}` : prevForeground.appName)
              : (owner.lastFocusedAppSelector ?? this.lastCapturedForegroundSelector);
            const activateResult = await invoke('activate', {
              app: resolved, inputAction: false,
              observeWindow: observeAfter && this.deps.desktopAvailable && !restricted && !owner.desktopClosed,
            }, lease.signal);
            check();
            owner.desktop = undefined;
            owner.pendingPreFrame = undefined;
            if (object(activateResult).autoUnlocked === true) this.deps.onAutoUnlocked?.(context.sessionId, turnId);
            const active = appIdentity(activateResult);
            if (!sameApp(resolved, active)) throw new Error('Computer Use activated application identity changed');
            const nextSelector = active.bundleId ? `bundle:${active.bundleId}` : active.name;
            if (previousCandidate && previousCandidate !== nextSelector) {
              ledgerMeta.previousFocusApp = previousCandidate;
            }
            owner.lastFocusedAppSelector = nextSelector;
            owner.lastAppKey = keyOf(active);
            ledgerMeta.appSelector = nextSelector;
            ledgerMeta.targetSummary = `open ${active.name.slice(0, 80)}`;
            this.deps.diagnostics?.recordForeground({
              appName: active.name,
              ...(active.bundleId ? { bundleId: active.bundleId } : {}),
            });
            const summaryLine = `Opened and focused ${active.name}${active.bundleId ? ` (${active.bundleId})` : ''}.`;
            if (object(activateResult).windowReady === false) {
              return text('Application activated, but no stable window is visible yet. Read fresh desktop state before interacting.');
            }
            if (!observeAfter || !this.deps.desktopAvailable || restricted || owner.desktopClosed) {
              return text(summaryLine);
            }
            await abortableSleep(POST_ACTION_SETTLE_MS, lease.signal);
            check();
            let postState: DesktopSnapshot | undefined;
            try {
              const rawState = await invoke('desktopState', {
                waitTimestampMs: Date.now(),
                requireFreshWindow: true,
                imageDetail: openImageDetail,
                captureFps: this.deps.policy.get().companionCaptureFps,
                includeCursor,
              }, lease.signal);
              check();
              postState = desktopSnapshot(rawState);
            } catch (captureErr) {
              if (lease.signal.aborted || controller.signal.aborted || owner.closing) throw captureErr;
              return text(`${summaryLine} No new screen image was available. Request a fresh desktop screenshot before interacting. Do not repeat the launch.`);
            }
            if (postState.secureDesktopActive) {
              return text(`${summaryLine}\n[security_notice] Secure desktop is active; observation image omitted.`);
            }
            const postPrivacy = postState.app
              ? evaluatePrivacyProtection({ ...postState.app, windowTitle: postState.windowTitle ?? postState.app.windowTitle })
              : undefined;
            if (postPrivacy) {
              return text(`${summaryLine}\n[privacy_notice] ${postPrivacy.reason}`);
            }
            if (postState.app && (!sameApp(active, postState.app) || !this.deps.policy.canShareForeground(postState.app))) {
              return text('The requested application is not available for observation. Check the foreground again before sending input.');
            }
            const observedApp = postState.app ?? active;
            const image = postState.screenshot.bounds ?? postState.virtualBounds;
            const mapping = {
              screenshotPixelWidth: postState.screenshot.width,
              screenshotPixelHeight: postState.screenshot.height,
              screenshotScreenX: image.x,
              screenshotScreenY: image.y,
              screenshotScreenWidth: image.width,
              screenshotScreenHeight: image.height,
            };
            const observation = {
              imageDetail: openImageDetail,
              scaleX: image.width / postState.screenshot.width,
              scaleY: image.height / postState.screenshot.height,
            };
            const shotPath = this.persistScreenshotIfNeeded(context.sessionId, postState.screenshot.data, postState.screenshot.mimeType);
            owner.desktop = {
              turnId,
              app: observedApp,
              screenshot: {
                width: postState.screenshot.width,
                height: postState.screenshot.height,
                ...(postState.screenshot.bounds ? { bounds: postState.screenshot.bounds } : {}),
              },
              virtualBounds: postState.virtualBounds,
              source: { width: postState.sourceWidth, height: postState.sourceHeight },
              ...(postState.secureInputActive !== undefined ? { secureInputActive: postState.secureInputActive } : {}),
              ...(postState.activeDisplayId !== undefined ? { activeDisplayId: postState.activeDisplayId } : {}),
              ...(postState.pointerDisplayId !== undefined ? { pointerDisplayId: postState.pointerDisplayId } : {}),
              capturedAtMs: Date.now(),
            };
            owner.lastCaptureKind = 'desktop';
            const fingerprint = buildFrameFingerprint({
              jpegBase64: postState.screenshot.data,
              width: postState.screenshot.width,
              height: postState.screenshot.height,
              bounds: image,
              lumaGrid: postState.screenshot.lumaGrid,
            });
            owner.desktopFrameGate = evaluateFrameGate({
              previous: owner.desktopFrameGate,
              current: fingerprint,
              turnId,
              forceScreenshot: true,
            }).nextState;
            this.deps.sessionArchive?.recordFrame({
              sessionId: context.sessionId,
              turnId,
              source: 'desktop',
              imageBase64: postState.screenshot.data,
              mimeType: postState.screenshot.mimeType,
              width: postState.screenshot.width,
              height: postState.screenshot.height,
              appName: observedApp.name,
              bundleId: observedApp.bundleId,
              windowTitle: postState.windowTitle ?? observedApp.windowTitle,
              sensitive: postState.secureInputActive === true,
              redactedWindowCount: postState.redactedWindowCount,
            });
            const visionFallback = modelCaps?.supportsVision === false;
            const pointerNote = postState.pointer && postState.pointer.pixelX !== undefined && postState.pointer.pixelY !== undefined
              ? `\nMouse cursor is at screenshot pixel (${postState.pointer.pixelX}, ${postState.pointer.pixelY})${postState.pointer.composited ? ' (rendered on image)' : ''}.`
              : '';
            const bodyText = `${summaryLine} Desktop observation synced (${postState.screenshot.width}x${postState.screenshot.height}); ready for batch_actions or input.${thumbnailOrder(postState.thumbnailDisplays)}${pointerNote}${this.savedImageNotice(shotPath, 'leading')}`;
            return {
              content: visionFallback
                ? [{ type: 'text', text: bodyText }]
                : [{ type: 'text', text: bodyText }, { type: 'image', data: postState.screenshot.data, mimeType: postState.screenshot.mimeType }],
              structuredContent: {
                app: observedApp,
                observed: true,
                desktopSynced: true,
                ...(shotPath ? { path: shotPath } : {}),
                mimeType: postState.screenshot.mimeType,
                saved: Boolean(shotPath),
                ...(postState.pointer ? { pointer: postState.pointer } : {}),
                ...(visionFallback ? { imageOmitted: true } : {}),
              },
              _meta: {
                klaus: {
                  computerUse: {
                    app: observedApp,
                    screenshotMode: 'desktop',
                    displayCount: postState.displays.length,
                    ...(postState.activeDisplayId !== undefined ? { activeDisplayId: postState.activeDisplayId } : {}),
                    ...(postState.pointerDisplayId !== undefined ? { pointerDisplayId: postState.pointerDisplayId } : {}),
                    ...(postState.pointer ? { pointer: postState.pointer } : {}),
                    mapping,
                    observation,
                  },
                },
              },
            };
          });
          this.tail = operation.catch(() => {});
          return await operation;
        } finally {
          this.deps.policy.release(lease);
          void epoch;
        }
      }
      if (args.disable_diff !== undefined && typeof args.disable_diff !== 'boolean') throw new Error('Invalid Computer Use disable_diff');
      if (args.force_screenshot !== undefined && typeof args.force_screenshot !== 'boolean') throw new Error('Invalid Computer Use force_screenshot');
      const input = string(args.app, 'app').trim();
      const action = writes.has(name) ? validateAction(name, args) : undefined;
      this.deps.policy.guardInput(context.sessionId, input);
      const epoch = this.deps.beginOperation?.(context.sessionId);
      const resolved = appIdentity(await invoke('resolve', { input }));
      const lease = await this.deps.policy.approve(resolved, { ...context, toolName: name, signal: controller.signal });
      let enteredAction = false, actionCompleted = false;
      try {
        const check = () => { current(); this.deps.policy.assertCurrent(lease); };
        const native = async (method: NativeRequest['method'], values: Row) => { check(); const result = await invoke(method, values, lease.signal); check(); return result; };
        const previous = this.tail;
        const operation = previous.catch(() => {}).then(async () => {
          check();
          await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
          const exact = owner.states.get(keyOf(resolved));
          const cached = exact?.turnId === turnId ? exact : [...owner.states.values()].find(
            entry => entry.turnId === turnId && sameApp(entry.snapshot.app, resolved),
          );
          if (action && (!cached || cached.turnId !== turnId)) throw new Error(`Call get_app_state for ${input} in this assistant turn before sending input`);
          if (action) {
            await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal); check();
          }
          const activateResult = await native('activate', {
            app: resolved,
            inputAction: !!action,
            ...(action && cached ? { windowId: cached.snapshot.windowId } : {}),
          });
          if (object(activateResult).autoUnlocked === true) this.deps.onAutoUnlocked?.(context.sessionId, turnId);
          const active = appIdentity(activateResult);
          if (!sameApp(resolved, active)) throw new Error('Computer Use activated application identity changed');
          if (action && cached) {
            const values: Row = { ...action, app: active, windowId: cached.snapshot.windowId, windowBounds: cached.snapshot.bounds };
            if (action.element_index) {
              const element = cached.snapshot.elements.find(element => element.index === action.element_index);
              if (!element) throw new Error(`Unknown element_index: ${action.element_index}`);
              values.element = element;
              if (isSensitiveTargetElement(element)) ledgerMeta.sensitiveElement = true;
              ledgerMeta.targetSummary = element.name || element.title || element.label || `element:#${element.index}`;
              if (name === 'perform_secondary_action') {
                const selected = element.actions.find(item => item.raw === action.action || item.description === action.action || actionLabel(item) === action.action);
                if (!selected) throw new Error('The element does not expose that secondary action'); values.action = selected.raw;
              }
            } else if (name === 'click' || (name === 'scroll' && !action.element_index)) values.point = coordinates(cached.snapshot, action.x, action.y);
            if (name === 'drag') { values.from = coordinates(cached.snapshot, action.from_x, action.from_y); values.to = coordinates(cached.snapshot, action.to_x, action.to_y); }
            if (name === 'click' || name === 'drag') values.pointerSpeed = this.deps.policy.pointerSpeed();
            if (name === 'press_key' || name === 'type_text' || name === 'paste') {
              const focused = cached.snapshot.elements.find(element => element.focused);
              values.focusedElement = focused;
              if (isSensitiveTargetElement(focused)) ledgerMeta.sensitiveElement = true;
              if (cached.snapshot.secureInputActive) {
                ledgerMeta.sensitiveElement = true;
                throw new Error(SECURE_INPUT_BLOCK_ERROR);
              }
            }
            if (name === 'type_text') {
              values.textEventDelayMs = this.deps.policy.textEventDelayMs();
              values.preventDoubleSpacePeriod = true;
            }
            if (name === 'press_key') {
              const symbolic = isSymbolicHotkeyChord(String(action.key));
              if (symbolic.symbolic) {
                if (!this.deps.policy.symbolicHotkeysEnabled()) {
                  throw new Error(`System symbolic hotkey '${String(action.key)}' (${symbolic.description}) is blocked by default for safety. Enable symbolic hotkeys in Computer Use policy before using OS-level shortcuts.`);
                }
                values.allowSymbolicHotkeys = true;
              }
            }
            await this.deps.waitIfSoftYielding?.(context.sessionId, lease.signal); check();
            const targetElement = values.element as Element | undefined;
            const axRisk = classifyHighRiskAction({
              action: name,
              element: targetElement,
              key: typeof action.key === 'string' ? action.key : undefined,
              confirmReason: typeof action.confirm_reason === 'string' ? action.confirm_reason : undefined,
            });
            const axSpace = this.deps.screenGuideCoordinateSpace ?? 'logical';
            if (axRisk.highRisk && this.deps.requestInPlaceConfirm) {
              const targetPoint = targetElement?.bounds
                ? { x: targetElement.bounds.x + targetElement.bounds.width / 2, y: targetElement.bounds.y + targetElement.bounds.height / 2, space: axSpace }
                : values.point && typeof (values.point as { x?: number }).x === 'number'
                  ? { ...(values.point as { x: number; y: number }), space: axSpace }
                  : { x: cached.snapshot.bounds.x + cached.snapshot.bounds.width / 2, y: cached.snapshot.bounds.y + cached.snapshot.bounds.height / 2, space: axSpace };
              const decision = await this.deps.requestInPlaceConfirm({
                sessionId: context.sessionId,
                turnId,
                actionLabel: axRisk.actionLabel,
                reason: axRisk.reason,
                riskCategory: axRisk.category,
                targetPoint,
                ...(targetElement?.bounds ? { targetBounds: targetElement.bounds } : {}),
                signal: lease.signal,
              });
              if (decision.decision !== 'allow') {
                throw new Error(`In-place confirmation denied (${decision.method}): ${axRisk.reason}. No input was sent. This local review did not trigger a system authorization dialog.`);
              }
              check();
              await this.deps.guardInteraction?.(context.sessionId, lease.signal); check();
              values.confirmedByUser = true;
              values.confirmedAtMs = Date.now();
              values.restoreTargetFocus = true;
              owner.confirmedCommandCount = (owner.confirmedCommandCount ?? 0) + 1;
            }
            if (name === 'click') {
              const pt = targetElement?.bounds
                ? { x: targetElement.bounds.x + targetElement.bounds.width / 2, y: targetElement.bounds.y + targetElement.bounds.height / 2 }
                : (values.point as { x: number; y: number } | undefined);
              if (pt) {
                this.deps.onPointerActivity?.({
                  kind: 'click',
                  point: pt,
                  button: (values.mouse_button as 'left' | 'right' | 'middle' | undefined) ?? 'left',
                  space: axSpace,
                });
              }
            } else if (name === 'drag' && values.from && values.to) {
              this.deps.onPointerActivity?.({
                kind: 'drag',
                point: values.from as { x: number; y: number },
                to: values.to as { x: number; y: number },
                space: axSpace,
              });
            }
            enteredAction = true;
            const actionResult = await native('action', values);
            if (object(actionResult).autoUnlocked === true) this.deps.onAutoUnlocked?.(context.sessionId, turnId);
            actionCompleted = true;
          }
          const imageDetail = name === 'get_app_state' ? parseImageDetail(args.image_detail) : 'standard';
          const cropRegion = name === 'get_app_state' ? parseCropRegion(args.crop_region) : undefined;
          if (name === 'get_app_state' && args.screen_targets !== undefined && typeof args.screen_targets !== 'boolean') {
            throw new Error('Invalid Computer Use screen_targets');
          }
          let cropFraction: { x: number; y: number; width: number; height: number } | undefined;
          if (cropRegion) {
            const priorForCrop = cached ?? exact ?? [...owner.states.values()].find(entry => sameApp(entry.snapshot.app, resolved));
            if (!priorForCrop) throw new Error('crop_region requires a previous screenshot observation for this app in this session');
            cropFraction = cropFractionFromPrevious(cropRegion, priorForCrop.snapshot.screenshot, priorForCrop.snapshot.bounds);
          }
          const stateArgs: Row = {
            app: active,
            compressAx: true,
            incrementalAx: true,
            ...(imageDetail !== 'standard' ? { imageDetail } : {}),
            ...(cropFraction ? { cropFraction } : {}),
          };
          const state = snapshot(await native('state', stateArgs), active);
          const statePrivacy = evaluatePrivacyProtection({ ...state.app, windowTitle: state.windowTitle ?? state.app.windowTitle });
          if (statePrivacy) throw new Error(statePrivacy.reason);
          const image = state.screenshot.bounds ?? state.bounds;
          const cropOffset = cropRegion
            ? { x: image.x - state.bounds.x, y: image.y - state.bounds.y }
            : undefined;
          const mapping = {
            screenshotPixelWidth: state.screenshot.width,
            screenshotPixelHeight: state.screenshot.height,
            screenshotScreenX: image.x,
            screenshotScreenY: image.y,
            screenshotScreenWidth: image.width,
            screenshotScreenHeight: image.height,
          };
          const observation = {
            imageDetail,
            scaleX: image.width / state.screenshot.width,
            scaleY: image.height / state.screenshot.height,
            ...(cropOffset ? { cropOffset } : {}),
          };
          await this.deps.approvedWindow?.(context.sessionId, epoch, { app: state.app, windowId: state.windowId, mapping }, lease.signal); check();
          // Only dimensions and the element tree are needed for the next action.
          // Retaining base64 captures here would multiply image memory by sessions.
          const path = this.persistScreenshotIfNeeded(context.sessionId, state.screenshot.data, state.screenshot.mimeType);
          check();
          for (const [key, entry] of owner.states) {
            if (sameApp(entry.snapshot.app, state.app)) owner.states.delete(key);
          }
          const stateKey = keyOf(state.app);
          owner.states.set(stateKey, { turnId, snapshot: { ...state, screenshot: { ...state.screenshot, data: '' } } });
          owner.lastAppKey = stateKey;
          owner.lastCaptureKind = 'app';
          if (owner.states.size > 16) owner.states.delete(owner.states.keys().next().value!);
          while ([...this.owners.values()].reduce((total, owner) => total + owner.states.size, 0) > 128) {
            const oldest = [...this.owners.values()].find(value => value.states.size && value !== owner) ?? owner;
            oldest.states.delete(oldest.states.keys().next().value!);
          }
          // Observations diff from the state the model was last shown; the full
          // tree stays available on request, and an action diffs against its own
          // pre-action observation so the effect of the input stays visible.
          const previous = action || args.disable_diff !== true ? cached?.snapshot : undefined;
          const fingerprint = buildFrameFingerprint({
            jpegBase64: state.screenshot.data,
            width: state.screenshot.width,
            height: state.screenshot.height,
            bounds: image,
            windowId: state.windowId,
            lumaGrid: state.screenshot.lumaGrid,
          });
          const gate = evaluateFrameGate({
            previous: owner.appFrameGates.get(stateKey),
            current: fingerprint,
            turnId,
            forceScreenshot: args.force_screenshot === true || Boolean(cropRegion) || imageDetail === 'original',
            disableDiff: args.disable_diff === true,
          });
          owner.appFrameGates.set(stateKey, gate.nextState);
          if (owner.appFrameGates.size > 16) owner.appFrameGates.delete(owner.appFrameGates.keys().next().value!);
          const visionFallback = modelCaps?.supportsVision === false;
          const omitImage = gate.skipImage || visionFallback;
          ledgerMeta.frameSkipped = gate.skipImage;
          const nextSelector = state.app.bundleId ? `bundle:${state.app.bundleId}` : state.app.name;
          if (owner.lastFocusedAppSelector && owner.lastFocusedAppSelector !== nextSelector) {
            ledgerMeta.previousFocusApp = owner.lastFocusedAppSelector;
          }
          owner.lastFocusedAppSelector = nextSelector;
          ledgerMeta.appSelector = nextSelector;
          this.deps.screenGuide?.updateWindowOcclusion?.({
            windowId: state.windowId,
            bundleId: state.app.bundleId,
            pid: state.app.pid,
            bounds: state.bounds,
            coordinateSpace: this.deps.screenGuideCoordinateSpace ?? 'logical',
          });
          this.deps.diagnostics?.recordFrameGate(gate.skipImage);
          this.deps.diagnostics?.recordForeground({
            appName: state.app.name,
            bundleId: state.app.bundleId,
            windowTitle: state.windowTitle ?? state.app.windowTitle,
            pid: state.app.pid,
            windowId: state.windowId,
            bounds: state.bounds,
            secureInputActive: state.secureInputActive === true,
            secureInputPid: state.secureInputPid,
          });
          this.deps.sessionArchive?.recordFrame({
            sessionId: context.sessionId,
            turnId,
            source: 'app',
            imageBase64: state.screenshot.data,
            mimeType: state.screenshot.mimeType,
            width: state.screenshot.width,
            height: state.screenshot.height,
            appName: state.app.name,
            bundleId: state.app.bundleId,
            windowTitle: state.app.windowTitle,
            sensitive: state.secureInputActive === true,
          });
          const guideDismissalRaw = this.deps.screenGuide?.consumeDismissalNotice?.(context.sessionId);
          const guideDismissalPrefix = guideDismissalRaw ? `[screen_guide_dismissed] ${guideDismissalRaw}\n` : '';
          const axMetaParts: string[] = [];
          if (state.axRevision !== undefined) axMetaParts.push(`rev=${state.axRevision}`);
          if (state.axCompression) {
            axMetaParts.push(`nodes=${state.axCompression.compressedNodeCount}/${state.axCompression.rawNodeCount} ratio=${state.axCompression.compressionRatio.toFixed(2)}`);
          }
          if (state.axDiff) {
            axMetaParts.push(`incremental=${state.axDiff.incremental}${state.axDiff.cacheHit ? ' cacheHit=true' : ''} changed=${state.axDiff.changedCount} removed=${state.axDiff.removedCount}`);
          }
          const axMetaPrefix = axMetaParts.length > 0 ? `[ax_state ${axMetaParts.join(' ')}]\n` : '';
          const observationText = `${axMetaPrefix}${this.savedImageNotice(path, 'trailing')}${stateText(state, previous, { imageOmitted: omitImage })}`;
          // First-visit app guidance rides along with the observation text, once
          // per app per session, so the know-how arrives with the first look.
          const guidance = state.app.bundleId !== undefined && !owner.guidesSent.has(state.app.bundleId) ? appGuidanceFor(state.app) : undefined;
          if (guidance !== undefined) owner.guidesSent.add(state.app.bundleId!);
          const rulesPrefix = customRulesPrefixForOwner();
          const notesPrefix = taskNotesPrefixForOwner();
          const guidancePrefix = guidance === undefined ? '' : appGuidancePrefix(guidance);
          const visionPrefix = visionFallback ? VISION_UNAVAILABLE_FALLBACK_NOTICE : '';
          const secureInputPrefix = state.secureInputActive
            ? '[security_notice] macOS Secure Input is active; keyboard input is blocked until Secure Input ends.\n'
            : '';
          let fastTrackResult: AccessibilityScreeningResult | undefined;
          let visualFastTrackResult: VisualScreeningResult | undefined;
          let fastTrackPrefix = '';
          // Vision-capable main models inspect the screenshot directly without
          // synchronously blocking on fastTrack text screening; keep screening
          // active for text-only fallback models or explicit opt-in requests.
          const shouldRunFastTrack =
            name === 'get_app_state'
            && (visionFallback || args.screen_targets === true)
            && Boolean(this.deps.fastTrack?.configuredTarget())
            && state.elements.length > 0
            && !owner.closing
            && !lease.signal.aborted;
          if (shouldRunFastTrack && this.deps.fastTrack) {
            const elementsSummary = state.elements
              .slice(0, 120)
              .map(el => `[${el.index}] ${el.role} ${el.name || el.title || el.label || ''}`.trim())
              .join('\n');
            fastTrackResult = await this.deps.fastTrack.screenAccessibilityTargets({
              appName: state.app.name,
              instruction: visionFallback
                ? 'Identify the primary actionable accessibility elements for text-only screen control or visual guidance.'
                : 'Identify the primary actionable accessibility controls in this window.',
              elementsSummary,
              signal: lease.signal,
            });
            if (fastTrackResult.usedFastTrack && ((fastTrackResult.candidateIndices?.length ?? 0) > 0 || fastTrackResult.guidanceText)) {
              const parts: string[] = [];
              if (fastTrackResult.candidateIndices?.length) {
                parts.push(`candidates=${fastTrackResult.candidateIndices.join(',')}`);
              }
              if (fastTrackResult.guidanceText) {
                parts.push(`guidance=${fastTrackResult.guidanceText}`);
              }
              fastTrackPrefix = `[fast_track_screening ${parts.join(' ')}]\n`;
            }
          } else if (
            name === 'get_app_state'
            && args.screen_targets === true
            && !visionFallback
            && modelCaps?.source
            && modelCaps?.modelId
            && state.elements.length === 0
            && this.deps.fastTrack?.hasMultimodalTrack?.()
            && this.deps.fastTrack.screenVisualTargets
            && !owner.closing
            && !lease.signal.aborted
          ) {
            const availableModels = await this.deps.availableModelsForSource?.(modelCaps.source);
            visualFastTrackResult = await this.deps.fastTrack.screenVisualTargets({
              appName: state.app.name,
              instruction: `Identify the primary actionable visual UI targets in this ${state.screenshot.width}x${state.screenshot.height} window screenshot.`,
              images: [{ mimeType: state.screenshot.mimeType, base64: state.screenshot.data, detail: 'low' }],
              activeSource: modelCaps.source,
              activeModelId: modelCaps.modelId,
              ...(availableModels ? { availableModels } : {}),
              signal: lease.signal,
            });
            if (visualFastTrackResult.usedFastTrack && ((visualFastTrackResult.targets?.length ?? 0) > 0 || visualFastTrackResult.guidanceText)) {
              const parts: string[] = [];
              if (visualFastTrackResult.targets?.length) {
                parts.push(`targets=${visualFastTrackResult.targets.map(c => `${c.label ?? 'target'}@(${c.x},${c.y})`).join('; ')}`);
              }
              if (visualFastTrackResult.guidanceText) parts.push(`guidance=${visualFastTrackResult.guidanceText}`);
              fastTrackPrefix = `[fast_track_visual ${parts.join(' ')}]\n`;
            }
          }
          const content: Array<Row> = [{
            type: 'text',
            text: `${rulesPrefix}${notesPrefix}${guidancePrefix}${visionPrefix}${guideDismissalPrefix}${secureInputPrefix}${fastTrackPrefix}${observationText}`,
          }];
          if (!omitImage) {
            content.push({ type: 'image', data: state.screenshot.data, mimeType: state.screenshot.mimeType });
          }
          const fastTrackMeta = fastTrackResult
            ? {
                used: fastTrackResult.usedFastTrack,
                reason: fastTrackResult.reason,
                durationMs: fastTrackResult.durationMs,
                ...(fastTrackResult.source ? { source: fastTrackResult.source } : {}),
                ...(fastTrackResult.modelId ? { modelId: fastTrackResult.modelId } : {}),
                ...(fastTrackResult.candidateIndices ? { candidateIndices: fastTrackResult.candidateIndices } : {}),
              }
            : visualFastTrackResult
              ? {
                  used: visualFastTrackResult.usedFastTrack,
                  reason: visualFastTrackResult.reason,
                  durationMs: visualFastTrackResult.durationMs,
                  ...(visualFastTrackResult.source ? { source: visualFastTrackResult.source } : {}),
                  ...(visualFastTrackResult.modelId ? { modelId: visualFastTrackResult.modelId } : {}),
                  ...(visualFastTrackResult.targets ? { targets: visualFastTrackResult.targets } : {}),
                }
            : undefined;
          return {
            content,
            structuredContent: {
              ...(path ? { path } : {}),
              mimeType: state.screenshot.mimeType,
              saved: Boolean(path),
              ...(omitImage ? { imageOmitted: true } : {}),
              ...(visionFallback ? { visionFallback: true } : {}),
              ...(gate.skipImage ? { unchanged: true, diffRatio: gate.diffRatio } : {}),
              ...(state.secureInputActive ? { secureInputActive: true } : {}),
              ...(state.axRevision !== undefined ? { axRevision: state.axRevision } : {}),
              ...(state.axCompression ? { axCompression: state.axCompression } : {}),
              ...(state.axDiff ? { axDiff: state.axDiff } : {}),
              ...(fastTrackMeta ? { fastTrack: fastTrackMeta } : {}),
            },
            _meta: {
              klaus: {
                computerUse: {
                  app: state.app,
                  windowId: state.windowId,
                  screenshotMode: 'alwaysInclude',
                  elementCount: state.elements.length,
                  mapping,
                  observation,
                  ...(visionFallback ? { visionFallback: true } : {}),
                  ...(state.secureInputActive ? { secureInputActive: true } : {}),
                  ...(fastTrackMeta ? { fastTrack: fastTrackMeta } : {}),
                  frameGate: {
                    skipped: gate.skipImage,
                    reason: gate.reason,
                    diffRatio: gate.diffRatio,
                    consecutiveSkipped: gate.consecutiveSkipped,
                  },
                },
              },
            },
          };
        });
        this.tail = operation.catch(() => {}); return await operation;
      } catch (error) {
        // A user stop or soft pause surfaces its own wording; it is never an uncertain action.
        if (owner.escStopped === turnId) throw new Error(owner.stopMessage ?? this.escapeStopMessage());
        if (owner.yieldPaused?.turnId === turnId) throw new Error(owner.yieldPaused.message);
        if (enteredAction) {
          for (const [key, entry] of owner.states) {
            if (entry.turnId === turnId && (key === keyOf(resolved) || sameApp(entry.snapshot.app, resolved))) owner.states.delete(key);
          }
          if (!actionCompleted && error instanceof Error && 'computerUseActionStarted' in error && error.computerUseActionStarted === false) {
            throw new Error(`No input was sent. Read get_app_state before trying again. ${error.message}`);
          }
          throw new Error(`The action may have executed, but its final state was not confirmed. Read get_app_state before deciding whether to try again. ${error instanceof Error ? error.message : 'Computer Use failed'}`);
        }
        throw error;
      } finally { this.deps.policy.release(lease); }
    }).then(result => {
      emitLedger('completed');
      return result;
    }, error => {
      const status = owner.yieldPaused
        ? 'paused'
        : controller.signal.aborted || context.signal.aborted
          ? 'cancelled'
          : 'error';
      emitLedger(status);
      throw error;
    }).finally(() => {
      context.signal.removeEventListener('abort', abort); owner.controllers.delete(controller); owner.pending.delete(task); this.pending.delete(task);
    });
    owner.pending.add(task); this.pending.add(task); return task;
  }
  /** Best-effort release of a held desktop drag; a failed cleanup closes the desktop input surface. */
  private releaseDesktopDrag(owner: Owner, budgetMs = 5000): Promise<void> {
    const drag = owner.desktopDrag;
    if (!drag?.dragging) return owner.dragRelease ?? Promise.resolve();
    owner.desktopDrag = { dragging: false, x: drag.x, y: drag.y };
    clearHeldModifiers(owner, ['mouse_left']);
    const budget = Number.isFinite(budgetMs) ? Math.max(500, Math.min(5000, budgetMs)) : 5000;
    const release = (async () => {
      try {
        await this.deps.backend.request({ resourceId: owner.resourceId, operationId: randomUUID(), generation: owner.generation,
          sequence: ++owner.sequence, method: 'desktopAction', args: { name: 'mouse_up', x: drag.x, y: drag.y } }, AbortSignal.timeout(budget));
      } catch { owner.desktopClosed = true; }
    })();
    owner.dragRelease = release;
    void release.finally(() => { if (owner.dragRelease === release) owner.dragRelease = undefined; });
    return release;
  }
  /** Wait for any in-flight drag release triggered by yield/stop to complete. */
  async waitForDragRelease(sessionId: string): Promise<void> {
    const pending = this.owners.get(sessionId)?.dragRelease;
    if (pending) await pending;
  }
  /** Light undo helper: restore focus to a previously observed app only if policy still permits it. */
  async restoreFocus(sessionId: string, appSelector: string): Promise<{ ok: boolean; message: string }> {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing || this.closing) {
      return { ok: false, message: 'The Computer Use session is no longer active.' };
    }
    const input = appSelector.replace(/^(bundle:|path:|name:)/, '').trim();
    if (!input) return { ok: false, message: 'Previous application target is unavailable.' };
    try {
      this.deps.policy.guardSession(sessionId);
      this.deps.policy.guardInput(sessionId, input);
      const resolved = appIdentity(await this.deps.backend.request({
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'resolve',
        args: { input },
      }, AbortSignal.timeout(3000)));
      this.deps.policy.guardResolvedApp(sessionId, resolved);
      await this.deps.backend.request({
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'activate',
        args: { app: resolved, inputAction: false },
      }, AbortSignal.timeout(3000));
      return { ok: true, message: `Restored focus to ${resolved.name}.` };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  /** Wording surfaced to the model when the user pressed the physical Escape key. */
  private escapeStopMessage(): string { return this.deps.escapeStopMessage ?? ESCAPE_STOP_MESSAGES.macos; }
  /**
   * Physical emergency stop for one session: refuses the rest of the given turn and
   * aborts in-flight calls with the stop wording. `message` overrides the wording (a
   * locked-use takeover pauses with its own text); the next turn starts clean.
   */
  stopTurn(sessionId: string, turnId: string, message?: string): void {
    this.deps.screenGuide?.clearSession(sessionId);
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing) return;
    owner.yieldPaused = undefined;
    if (owner.escStopped === turnId) return;
    owner.escStopped = turnId;
    owner.stopMessage = message;
    const stop = new Error(message ?? this.escapeStopMessage());
    for (const controller of owner.controllers) controller.abort(stop);
    if (owner.desktopDrag?.dragging) void this.releaseDesktopDrag(owner);
  }
  /** True when a physical Escape stop already refused this session's current turn. */
  turnStopped(sessionId: string, turnId: string): boolean {
    return this.owners.get(sessionId)?.escStopped === turnId;
  }
  /**
   * Immediately preempt an in-flight `batch_actions` loop when live user steering
   * arrives so the model receives the user's new guidance without waiting for
   * remaining steps or sleep delays.
   */
  preemptBatch(sessionId: string, turnId?: string): boolean {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing) return false;
    const activeTurnId = turnId ?? owner.desktop?.turnId ?? [...owner.states.values()].pop()?.turnId;
    if (!activeTurnId && !owner.batchSteerAbort) return false;
    if (activeTurnId) owner.steerPreemptedTurnId = activeTurnId;
    if (owner.batchSteerAbort && !owner.batchSteerAbort.signal.aborted) {
      owner.batchSteerAbort.abort(new Error('Preempted by live user guidance'));
      return true;
    }
    return Boolean(activeTurnId);
  }
  /**
   * Executes a single compact-DSL streaming action through the full Computer Use
   * policy and safety pipeline (`sessionSettings`, `refusal`, `deniedApps`,
   * `guardInteraction` / quota guard, `softYield`, `classifyHighRiskAction`, and
   * `http(s):` URL allow-listing) rather than calling the native backend raw.
   */
  async executeCompanionDslAction(
    sessionId: string,
    action: { kind: string; payload: Row; requiresConfirmation?: boolean; rawLine?: string },
    signal: AbortSignal,
    turnId?: string,
  ): Promise<void> {
    if (signal.aborted) throw new Error('Streaming DSL action aborted');
    const settings = this.deps.policy.sessionSettings(sessionId);
    if ((!settings.enabled && !settings.companionEnabled) || !settings.availableOnThisPlatform) {
      throw new Error('Computer Use is unavailable or disabled');
    }
    const refused = this.deps.refusal?.(sessionId);
    if (refused) throw new Error(refused);
    if (this.deps.policy.taskScope(sessionId) !== undefined) {
      throw new Error('Restricted friend tasks cannot execute streaming companion DSL actions');
    }
    let owner = this.owners.get(sessionId);
    if (!owner) {
      this.attachSession(sessionId);
      owner = this.owners.get(sessionId);
    }
    if (!owner || owner.closing || owner.desktopClosed) {
      throw new Error('Desktop control surface is closed');
    }
    const p = action.payload ?? {};

    if (action.kind === 'open_url') {
      const rawUrl = typeof p.url === 'string' ? p.url : '';
      if (!isSafeHttpUrl(rawUrl)) {
        throw new Error(`Unsupported URL "${rawUrl.trim()}": only http and https URLs with a valid host are allowed`);
      }
      const parsed = new URL(rawUrl.trim());
      if (!this.deps.openUrl) {
        throw new Error('External URL opener is unavailable on this host');
      }
      await this.deps.guardInteraction?.(sessionId, signal);
      signal.throwIfAborted();
      const done = this.deps.onActionStarted?.(sessionId, true);
      try { await this.deps.openUrl(parsed.toString()); } finally { done?.(); }
      return;
    }

    if (action.kind === 'open_app' || action.kind === 'focus_app') {
      const input = typeof p.app === 'string' ? p.app.trim() : '';
      if (!input) throw new Error('An application name, bundle ID, or path is required');
      this.deps.policy.guardInput(sessionId, input);
      await this.deps.guardInteraction?.(sessionId, signal);
      await this.deps.waitIfSoftYielding?.(sessionId, signal);
      if (signal.aborted) throw new Error('Streaming DSL action aborted');
      const resolveApp = async (selector: string): Promise<AppIdentity> => appIdentity(await this.deps.backend.request({
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'resolve',
        args: { input: selector },
      }, signal));
      let resolved: AppIdentity;
      try {
        resolved = await resolveApp(input);
      } catch (primaryErr) {
        const alias = LOCALIZED_APP_ALIASES[input] ?? LOCALIZED_APP_ALIASES[input.replace(/[。！!.,]+$/u, '').trim()];
        if (!alias || alias.toLowerCase() === input.toLowerCase()) throw primaryErr;
        this.deps.policy.guardInput(sessionId, alias);
        resolved = await resolveApp(alias);
      }
      this.deps.policy.guardInput(sessionId, resolved.name);
      if (resolved.bundleId) this.deps.policy.guardInput(sessionId, resolved.bundleId);
      await this.dispatch(sessionId, {
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'activate',
        args: { app: resolved, inputAction: false },
      }, signal, true);
      return;
    }

    if (action.kind === 'window_frame') {
      const x = typeof p.x === 'number' && Number.isFinite(p.x) ? p.x : undefined;
      const y = typeof p.y === 'number' && Number.isFinite(p.y) ? p.y : undefined;
      const width = typeof p.width === 'number' && Number.isFinite(p.width) && p.width >= 120 ? p.width : undefined;
      const height = typeof p.height === 'number' && Number.isFinite(p.height) && p.height >= 80 ? p.height : undefined;
      if (x === undefined && y === undefined && width === undefined && height === undefined) {
        throw new Error('window_frame requires valid position or size');
      }
      await this.deps.guardInteraction?.(sessionId, signal);
      await this.deps.waitIfSoftYielding?.(sessionId, signal);
      if (signal.aborted) throw new Error('Streaming DSL action aborted');
      const frameArgs: Row = {
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        raise: true,
        inputAction: false,
      };
      if (typeof p.app === 'string' && p.app.trim()) {
        const selector = p.app.trim();
        this.deps.policy.guardInput(sessionId, selector);
        const resolved = appIdentity(await this.deps.backend.request({
          resourceId: owner.resourceId,
          operationId: randomUUID(),
          generation: owner.generation,
          sequence: ++owner.sequence,
          method: 'resolve',
          args: { input: selector },
        }, signal));
        this.deps.policy.guardInput(sessionId, resolved.name);
        if (resolved.bundleId) this.deps.policy.guardInput(sessionId, resolved.bundleId);
        frameArgs.app = resolved;
      } else {
        const fg = this.cachedForeground && (Date.now() - this.cachedForeground.atMs) <= 5000
          ? this.cachedForeground
          : await this.captureForegroundContext().catch(() => undefined);
        if (!fg) throw new Error('No safe foreground window to reposition');
        if (fg.bundleId) this.deps.policy.guardInput(sessionId, fg.bundleId);
        if (fg?.appName) this.deps.policy.guardInput(sessionId, fg.appName);
      }
      await this.dispatch(sessionId, {
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'windowFrame',
        args: frameArgs,
      }, signal, true);
      return;
    }

    if (action.kind === 'confirm') {
      return;
    }

    // All direct desktop input steps must pass interaction/quota, soft-yield, and foreground app policy guards.
    await this.deps.guardInteraction?.(sessionId, signal);
    await this.deps.waitIfSoftYielding?.(sessionId, signal);
    if (signal.aborted) throw new Error('Streaming DSL action aborted');

    let targetApp: { pid?: number; bundleId?: string } | undefined;
    let confirmedByUser = p.confirmedByUser === true;
    let confirmedAtMs = typeof p.confirmedAtMs === 'number' ? p.confirmedAtMs : undefined;
    const isSystemOrReleaseAction = action.kind === 'symbolic_hotkey'
      || action.kind === 'release_held'
      || action.kind === 'key_up'
      || action.kind === 'mouse_up';
    if (action.kind !== 'wait') {
      const fg = await this.captureForegroundContext().catch(() => undefined);
      if (turnId && !fg && !isSystemOrReleaseAction) {
        throw new Error('No safe foreground window for this desktop action');
      }
      if (fg) {
        if (!isSystemOrReleaseAction) {
          targetApp = { pid: fg.pid, bundleId: fg.bundleId };
        }
        if (fg.bundleId) this.deps.policy.guardInput(sessionId, fg.bundleId);
        if (fg.appName) this.deps.policy.guardInput(sessionId, fg.appName);
      }
      const keyStr = (action.kind === 'key' || action.kind === 'key_down')
        ? (typeof p.combo === 'string' ? p.combo : (typeof p.key === 'string' ? p.key : undefined))
        : undefined;
      if (keyStr && hasMalformedKeyChord(keyStr)) {
        throw new Error(`Malformed keyboard modifier chord rejected: ${keyStr}`);
      }
      const risk = classifyHighRiskAction({
        action: (action.kind === 'key' || action.kind === 'key_down') ? 'desktop_press_key'
          : (action.kind === 'click' || action.kind === 'mouse_down') ? 'desktop_click'
            : action.kind === 'type' ? 'desktop_type_text'
              : action.kind,
        key: keyStr,
      });
      const highRiskKey = keyStr ? isHighRiskKeyCombo(keyStr) : false;
      if ((risk.highRisk || highRiskKey) && !action.requiresConfirmation) {
        if (!this.deps.requestInPlaceConfirm) {
          throw new Error(`Streaming DSL high-risk action requires confirmation: ${keyStr ?? risk.reason}`);
        }
        const decision = await this.deps.requestInPlaceConfirm({
          sessionId,
          turnId: owner.desktop?.turnId ?? 'companion-dsl',
          actionLabel: risk.highRisk ? risk.actionLabel : `Press ${keyStr}`,
          reason: risk.highRisk ? risk.reason : `High-risk shortcut (${keyStr}) requires confirmation`,
          riskCategory: risk.highRisk ? risk.category : 'explicit',
          targetPoint: {
            x: typeof p.x === 'number' ? p.x : 480,
            y: typeof p.y === 'number' ? p.y : 320,
            space: this.deps.screenGuideCoordinateSpace ?? 'physical',
          },
          mode: 'confirm',
          signal,
        });
        if (decision.decision !== 'allow') {
          throw new Error(`Streaming DSL action denied (${decision.method}): ${risk.highRisk ? risk.reason : keyStr}`);
        }
        confirmedByUser = true;
        confirmedAtMs = Date.now();
      }
    }

    const map = (x: unknown, y: unknown): { x: number; y: number } => {
      const frame = turnId && this.resolveTurnDesktop(sessionId, owner, turnId);
      if (!frame || frame.secureInputActive || !frame.capturedAtMs ||
        Date.now() - frame.capturedAtMs > COMPANION_PREFRAME_TTL_MS ||
        (this.deps.isFrameFresh && !this.deps.isFrameFresh(sessionId, frame.capturedAtMs))) {
        throw new Error('A fresh screen frame is required for a pointer action');
      }
      const adjX = typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= frame.screenshot.width && frame.screenshot.width > 1
        ? Math.min(x, frame.screenshot.width - 0.5)
        : x;
      const adjY = typeof y === 'number' && Number.isFinite(y) && y >= 0 && y <= frame.screenshot.height && frame.screenshot.height > 1
        ? Math.min(y, frame.screenshot.height - 0.5)
        : y;
      const mapped = desktopActionValues('desktop_move', { x: adjX, y: adjY }, frame);
      return { x: mapped.x as number, y: mapped.y as number };
    };
    const step: Row = (() => {
      switch (action.kind) {
        case 'move': return { kind: 'move', ...map(p.x, p.y) };
        case 'mouse_move': return { kind: 'mouse_move', ...map(p.x, p.y), mouse_button: p.button ?? 'left' };
        case 'mouse_down': return { kind: 'mouse_down', ...map(p.x, p.y), mouse_button: p.button ?? 'left' };
        case 'mouse_up': {
          const coords = typeof p.x === 'number' && typeof p.y === 'number' ? map(p.x, p.y) : {};
          return { kind: 'mouse_up', ...coords, ...(typeof p.button === 'string' ? { mouse_button: p.button } : {}) };
        }
        case 'click': return { kind: 'click', ...map(p.x, p.y), mouse_button: p.button ?? 'left', click_count: p.clickCount ?? 1 };
        case 'drag': {
          const from = map(p.fromX, p.fromY), to = map(p.toX, p.toY);
          return { kind: 'drag', path: [from, to], from_x: from.x, from_y: from.y, to_x: to.x, to_y: to.y };
        }
        case 'scroll': {
          const fallbackFrame = turnId && this.resolveTurnDesktop(sessionId, owner, turnId);
          const sx = typeof p.x === 'number' ? p.x : (fallbackFrame ? fallbackFrame.screenshot.width * 0.5 : 0);
          const sy = typeof p.y === 'number' ? p.y : (fallbackFrame ? fallbackFrame.screenshot.height * 0.5 : 0);
          return { kind: 'scroll', ...map(sx, sy), delta_x: p.deltaX ?? 0, delta_y: p.deltaY ?? 0 };
        }
        case 'type': return { kind: 'type', text: p.text ?? '' };
        case 'key': return { kind: 'key', key: p.combo ?? p.key ?? '' };
        case 'key_down': return { kind: 'key_down', key: p.combo ?? p.key ?? '' };
        case 'key_up': return { kind: 'key_up', key: p.combo ?? p.key ?? '' };
        case 'release_held': return { kind: 'release_held' };
        case 'symbolic_hotkey': return { kind: 'symbolic_hotkey', hotkey: p.hotkey ?? p.name ?? p.key ?? '' };
        case 'wait': return { kind: 'wait', durationMs: p.durationMs ?? 50 };
        default: throw new Error('Unsupported streaming action');
      }
    })();

    if ((action.kind === 'move' || action.kind === 'mouse_move') && typeof step.x === 'number' && typeof step.y === 'number') {
      this.deps.onPointerActivity?.({ kind: 'move', point: { x: step.x, y: step.y }, space: this.deps.screenGuideCoordinateSpace ?? 'physical' });
    } else if ((action.kind === 'click' || action.kind === 'mouse_down') && typeof step.x === 'number' && typeof step.y === 'number') {
      this.deps.onPointerActivity?.({ kind: 'click', point: { x: step.x, y: step.y }, button: p.button === 'right' ? 'right' : 'left', space: this.deps.screenGuideCoordinateSpace ?? 'physical' });
    }

    await this.dispatch(sessionId, {
      resourceId: owner.resourceId,
      operationId: randomUUID(),
      generation: owner.generation,
      sequence: ++owner.sequence,
      method: 'batchExecute',
      args: {
        steps: [step],
        // A streamed action has no enclosing desktop batch lease. Preserve
        // native foreground identity, click-through and mouse-held guards.
        ...(targetApp ? { app: targetApp } : {}),
        ...(confirmedByUser
          ? {
            confirmedByUser: true,
            confirmedAtMs: confirmedAtMs ?? Date.now(),
            restoreTargetFocus: true,
          }
          : {}),
        ...(this.deps.policy.isCompanionSession(sessionId) ? { allowSymbolicHotkeys: true } : {}),
        pointerBackend: 'cgEvent',
        captureTailFrame: false,
      },
    }, signal, true);
  }
  mapCompanionCoordinates(sessionId: string, x: number, y: number, turnId?: string): { x: number; y: number } {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing) return { x, y };
    const frame = (turnId && this.resolveTurnDesktop(sessionId, owner, turnId))
      ?? (owner.pendingPreFrame ? { ...owner.pendingPreFrame.desktop, turnId: turnId ?? 'companion-guide', capturedAtMs: owner.pendingPreFrame.capturedAtMs } : undefined)
      ?? owner.desktop;
    if (!frame) return { x, y };
    try {
      const mapped = desktopActionValues('desktop_move', { x, y }, frame);
      if (typeof mapped.x === 'number' && Number.isFinite(mapped.x) && typeof mapped.y === 'number' && Number.isFinite(mapped.y)) {
        return { x: mapped.x, y: mapped.y };
      }
    } catch {
      // Fall back to direct logical coordinates for purely visual annotations when unscaled.
    }
    return { x, y };
  }
  primeCompanionFrame(sessionId: string, frame: { width: number; height: number; capturedAtMs: number }, bounds: Bounds): void {
    if (this.closing || !sessionId || !this.deps.policy.isCompanionSession(sessionId)) return;
    if (!this.owners.has(sessionId)) this.attachSession(sessionId);
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing) return;
    owner.pendingPreFrame = {
      capturedAtMs: frame.capturedAtMs,
      desktop: {
        app: null, screenshot: { width: frame.width, height: frame.height, bounds },
        virtualBounds: bounds, source: { width: bounds.width, height: bounds.height },
      },
    };
  }
  private resolveTurnDesktop(sessionId: string, owner: Owner, turnId: string): Owner['desktop'] {
    const pre = owner.pendingPreFrame;
    if (
      pre
      && Date.now() - pre.capturedAtMs <= COMPANION_PREFRAME_TTL_MS
      && (!owner.desktop?.capturedAtMs || pre.capturedAtMs >= owner.desktop.capturedAtMs)
    ) {
      owner.pendingPreFrame = undefined;
      owner.desktop = { ...pre.desktop, turnId, capturedAtMs: pre.capturedAtMs };
      owner.lastCaptureKind = 'desktop';
      return owner.desktop;
    }
    if (owner.desktop && owner.desktop.turnId === turnId) return owner.desktop;
    if (
      owner.desktop
      && this.deps.policy.isCompanionSession(sessionId)
      && typeof owner.desktop.capturedAtMs === 'number'
      && Date.now() - owner.desktop.capturedAtMs <= COMPANION_PREFRAME_TTL_MS
      && (!this.deps.isFrameFresh || this.deps.isFrameFresh(sessionId, owner.desktop.capturedAtMs))
    ) {
      owner.desktop = { ...owner.desktop, turnId };
      owner.lastCaptureKind = 'desktop';
      return owner.desktop;
    }
    return undefined;
  }
  /**
   * Capture a lightweight (low-detail, <= 1024px JPEG) desktop pre-frame in parallel
   * with a companion submission and seed `owner.pendingPreFrame` so the first visual
   * action turn can click or guide immediately without an extra screenshot round-trip.
   * Respects Secure Desktop and privacy redaction guards strictly.
   */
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
    if (this.closing || !this.deps.desktopAvailable || !sessionId) return undefined;
    const settings = this.deps.policy.sessionSettings(sessionId);
    if ((!settings.enabled && !settings.companionEnabled) || !settings.availableOnThisPlatform) return undefined;
    try {
      const revision = this.foregroundRevision;
      const raw = object(await this.deps.backend.request({
        resourceId: `cu-pre-${randomUUID()}`,
        operationId: randomUUID(),
        generation: 1,
        sequence: 1,
        method: 'desktopState',
        args: { imageDetail: 'fast', maxDimension: 1024, jpegQuality: 0.65, viewMode: 'active_display' },
      }, AbortSignal.timeout(1200)));
      if (this.closing || revision !== this.foregroundRevision) return undefined;
      const result = desktopSnapshot(raw);
      if (!result.app || result.secureDesktopActive || result.secureInputActive) return undefined;
      const title = object(raw.app).windowTitle;
      if (!this.deps.policy.canShareForeground({
        ...result.app,
        windowTitle: typeof raw.windowTitle === 'string' && raw.windowTitle.trim() ? raw.windowTitle
          : typeof title === 'string' ? title : result.windowTitle,
      })) return undefined;
      const image = result.screenshot.bounds ?? result.virtualBounds;
      let owner = this.owners.get(sessionId);
      if (!owner) {
        this.attachSession(sessionId);
        owner = this.owners.get(sessionId);
      }
      if (owner && !owner.closing) {
        owner.pendingPreFrame = {
          capturedAtMs: Date.now(),
          desktop: {
            app: result.app,
            screenshot: {
              width: result.screenshot.width,
              height: result.screenshot.height,
              ...(result.screenshot.bounds ? { bounds: result.screenshot.bounds } : {}),
            },
            virtualBounds: result.virtualBounds,
            source: { width: result.sourceWidth, height: result.sourceHeight },
            ...(result.secureInputActive !== undefined ? { secureInputActive: result.secureInputActive } : {}),
            ...(result.activeDisplayId !== undefined ? { activeDisplayId: result.activeDisplayId } : {}),
            ...(result.pointerDisplayId !== undefined ? { pointerDisplayId: result.pointerDisplayId } : {}),
          },
        };
      }
      const focusSummary = result.app ? `foreground=${result.app.name}` : 'no_foreground_app';
      const summary = `Pre-captured active display frame (${result.screenshot.width}x${result.screenshot.height} JPEG, mapped to ${Math.round(image.width)}x${Math.round(image.height)} at (${Math.round(image.x)},${Math.round(image.y)}), ${focusSummary}). Desktop observation is already primed for this turn.${thumbnailOrder(result.thumbnailDisplays)}`;
      return {
        path: '',
        mimeType: result.screenshot.mimeType,
        base64: result.screenshot.data,
        width: result.screenshot.width,
        height: result.screenshot.height,
        summary,
        usedDeltaStream: false,
        zeroSyncDiskWrite: true,
        ...(result.app?.name ? { appName: result.app.name } : {}),
        ...(result.app?.bundleId ? { bundleId: result.app.bundleId } : {}),
        ...((result.windowTitle ?? result.app?.windowTitle) ? { windowTitle: (result.windowTitle ?? result.app?.windowTitle)!.slice(0, 160) } : {}),
      };
    } catch {
      return undefined;
    }
  }
  /**
   * Best-effort lightweight foreground app & window capture for Screen Companion
   * summon context. Strictly returns undefined for privacy-protected apps,
   * private browsing windows, or active Secure Input.
   */
  async captureForegroundContext(frame?: { foregroundPid?: number; windowId: number }): Promise<CompanionForeground | undefined> {
    if (this.closing) return undefined;
    const revision = this.foregroundRevision;
    try {
      const result = object(await this.deps.backend.request({
        resourceId: `cu-ctx-${randomUUID()}`,
        operationId: randomUUID(),
        generation: 1,
        sequence: 1,
        method: 'foregroundWindow',
        args: { contextOnly: true },
      }, AbortSignal.timeout(5000)));
      if (this.closing) return undefined;
      if (revision !== this.foregroundRevision) {
        if (!frame && this.cachedForeground && (Date.now() - this.cachedForeground.atMs) <= 300) {
          const { atMs: _atMs, ...snapshot } = this.cachedForeground;
          return snapshot;
        }
        if (!frame || (this.cachedForeground?.pid && this.cachedForeground.pid !== result.pid)) {
          return undefined;
        }
      }
      // A cached frame must still belong to the foreground being authorized.
      if (frame && (!frame.foregroundPid || frame.foregroundPid !== result.pid ||
          (frame.windowId && frame.windowId !== result.windowId))) return undefined;
      return this.acceptForegroundContext({
        appName: typeof result.appName === 'string' ? result.appName : '',
        bundleId: typeof result.bundleId === 'string' ? result.bundleId : undefined,
        windowTitle: typeof result.windowTitle === 'string' ? result.windowTitle : undefined,
        path: typeof result.path === 'string' ? result.path : undefined,
        pid: typeof result.pid === 'number' ? result.pid : undefined,
        secureInputActive: result.secureInputActive === true,
      });
    } catch {
      return undefined;
    }
  }
  /**
   * Soft-pause collaborative screen control when the user touches mouse/keyboard,
   * issues a local pause command, or hits a quota-protection threshold. Aborts
   * any in-flight native input cleanly (preserving mouse-up release) and keeps
   * the session resumable.
   */
  pauseTurn(sessionId: string, turnId: string, source: UserYieldPauseSource = 'mouse', message = YIELD_PAUSE_MESSAGE): boolean {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing || owner.escStopped === turnId) return false;
    owner.yieldPaused = { turnId, source, pausedAtMs: Date.now(), message };
    const pause = new Error(message);
    for (const controller of owner.controllers) controller.abort(pause);
    if (owner.desktopDrag?.dragging) void this.releaseDesktopDrag(owner);
    return true;
  }
  /** Resume a soft-paused turn and invalidate frame gates so the next observation sends a fresh image. */
  resumeTurn(sessionId: string, turnId?: string): { resumed: boolean; sessionId: string; turnId?: string } {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing || !owner.yieldPaused) return { resumed: false, sessionId };
    if (turnId && owner.yieldPaused.turnId !== turnId) return { resumed: false, sessionId };
    if (owner.escStopped === owner.yieldPaused.turnId) return { resumed: false, sessionId };
    const resumedTurnId = owner.yieldPaused.turnId;
    owner.yieldPaused = undefined;
    owner.appFrameGates.clear();
    owner.desktopFrameGate = undefined;
    return { resumed: true, sessionId, turnId: resumedTurnId };
  }
  /** True while this session turn is soft-paused awaiting resume/stop. */
  turnPaused(sessionId: string, turnId?: string): boolean {
    const paused = this.owners.get(sessionId)?.yieldPaused;
    if (!paused) return false;
    return turnId ? paused.turnId === turnId : true;
  }
  /** Current control summary for companion UI and fast-command routing. */
  activeControlSummary(sessionId: string): ActiveControlSummary | undefined {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing) return undefined;
    const latestApp = owner.lastAppKey ? owner.states.get(owner.lastAppKey) : undefined;
    const appName = owner.lastCaptureKind === 'desktop'
      ? owner.desktop?.app?.name ?? latestApp?.snapshot.app.name
      : latestApp?.snapshot.app.name ?? owner.desktop?.app?.name;
    const hasScrollTarget = Boolean(
      (owner.lastCaptureKind === 'desktop' && owner.desktop?.app && !owner.desktopClosed)
      || latestApp,
    );
    return {
      sessionId,
      turnId: owner.yieldPaused?.turnId ?? (owner.lastCaptureKind === 'desktop' ? owner.desktop?.turnId : latestApp?.turnId),
      paused: Boolean(owner.yieldPaused),
      ...(owner.yieldPaused ? { pauseSource: owner.yieldPaused.source } : {}),
      hasScrollTarget,
      ...(appName ? { appName } : {}),
    };
  }
  /**
   * Execute a deterministic zero-LLM scroll on the already-observed active window
   * or desktop target. Returns `no-target` when no observed surface exists so the
   * caller can let the user's utterance fall through to the model.
   */
  async fastScroll(
    sessionId: string,
    direction: 'up' | 'down',
    pages = 0.8,
  ): Promise<{ ok: boolean; reason?: 'no-target' | 'paused' | 'stopped' | 'failed'; error?: string }> {
    const owner = this.owners.get(sessionId);
    if (!owner || owner.closing || this.closing) return { ok: false, reason: 'no-target' };
    if (owner.yieldPaused) return { ok: false, reason: 'paused' };
    const safePages = Math.max(0.2, Math.min(3, Number.isFinite(pages) ? pages : 0.8));
    const useDesktop = owner.lastCaptureKind === 'desktop' && this.deps.desktopAvailable && !owner.desktopClosed && owner.desktop?.app;
    const cachedApp = owner.lastAppKey ? owner.states.get(owner.lastAppKey) : undefined;
    if (!useDesktop && !cachedApp) return { ok: false, reason: 'no-target' };
    const activeTurnId = useDesktop ? owner.desktop!.turnId : cachedApp!.turnId;
    if (owner.escStopped === activeTurnId) return { ok: false, reason: 'stopped' };

    const targetApp = useDesktop ? owner.desktop!.app! : cachedApp!.snapshot.app;
    try {
      this.deps.policy.guardSession(sessionId);
      this.deps.policy.guardResolvedApp(sessionId, targetApp);
    } catch (error) {
      return { ok: false, reason: 'failed', error: error instanceof Error ? error.message : String(error) };
    }

    const controller = new AbortController();
    owner.controllers.add(controller);
    const previous = this.tail;
    const task = previous.catch(() => {}).then(async () => {
      if (this.closing || owner.closing || owner.escStopped === activeTurnId) return { ok: false as const, reason: 'stopped' as const };
      if (owner.yieldPaused) return { ok: false as const, reason: 'paused' as const };
      await this.deps.guardInteraction?.(sessionId, controller.signal);
      if (useDesktop && owner.desktop?.app) {
        const center = mapDesktopScreenshotPoint(
          owner.desktop,
          owner.desktop.screenshot.width / 2,
          owner.desktop.screenshot.height / 2,
        );
        // Windows desktopAction negates delta_y before MOUSEEVENTF_WHEEL: positive scrolls down.
        const deltaY = Math.round((direction === 'down' ? 1 : -1) * safePages * 3 * 120);
        await this.deps.backend.request({
          resourceId: owner.resourceId,
          operationId: randomUUID(),
          generation: owner.generation,
          sequence: ++owner.sequence,
          method: 'desktopAction',
          args: { name: 'scroll', app: owner.desktop.app, x: center.x, y: center.y, delta_y: deltaY, pointerBackend: 'auto' },
        }, controller.signal);
        return { ok: true as const };
      }
      if (!cachedApp) return { ok: false as const, reason: 'no-target' as const };
      const snap = cachedApp.snapshot;
      const point = mapAppScreenshotPoint(snap, snap.screenshot.width / 2, snap.screenshot.height / 2);
      await this.deps.backend.request({
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: owner.generation,
        sequence: ++owner.sequence,
        method: 'action',
        args: {
          name: 'scroll',
          app: snap.app,
          windowId: snap.windowId,
          windowBounds: snap.bounds,
          direction,
          pages: safePages,
          point,
        },
      }, controller.signal);
      return { ok: true as const };
    }).catch(error => ({
      ok: false as const,
      reason: 'failed' as const,
      error: error instanceof Error ? error.message : String(error),
    })).finally(() => {
      owner.controllers.delete(controller);
    });
    this.tail = task.then(() => {}, () => {});
    return task;
  }
  async closeSession(sessionId: string, deadlineMs = 5000): Promise<{ complete: boolean }> {
    this.deps.screenGuide?.clearSession(sessionId);
    const owner = this.owners.get(sessionId); if (!owner) return { complete: true };
    owner.closing = true; owner.states.clear(); for (const controller of owner.controllers) controller.abort(new Error('Computer Use session closed'));
    const started = performance.now();
    const drained = await deadline(Promise.allSettled([...owner.pending]), deadlineMs);
    // A button held across calls must not outlive its session; the release is
    // best-effort and never blocks the close path.
    await this.releaseDesktopDrag(owner, Math.max(0, deadlineMs - (performance.now() - started)));
    const policy = await this.deps.policy.detachSession(sessionId, Math.max(0, deadlineMs - (performance.now() - started)));
    const complete = drained && !owner.pending.size && policy.complete;
    if (complete && this.owners.get(sessionId) === owner) this.owners.delete(sessionId);
    if (this.owners.size === 0 && !this.closing) {
      void this.deps.backend.request({
        resourceId: owner.resourceId,
        operationId: randomUUID(),
        generation: 1,
        sequence: ++owner.sequence,
        method: 'releaseAxAssertions',
        args: {},
      }, AbortSignal.timeout(3000)).catch(() => {});
    }
    return { complete };
  }
  async close(deadlineMs = 5000): Promise<{ complete: boolean }> {
    this.closing = true; const started = performance.now();
    const owners = await Promise.all([...this.owners.keys()].map(session => this.closeSession(session, deadlineMs)));
    const remaining = () => Math.max(0, deadlineMs - (performance.now() - started));
    const native = await this.deps.backend.close(remaining()), policy = await this.deps.policy.close(remaining());
    return { complete: owners.every(owner => owner.complete) && native.complete && policy.complete && !this.pending.size };
  }
}
