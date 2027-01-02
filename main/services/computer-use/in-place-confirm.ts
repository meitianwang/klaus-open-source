import { randomUUID } from 'node:crypto';
import type { Bounds, Element, Row } from './types';
import { hasMalformedKeyChord, isHighRiskKeyCombo } from './streaming-dsl-executor';

export const IN_PLACE_CONFIRM_DEFAULT_TIMEOUT_MS = 15_000;
export const IN_PLACE_CONFIRM_CARD_WIDTH = 312;
export const IN_PLACE_CONFIRM_CARD_HEIGHT = 122;
const CARD_MARGIN_DIP = 10;
const TARGET_CLEARANCE_DIP = 18;

export type InPlaceConfirmDecision = 'allow' | 'deny';
export type InPlaceConfirmMethod = 'click' | 'tab' | 'voice' | 'escape' | 'blur' | 'timeout' | 'cancel' | 'aborted';
export type InPlaceConfirmMode = 'confirm' | 'pacing';

export interface InPlaceConfirmResult {
  decision: InPlaceConfirmDecision;
  method: InPlaceConfirmMethod;
  requestId: string;
}

export interface InPlaceConfirmPoint {
  x: number;
  y: number;
  space?: 'logical' | 'physical';
}

export interface InPlaceConfirmRequest {
  sessionId: string;
  turnId: string;
  actionLabel: string;
  reason: string;
  riskCategory: 'delete' | 'send' | 'payment' | 'overwrite' | 'submit' | 'explicit';
  targetPoint: InPlaceConfirmPoint;
  targetBounds?: Bounds;
  timeoutMs?: number;
  mode?: InPlaceConfirmMode;
  autoApproveOnTimeout?: boolean;
  signal: AbortSignal;
}

export interface InPlaceConfirmDisplay {
  id: number;
  bounds: Bounds;
  workArea: Bounds;
  scaleFactor?: number;
}

export interface InPlaceConfirmCardPresentation {
  requestId: string;
  sessionId: string;
  actionLabel: string;
  reason: string;
  riskCategory: InPlaceConfirmRequest['riskCategory'];
  bounds: Bounds;
  targetDip: { x: number; y: number };
  timeoutMs: number;
  mode?: InPlaceConfirmMode;
}

export interface HighRiskClassification {
  highRisk: boolean;
  category: InPlaceConfirmRequest['riskCategory'];
  reason: string;
  actionLabel: string;
}

const DELETE_PATTERN = /\b(delete|remove|erase|trash|purge|destroy|wipe|format|uninstall|clear\s+all|permanently)\b|(删除|永久删除|清空|清除全部|格式化|卸载|移除|彻底删除)/i;
const PAYMENT_PATTERN = /\b(pay|buy|purchase|checkout|subscribe|charge|transfer|withdraw|order\s+now|place\s+order)\b|(支付|付款|购买|下单|结账|转账|提现|扣款|开通会员|确认支付)/i;
const SEND_PATTERN = /\b(send|publish|post|submit|broadcast|reply\s+all|email|dispatch|deploy|merge|push)\b|(发送|发布|提交|群发|回复全部|推送|部署|合并)/i;
const OVERWRITE_PATTERN = /\b(overwrite|replace\s+all|reset\s+all|factory\s+reset|discard\s+changes|force\s+push)\b|(覆盖|全部替换|恢复出厂|放弃更改|强制推送)/i;
const HIGH_RISK_KEY_CHORDS = new Set([
  'cmd+backspace', 'command+backspace', 'super+backspace', 'meta+backspace',
  'shift+delete', 'shift+forwarddelete', 'cmd+return', 'command+return',
  'super+return', 'ctrl+return', 'control+return',
]);

function clamp(value: number, min: number, max: number): number {
  if (min > max) return Math.round((min + max) / 2);
  return Math.round(Math.max(min, Math.min(max, value)));
}

function rectsOverlap(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function pointDistanceSquared(x: number, y: number, rect: Bounds): number {
  const cx = Math.max(rect.x, Math.min(rect.x + rect.width, x));
  const cy = Math.max(rect.y, Math.min(rect.y + rect.height, y));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy;
}

/** Pick the display that contains or lies closest to the target point in DIP coordinates. */
export function selectConfirmDisplay(
  displays: readonly InPlaceConfirmDisplay[],
  targetDip: { x: number; y: number },
): InPlaceConfirmDisplay | undefined {
  if (!displays.length) return undefined;
  for (const display of displays) {
    const b = display.bounds;
    if (targetDip.x >= b.x && targetDip.x <= b.x + b.width && targetDip.y >= b.y && targetDip.y <= b.y + b.height) {
      return display;
    }
  }
  let best = displays[0];
  let bestDist = Infinity;
  for (const display of displays) {
    const dist = pointDistanceSquared(targetDip.x, targetDip.y, display.bounds);
    if (dist < bestDist) {
      bestDist = dist;
      best = display;
    }
  }
  return best;
}

/**
 * Compute a compact in-place confirmation card rectangle anchored near the target
 * point, strictly clamped inside the display's safe work area and avoiding overlap
 * with the target button/point itself whenever space permits.
 */
export function computeConfirmCardBounds(
  targetDip: { x: number; y: number },
  workArea: Bounds,
  options?: {
    cardWidth?: number;
    cardHeight?: number;
    targetBounds?: Bounds;
    margin?: number;
    clearance?: number;
  },
): Bounds {
  const margin = Math.max(4, options?.margin ?? CARD_MARGIN_DIP);
  const clearance = Math.max(8, options?.clearance ?? TARGET_CLEARANCE_DIP);
  const maxWidth = Math.max(120, Math.round(workArea.width - margin * 2));
  const maxHeight = Math.max(72, Math.round(workArea.height - margin * 2));
  const width = Math.min(options?.cardWidth ?? IN_PLACE_CONFIRM_CARD_WIDTH, maxWidth);
  const height = Math.min(options?.cardHeight ?? IN_PLACE_CONFIRM_CARD_HEIGHT, maxHeight);
  const minX = Math.round(workArea.x + margin);
  const maxX = Math.round(workArea.x + workArea.width - width - margin);
  const minY = Math.round(workArea.y + margin);
  const maxY = Math.round(workArea.y + workArea.height - height - margin);

  const avoid: Bounds = options?.targetBounds
    ? {
        x: options.targetBounds.x - 4,
        y: options.targetBounds.y - 4,
        width: Math.max(16, options.targetBounds.width) + 8,
        height: Math.max(16, options.targetBounds.height) + 8,
      }
    : {
        x: targetDip.x - 16,
        y: targetDip.y - 16,
        width: 32,
        height: 32,
      };

  const candidates: Array<{ x: number; y: number }> = [
    // Below-right of the target
    { x: clamp(targetDip.x + clearance, minX, maxX), y: clamp(avoid.y + avoid.height + clearance, minY, maxY) },
    // Above-right of the target
    { x: clamp(targetDip.x + clearance, minX, maxX), y: clamp(avoid.y - height - clearance, minY, maxY) },
    // Below-left of the target
    { x: clamp(targetDip.x - width - clearance, minX, maxX), y: clamp(avoid.y + avoid.height + clearance, minY, maxY) },
    // Above-left of the target
    { x: clamp(targetDip.x - width - clearance, minX, maxX), y: clamp(avoid.y - height - clearance, minY, maxY) },
    // Directly below centered
    { x: clamp(targetDip.x - width / 2, minX, maxX), y: clamp(avoid.y + avoid.height + clearance, minY, maxY) },
    // Directly above centered
    { x: clamp(targetDip.x - width / 2, minX, maxX), y: clamp(avoid.y - height - clearance, minY, maxY) },
    // Right of target vertically centered
    { x: clamp(avoid.x + avoid.width + clearance, minX, maxX), y: clamp(targetDip.y - height / 2, minY, maxY) },
    // Left of target vertically centered
    { x: clamp(avoid.x - width - clearance, minX, maxX), y: clamp(targetDip.y - height / 2, minY, maxY) },
  ];

  let fallback: Bounds | undefined;
  let bestNonOverlap: { bounds: Bounds; dist: number } | undefined;
  for (const pos of candidates) {
    const rect: Bounds = { x: pos.x, y: pos.y, width, height };
    if (!fallback) fallback = rect;
    if (!rectsOverlap(rect, avoid)) {
      const cx = rect.x + rect.width / 2;
      const cy = rect.y + rect.height / 2;
      const dist = (cx - targetDip.x) ** 2 + (cy - targetDip.y) ** 2;
      if (!bestNonOverlap || dist < bestNonOverlap.dist) {
        bestNonOverlap = { bounds: rect, dist };
      }
    }
  }
  return bestNonOverlap?.bounds ?? fallback ?? { x: minX, y: minY, width, height };
}

/** Deterministic local classifier for high-risk UI actions requiring in-place confirmation. */
export function classifyHighRiskAction(input: {
  action: string;
  element?: Pick<Element, 'name' | 'title' | 'label' | 'description' | 'role'>;
  key?: string;
  confirmReason?: string;
  /**
   * When true (Screen Companion sessions), skip local keyword and shortcut
   * heuristics and prompt only when the model explicitly supplies `confirmReason`.
   */
  explicitOnly?: boolean;
}): HighRiskClassification {
  const explicitReason = typeof input.confirmReason === 'string' ? input.confirmReason.trim() : '';
  const elementLabel = [input.element?.name, input.element?.title, input.element?.label, input.element?.description]
    .find(v => typeof v === 'string' && v.trim().length > 0)?.trim() ?? '';

  if (explicitReason) {
    return {
      highRisk: true,
      category: 'explicit',
      reason: explicitReason,
      actionLabel: elementLabel || input.action,
    };
  }

  if (input.explicitOnly) {
    return { highRisk: false, category: 'submit', reason: '', actionLabel: elementLabel || input.action };
  }

  if (elementLabel) {
    if (DELETE_PATTERN.test(elementLabel)) {
      return {
        highRisk: true,
        category: 'delete',
        reason: `Destructive action detected on "${elementLabel}"`,
        actionLabel: elementLabel,
      };
    }
    if (PAYMENT_PATTERN.test(elementLabel)) {
      return {
        highRisk: true,
        category: 'payment',
        reason: `Financial or payment action detected on "${elementLabel}"`,
        actionLabel: elementLabel,
      };
    }
    if (OVERWRITE_PATTERN.test(elementLabel)) {
      return {
        highRisk: true,
        category: 'overwrite',
        reason: `Overwrite or reset action detected on "${elementLabel}"`,
        actionLabel: elementLabel,
      };
    }
    if (SEND_PATTERN.test(elementLabel)) {
      return {
        highRisk: true,
        category: 'send',
        reason: `External send or publish action detected on "${elementLabel}"`,
        actionLabel: elementLabel,
      };
    }
  }

  const normalizedKey = typeof input.key === 'string' ? input.key.trim().toLowerCase().replace(/\s+/g, '') : '';
  if (normalizedKey && (HIGH_RISK_KEY_CHORDS.has(normalizedKey) || isHighRiskKeyCombo(normalizedKey) || hasMalformedKeyChord(normalizedKey))) {
    const isDeleteKey = normalizedKey.includes('backspace') || normalizedKey.includes('delete');
    return {
      highRisk: true,
      category: isDeleteKey ? 'delete' : 'submit',
      reason: isDeleteKey
        ? `High-risk delete shortcut (${normalizedKey})`
        : `High-risk submit shortcut (${normalizedKey})`,
      actionLabel: normalizedKey,
    };
  }

  return { highRisk: false, category: 'submit', reason: '', actionLabel: elementLabel || input.action };
}

/** Optional `confirm_reason` argument parser for tools that support explicit confirmation. */
export function optionalConfirmReason(args: Row): string | undefined {
  if (args.confirm_reason === undefined) return undefined;
  if (typeof args.confirm_reason !== 'string') throw new Error('Invalid Computer Use confirm_reason');
  const trimmed = args.confirm_reason.trim();
  if (!trimmed || trimmed.length > 240) throw new Error('Invalid Computer Use confirm_reason');
  return trimmed;
}

export interface InPlaceConfirmCoordinatorDependencies {
  displays(): readonly InPlaceConfirmDisplay[];
  convertPoint?(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number };
  present(card: InPlaceConfirmCardPresentation): void;
  dismiss(requestId: string): void;
  onStateChange?(pending: boolean): void;
  voicePromptVisible?(requestId: string): boolean;
  now?(): number;
}

interface PendingConfirm {
  requestId: string;
  sessionId: string;
  resolve: (result: InPlaceConfirmResult) => void;
  timer?: NodeJS.Timeout;
  timeoutDecision: InPlaceConfirmDecision;
  cleanup: () => void;
}

/**
 * Coordinates single-slot in-place safety confirmations anchored near the target
 * screen coordinate. Explicit Cancel click, Escape, timeout, voice cancellation,
 * and signal abort fail closed (`decision: 'deny'`), whereas window focus loss
 * (`blur`) is ignored so clicking elsewhere never falsely denies an active prompt.
 */
export class InPlaceConfirmCoordinator {
  private active?: PendingConfirm;
  private voiceInput?: { sessionId: string; requestId?: string; itemId?: string };

  // Bind the first input fragment to the prompt already visible at that time.
  // A late final transcript cannot authorize a replacement prompt.
  beginVoiceInput(sessionId: string, itemId?: string): void {
    const prior = this.voiceInput;
    if (prior?.sessionId === sessionId && (!itemId || !prior.itemId || prior.itemId === itemId)) {
      prior.itemId ??= itemId;
      return;
    }
    const prompt = this.active;
    const ready = prompt?.sessionId === sessionId && this.deps.voicePromptVisible?.(prompt.requestId) !== false;
    this.voiceInput = { sessionId, itemId, requestId: ready ? prompt.requestId : undefined };
  }

  finishVoiceInput(sessionId: string, transcript: string, itemId?: string): boolean {
    const input = this.voiceInput;
    if (input?.sessionId !== sessionId || (input.itemId && itemId !== input.itemId)) return false;
    this.voiceInput = undefined;
    if (!input.requestId || input.requestId !== this.active?.requestId) return false;
    const answer = transcript.trim().replace(/[。.!！]+$/u, '').trim();
    if (/^(确认|允许一次|确认执行|confirm|approve|allow once)$/iu.test(answer)) return this.resolveByVoice('allow', sessionId);
    if (/^(取消|拒绝|不要点|取消操作|cancel|deny|reject)$/iu.test(answer)) return this.resolveByVoice('deny', sessionId);
    return false;
  }

  constructor(private readonly deps: InPlaceConfirmCoordinatorDependencies) {}

  get pending(): boolean {
    return this.active !== undefined;
  }

  get activeSessionId(): string | undefined {
    return this.active?.sessionId;
  }

  get activeRequestId(): string | undefined {
    return this.active?.requestId;
  }

  request(req: InPlaceConfirmRequest): Promise<InPlaceConfirmResult> {
    if (req.signal.aborted) {
      return Promise.resolve({ decision: 'deny', method: 'aborted', requestId: randomUUID() });
    }
    // Fail-closed any superseded request before opening a new card.
    if (this.active) {
      this.settle(this.active.requestId, 'deny', 'cancel');
    }

    const requestId = randomUUID();
    const space = req.targetPoint.space ?? 'logical';
    const rawTarget = { x: req.targetPoint.x, y: req.targetPoint.y };
    const targetDip = this.deps.convertPoint ? this.deps.convertPoint(rawTarget, space) : rawTarget;
    let targetBoundsDip = req.targetBounds;
    if (targetBoundsDip && this.deps.convertPoint && space === 'physical') {
      const tl = this.deps.convertPoint({ x: targetBoundsDip.x, y: targetBoundsDip.y }, space);
      const br = this.deps.convertPoint({ x: targetBoundsDip.x + targetBoundsDip.width, y: targetBoundsDip.y + targetBoundsDip.height }, space);
      targetBoundsDip = {
        x: Math.min(tl.x, br.x),
        y: Math.min(tl.y, br.y),
        width: Math.max(1, Math.abs(br.x - tl.x)),
        height: Math.max(1, Math.abs(br.y - tl.y)),
      };
    }

    const mode = req.mode ?? 'confirm';
    const displays = this.deps.displays();
    const display = selectConfirmDisplay(displays, targetDip);
    const workArea = display?.workArea ?? display?.bounds ?? { x: 0, y: 0, width: 1280, height: 800 };
    const bounds = mode === 'pacing'
      ? {
          x: clamp(targetDip.x - 104, workArea.x + CARD_MARGIN_DIP, workArea.x + workArea.width - 208 - CARD_MARGIN_DIP),
          y: clamp(targetDip.y - 68, workArea.y + CARD_MARGIN_DIP, workArea.y + workArea.height - 136 - CARD_MARGIN_DIP),
          width: 208,
          height: 136,
        }
      : computeConfirmCardBounds(targetDip, workArea, { targetBounds: targetBoundsDip });
    const timeoutMs = Math.max(1_000, Math.min(60_000, Math.round(req.timeoutMs ?? (mode === 'pacing' ? 3_500 : IN_PLACE_CONFIRM_DEFAULT_TIMEOUT_MS))));
    const timeoutDecision: InPlaceConfirmDecision = mode === 'pacing' && req.autoApproveOnTimeout ? 'allow' : 'deny';

    return new Promise<InPlaceConfirmResult>(resolve => {
      const onAbort = (): void => {
        this.settle(requestId, 'deny', 'aborted');
      };
      const startTimer = (ms: number): NodeJS.Timeout => {
        const handle = setTimeout(() => {
          this.settle(requestId, timeoutDecision, 'timeout');
        }, Math.max(20, Math.round(ms)));
        handle.unref?.();
        return handle;
      };
      const timer = startTimer(timeoutMs);
      req.signal.addEventListener('abort', onAbort, { once: true });

      this.active = {
        requestId,
        sessionId: req.sessionId,
        resolve,
        timer,
        timeoutDecision,
        cleanup: () => {
          if (this.active?.requestId === requestId && this.active.timer) {
            clearTimeout(this.active.timer);
            this.active.timer = undefined;
          } else {
            clearTimeout(timer);
          }
          req.signal.removeEventListener('abort', onAbort);
        },
      };
      this.deps.onStateChange?.(true);
      try {
        this.deps.present({
          requestId,
          sessionId: req.sessionId,
          actionLabel: req.actionLabel,
          reason: req.reason,
          riskCategory: req.riskCategory,
          bounds,
          targetDip,
          timeoutMs,
          mode,
        });
      } catch {
        this.settle(requestId, 'deny', 'aborted');
      }
    });
  }

  /**
   * Resolve the active confirmation card from UI click, Tab confirm, Escape, or timeout.
   * Window focus loss (`blur`) is ignored and leaves the prompt pending.
   */
  respond(requestId: string, decision: InPlaceConfirmDecision, method: InPlaceConfirmMethod): boolean {
    if (method === 'blur') return false;
    if (!this.active || this.active.requestId !== requestId) return false;
    this.settle(requestId, method === 'timeout' ? this.active.timeoutDecision : decision, method);
    return true;
  }

  /** Resolve the active confirmation card via a voice fast-command ("confirm" / "cancel"). */
  resolveByVoice(decision: InPlaceConfirmDecision, sessionId?: string): boolean {
    if (!this.active) return false;
    if (sessionId && this.active.sessionId !== sessionId) return false;
    if (this.deps.voicePromptVisible?.(this.active.requestId) === false) return false;
    this.settle(this.active.requestId, decision, 'voice');
    return true;
  }

  /** Deny any active confirmation card for the given session (or all sessions). */
  cancelSession(sessionId?: string, method: InPlaceConfirmMethod = 'cancel'): boolean {
    if (method === 'blur') return false;
    if (!this.active) return false;
    if (sessionId && this.active.sessionId !== sessionId) return false;
    this.settle(this.active.requestId, 'deny', method);
    return true;
  }

  private settle(requestId: string, decision: InPlaceConfirmDecision, method: InPlaceConfirmMethod): void {
    const current = this.active;
    if (!current || current.requestId !== requestId) return;
    this.active = undefined;
    current.cleanup();
    try { this.deps.dismiss(requestId); } catch { /* best-effort dismissal */ }
    this.deps.onStateChange?.(false);
    current.resolve({ decision, method, requestId });
  }
}
