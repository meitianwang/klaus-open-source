import { randomUUID } from 'node:crypto';
import type { CompactDslActionDescriptor } from '../services/computer-use/streaming-dsl-executor';

type Row = Record<string, unknown>;
function object(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function point(value: unknown): Row | undefined {
  const [x, y] = Array.isArray(value) ? value : [object(value)?.x, object(value)?.y];
  const px = object(x)?.absolute ?? x;
  const py = object(y)?.absolute ?? y;
  return Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : undefined;
}

// Translate only complete, supported commands. Never pass provider fields through
// as executable envelopes, approval decisions or host request identifiers.
function actionFor(command: Row, cursor?: Row): CompactDslActionDescriptor | undefined {
  const action = (kind: CompactDslActionDescriptor['kind'], payload: Row, requiresConfirmation = false) =>
    ({ kind, payload, requiresConfirmation, rawLine: kind });
  const explicit = command.at ?? command.absolute ?? command;
  const implicit = !('at' in command || 'absolute' in command || 'x' in command || 'y' in command);
  const at = implicit && (command.type === 'computer.click' || command.type === 'computer.scroll')
    ? cursor : point(explicit);
  switch (command.type) {
    case 'computer.move': return at && action('move', at);
    case 'computer.click': {
      const button = command.button ?? 'left';
      if (at && (button === 'left' || button === 'right' || button === 'middle')) return action('click', { ...at, button });
      break;
    }
    case 'computer.scroll':
      if (at && Number.isFinite(command.dx ?? 0) && Number.isFinite(command.dy ?? 0)) {
        return action('scroll', { ...at, deltaX: command.dx ?? 0, deltaY: command.dy ?? 0 });
      }
      break;
    case 'computer.drag': {
      const from = point(command.from), to = point(command.to);
      if (from && to) return action('drag', { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y });
      break;
    }
    case 'computer.hotkey':
    case 'computer.press': {
      const combo = command.key ?? command.character;
      if (typeof combo === 'string' && combo.trim() && combo.length <= 100) return action('key', { combo });
      break;
    }
    case 'computer.text':
      if (typeof command.text === 'string' && command.text.length <= 8192) return action('type', { text: command.text });
      break;
    case 'computer.activate':
      if (typeof command.name === 'string' && command.name.trim()) return action('open_app', { app: command.name });
      break;
    case 'computer.sleep':
    case 'computer.wait':
      if (typeof command.ms === 'number' && command.ms >= 0 && command.ms <= 5000) return action('wait', { durationMs: command.ms });
      break;
    case 'computer.confirm': {
      const label = command.text ?? command.title ?? command.action;
      if (typeof label === 'string' && label.trim()) {
        const timeoutMs = typeof command.ms === 'number' && command.ms > 0 ? Math.min(15000, command.ms) : 15000;
        return action('confirm', { ...at, label: label.slice(0, 300), review: true, timeoutMs }, true);
      }
    }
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

interface CommandSink {
  label(text: string, final: boolean): void;
  execute(action: CompactDslActionDescriptor, signal: AbortSignal): Promise<boolean>;
  send(payload: Row): void;
  hangup(): void;
}

export class ScreenCommands {
  private readonly partial = new Map<string, Row>();
  private readonly seen = new Set<string>();
  private readonly pending = new Map<string, AbortController>();
  private tail = Promise.resolve();
  private lastBatch = -1;
  private stopped = false;
  private blocked = false;
  private preview?: string;
  private cursor?: Row;
  private confirmation?: AbortController;
  private boundary?: InputBoundary;
  private readonly retired = new Set<string>();

  constructor(private readonly sink: CommandSink) {}

  beginInput(boundary?: InputBoundary): void {
    if (this.pending.size) throw new Error('Screen command still pending');
    for (const id of this.partial.keys()) this.retired.add(id);
    this.boundary = boundary;
    this.cursor = undefined;
    this.preview = undefined;
    this.blocked = false;
    this.partial.clear();
  }

  close(): void {
    this.stopped = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    this.partial.clear();
    this.retired.clear();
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

  handle(event: Row): void {
    if (this.stopped || event.type !== 'computer.commands' || !Array.isArray(event.updates)) return;
    if (typeof event.batch_seq !== 'number' || !Number.isSafeInteger(event.batch_seq) || event.batch_seq <= this.lastBatch) return;
    this.lastBatch = event.batch_seq;
    for (const raw of event.updates) {
      const update = object(raw);
      const id = update?.command_id;
      if (!update || typeof id !== 'string' || !id || id.length > 256) continue;
      if (this.seen.size + this.retired.size >= 8192) return this.sink.hangup();
      if (update.op === 'cancelled') {
        if (this.partial.get(id)?.type === 'computer.confirm'
            || (update.command_type === 'computer.confirm' && !this.retired.has(id) && !this.outdated(event, update))) {
          this.blocked = true;
        }
        this.retired.delete(id);
        this.partial.delete(id);
        this.pending.get(id)?.abort();
        this.seen.add(id);
        if (this.preview === id) this.sink.label('', false);
        continue;
      }
      if (this.seen.has(id) || (update.op !== 'begin' && update.op !== 'delta' && update.op !== 'ready')) continue;
      const command = object(update.command);
      const prior = this.partial.get(id);
      const kind = command?.type ?? update.command_type ?? prior?.type ?? object(update.preview)?.type;
      if (this.retired.has(id) || this.outdated(event, update) || (this.boundary?.labelsOnly && kind !== 'computer.label')) {
        this.partial.delete(id);
        if (update.op === 'ready') {
          this.retired.delete(id);
          this.seen.add(id);
          this.receipt(id, 'skipped', false, 'stale_context');
        } else {
          this.retired.add(id);
        }
        continue;
      }
      if (!this.partial.has(id) && this.partial.size + this.pending.size >= 128) return this.sink.hangup();
      if (kind !== 'computer.clear') this.boundary?.onProgress();
      if (update.op === 'begin' || update.op === 'delta') {
        const draft = { ...prior, ...(command ?? object(update.preview)) };
        if (update.command_type === 'computer.label' || update.command_type === 'computer.confirm') {
          draft.type = update.command_type;
        }
        if (typeof update.append === 'string' && (!update.field || update.field === 'text')) {
          draft.text = String(draft.text ?? '') + update.append;
        }
        if (typeof draft.text === 'string' && draft.text.length > 65536) return this.sink.hangup();
        this.partial.set(id, draft);
        if (draft.type === 'computer.label' && typeof draft.text === 'string') {
          this.preview = id;
          this.sink.label(draft.text, false);
        }
        continue;
      }
      this.partial.delete(id);
      this.seen.add(id);
      const ready = command ?? (prior?.type === 'computer.label' ? prior : undefined);
      if (ready?.type === 'computer.clear') {
        this.preview = undefined;
        this.sink.label('', false);
        this.receipt(id, 'succeeded');
      } else if (ready?.type === 'computer.cancel_confirmation' || ready?.type === 'computer.cancelConfirmation') {
        this.blocked = true;
        this.confirmation?.abort();
        this.receipt(id, 'succeeded');
      } else if (ready?.type === 'computer.label' && typeof ready.text === 'string') {
        this.preview = undefined;
        this.sink.label(ready.text, true);
        this.receipt(id, 'succeeded');
      } else if (ready?.type === 'computer.hangup' || ready?.type === 'computer.stop') {
        this.receipt(id, 'succeeded');
        this.sink.hangup();
        return;
      } else {
        const controller = new AbortController();
        this.pending.set(id, controller);
        if (ready?.type === 'computer.confirm') {
          if (this.confirmation) {
            this.blocked = true;
            this.confirmation.abort();
          }
          this.confirmation = controller;
        }
        this.tail = this.tail.then(async () => {
          // A button-only click can follow either a move or a review at the
          // intended point. Never read the user's live cursor.
          const action = ready && actionFor(ready, this.cursor);
          const ok = !!action && !this.blocked && !controller.signal.aborted
            && await this.sink.execute(action, controller.signal).catch(() => false);
          if (this.confirmation === controller) this.confirmation = undefined;
          if (!ok || controller.signal.aborted) this.blocked = true;
          if (!this.blocked && (action?.kind === 'move' || action?.kind === 'confirm')) {
            this.cursor = point(action.payload);
          } else if (action?.kind !== 'wait' || this.blocked) {
            this.cursor = undefined;
          }
          this.pending.delete(id);
          if (!this.stopped) this.receipt(id, this.blocked ? 'skipped' : 'succeeded', action?.kind === 'confirm');
        });
      }
    }
  }

  private receipt(command_id: string, status: 'succeeded' | 'skipped', review = false, code = 'cancelled'): void {
    const result: Row = { command_id, status };
    if (status === 'skipped') result.code = code;
    else if (review) result.output = { review: 'continued' };
    this.sink.send({ type: 'computer.command.results', event_id: randomUUID(), results: [result], held_modifiers: [] });
  }
}
