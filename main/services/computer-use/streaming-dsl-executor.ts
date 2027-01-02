import { randomUUID } from 'node:crypto';
import type { Row } from './types';

export interface CompactDslActionDescriptor {
  kind:
    | 'move'
    | 'mouse_move'
    | 'mouse_down'
    | 'mouse_up'
    | 'click'
    | 'drag'
    | 'scroll'
    | 'type'
    | 'key'
    | 'key_down'
    | 'key_up'
    | 'release_held'
    | 'symbolic_hotkey'
    | 'wait'
    | 'open_url'
    | 'open_app'
    | 'focus_app'
    | 'window_frame'
    | 'confirm'
    | 'guide'
    | 'canvas'
    | 'inspect'
    | 'task'
    | 'pointer_angle';
  payload: Row;
  requiresConfirmation: boolean;
  rawLine: string;
}

export interface CompactDslDispatchEnvelope {
  responseId: string;
  actionId: string;
  seq: number;
  dispatchedAtMs: number;
  requiresConfirmation: boolean;
  action: CompactDslActionDescriptor;
}

export interface CompactDslExecutionRecord {
  responseId: string;
  actionId: string;
  seq: number;
  kind: CompactDslActionDescriptor['kind'];
  dispatchedAtMs: number;
  startedAtMs: number;
  finishedAtMs: number;
  status: 'executed' | 'denied' | 'cancelled' | 'error';
  error?: string;
}

export interface StreamingDslResponseMetrics {
  responseId: string;
  firstActionDispatchedAtMs: number | null;
  firstActionStartedAtMs: number | null;
  responseCompletedAtMs: number | null;
  preemptionLeadMs: number | null;
  executedCount: number;
  dedupedCount: number;
  cancelled: boolean;
  leakedAfterCancelCount: number;
  records: CompactDslExecutionRecord[];
}

export interface StreamingDslExecutorDeps {
  executeAction(envelope: CompactDslDispatchEnvelope, signal: AbortSignal): Promise<void>;
  confirmAction?(envelope: CompactDslDispatchEnvelope, signal: AbortSignal): Promise<boolean>;
  onStatusChange?(event: {
    phase: 'dispatching' | 'completed' | 'cancelled' | 'denied';
    responseId: string;
    actionId?: string;
    reason?: string;
  }): void;
}

const MAX_LINE_BYTES = 4096;
const MAX_RESPONSE_BUFFER_BYTES = 64 * 1024;

function stripSingleSideSuffix(token: string): string {
  if (token.startsWith('left_')) {
    return token.slice(5);
  }
  if (token.startsWith('right_')) {
    return token.slice(6);
  }
  if (token.endsWith('_l') || token.endsWith('_r')) {
    return token.slice(0, -2);
  }
  return token;
}

function classifyCanonicalModifier(token: string): 'cmd' | 'ctrl' | 'alt' | 'shift' | 'fn' | null {
  const stripped = stripSingleSideSuffix(token);
  if (
    stripped === 'cmd' || stripped === 'command' || stripped === 'meta'
    || stripped === 'super' || stripped === 'win' || stripped === 'windows'
    || stripped === 'controlormeta' || stripped === 'cmdorctrl' || stripped === 'commandorcontrol'
  ) {
    return 'cmd';
  }
  if (stripped === 'ctrl' || stripped === 'control') return 'ctrl';
  if (stripped === 'alt' || stripped === 'option' || stripped === 'opt') return 'alt';
  if (stripped === 'shift') return 'shift';
  if (stripped === 'fn' || stripped === 'globe') return 'fn';
  return null;
}

/**
 * Detects malformed multi-part key chords whose non-final/extra tokens are not
 * valid canonical modifiers after stripping at most ONE trailing `_l`/`_r`
 * (e.g. `cmd_l_r+q`, `c_lmd+q`, `cmd+`). Such chords fail closed across every layer.
 */
export function hasMalformedKeyChord(rawCombo: string): boolean {
  const cleaned = rawCombo.replace(/\s+/g, '').toLowerCase();
  if (!cleaned) return false;
  const rawParts = cleaned.split('+');
  if (rawParts.length < 2) return false;
  if (rawParts.some(part => !part)) return true;
  let nonModifierCount = 0;
  for (const part of rawParts) {
    if (classifyCanonicalModifier(part) === null) {
      nonModifierCount += 1;
    }
  }
  return nonModifierCount !== 1;
}

/**
 * Canonicalizes modifier aliases and key names into an order-independent set so
 * permutations (`shift+cmd+delete`), platform aliases (`super+q`, `option+f4`,
 * `controlormeta+q`), single side suffixes (`cmd_l+q`, `super_r+w`), malformed
 * tokens (`cmd_l_r+q`, `c_lmd+q`), and whitespace/tabs (`Cmd\t+\tQ`) cannot bypass confirmation.
 */
export function isHighRiskKeyCombo(rawCombo: string): boolean {
  const cleaned = rawCombo.replace(/\s+/g, '').toLowerCase();
  if (!cleaned) return false;
  const rawParts = cleaned.split('+');
  if (rawParts.length >= 2 && rawParts.some(part => !part)) {
    return true;
  }
  const mods = new Set<string>();
  let mainKey: string | null = null;
  let nonModifierCount = 0;
  for (const part of rawParts.filter(Boolean)) {
    const mod = classifyCanonicalModifier(part);
    if (mod) {
      mods.add(mod);
      continue;
    }
    nonModifierCount += 1;
    const stripped = stripSingleSideSuffix(part);
    if (stripped === 'return' || stripped === 'enter' || stripped === 'kp_enter') {
      mainKey = 'return';
    } else if (
      stripped === 'backspace' || stripped === 'delete' || stripped === 'del'
      || stripped === 'forwarddelete' || stripped === 'back'
    ) {
      mainKey = 'delete';
    } else {
      mainKey = stripped;
    }
  }
  if (nonModifierCount > 1) return true;
  if (!mainKey) return false;
  if (mods.has('cmd') && (mainKey === 'q' || mainKey === 'w')) return true;
  if (mods.has('alt') && mainKey === 'f4') return true;
  if (mainKey === 'delete' && (mods.has('cmd') || mods.has('shift'))) return true;
  if (mainKey === 'return' && (mods.has('cmd') || mods.has('ctrl'))) return true;
  return false;
}

/** Strictly allows only `http:` and `https:` URLs with a valid host and no control chars, whitespace, or backslashes. */
export function isSafeHttpUrl(rawUrl: string): boolean {
  if (/[\x00-\x1f\x7f\\]/.test(rawUrl)) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return false;
  if (/[\s\x00-\x1f\x7f\\]/.test(trimmed)) return false;
  const schemeMatch = /^https?:\/\//i.exec(trimmed);
  if (!schemeMatch) return false;
  const afterScheme = trimmed.slice(schemeMatch[0].length);
  if (!afterScheme || /^[/?#\\]/.test(afterScheme)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.trim();
    if (!host || host === '.' || host === '..') return false;
    return true;
  } catch {
    return false;
  }
}

/** Host-side independent security classification for any incoming DSL action. */
export function dslActionRequiresConfirmation(action: CompactDslActionDescriptor): boolean {
  if (action.requiresConfirmation) return true;
  if (action.kind === 'confirm') return true;
  if (action.kind === 'key' || action.kind === 'key_down') {
    const combo = typeof action.payload.combo === 'string'
      ? action.payload.combo
      : (typeof action.payload.key === 'string' ? action.payload.key : '');
    if (isHighRiskKeyCombo(combo)) return true;
  }
  return false;
}

function parsePoint(token: string): [number, number] | null {
  const parts = token.split(',');
  if (parts.length !== 2) return null;
  const x = Number((parts[0] ?? '').trim());
  const y = Number((parts[1] ?? '').trim());
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (x < -16384 || x > 32768 || y < -16384 || y > 32768) return null;
  return [x, y];
}

function parseTwoCoords(rest: string): { x: number; y: number; tail: string } | null {
  const trimmed = rest.trimStart();
  if (!trimmed) return null;
  const ws = trimmed.search(/\s/);
  const first = ws === -1 ? trimmed : trimmed.slice(0, ws);
  const afterFirst = ws === -1 ? '' : trimmed.slice(ws).trimStart();
  const pt = parsePoint(first);
  if (pt) return { x: pt[0], y: pt[1], tail: afterFirst };
  const x = Number(first);
  const ws2 = afterFirst.search(/\s/);
  const second = ws2 === -1 ? afterFirst : afterFirst.slice(0, ws2);
  const y = Number(second);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !second) return null;
  return { x, y, tail: ws2 === -1 ? '' : afterFirst.slice(ws2).trimStart() };
}

function unescapeDslText(raw: string): string {
  return raw.replace(/\\([ntr\\])/g, (_, ch: string) => {
    if (ch === 'n') return '\n';
    if (ch === 't') return '\t';
    if (ch === 'r') return '\r';
    return '\\';
  });
}

/**
 * Mirrors the engine's compact-line action DSL grammar for host-side streaming
 * verification and direct SSE/delta ingestion.
 */
export function parseCompactDslLine(line: string): CompactDslActionDescriptor | null {
  const raw = line.trim();
  if (!raw || raw.length > 4096 || raw.startsWith('#') || raw.startsWith('//') || raw.startsWith('```')) {
    return null;
  }
  const normalized = raw.replace(/^dsl:\s*/i, '');
  const ws = normalized.search(/\s/);
  const verb = (ws === -1 ? normalized : normalized.slice(0, ws)).toLowerCase();
  const rest = ws === -1 ? '' : normalized.slice(ws).trim();

  switch (verb) {
    case 'move': {
      const coords = parseTwoCoords(rest);
      if (!coords || coords.tail) return null;
      return { kind: 'move', payload: { x: coords.x, y: coords.y }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'click': {
      if (!rest) {
        return { kind: 'click', payload: { button: 'left', clickCount: 1 }, requiresConfirmation: false, rawLine: normalized };
      }
      const coords = parseTwoCoords(rest);
      const tail = coords ? coords.tail : rest;
      let button = 'left';
      let clickCount = 1;
      let confirm = false;
      for (const token of tail.split(/\s+/).filter(Boolean)) {
        const lower = token.toLowerCase();
        if (lower === 'left' || lower === 'right') button = lower;
        else if (lower === 'double') clickCount = 2;
        else if (lower === 'triple') clickCount = 3;
        else if (lower === 'confirm') confirm = true;
        else return null;
      }
      return {
        kind: 'click',
        payload: { button, clickCount, ...(coords ? { x: coords.x, y: coords.y } : {}) },
        requiresConfirmation: confirm,
        rawLine: normalized,
      };
    }
    case 'drag': {
      const p1 = parseTwoCoords(rest);
      if (!p1) return null;
      const p2 = parseTwoCoords(p1.tail);
      if (!p2 || p2.tail) return null;
      return { kind: 'drag', payload: { fromX: p1.x, fromY: p1.y, toX: p2.x, toY: p2.y }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'scroll': {
      const p1 = parseTwoCoords(rest);
      if (!p1) return null;
      const d = parseTwoCoords(p1.tail);
      if (!d || d.tail) return null;
      return { kind: 'scroll', payload: { x: p1.x, y: p1.y, deltaX: d.x, deltaY: d.y }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'type': {
      if (!rest) return null;
      const text = unescapeDslText(rest);
      if (text.length > 2000) return null;
      return { kind: 'type', payload: { text }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'key': {
      if (!rest || rest.length > 64) return null;
      return { kind: 'key', payload: { combo: rest }, requiresConfirmation: isHighRiskKeyCombo(rest), rawLine: normalized };
    }
    case 'wait': {
      const ms = Number(rest.replace(/ms$/i, '').trim());
      if (!Number.isInteger(ms) || ms <= 0 || ms > 5000) return null;
      return { kind: 'wait', payload: { durationMs: ms }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'open': {
      if (isSafeHttpUrl(rest)) {
        return { kind: 'open_url', payload: { url: rest.trim() }, requiresConfirmation: false, rawLine: normalized };
      }
      if (/^app\s+/i.test(rest)) {
        const app = rest.replace(/^app\s+/i, '').trim();
        if (!app) return null;
        return { kind: 'open_app', payload: { app }, requiresConfirmation: false, rawLine: normalized };
      }
      return null;
    }
    case 'open_app': {
      if (!rest) return null;
      return { kind: 'open_app', payload: { app: rest }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'open_url': {
      if (!isSafeHttpUrl(rest)) return null;
      return { kind: 'open_url', payload: { url: rest.trim() }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'focus_app':
    case 'focus': {
      if (!rest) return null;
      return { kind: 'focus_app', payload: { app: rest }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'window_frame': {
      const pos = parseTwoCoords(rest);
      if (!pos) return null;
      const size = parseTwoCoords(pos.tail);
      if (!size || size.x < 120 || size.y < 80) return null;
      const app = size.tail.trim();
      return {
        kind: 'window_frame',
        payload: { x: pos.x, y: pos.y, width: size.x, height: size.y, ...(app ? { app } : {}) },
        requiresConfirmation: false,
        rawLine: normalized,
      };
    }
    case 'confirm': {
      const firstWs = rest.search(/\s/);
      if (firstWs === -1) return null;
      const timeoutMs = Number(rest.slice(0, firstWs).replace(/ms$/i, ''));
      if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000) return null;
      const coords = parseTwoCoords(rest.slice(firstWs).trimStart());
      if (!coords) return null;
      return {
        kind: 'confirm',
        payload: { timeoutMs, x: coords.x, y: coords.y, label: coords.tail || 'Confirm action' },
        requiresConfirmation: true,
        rawLine: normalized,
      };
    }
    case 'guide': {
      if (rest.toLowerCase() === 'clear') {
        return { kind: 'guide', payload: { clear: true }, requiresConfirmation: false, rawLine: normalized };
      }
      const shapeWs = rest.search(/\s/);
      if (shapeWs === -1) return null;
      const shape = rest.slice(0, shapeWs).toLowerCase();
      const shapeRest = rest.slice(shapeWs).trim();
      if (shape === 'ring') {
        const c = parseTwoCoords(shapeRest);
        if (!c) return null;
        const rWs = c.tail.search(/\s/);
        const rToken = rWs === -1 ? c.tail : c.tail.slice(0, rWs);
        const radius = Number(rToken) || 36;
        const label = rWs === -1 ? '' : c.tail.slice(rWs).trim();
        return { kind: 'guide', payload: { shape: 'ring', x: c.x, y: c.y, radius: Math.max(8, Math.min(400, radius)), label }, requiresConfirmation: false, rawLine: normalized };
      }
      if (shape === 'box') {
        const c = parseTwoCoords(shapeRest);
        if (!c) return null;
        const s = parseTwoCoords(c.tail);
        if (!s) return null;
        return { kind: 'guide', payload: { shape: 'box', x: c.x, y: c.y, width: Math.max(8, Math.min(4096, s.x)), height: Math.max(8, Math.min(4096, s.y)), label: s.tail }, requiresConfirmation: false, rawLine: normalized };
      }
      return null;
    }
    default:
      return null;
  }
}

interface ResponseExecutionState {
  responseId: string;
  controller: AbortController;
  buffer: string;
  discardingUntilNewline: boolean;
  nextSeq: number;
  emittedRawLines: string[];
  seenActionIds: Set<string>;
  dedupedCount: number;
  cancelled: boolean;
  leakedAfterCancelCount: number;
  firstActionDispatchedAtMs: number | null;
  firstActionStartedAtMs: number | null;
  responseCompletedAtMs: number | null;
  records: CompactDslExecutionRecord[];
  queue: Promise<void>;
}

/**
 * Executes compact-line companion DSL actions incrementally as each line
 * arrives over a realtime engine stream or SSE connection — without waiting
 * for `response.completed` — while enforcing strict deduplication, confirmation
 * gates, and immediate emergency-stop cancellation.
 */
export class StreamingDslExecutor {
  private readonly responses = new Map<string, ResponseExecutionState>();

  constructor(private readonly deps: StreamingDslExecutorDeps) {}

  private ensureState(responseId: string): ResponseExecutionState {
    let state = this.responses.get(responseId);
    if (!state) {
      state = {
        responseId,
        controller: new AbortController(),
        buffer: '',
        discardingUntilNewline: false,
        nextSeq: 0,
        emittedRawLines: [],
        seenActionIds: new Set(),
        dedupedCount: 0,
        cancelled: false,
        leakedAfterCancelCount: 0,
        firstActionDispatchedAtMs: null,
        firstActionStartedAtMs: null,
        responseCompletedAtMs: null,
        records: [],
        queue: Promise.resolve(),
      };
      this.responses.set(responseId, state);
      if (this.responses.size > 32) {
        const oldest = this.responses.keys().next().value;
        if (oldest) this.responses.delete(oldest);
      }
    }
    return state;
  }

  /** Accepts an already-parsed `companion.dsl.action` envelope from the Rust engine. */
  enqueueEnvelope(envelope: CompactDslDispatchEnvelope): boolean {
    const state = this.ensureState(envelope.responseId);
    if (state.cancelled || state.controller.signal.aborted) {
      return false;
    }
    if (state.seenActionIds.has(envelope.actionId)) {
      state.dedupedCount += 1;
      return false;
    }
    state.seenActionIds.add(envelope.actionId);
    if (envelope.seq > state.nextSeq) state.nextSeq = envelope.seq;
    if (state.firstActionDispatchedAtMs === null) {
      state.firstActionDispatchedAtMs = envelope.dispatchedAtMs;
    }
    this.deps.onStatusChange?.({ phase: 'dispatching', responseId: envelope.responseId, actionId: envelope.actionId });

    state.queue = state.queue.then(async () => {
      if (state.cancelled || state.controller.signal.aborted) {
        state.records.push({
          responseId: envelope.responseId,
          actionId: envelope.actionId,
          seq: envelope.seq,
          kind: envelope.action.kind,
          dispatchedAtMs: envelope.dispatchedAtMs,
          startedAtMs: Date.now(),
          finishedAtMs: Date.now(),
          status: 'cancelled',
        });
        return;
      }
      const startedAtMs = Date.now();
      if (state.firstActionStartedAtMs === null) state.firstActionStartedAtMs = startedAtMs;

      // Host-independent fail-closed checks on direct enqueueEnvelope calls:
      // 1) Block non-http(s) URLs before execution regardless of upstream flags.
      if (envelope.action.kind === 'open_url') {
        const rawUrl = typeof envelope.action.payload.url === 'string' ? envelope.action.payload.url : '';
        if (!isSafeHttpUrl(rawUrl)) {
          state.records.push({
            responseId: envelope.responseId,
            actionId: envelope.actionId,
            seq: envelope.seq,
            kind: envelope.action.kind,
            dispatchedAtMs: envelope.dispatchedAtMs,
            startedAtMs,
            finishedAtMs: Date.now(),
            status: 'denied',
            error: 'Unsafe URL protocol rejected',
          });
          this.deps.onStatusChange?.({ phase: 'denied', responseId: envelope.responseId, actionId: envelope.actionId, reason: 'unsafe_url' });
          return;
        }
      }
      // 2) Reject malformed modifier chords (e.g. cmd_l_r+q, c_lmd+q) outright.
      if (envelope.action.kind === 'key' || envelope.action.kind === 'key_down') {
        const combo = typeof envelope.action.payload.combo === 'string'
          ? envelope.action.payload.combo
          : (typeof envelope.action.payload.key === 'string' ? envelope.action.payload.key : '');
        if (hasMalformedKeyChord(combo)) {
          state.records.push({
            responseId: envelope.responseId,
            actionId: envelope.actionId,
            seq: envelope.seq,
            kind: envelope.action.kind,
            dispatchedAtMs: envelope.dispatchedAtMs,
            startedAtMs,
            finishedAtMs: Date.now(),
            status: 'denied',
            error: 'Malformed keyboard modifier chord rejected',
          });
          this.deps.onStatusChange?.({ phase: 'denied', responseId: envelope.responseId, actionId: envelope.actionId, reason: 'malformed_key_chord' });
          return;
        }
      }

      const requiresConfirmation = envelope.requiresConfirmation || dslActionRequiresConfirmation(envelope.action);
      if (requiresConfirmation) {
        if (!this.deps.confirmAction) {
          state.cancelled = true;
          state.controller.abort(new Error('Confirmation gate is required for this action'));
          state.records.push({
            responseId: envelope.responseId,
            actionId: envelope.actionId,
            seq: envelope.seq,
            kind: envelope.action.kind,
            dispatchedAtMs: envelope.dispatchedAtMs,
            startedAtMs,
            finishedAtMs: Date.now(),
            status: 'denied',
            error: 'No confirmation coordinator configured',
          });
          this.deps.onStatusChange?.({ phase: 'denied', responseId: envelope.responseId, actionId: envelope.actionId, reason: 'confirmation_missing' });
          return;
        }
        const approved = await this.deps.confirmAction(envelope, state.controller.signal).catch(() => false);
        if (!approved || state.cancelled || state.controller.signal.aborted) {
          state.cancelled = true;
          state.controller.abort(new Error('Confirmation denied'));
          state.records.push({
            responseId: envelope.responseId,
            actionId: envelope.actionId,
            seq: envelope.seq,
            kind: envelope.action.kind,
            dispatchedAtMs: envelope.dispatchedAtMs,
            startedAtMs,
            finishedAtMs: Date.now(),
            status: approved ? 'cancelled' : 'denied',
          });
          this.deps.onStatusChange?.({ phase: approved ? 'cancelled' : 'denied', responseId: envelope.responseId, actionId: envelope.actionId, reason: 'confirmation_denied' });
          return;
        }
      }

      if (state.cancelled || state.controller.signal.aborted) {
        state.records.push({
          responseId: envelope.responseId,
          actionId: envelope.actionId,
          seq: envelope.seq,
          kind: envelope.action.kind,
          dispatchedAtMs: envelope.dispatchedAtMs,
          startedAtMs,
          finishedAtMs: Date.now(),
          status: 'cancelled',
        });
        return;
      }

      const executionEnvelope: CompactDslDispatchEnvelope = requiresConfirmation
        ? {
          ...envelope,
          requiresConfirmation: true,
          action: {
            ...envelope.action,
            requiresConfirmation: true,
            payload: {
              ...envelope.action.payload,
              confirmedByUser: true,
              confirmedAtMs: Date.now(),
            },
          },
        }
        : envelope;

      try {
        await this.deps.executeAction(executionEnvelope, state.controller.signal);
        if (state.cancelled) {
          state.leakedAfterCancelCount += 1;
        }
        state.records.push({
          responseId: envelope.responseId,
          actionId: envelope.actionId,
          seq: envelope.seq,
          kind: envelope.action.kind,
          dispatchedAtMs: envelope.dispatchedAtMs,
          startedAtMs,
          finishedAtMs: Date.now(),
          status: 'executed',
        });
      } catch (err) {
        const cancelled = state.cancelled || state.controller.signal.aborted;
        state.records.push({
          responseId: envelope.responseId,
          actionId: envelope.actionId,
          seq: envelope.seq,
          kind: envelope.action.kind,
          dispatchedAtMs: envelope.dispatchedAtMs,
          startedAtMs,
          finishedAtMs: Date.now(),
          status: cancelled ? 'cancelled' : 'error',
          error: err instanceof Error ? err.message : String(err),
        });
        // A failed focus or resize invalidates every subsequent coordinate.
        // Do not let a queued click fall through to the previous application.
        if (!cancelled) this.cancelResponse(state.responseId, 'action_failed');
      }
    });
    return true;
  }

  /** Feeds incremental text delta directly (for SSE or local streaming pipelines). */
  pushTextDelta(responseId: string, delta: string): number {
    if (!delta) return 0;
    const state = this.ensureState(responseId);
    if (state.cancelled) return 0;
    let dispatched = 0;
    let rest = delta;
    while (rest.length > 0) {
      const nl = rest.indexOf('\n');
      if (nl !== -1) {
        const segment = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (state.discardingUntilNewline) {
          state.buffer = '';
          state.discardingUntilNewline = false;
          continue;
        }
        if (state.buffer.length + segment.length > MAX_LINE_BYTES) {
          state.buffer = '';
          continue;
        }
        const line = (state.buffer + segment).replace(/\r$/, '');
        state.buffer = '';
        if (this.dispatchParsedLine(state, line)) dispatched += 1;
      } else {
        if (state.discardingUntilNewline) {
          break;
        }
        if (state.buffer.length + rest.length > MAX_LINE_BYTES || state.buffer.length + rest.length > MAX_RESPONSE_BUFFER_BYTES) {
          state.buffer = '';
          state.discardingUntilNewline = true;
          break;
        }
        state.buffer += rest;
        break;
      }
    }
    return dispatched;
  }

  private dispatchParsedLine(state: ResponseExecutionState, line: string): boolean {
    if (state.cancelled) return false;
    const parsed = parseCompactDslLine(line);
    if (!parsed) return false;
    const seq = state.nextSeq + 1;
    const actionId = `${state.responseId}:${seq}`;
    state.nextSeq = seq;
    state.emittedRawLines.push(parsed.rawLine);
    return this.enqueueEnvelope({
      responseId: state.responseId,
      actionId,
      seq,
      dispatchedAtMs: Date.now(),
      requiresConfirmation: parsed.requiresConfirmation,
      action: parsed,
    });
  }

  /** Marks response completion, flushing any trailing line and deduping full replays. */
  markResponseCompleted(responseId: string, options?: { completedAtMs?: number; fullText?: string }): void {
    const state = this.ensureState(responseId);
    state.responseCompletedAtMs = options?.completedAtMs ?? Date.now();
    if (!state.cancelled && !state.discardingUntilNewline && state.buffer.trim()) {
      const tail = state.buffer;
      state.buffer = '';
      this.dispatchParsedLine(state, tail);
    } else {
      state.buffer = '';
      state.discardingUntilNewline = false;
    }
    if (!state.cancelled && options?.fullText) {
      const parsedLines = options.fullText
        .split(/\r?\n/)
        .map(line => parseCompactDslLine(line)?.rawLine ?? null)
        .filter((v): v is string => v !== null);
      const already = state.emittedRawLines.length;
      if (parsedLines.length <= already) {
        state.dedupedCount += parsedLines.length;
      } else {
        let matched = 0;
        while (matched < already && parsedLines[matched] === state.emittedRawLines[matched]) matched += 1;
        state.dedupedCount += matched;
        for (const extra of parsedLines.slice(Math.max(matched, already))) {
          this.dispatchParsedLine(state, extra);
        }
      }
    }
    this.deps.onStatusChange?.({ phase: state.cancelled ? 'cancelled' : 'completed', responseId });
  }

  /** Handles raw engine `session/realtimeEvent` JSON directly. */
  handleEngineRealtimeEvent(event: Row): boolean {
    const type = typeof event.type === 'string' ? event.type : '';
    if (type === 'companion.dsl.action') {
      const rawAction = event.action && typeof event.action === 'object' ? event.action as Row : null;
      if (!rawAction || typeof rawAction.kind !== 'string') return false;
      const responseId = typeof event.responseId === 'string' ? event.responseId : 'default';
      const seq = typeof event.seq === 'number' ? event.seq : 0;
      const actionId = typeof event.actionId === 'string' ? event.actionId : `${responseId}:${seq || randomUUID()}`;
      const payload = rawAction.payload && typeof rawAction.payload === 'object' ? rawAction.payload as Row : {};
      const kind = rawAction.kind as CompactDslActionDescriptor['kind'];
      if (kind === 'open_url') {
        const url = typeof payload.url === 'string' ? payload.url : '';
        if (!isSafeHttpUrl(url)) {
          this.deps.onStatusChange?.({ phase: 'denied', responseId, actionId, reason: 'unsafe_url_scheme' });
          return false;
        }
      }
      const descriptor: CompactDslActionDescriptor = {
        kind,
        payload,
        requiresConfirmation: rawAction.requiresConfirmation === true || event.requiresConfirmation === true,
        rawLine: typeof rawAction.rawLine === 'string' ? rawAction.rawLine : rawAction.kind,
      };
      // Host-side independent security verification: never trust a forged `requiresConfirmation: false`.
      const enforcedConfirm = dslActionRequiresConfirmation(descriptor);
      descriptor.requiresConfirmation = enforcedConfirm;
      return this.enqueueEnvelope({
        responseId,
        actionId,
        seq,
        dispatchedAtMs: typeof event.dispatchedAtMs === 'number' ? event.dispatchedAtMs : Date.now(),
        requiresConfirmation: enforcedConfirm,
        action: descriptor,
      });
    }
    if (
      type === 'response.output_text.delta'
      || type === 'response.text.delta'
      || type === 'response.companion_dsl.delta'
      || type === 'conversation.output_transcript.delta'
    ) {
      const responseId = typeof event.responseId === 'string'
        ? event.responseId
        : (typeof event.response_id === 'string' ? event.response_id : 'default');
      const delta = typeof event.delta === 'string' ? event.delta : (typeof event.text === 'string' ? event.text : '');
      if (!delta) return false;
      return this.pushTextDelta(responseId, delta) > 0;
    }
    if (type === 'companion.dsl.completed' || type === 'response.completed' || type === 'response.done') {
      const responseId = typeof event.responseId === 'string'
        ? event.responseId
        : (typeof event.response_id === 'string' ? event.response_id : 'default');
      this.markResponseCompleted(responseId, {
        completedAtMs: typeof event.completedAtMs === 'number' ? event.completedAtMs : Date.now(),
      });
      return true;
    }
    if (type === 'companion.dsl.cancelled') {
      const ids = Array.isArray(event.responseIds) ? event.responseIds.filter((v): v is string => typeof v === 'string') : [];
      const reason = typeof event.reason === 'string' ? event.reason : 'cancelled';
      if (ids.length) {
        for (const id of ids) this.cancelResponse(id, reason);
      } else {
        this.cancelAll(reason);
      }
      return true;
    }
    return false;
  }

  /** Emergency stop for a single response: aborts in-flight action and drops remaining queue. */
  cancelResponse(responseId: string, reason = 'emergency_stop'): boolean {
    const state = this.responses.get(responseId);
    // Transport completion may precede the final queued action. Only a drained
    // completed response is immutable (0x1003a18d0).
    if (!state || state.cancelled || (state.responseCompletedAtMs !== null && state.records.length === state.seenActionIds.size)) return false;
    state.cancelled = true;
    state.buffer = '';
    state.discardingUntilNewline = false;
    state.controller.abort(new Error(`Streaming DSL cancelled: ${reason}`));
    this.deps.onStatusChange?.({ phase: 'cancelled', responseId, reason });
    return true;
  }

  /** Emergency stop for all active streaming responses (e.g. Esc key or session end). */
  cancelAll(reason = 'emergency_stop'): number {
    let count = 0;
    for (const id of this.responses.keys()) {
      if (this.cancelResponse(id, reason)) count++;
    }
    return count;
  }

  async waitForResponse(responseId: string): Promise<StreamingDslResponseMetrics> {
    const state = this.responses.get(responseId);
    if (!state) {
      return {
        responseId,
        firstActionDispatchedAtMs: null,
        firstActionStartedAtMs: null,
        responseCompletedAtMs: null,
        preemptionLeadMs: null,
        executedCount: 0,
        dedupedCount: 0,
        cancelled: false,
        leakedAfterCancelCount: 0,
        records: [],
      };
    }
    await state.queue;
    const preemptionLeadMs = state.firstActionDispatchedAtMs !== null && state.responseCompletedAtMs !== null
      ? Math.max(0, state.responseCompletedAtMs - state.firstActionDispatchedAtMs)
      : null;
    return {
      responseId: state.responseId,
      firstActionDispatchedAtMs: state.firstActionDispatchedAtMs,
      firstActionStartedAtMs: state.firstActionStartedAtMs,
      responseCompletedAtMs: state.responseCompletedAtMs,
      preemptionLeadMs,
      executedCount: state.records.filter(r => r.status === 'executed').length,
      dedupedCount: state.dedupedCount,
      cancelled: state.cancelled,
      leakedAfterCancelCount: state.leakedAfterCancelCount,
      records: [...state.records],
    };
  }
}
