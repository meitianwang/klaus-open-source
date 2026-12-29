import { randomUUID } from 'node:crypto';
import type { Row } from './types';

export interface CompactDslActionDescriptor {
  kind: 'move' | 'click' | 'drag' | 'scroll' | 'type' | 'key' | 'wait' | 'open_url' | 'open_app' | 'confirm' | 'guide';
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

const HIGH_RISK_KEYS = new Set([
  'cmd+q', 'command+q', 'meta+q',
  'cmd+w', 'command+w', 'meta+w',
  'alt+f4',
  'cmd+backspace', 'cmd+delete', 'command+backspace', 'command+delete',
  'cmd+shift+backspace', 'cmd+shift+delete',
]);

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
      const keyNorm = rest.toLowerCase().replace(/\s+/g, '');
      return { kind: 'key', payload: { combo: rest }, requiresConfirmation: HIGH_RISK_KEYS.has(keyNorm), rawLine: normalized };
    }
    case 'wait': {
      const ms = Number(rest.replace(/ms$/i, '').trim());
      if (!Number.isInteger(ms) || ms <= 0 || ms > 5000) return null;
      return { kind: 'wait', payload: { durationMs: ms }, requiresConfirmation: false, rawLine: normalized };
    }
    case 'open': {
      if (/^https?:\/\//i.test(rest)) {
        return { kind: 'open_url', payload: { url: rest }, requiresConfirmation: false, rawLine: normalized };
      }
      if (/^app\s+/i.test(rest)) {
        const app = rest.replace(/^app\s+/i, '').trim();
        if (!app) return null;
        return { kind: 'open_app', payload: { app }, requiresConfirmation: false, rawLine: normalized };
      }
      return null;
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

      if (envelope.requiresConfirmation || envelope.action.requiresConfirmation) {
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

      try {
        await this.deps.executeAction(envelope, state.controller.signal);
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
      }
    });
    return true;
  }

  /** Feeds incremental text delta directly (for SSE or local streaming pipelines). */
  pushTextDelta(responseId: string, delta: string): number {
    if (!delta) return 0;
    const state = this.ensureState(responseId);
    if (state.cancelled) return 0;
    state.buffer += delta;
    let dispatched = 0;
    while (true) {
      const nl = state.buffer.indexOf('\n');
      if (nl === -1) break;
      const line = state.buffer.slice(0, nl).replace(/\r$/, '');
      state.buffer = state.buffer.slice(nl + 1);
      if (this.dispatchParsedLine(state, line)) dispatched += 1;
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
    if (!state.cancelled && state.buffer.trim()) {
      const tail = state.buffer;
      state.buffer = '';
      this.dispatchParsedLine(state, tail);
    } else {
      state.buffer = '';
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
      return this.enqueueEnvelope({
        responseId,
        actionId,
        seq,
        dispatchedAtMs: typeof event.dispatchedAtMs === 'number' ? event.dispatchedAtMs : Date.now(),
        requiresConfirmation: event.requiresConfirmation === true || rawAction.requiresConfirmation === true,
        action: {
          kind: rawAction.kind as CompactDslActionDescriptor['kind'],
          payload: rawAction.payload && typeof rawAction.payload === 'object' ? rawAction.payload as Row : {},
          requiresConfirmation: rawAction.requiresConfirmation === true || event.requiresConfirmation === true,
          rawLine: typeof rawAction.rawLine === 'string' ? rawAction.rawLine : rawAction.kind,
        },
      });
    }
    if (type === 'companion.dsl.completed') {
      const responseId = typeof event.responseId === 'string' ? event.responseId : 'default';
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
    if (!state || state.cancelled) return false;
    state.cancelled = true;
    state.buffer = '';
    state.controller.abort(new Error(`Streaming DSL cancelled: ${reason}`));
    this.deps.onStatusChange?.({ phase: 'cancelled', responseId, reason });
    return true;
  }

  /** Emergency stop for all active streaming responses (e.g. Esc key or session end). */
  cancelAll(reason = 'emergency_stop'): number {
    let count = 0;
    for (const [id, state] of this.responses) {
      if (!state.cancelled) {
        state.cancelled = true;
        state.buffer = '';
        state.controller.abort(new Error(`Streaming DSL cancelled: ${reason}`));
        this.deps.onStatusChange?.({ phase: 'cancelled', responseId: id, reason });
        count += 1;
      }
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
