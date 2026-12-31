import { randomUUID } from 'node:crypto';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';

type Row = Record<string, unknown>;

function object(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export const SYMBOLIC_HOTKEY_NAMES = new Set<string>([
  'mission_control',
  'application_windows',
  'show_desktop',
  'launchpad',
  'notification_center',
  'do_not_disturb',
  'stage_manager',
  'spotlight',
  'spotlight_window',
  'siri',
  'dictation',
  'character_viewer',
  'quick_note',
  'space_left',
  'space_right',
  'switch_to_desktop_1',
  'switch_to_desktop_2',
  'switch_to_desktop_3',
  'switch_to_desktop_4',
  'move_focus_to_menu_bar',
  'move_focus_to_dock',
  'move_focus_to_active_or_next_window',
  'move_focus_to_window_toolbar',
  'move_focus_to_floating_window',
  'move_focus_to_next_window',
  'move_focus_to_status_menus',
  'change_the_way_tab_moves_focus',
  'turn_keyboard_access_on_or_off',
  'screenshot_full',
  'screenshot_full_clipboard',
  'screenshot_selection',
  'screenshot_selection_clipboard',
  'screenshot_options',
  'look_up_word',
]);

function normalizeSymbolicHotkeyName(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function canonicalHeldModifierName(rawKey: string): string | null {
  const token = rawKey.trim().toLowerCase();
  if (!token) return null;
  let side: 'left' | 'right' | null = null;
  let base = token;
  if (base.startsWith('right_')) {
    side = 'right';
    base = base.slice(6);
  } else if (base.startsWith('left_')) {
    side = 'left';
    base = base.slice(5);
  } else if (base.endsWith('_r')) {
    side = 'right';
    base = base.slice(0, -2);
  } else if (base.endsWith('_l')) {
    side = 'left';
    base = base.slice(0, -2);
  }
  let canonical: string | null = null;
  if (base === 'command' || base === 'cmd' || base === 'super' || base === 'meta' || base === 'win' || base === 'windows') {
    canonical = 'command';
  } else if (base === 'shift') {
    canonical = 'shift';
  } else if (base === 'option' || base === 'alt' || base === 'opt') {
    canonical = 'option';
  } else if (base === 'control' || base === 'ctrl') {
    canonical = 'control';
  } else if (base === 'fn' || base === 'globe') {
    canonical = 'fn';
  }
  if (!canonical) return null;
  return side === 'right' ? `right_${canonical}` : canonical;
}

export function normalizeScreenCommandType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('screen.')) {
    return `computer.${trimmed.slice('screen.'.length)}`;
  }
  return trimmed;
}

function point(value: unknown): { x: number; y: number } | undefined {
  if (Array.isArray(value) && value.length >= 2) {
    const px = finiteNumber(object(value[0])?.absolute ?? value[0]);
    const py = finiteNumber(object(value[1])?.absolute ?? value[1]);
    return px !== undefined && py !== undefined ? { x: px, y: py } : undefined;
  }
  const obj = object(value);
  if (!obj) return undefined;
  const px = finiteNumber(object(obj.x)?.absolute ?? obj.x);
  const py = finiteNumber(object(obj.y)?.absolute ?? obj.y);
  return px !== undefined && py !== undefined ? { x: px, y: py } : undefined;
}

function resolveAxis(axisVal: unknown, cursorAxis: number | undefined): { value?: number; needsCursor?: boolean } {
  const direct = finiteNumber(axisVal);
  if (direct !== undefined) return { value: direct };
  const obj = object(axisVal);
  if (!obj) return {};
  const abs = finiteNumber(obj.absolute);
  if (abs !== undefined) return { value: abs };
  const rel = finiteNumber(obj.relative);
  if (rel !== undefined) {
    if (cursorAxis === undefined) return { needsCursor: true };
    return { value: cursorAxis + rel };
  }
  return {};
}

function resolveMovePoint(command: Row, cursor?: { x: number; y: number }): { point?: { x: number; y: number }; invalid?: boolean } {
  if ('at' in command) {
    const pt = point(command.at);
    return pt ? { point: pt } : { invalid: true };
  }
  if ('absolute' in command) {
    const pt = point(command.absolute);
    return pt ? { point: pt } : { invalid: true };
  }
  if ('relative' in command) {
    if (!cursor) return { invalid: true };
    const rel = Array.isArray(command.relative)
      ? { x: finiteNumber(command.relative[0]), y: finiteNumber(command.relative[1]) }
      : { x: finiteNumber(object(command.relative)?.x), y: finiteNumber(object(command.relative)?.y) };
    if (rel.x === undefined || rel.y === undefined) return { invalid: true };
    return { point: { x: cursor.x + rel.x, y: cursor.y + rel.y } };
  }
  if ('dx' in command || 'dy' in command) {
    if (!cursor) return { invalid: true };
    const dx = finiteNumber(command.dx ?? 0);
    const dy = finiteNumber(command.dy ?? 0);
    if (dx === undefined || dy === undefined) return { invalid: true };
    return { point: { x: cursor.x + dx, y: cursor.y + dy } };
  }
  const rx = resolveAxis(command.x, cursor?.x);
  const ry = resolveAxis(command.y, cursor?.y);
  if (rx.needsCursor || ry.needsCursor || rx.value === undefined || ry.value === undefined) {
    return { invalid: true };
  }
  return { point: { x: rx.value, y: ry.value } };
}

function parseRectGeometry(command: Row): { x: number; y: number; width: number; height: number } | undefined {
  const rectField = command.rect ?? command.bounds;
  if (Array.isArray(rectField) && rectField.length >= 4) {
    const x = finiteNumber(rectField[0]);
    const y = finiteNumber(rectField[1]);
    const w = finiteNumber(rectField[2]);
    const h = finiteNumber(rectField[3]);
    if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && w > 0 && h > 0) {
      return { x, y, width: w, height: h };
    }
  }
  const src = object(rectField) ?? command;
  const atPt = point(src.at ?? src.origin);
  const x = finiteNumber(src.x) ?? atPt?.x;
  const y = finiteNumber(src.y) ?? atPt?.y;
  const sizeArr = Array.isArray(src.size) ? src.size : undefined;
  const sizeObj = object(src.size);
  const w = finiteNumber(src.width ?? src.w ?? sizeObj?.width ?? sizeObj?.w ?? sizeArr?.[0]);
  const h = finiteNumber(src.height ?? src.h ?? sizeObj?.height ?? sizeObj?.h ?? sizeArr?.[1]);
  if (x !== undefined && y !== undefined && w !== undefined && h !== undefined && w > 0 && h > 0) {
    return { x, y, width: w, height: h };
  }
  const from = point(command.from ?? command.start ?? command.p1);
  const to = point(command.to ?? command.end ?? command.p2);
  if (from && to) {
    const minX = Math.min(from.x, to.x);
    const minY = Math.min(from.y, to.y);
    const width = Math.max(4, Math.abs(to.x - from.x));
    const height = Math.max(4, Math.abs(to.y - from.y));
    return { x: minX, y: minY, width, height };
  }
  if (Array.isArray(command.points) && command.points.length >= 2) {
    const pts = command.points.map(point).filter((p): p is { x: number; y: number } => Boolean(p));
    if (pts.length >= 2) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const p of pts) {
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
      }
      return {
        x: minX,
        y: minY,
        width: Math.max(4, maxX - minX),
        height: Math.max(4, maxY - minY),
      };
    }
  }
  return undefined;
}

function parsePointArray(raw: unknown): Array<{ x: number; y: number }> {
  if (!Array.isArray(raw)) return [];
  const out: Array<{ x: number; y: number }> = [];
  for (const item of raw) {
    const pt = point(item);
    if (pt) out.push(pt);
    if (out.length >= 256) break;
  }
  return out;
}

function discretizeArc(
  cx: number,
  cy: number,
  radius: number,
  rawStart: number,
  rawEnd: number,
  forceDegrees: boolean,
): Array<{ x: number; y: number }> {
  const isDegrees = forceDegrees || Math.abs(rawStart) > Math.PI * 2 + 0.01 || Math.abs(rawEnd) > Math.PI * 2 + 0.01;
  const startRad = isDegrees ? (rawStart * Math.PI) / 180 : rawStart;
  const endRad = isDegrees ? (rawEnd * Math.PI) / 180 : rawEnd;
  const steps = 24;
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i <= steps; i++) {
    const t = startRad + ((endRad - startRad) * i) / steps;
    pts.push({
      x: Math.round((cx + Math.cos(t) * radius) * 100) / 100,
      y: Math.round((cy + Math.sin(t) * radius) * 100) / 100,
    });
  }
  return pts;
}

function normalizeKeyToken(rawToken: string): string {
  const trimmed = rawToken.trim();
  if (trimmed === '+') return 'plus';
  if (trimmed.length > 2 && trimmed.endsWith('++')) {
    return `${trimmed.slice(0, -1)}plus`;
  }
  return trimmed;
}

function extractKeyList(raw: unknown): string[] | undefined {
  if (typeof raw === 'string' && raw.trim() && raw.length <= 100) {
    return [normalizeKeyToken(raw)];
  }
  if (Array.isArray(raw) && raw.length > 0 && raw.length <= 8) {
    const parts: string[] = [];
    for (const entry of raw) {
      if (typeof entry !== 'string' || !entry.trim() || entry.length > 48) return undefined;
      parts.push(normalizeKeyToken(entry));
    }
    return parts;
  }
  return undefined;
}

export interface InputBoundary {
  eventId: string;
  afterNtpMs: number;
  requirePicture: boolean;
  pictureReady: boolean;
  submissionId: string;
  accepted: boolean;
  labelsOnly: boolean;
  onProgress(): void;
}

export type ScreenCommandExecuteResult = boolean | {
  ok: boolean;
  reason?: string;
};

export interface ScreenCommandTraceEntry {
  batchSeq: number;
  commandId: string;
  type: string;
  op: string;
  status: 'succeeded' | 'skipped' | 'failed' | 'cancelled' | 'preview';
  code?: string;
  reason?: string;
  durationMs?: number;
  reviewBlocked: boolean;
  heldModifiersCount: number;
  heldButtonsCount: number;
  textBytes?: number;
}

export interface CanvasSurfaceRecord {
  id: string;
  title?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  visible: boolean;
}

interface CommandSink {
  label(text: string, final: boolean): void;
  execute(action: CompactDslActionDescriptor, signal: AbortSignal): Promise<ScreenCommandExecuteResult>;
  send(payload: Row): void;
  hangup(): void;
  inspect?(): Promise<void>;
  trace?(entry: ScreenCommandTraceEntry): void;
}

interface ClickHistory {
  x: number;
  y: number;
  button: string;
  count: number;
  atMs: number;
}

type CommandReceiptStatus = 'succeeded' | 'skipped' | 'failed';

const CLICK_PACING_WINDOW_MS = 450;
const CLICK_PACING_RADIUS_PX = 4;

export class ScreenCommands {
  private readonly partial = new Map<string, Row>();
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, AbortController>();
  private readonly retired = new Set<string>();
  private readonly heldKeys = new Set<string>();
  private readonly heldModifiers: string[] = [];
  private readonly heldButtons = new Set<string>();
  private readonly canvases = new Map<string, CanvasSurfaceRecord>();
  private liveInkPoints: Array<{ x: number; y: number }> = [];
  private tail = Promise.resolve();
  private lastBatch = -1;
  private stopped = false;
  /**
   * True only after a `computer.confirm` review is denied, cancelled, or withdrawn,
   * gating subsequent commands in that unapproved confirmation sequence until a new
   * user input/speech boundary or explicit `computer.stop` resets the gate.
   * Ordinary command failures or unknown commands NEVER lock the call.
   */
  private reviewBlocked = false;
  private preview?: string;
  private cursor?: { x: number; y: number };
  private lastClick?: ClickHistory;
  private confirmation?: AbortController;
  private boundary?: InputBoundary;

  constructor(private readonly sink: CommandSink) {}

  beginInput(boundary?: InputBoundary): void {
    this.interruptPendingForNewInput();
    for (const id of this.partial.keys()) this.retired.add(id);
    this.boundary = boundary;
    this.cursor = undefined;
    this.lastClick = undefined;
    this.preview = undefined;
    this.liveInkPoints = [];
    this.reviewBlocked = false;
    this.partial.clear();
  }

  /**
   * Aborts any in-flight pending commands and releases held synthetic inputs
   * during user barge-in / steering without tearing down the live WebRTC call.
   */
  interruptPendingForNewInput(): void {
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    for (const id of this.partial.keys()) this.retired.add(id);
    this.partial.clear();
    this.confirmation?.abort();
    this.confirmation = undefined;
    this.reviewBlocked = false;
    if (!this.stopped && (this.heldKeys.size > 0 || this.heldButtons.size > 0)) {
      this.clearAllHeldState();
      this.tail = this.tail.then(async () => {
        if (this.stopped) return;
        await this.sink.execute(
          { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
          new AbortController().signal,
        ).catch(() => false);
      });
    }
  }

  /**
   * Resets a prior denied-confirmation gate when the user begins a new spoken
   * utterance in an ongoing voice session without clobbering active batches.
   */
  resetReviewGateOnUserSpeech(): void {
    if (!this.confirmation) {
      this.reviewBlocked = false;
    }
  }

  isReviewBlocked(): boolean {
    return this.reviewBlocked;
  }

  heldModifierSnapshot(): string[] {
    return [...this.heldModifiers];
  }

  close(): void {
    this.stopped = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.partial.clear();
    this.retired.clear();
    this.heldKeys.clear();
    this.heldModifiers.length = 0;
    this.heldButtons.clear();
    this.canvases.clear();
    this.boundary = undefined;
  }

  // Command batches are connection-wide. Receipt of a label is not an end-of-turn
  // marker. Retire stale drafts through ready/cancelled and acknowledge them once.
  private outdated(event: Row, update: Row): boolean {
    const boundary = this.boundary;
    if (!boundary) return false;
    const submission = update.submission_id ?? event.submission_id;
    if (!boundary.accepted || !boundary.pictureReady) return true;
    if (submission != null && submission !== boundary.submissionId) return true;
    const stamp = update.input_video_capture_ntp_ms;
    // A continued draft inherits the correlation of its first accepted part.
    if (stamp == null || stamp === 0) {
      return boundary.requirePicture && submission == null && !this.partial.has(String(update.command_id));
    }
    return typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp < boundary.afterNtpMs;
  }

  private emitTrace(entry: Omit<ScreenCommandTraceEntry, 'reviewBlocked' | 'heldModifiersCount' | 'heldButtonsCount'>): void {
    this.sink.trace?.({
      ...entry,
      reviewBlocked: this.reviewBlocked,
      heldModifiersCount: this.heldModifiers.length,
      heldButtonsCount: this.heldButtons.size,
    });
  }

  private recordHeldKey(rawKey: string): void {
    const lower = rawKey.trim().toLowerCase();
    if (!lower) return;
    this.heldKeys.add(lower);
    const mod = canonicalHeldModifierName(lower);
    if (mod && !this.heldModifiers.includes(mod)) {
      this.heldModifiers.push(mod);
    }
  }

  private removeHeldKey(rawKey: string): void {
    const lower = rawKey.trim().toLowerCase();
    if (!lower) return;
    this.heldKeys.delete(lower);
    const mod = canonicalHeldModifierName(lower);
    if (mod) {
      const idx = this.heldModifiers.indexOf(mod);
      if (idx !== -1) this.heldModifiers.splice(idx, 1);
    }
  }

  private clearAllHeldState(): void {
    this.heldKeys.clear();
    this.heldModifiers.length = 0;
    this.heldButtons.clear();
  }

  private nextClickCount(x: number, y: number, button: string, explicitCount?: number): number {
    if (explicitCount !== undefined) {
      const clamped = Math.max(1, Math.min(3, Math.trunc(explicitCount)));
      this.lastClick = { x, y, button, count: clamped, atMs: Date.now() };
      return clamped;
    }
    const now = Date.now();
    const prev = this.lastClick;
    if (
      prev
      && prev.button === button
      && now - prev.atMs <= CLICK_PACING_WINDOW_MS
      && Math.hypot(x - prev.x, y - prev.y) <= CLICK_PACING_RADIUS_PX
    ) {
      const next = prev.count >= 3 ? 1 : prev.count + 1;
      this.lastClick = { x, y, button, count: next, atMs: now };
      return next;
    }
    this.lastClick = { x, y, button, count: 1, atMs: now };
    return 1;
  }

  handle(event: Row): void {
    if (this.stopped || event.type !== 'computer.commands' || !Array.isArray(event.updates)) return;
    if (typeof event.batch_seq !== 'number' || !Number.isSafeInteger(event.batch_seq) || event.batch_seq <= this.lastBatch) return;
    const batchSeq = event.batch_seq;
    this.lastBatch = batchSeq;
    for (const raw of event.updates) {
      const update = object(raw);
      const id = update?.command_id;
      if (!update || typeof id !== 'string' || !id || id.length > 256) continue;
      if (this.seen.size + this.retired.size >= 8192) return this.sink.hangup();
      const updateCmdType = normalizeScreenCommandType(update.command_type);
      if (update.op === 'cancelled') {
        const priorType = normalizeScreenCommandType(this.partial.get(id)?.type);
        const wasConfirm = priorType === 'computer.confirm'
          || (updateCmdType === 'computer.confirm' && !this.retired.has(id) && !this.outdated(event, update));
        if (wasConfirm) {
          this.reviewBlocked = true;
        }
        this.retired.delete(id);
        this.partial.delete(id);
        this.pending.get(id)?.abort();
        this.seen.add(id);
        if (this.preview === id) this.sink.label('', false);
        this.emitTrace({ batchSeq, commandId: id, type: priorType ?? updateCmdType ?? 'unknown', op: 'cancelled', status: 'cancelled' });
        continue;
      }
      if (this.seen.has(id) || (update.op !== 'begin' && update.op !== 'delta' && update.op !== 'ready')) continue;
      const rawCommand = object(update.command);
      const command = rawCommand
        ? { ...rawCommand, ...(normalizeScreenCommandType(rawCommand.type) ? { type: normalizeScreenCommandType(rawCommand.type) } : {}) }
        : undefined;
      const prior = this.partial.get(id);
      const previewObj = object(update.preview);
      const kind = normalizeScreenCommandType(command?.type ?? updateCmdType ?? prior?.type ?? previewObj?.type);
      if (this.retired.has(id) || this.outdated(event, update) || (this.boundary?.labelsOnly && kind !== 'computer.label')) {
        this.partial.delete(id);
        if (update.op === 'ready') {
          this.retired.delete(id);
          this.seen.add(id);
          this.receipt(id, 'skipped', { code: 'stale_context' });
          this.emitTrace({ batchSeq, commandId: id, type: kind ?? 'unknown', op: 'ready', status: 'skipped', code: 'stale_context' });
        } else {
          this.retired.add(id);
        }
        continue;
      }
      if (!this.partial.has(id) && this.partial.size + this.pending.size >= 128) return this.sink.hangup();
      if (kind !== 'computer.clear' && kind !== 'computer.annotations.clear') this.boundary?.onProgress();

      if (update.op === 'begin' || update.op === 'delta') {
        const draft: Row = { ...prior, ...(command ?? previewObj) };
        if (updateCmdType) {
          draft.type = updateCmdType;
        } else if (draft.type) {
          draft.type = normalizeScreenCommandType(draft.type);
        }
        if (typeof update.append === 'string' && (!update.field || update.field === 'text')) {
          draft.text = String(draft.text ?? '') + update.append;
        }
        if (typeof draft.text === 'string' && draft.text.length > 65536) return this.sink.hangup();
        this.partial.set(id, draft);
        if (draft.type === 'computer.label' && typeof draft.text === 'string' && !('at' in draft)) {
          this.preview = id;
          this.sink.label(draft.text, false);
        }
        continue;
      }

      // op === 'ready'
      this.partial.delete(id);
      this.seen.add(id);
      const mergedReady: Row | undefined = command && prior
        ? { ...prior, ...command, type: normalizeScreenCommandType(command.type ?? prior.type) }
        : (command ?? (prior ? { ...prior, type: normalizeScreenCommandType(prior.type) } : undefined));
      const readyType = normalizeScreenCommandType(mergedReady?.type);

      if (!mergedReady || !readyType) {
        this.receipt(id, 'failed', { code: 'invalid_command' });
        this.emitTrace({ batchSeq, commandId: id, type: 'unknown', op: 'ready', status: 'failed', code: 'invalid_command' });
        continue;
      }

      if (readyType === 'computer.clear') {
        this.preview = undefined;
        this.sink.label('', false);
        this.enqueueExecution(batchSeq, id, readyType, mergedReady);
        continue;
      }

      if (
        readyType === 'computer.confirm.cancel'
        || readyType === 'computer.cancel_confirmation'
        || readyType === 'computer.cancelConfirmation'
      ) {
        this.reviewBlocked = true;
        if (this.confirmation) {
          this.confirmation.abort();
          this.sink.send({ type: 'computer.input.nack', event_id: randomUUID(), reason: 'review_cancelled' });
        }
        this.receipt(id, 'succeeded');
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        continue;
      }

      if (readyType === 'computer.label' && !('at' in mergedReady)) {
        if (typeof mergedReady.text !== 'string') {
          this.receipt(id, 'failed', { code: 'invalid_command' });
          this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'failed', code: 'invalid_command' });
          continue;
        }
        this.preview = undefined;
        this.sink.label(mergedReady.text, true);
        this.receipt(id, 'succeeded');
        this.emitTrace({
          batchSeq,
          commandId: id,
          type: readyType,
          op: 'ready',
          status: 'succeeded',
          durationMs: 0,
          textBytes: Buffer.byteLength(mergedReady.text, 'utf8'),
        });
        continue;
      }

      if (readyType === 'computer.stop') {
        // Reference stop aborts in-flight actions in the active batch and releases
        // synthetic held inputs while keeping the live WebRTC call open.
        for (const controller of this.pending.values()) controller.abort();
        this.pending.clear();
        this.partial.clear();
        this.confirmation = undefined;
        this.reviewBlocked = false;
        const hadHeldInputs = this.heldKeys.size > 0 || this.heldButtons.size > 0;
        this.clearAllHeldState();
        if (hadHeldInputs) {
          this.tail = this.tail.then(async () => {
            await this.sink.execute(
              { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
              new AbortController().signal,
            ).catch(() => false);
          });
        }
        this.receipt(id, 'succeeded');
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        continue;
      }

      if (readyType === 'computer.hangup') {
        const hadHeldInputs = this.heldKeys.size > 0 || this.heldButtons.size > 0;
        this.clearAllHeldState();
        if (hadHeldInputs) {
          void this.sink.execute(
            { kind: 'release_held', payload: {}, requiresConfirmation: false, rawLine: 'release_held' },
            new AbortController().signal,
          ).catch(() => false);
        }
        this.receipt(id, 'succeeded');
        this.emitTrace({ batchSeq, commandId: id, type: readyType, op: 'ready', status: 'succeeded', durationMs: 0 });
        this.sink.hangup();
        return;
      }

      this.enqueueExecution(batchSeq, id, readyType, mergedReady);
    }
  }

  private enqueueExecution(batchSeq: number, id: string, readyType: string, ready: Row): void {
    const controller = new AbortController();
    this.pending.set(id, controller);
    if (readyType === 'computer.confirm') {
      if (this.confirmation) {
        this.reviewBlocked = true;
        this.confirmation.abort();
      } else {
        // A fresh explicit confirmation prompt starts a new gated review window.
        this.reviewBlocked = false;
      }
      this.confirmation = controller;
    }

    this.tail = this.tail.then(async () => {
      const startedAt = Date.now();
      try {
        if (this.stopped) return;
        if (controller.signal.aborted) {
          if (this.confirmation === controller) {
            this.confirmation = undefined;
            this.reviewBlocked = true;
          }
          this.receipt(id, 'skipped', { code: 'cancelled' });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'skipped',
            code: 'cancelled',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (this.reviewBlocked) {
          if (this.confirmation === controller) this.confirmation = undefined;
          this.receipt(id, 'skipped', { code: 'cancelled' });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'skipped',
            code: 'cancelled',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (readyType === 'computer.canvas.list') {
          const canvases = [...this.canvases.values()];
          this.receipt(id, 'succeeded', { output: { canvases } });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'succeeded',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        if (readyType === 'computer.inspect') {
          await this.sink.inspect?.().catch(() => {});
          const inspectAction: CompactDslActionDescriptor = {
            kind: 'inspect',
            payload: {},
            requiresConfirmation: false,
            rawLine: 'inspect',
          };
          await this.sink.execute(inspectAction, controller.signal).catch(() => true);
          this.receipt(id, 'succeeded');
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: 'succeeded',
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        const translated = this.translateCommand(readyType, ready);
        if (!translated.ok) {
          if (this.confirmation === controller) this.confirmation = undefined;
          this.receipt(id, translated.status, { code: translated.code });
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status: translated.status,
            code: translated.code,
            durationMs: Date.now() - startedAt,
          });
          return;
        }

        let allOk = true;
        let failureReason: string | undefined;
        for (const action of translated.actions) {
          if (controller.signal.aborted) {
            allOk = false;
            failureReason = 'aborted';
            break;
          }
          const execRes = await this.sink.execute(action, controller.signal).catch((err: unknown) => ({
            ok: false,
            reason: err instanceof Error ? err.message.slice(0, 160) : 'execute_threw',
          }));
          const ok = typeof execRes === 'boolean' ? execRes : execRes.ok;
          if (!ok) {
            allOk = false;
            failureReason = typeof execRes === 'object' && execRes && typeof execRes.reason === 'string'
              ? execRes.reason.slice(0, 160)
              : 'executor_returned_false';
            break;
          }
        }

        const wasConfirm = readyType === 'computer.confirm';
        if (this.confirmation === controller) this.confirmation = undefined;

        if (!allOk || controller.signal.aborted) {
          if (wasConfirm) {
            this.reviewBlocked = true;
            this.cursor = undefined;
            if (!this.stopped) {
              this.receipt(id, 'skipped', { code: 'cancelled' });
            }
            this.emitTrace({
              batchSeq,
              commandId: id,
              type: readyType,
              op: 'ready',
              status: 'skipped',
              code: 'cancelled',
              ...(failureReason ? { reason: failureReason } : {}),
              durationMs: Date.now() - startedAt,
            });
            return;
          }
          const status: CommandReceiptStatus = controller.signal.aborted ? 'skipped' : 'failed';
          const code = controller.signal.aborted ? 'cancelled' : 'execution_failed';
          if (!this.stopped) {
            this.receipt(id, status, { code });
          }
          this.emitTrace({
            batchSeq,
            commandId: id,
            type: readyType,
            op: 'ready',
            status,
            code,
            ...(failureReason ? { reason: failureReason } : {}),
            durationMs: Date.now() - startedAt,
            ...(translated.textBytes !== undefined ? { textBytes: translated.textBytes } : {}),
          });
          return;
        }

        // Apply post-execution state transitions only after native execution succeeds.
        translated.onCommit?.();
        if (readyType === 'computer.label' && 'at' in ready) {
          this.sink.send({ type: 'computer.label.updated', event_id: randomUUID(), command_id: id });
        }
        if (!this.stopped) {
          this.receipt(id, 'succeeded', {
            review: wasConfirm,
            ...(translated.output ? { output: translated.output } : {}),
          });
        }
        this.emitTrace({
          batchSeq,
          commandId: id,
          type: readyType,
          op: 'ready',
          status: 'succeeded',
          durationMs: Date.now() - startedAt,
          ...(translated.textBytes !== undefined ? { textBytes: translated.textBytes } : {}),
        });
      } finally {
        this.pending.delete(id);
      }
    });
  }

  private translateCommand(
    readyType: string,
    command: Row,
  ):
    | {
      ok: true;
      actions: CompactDslActionDescriptor[];
      output?: Row;
      textBytes?: number;
      onCommit?: () => void;
    }
    | {
      ok: false;
      status: CommandReceiptStatus;
      code: string;
    } {
    const mk = (
      kind: CompactDslActionDescriptor['kind'],
      payload: Row,
      requiresConfirmation = false,
    ): CompactDslActionDescriptor => ({
      kind,
      payload,
      requiresConfirmation,
      rawLine: kind,
    });

    const hasExplicitCoords = 'at' in command || 'absolute' in command || 'x' in command || 'y' in command;
    const explicitPt = hasExplicitCoords ? point(command.at ?? command.absolute ?? command) : undefined;

    switch (readyType) {
      case 'computer.move': {
        const resolved = resolveMovePoint(command, this.cursor);
        if (!resolved.point || resolved.invalid) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const target = resolved.point;
        const dragButton = this.heldButtons.values().next().value;
        const action = dragButton
          ? mk('mouse_move', { x: target.x, y: target.y, button: dragButton })
          : mk('move', { x: target.x, y: target.y });
        return {
          ok: true,
          actions: [action],
          onCommit: () => {
            this.cursor = target;
          },
        };
      }

      case 'computer.click':
      case 'computer.double_click':
      case 'computer.triple_click':
      case 'computer.right_click':
      case 'computer.middle_click': {
        if (this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        const defaultButton = readyType === 'computer.right_click'
          ? 'right'
          : (readyType === 'computer.middle_click' ? 'middle' : 'left');
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : defaultButton;
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const forcedCount = readyType === 'computer.double_click'
          ? 2
          : (readyType === 'computer.triple_click' ? 3 : finiteNumber(command.count ?? command.click_count ?? command.clicks));
        const clickCount = this.nextClickCount(target.x, target.y, button, forcedCount);
        return {
          ok: true,
          actions: [mk('click', { x: target.x, y: target.y, button, clickCount })],
          onCommit: () => {
            this.cursor = target;
          },
        };
      }

      case 'computer.drag': {
        if ('from' in command || 'to' in command) {
          const from = point(command.from) ?? this.cursor;
          const to = point(command.to);
          if (!from || !to) return { ok: false, status: 'failed', code: 'invalid_command' };
          return {
            ok: true,
            actions: [mk('drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y })],
            onCommit: () => {
              this.cursor = to;
            },
          };
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : 'left';
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        if (this.heldButtons.has(button)) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        return {
          ok: true,
          actions: [mk('mouse_down', { x: target.x, y: target.y, button })],
          onCommit: () => {
            this.heldButtons.add(button);
            this.cursor = target;
          },
        };
      }

      case 'computer.down':
      case 'computer.mouse_down': {
        if ('key' in command || 'keys' in command) {
          return this.translateCommand('computer.hold', command);
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : 'left';
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        if (this.heldButtons.has(button)) {
          return { ok: false, status: 'failed', code: 'mouse_button_held' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        return {
          ok: true,
          actions: [mk('mouse_down', { x: target.x, y: target.y, button })],
          onCommit: () => {
            this.heldButtons.add(button);
            this.cursor = target;
          },
        };
      }

      case 'computer.up':
      case 'computer.mouse_up': {
        if ('key' in command || 'keys' in command) {
          return this.translateCommand('computer.release', command);
        }
        const button = typeof command.button === 'string' ? command.button.toLowerCase() : (this.heldButtons.values().next().value ?? 'left');
        if (button !== 'left' && button !== 'right' && button !== 'middle') {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        return {
          ok: true,
          actions: [mk('mouse_up', { ...(target ? { x: target.x, y: target.y } : {}), button })],
          onCommit: () => {
            this.heldButtons.delete(button);
            if (target) this.cursor = target;
          },
        };
      }

      case 'computer.scroll': {
        const target = hasExplicitCoords ? explicitPt : this.cursor;
        if (!target) {
          return hasExplicitCoords
            ? { ok: false, status: 'failed', code: 'invalid_command' }
            : { ok: false, status: 'skipped', code: 'cancelled' };
        }
        let dx = finiteNumber(command.dx ?? command.delta_x ?? 0);
        let dy = finiteNumber(command.dy ?? command.delta_y ?? 0);
        if (typeof command.direction === 'string') {
          const amount = Math.abs(finiteNumber(command.amount ?? command.clicks ?? 180) ?? 180);
          const dir = command.direction.toLowerCase();
          if (dir === 'down') dy = -amount;
          else if (dir === 'up') dy = amount;
          else if (dir === 'right') dx = -amount;
          else if (dir === 'left') dx = amount;
        }
        if (dx === undefined || dy === undefined) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        return {
          ok: true,
          actions: [mk('scroll', { x: target.x, y: target.y, deltaX: dx, deltaY: dy })],
          onCommit: () => {
            this.cursor = target;
          },
        };
      }

      case 'computer.hold': {
        const keys = extractKeyList(command.key ?? command.keys ?? command.modifier ?? command.character);
        if (!keys) return { ok: false, status: 'failed', code: 'invalid_command' };
        for (const k of keys) {
          if (this.heldKeys.has(k.toLowerCase())) {
            return { ok: false, status: 'failed', code: 'key_already_held' };
          }
        }
        return {
          ok: true,
          actions: keys.map(k => mk('key_down', { key: k, combo: k })),
          onCommit: () => {
            for (const k of keys) this.recordHeldKey(k);
          },
        };
      }

      case 'computer.press': {
        const keys = extractKeyList(command.key ?? command.character ?? command.combo ?? command.keys);
        if (!keys) return { ok: false, status: 'failed', code: 'invalid_command' };
        if (keys.length === 1 && this.heldKeys.has(keys[0]!.toLowerCase())) {
          return { ok: false, status: 'failed', code: 'key_already_held' };
        }
        const combo = keys.join('+');
        const fullCombo = this.heldModifiers.length > 0 && !combo.includes('+')
          ? [...this.heldModifiers, combo].join('+')
          : combo;
        return {
          ok: true,
          actions: [mk('key', { combo: fullCombo, key: fullCombo })],
        };
      }

      case 'computer.release': {
        const keys = extractKeyList(command.key ?? command.keys ?? command.modifier);
        if (keys) {
          return {
            ok: true,
            actions: keys.map(k => mk('key_up', { key: k, combo: k })),
            onCommit: () => {
              for (const k of keys) this.removeHeldKey(k);
            },
          };
        }
        if (typeof command.button === 'string') {
          const button = command.button.toLowerCase();
          if (button !== 'left' && button !== 'right' && button !== 'middle') {
            return { ok: false, status: 'failed', code: 'invalid_command' };
          }
          return {
            ok: true,
            actions: [mk('mouse_up', { ...(this.cursor ? { x: this.cursor.x, y: this.cursor.y } : {}), button })],
            onCommit: () => {
              this.heldButtons.delete(button);
            },
          };
        }
        return {
          ok: true,
          actions: [mk('release_held', {})],
          onCommit: () => {
            this.clearAllHeldState();
          },
        };
      }

      case 'computer.hotkey': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        const raw = command.name ?? command.hotkey ?? command.key ?? command.combo ?? command.keys;
        if (typeof raw === 'string' && raw.trim() && raw.length <= 100) {
          const normalizedSymbolic = normalizeSymbolicHotkeyName(raw);
          if (SYMBOLIC_HOTKEY_NAMES.has(normalizedSymbolic)) {
            return {
              ok: true,
              actions: [mk('symbolic_hotkey', { hotkey: normalizedSymbolic, name: normalizedSymbolic })],
            };
          }
          return {
            ok: true,
            actions: [mk('key', { combo: raw.trim() })],
          };
        }
        const keys = extractKeyList(raw);
        if (keys) {
          const joined = keys.join('+');
          return {
            ok: true,
            actions: [mk('key', { combo: joined })],
          };
        }
        return { ok: false, status: 'failed', code: 'invalid_command' };
      }

      case 'computer.text':
      case 'computer.type': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        if (typeof command.text !== 'string' || command.text.length > 8192) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const textBytes = Buffer.byteLength(command.text, 'utf8');
        if (command.text.length === 0) {
          return { ok: true, actions: [], textBytes };
        }
        return {
          ok: true,
          actions: [mk('type', { text: command.text })],
          textBytes,
        };
      }

      case 'computer.open_app':
      case 'computer.activate':
      case 'computer.focus_app': {
        const appName = command.name ?? command.app ?? command.bundle_id ?? command.target;
        if (typeof appName !== 'string' || !appName.trim() || appName.length > 256) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const kind = readyType === 'computer.focus_app' ? 'focus_app' : 'open_app';
        return {
          ok: true,
          actions: [mk(kind, { app: appName.trim() })],
        };
      }

      case 'computer.sleep': {
        const rawMs = finiteNumber(command.ms ?? command.duration_ms)
          ?? (finiteNumber(command.seconds) !== undefined ? finiteNumber(command.seconds)! * 1000 : undefined);
        if (rawMs === undefined || rawMs < 0 || rawMs > 10_000) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        return {
          ok: true,
          actions: [mk('wait', { durationMs: Math.round(rawMs) })],
        };
      }

      case 'computer.wait': {
        let durationMs = finiteNumber(command.ms ?? command.duration_ms);
        const ts = finiteNumber(command.timestamp ?? command.until_ms ?? command.until);
        if (durationMs === undefined && ts !== undefined) {
          if (ts > 1_000_000_000_000) {
            durationMs = Math.max(0, ts - Date.now());
          } else if (ts > 1_000_000_000) {
            durationMs = Math.max(0, ts * 1000 - Date.now());
          } else {
            const uptimeSec = process.uptime();
            durationMs = Math.max(0, (ts - uptimeSec) * 1000);
          }
          durationMs = Math.min(10_000, durationMs);
        }
        if (durationMs === undefined) durationMs = 250;
        if (durationMs < 0 || durationMs > 10_000) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        return {
          ok: true,
          actions: [mk('wait', { durationMs: Math.round(durationMs) })],
        };
      }

      case 'computer.confirm': {
        if (this.heldKeys.size > 0 || this.heldButtons.size > 0) {
          return { ok: false, status: 'failed', code: 'input_held' };
        }
        const label = command.text ?? command.title ?? command.action ?? command.label;
        if (typeof label !== 'string' || !label.trim()) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const at = explicitPt ?? this.cursor;
        const timeoutMs = typeof command.ms === 'number' && command.ms > 0 ? Math.min(15_000, command.ms) : 10_000;
        return {
          ok: true,
          actions: [
            mk(
              'confirm',
              {
                ...(at ? { x: at.x, y: at.y } : {}),
                label: label.slice(0, 300),
                review: true,
                timeoutMs,
              },
              true,
            ),
          ],
          onCommit: () => {
            if (at) this.cursor = at;
          },
        };
      }

      case 'computer.label': {
        const at = point(command.at);
        const text = typeof command.text === 'string' ? command.text : '';
        if (!at || !text.trim() || text.length > 1000) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: 'label',
              x: at.x,
              y: at.y,
              label: text.slice(0, 300),
              ...(typeof command.color === 'string' ? { color: command.color } : {}),
            }),
          ],
          textBytes: Buffer.byteLength(text, 'utf8'),
        };
      }

      case 'computer.box':
      case 'computer.rect': {
        const geom = parseRectGeometry(command);
        if (!geom) return { ok: false, status: 'failed', code: 'invalid_command' };
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: 'box',
              ...geom,
              ...(typeof command.color === 'string' ? { color: command.color } : {}),
              ...(finiteNumber(command.stroke_width ?? command.strokeWidth ?? command.width_px) !== undefined
                ? { strokeWidth: finiteNumber(command.stroke_width ?? command.strokeWidth ?? command.width_px) }
                : {}),
              ...(finiteNumber(command.opacity) !== undefined ? { opacity: finiteNumber(command.opacity) } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.fill':
      case 'computer.platter': {
        const geom = parseRectGeometry(command);
        if (!geom) return { ok: false, status: 'failed', code: 'invalid_command' };
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: 'marker',
              ...geom,
              ...(typeof command.color === 'string' ? { color: command.color } : {}),
              opacity: finiteNumber(command.opacity) ?? (readyType === 'computer.platter' ? 0.45 : 0.28),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.line': {
        let pts = parsePointArray(command.points);
        if (pts.length < 2) {
          const p0 = point(command.from ?? command.start ?? { x: command.x1, y: command.y1 });
          const p1 = point(command.to ?? command.end ?? { x: command.x2, y: command.y2 });
          if (p0 && p1) pts = [p0, p1];
        }
        if (pts.length < 2) return { ok: false, status: 'failed', code: 'invalid_command' };
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: command.arrow === true ? 'arrow' : 'stroke',
              points: pts,
              ...(typeof command.color === 'string' ? { color: command.color } : {}),
              ...(finiteNumber(command.width ?? command.stroke_width) !== undefined
                ? { width: finiteNumber(command.width ?? command.stroke_width) }
                : {}),
              ...(finiteNumber(command.opacity) !== undefined ? { opacity: finiteNumber(command.opacity) } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.circle': {
        const center = point(command.at ?? command.center ?? command);
        const radius = finiteNumber(command.radius ?? command.r);
        if (!center || radius === undefined || radius <= 0) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: 'ring',
              x: center.x,
              y: center.y,
              radius,
              ...(typeof command.color === 'string' ? { color: command.color } : {}),
              ...(finiteNumber(command.width ?? command.stroke_width) !== undefined
                ? { width: finiteNumber(command.width ?? command.stroke_width) }
                : {}),
              ...(finiteNumber(command.opacity) !== undefined ? { opacity: finiteNumber(command.opacity) } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.arc': {
        const center = point(command.at ?? command.center ?? command);
        const radius = finiteNumber(command.radius ?? command.r);
        const startAngle = finiteNumber(command.start_angle ?? command.startAngle ?? command.from_angle) ?? 0;
        const sweep = finiteNumber(command.sweep ?? command.angle);
        const endAngle = finiteNumber(command.end_angle ?? command.endAngle ?? command.to_angle)
          ?? (sweep !== undefined ? startAngle + sweep : undefined);
        if (!center || radius === undefined || radius <= 0 || endAngle === undefined) {
          return { ok: false, status: 'failed', code: 'invalid_command' };
        }
        const points = discretizeArc(center.x, center.y, radius, startAngle, endAngle, command.degrees === true);
        const arcColor = typeof (command.color ?? command.strokeColor ?? command.stroke_color) === 'string'
          ? String(command.color ?? command.strokeColor ?? command.stroke_color)
          : undefined;
        return {
          ok: true,
          actions: [
            mk('guide', {
              shape: 'stroke',
              points,
              ...(arcColor ? { color: arcColor } : {}),
              ...(finiteNumber(command.width ?? command.stroke_width) !== undefined
                ? { width: finiteNumber(command.width ?? command.stroke_width) }
                : {}),
              ...(finiteNumber(command.opacity) !== undefined ? { opacity: finiteNumber(command.opacity) } : {}),
              ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
            }),
          ],
        };
      }

      case 'computer.polyline':
      case 'computer.ink': {
        const rawColor = command.color ?? command.strokeColor ?? command.stroke_color ?? command.fillColor ?? command.fill_color;
        const baseColor = typeof rawColor === 'string' ? rawColor : undefined;
        const baseWidth = finiteNumber(command.width ?? command.stroke_width);
        const baseOpacity = finiteNumber(command.opacity);

        const rawEvt = typeof (command.eventType ?? command.event_type ?? command.phase ?? command.action) === 'string'
          ? String(command.eventType ?? command.event_type ?? command.phase ?? command.action).toLowerCase()
          : '';
        if (rawEvt === 'clear' || rawEvt === 'cancel' || command.clear === true) {
          this.liveInkPoints = [];
          return { ok: true, actions: [mk('guide', { clear: true })] };
        }

        const items: Row[] = [];
        const pushPointsAsItem = (
          pts: Array<{ x: number; y: number }>,
          strokeObj?: Row,
        ): void => {
          if (pts.length === 0) return;
          const sColor = typeof (strokeObj?.color ?? strokeObj?.strokeColor ?? strokeObj?.stroke_color) === 'string'
            ? String(strokeObj?.color ?? strokeObj?.strokeColor ?? strokeObj?.stroke_color)
            : baseColor;
          const sWidth = finiteNumber(strokeObj?.width ?? strokeObj?.stroke_width) ?? baseWidth;
          const sOpacity = finiteNumber(strokeObj?.opacity) ?? baseOpacity;
          if (pts.length === 1) {
            const firstPt = pts[0]!;
            items.push({
              shape: 'ring',
              x: firstPt.x,
              y: firstPt.y,
              radius: Math.max(3, sWidth ?? 4),
              ...(sColor ? { color: sColor } : {}),
              ...(sWidth !== undefined ? { width: sWidth } : {}),
              ...(sOpacity !== undefined ? { opacity: sOpacity } : {}),
            });
            return;
          }
          items.push({
            shape: command.arrow === true || strokeObj?.arrow === true ? 'arrow' : 'stroke',
            points: pts,
            ...(sColor ? { color: sColor } : {}),
            ...(sWidth !== undefined ? { width: sWidth } : {}),
            ...(sOpacity !== undefined ? { opacity: sOpacity } : {}),
            ...(typeof command.label === 'string' ? { label: command.label.slice(0, 200) } : {}),
          });
        };

        const rawStrokes = Array.isArray(command.strokes)
          ? command.strokes
          : (Array.isArray(command.ink)
            ? command.ink
            : (Array.isArray(command.marks)
              ? command.marks
              : (Array.isArray(command.shapes) ? command.shapes : undefined)));
        if (rawStrokes) {
          if (rawStrokes.length === 0) {
            return { ok: true, actions: [mk('guide', { clear: true })] };
          }
          for (const rawStroke of rawStrokes) {
            const strokeObj = object(rawStroke);
            const pts = parsePointArray(strokeObj ? (strokeObj.points ?? strokeObj.path) : rawStroke);
            if (pts.length >= 1) {
              pushPointsAsItem(pts, strokeObj);
            } else if (strokeObj) {
              const single = point(strokeObj.point ?? strokeObj.at ?? strokeObj);
              if (single) pushPointsAsItem([single], strokeObj);
            }
          }
        }

        if (command.stroke !== undefined) {
          const strokeObj = object(command.stroke);
          const pts = parsePointArray(strokeObj ? (strokeObj.points ?? strokeObj.path) : command.stroke);
          if (pts.length >= 1) {
            pushPointsAsItem(pts, strokeObj);
          } else if (strokeObj) {
            const single = point(strokeObj.point ?? strokeObj.at ?? strokeObj);
            if (single) pushPointsAsItem([single], strokeObj);
          }
        }

        const directPts = parsePointArray(command.points ?? command.path);
        if (directPts.length >= 1) {
          pushPointsAsItem(directPts);
        }

        const eventPt = point(command.point ?? command.at ?? command);
        if (rawEvt || (items.length === 0 && eventPt)) {
          if (rawEvt === 'begin' || rawEvt === 'start' || rawEvt === 'down') {
            this.liveInkPoints = eventPt ? [eventPt] : [];
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
          } else if (rawEvt === 'move' || rawEvt === 'append' || rawEvt === 'update') {
            if (eventPt) this.liveInkPoints.push(eventPt);
            if (this.liveInkPoints.length > 256) this.liveInkPoints.shift();
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
          } else if (rawEvt === 'end' || rawEvt === 'up' || rawEvt === 'finish') {
            if (eventPt) this.liveInkPoints.push(eventPt);
            if (this.liveInkPoints.length > 0) pushPointsAsItem([...this.liveInkPoints]);
            this.liveInkPoints = [];
          } else if (eventPt) {
            pushPointsAsItem([eventPt]);
          }
        }

        if (items.length === 0) return { ok: false, status: 'failed', code: 'invalid_command' };
        return {
          ok: true,
          actions: [mk('guide', { items })],
        };
      }

      case 'computer.angle': {
        const vertex = point(command.vertex ?? command.at ?? command.center ?? command);
        let p1 = point(command.from ?? command.p1 ?? command.ray1 ?? command.a);
        let p2 = point(command.to ?? command.p2 ?? command.ray2 ?? command.b);
        const radius = finiteNumber(command.radius ?? command.r) ?? 40;
        const startA = finiteNumber(command.start_angle ?? command.startAngle);
        const endA = finiteNumber(command.end_angle ?? command.endAngle);
        if (vertex && (!p1 || !p2) && startA !== undefined && endA !== undefined) {
          const isDeg = command.degrees === true || Math.abs(startA) > Math.PI * 2 + 0.01 || Math.abs(endA) > Math.PI * 2 + 0.01;
          const r1 = isDeg ? (startA * Math.PI) / 180 : startA;
          const r2 = isDeg ? (endA * Math.PI) / 180 : endA;
          p1 = { x: vertex.x + Math.cos(r1) * radius * 1.8, y: vertex.y + Math.sin(r1) * radius * 1.8 };
          p2 = { x: vertex.x + Math.cos(r2) * radius * 1.8, y: vertex.y + Math.sin(r2) * radius * 1.8 };
        }
        if (!vertex || !p1 || !p2) return { ok: false, status: 'failed', code: 'invalid_command' };
        const a1 = Math.atan2(p1.y - vertex.y, p1.x - vertex.x);
        const a2 = Math.atan2(p2.y - vertex.y, p2.x - vertex.x);
        const arcRadius = Math.max(12, Math.min(radius, Math.hypot(p1.x - vertex.x, p1.y - vertex.y) * 0.45));
        const arcPts = discretizeArc(vertex.x, vertex.y, arcRadius, a1, a2, false);
        const deg = Math.round((Math.abs(a2 - a1) * 180) / Math.PI);
        const color = typeof command.color === 'string' ? command.color : undefined;
        const label = typeof command.label === 'string' ? command.label.slice(0, 120) : `${deg}°`;
        return {
          ok: true,
          actions: [
            mk('guide', {
              items: [
                { shape: 'stroke', points: [vertex, p1], ...(color ? { color } : {}) },
                { shape: 'stroke', points: [vertex, p2], ...(color ? { color } : {}) },
                { shape: 'stroke', points: arcPts, ...(color ? { color } : {}), label },
              ],
            }),
          ],
        };
      }

      case 'computer.annotations.clear':
      case 'computer.clear': {
        return {
          ok: true,
          actions: [mk('guide', { clear: true })],
        };
      }

      case 'computer.canvas': {
        const id = typeof (command.id ?? command.canvas_id) === 'string' && String(command.id ?? command.canvas_id).trim()
          ? String(command.id ?? command.canvas_id).trim().slice(0, 120)
          : 'default';
        const opRaw = typeof (command.action ?? command.op) === 'string'
          ? String(command.action ?? command.op).toLowerCase()
          : (command.visible === false ? 'close' : 'open');
        const visible = opRaw !== 'close' && opRaw !== 'destroy' && opRaw !== 'hide' && command.visible !== false;
        const geom = parseRectGeometry(command);
        const prev = this.canvases.get(id);
        const record: CanvasSurfaceRecord = {
          id,
          title: typeof command.title === 'string' ? command.title.slice(0, 160) : prev?.title,
          x: geom?.x ?? finiteNumber(command.x) ?? prev?.x,
          y: geom?.y ?? finiteNumber(command.y) ?? prev?.y,
          width: geom?.width ?? finiteNumber(command.width) ?? prev?.width,
          height: geom?.height ?? finiteNumber(command.height) ?? prev?.height,
          visible,
        };
        const ink = opRaw === 'clear' ? [] : (Array.isArray(command.ink) ? command.ink : undefined);
        const shapes = opRaw === 'clear' ? [] : (Array.isArray(command.shapes) ? command.shapes : undefined);
        return {
          ok: true,
          actions: [
            mk('canvas', {
              id,
              visible,
              ...(record.title ? { title: record.title } : {}),
              ...(record.x !== undefined ? { x: record.x } : {}),
              ...(record.y !== undefined ? { y: record.y } : {}),
              ...(record.width !== undefined ? { width: record.width } : {}),
              ...(record.height !== undefined ? { height: record.height } : {}),
              ...(typeof command.frosted === 'boolean' ? { frosted: command.frosted } : {}),
              ...(typeof command.tint === 'string' ? { tint: command.tint } : {}),
              ...(ink !== undefined ? { ink } : {}),
              ...(shapes !== undefined ? { shapes } : {}),
            }),
          ],
          output: { canvas_id: id, visible },
          onCommit: () => {
            if (opRaw === 'destroy') {
              this.canvases.delete(id);
            } else {
              this.canvases.set(id, record);
            }
          },
        };
      }

      case 'computer.task.activate':
      case 'computer.task.dismiss':
      case 'computer.task.finish': {
        const taskOp = readyType.slice('computer.task.'.length);
        const taskId = typeof (command.task_id ?? command.id) === 'string' ? String(command.task_id ?? command.id).slice(0, 120) : undefined;
        return {
          ok: true,
          actions: [mk('task', { taskOp, ...(taskId ? { taskId } : {}) })],
        };
      }

      default:
        return { ok: false, status: 'failed', code: 'unsupported_command' };
    }
  }

  private receipt(
    command_id: string,
    status: CommandReceiptStatus,
    options?: { review?: boolean; code?: string; output?: Row },
  ): void {
    const result: Row = { command_id, status };
    if (status === 'skipped' || status === 'failed') {
      result.code = options?.code ?? (status === 'skipped' ? 'cancelled' : 'execution_failed');
    } else if (options?.review) {
      result.output = { review: 'continued' };
    } else if (options?.output) {
      result.output = options.output;
    }
    this.sink.send({
      type: 'computer.command.results',
      event_id: randomUUID(),
      results: [result],
      held_modifiers: [...this.heldModifiers],
    });
  }
}
