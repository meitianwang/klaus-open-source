import { createHash } from 'node:crypto';
import { mkdir, open, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  hasForbiddenNotificationChars,
  stripNotificationLabel,
  stripNotificationMultilineText,
} from '../../../contracts/approval-display-escape';
import { graphemeLength, truncateByGraphemes } from '../../../shared/grapheme-truncate';

export type MobilePushKind = 'done' | 'failed' | 'permission' | 'elicitation' | 'question';
export type MobilePushPermissionPreview = {
  requestId: string;
  toolName: string;
  message?: string;
  target?: string;
  toolCallId?: string;
};
export type MobilePushNotice = {
  eventId: string;
  sessionId: string;
  kind: MobilePushKind;
  occurredAt: number;
  resolved?: true;
  deviceName?: string;
  sessionTitle?: string;
  turnId?: string;
  previewText?: string;
  permissionPreview?: MobilePushPermissionPreview;
};

export function sanitizeMobilePushLabel(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripNotificationLabel(value);
  if (!cleaned) return undefined;
  return truncateByGraphemes(cleaned, maxLength, { ellipsis: '…' });
}

export function sanitizeMobilePushPreviewText(value: unknown, maxLength = 240): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = stripNotificationMultilineText(value);
  if (!cleaned) return undefined;
  return truncateByGraphemes(cleaned, maxLength, { ellipsis: '…' });
}
const MAX_PENDING = 128;
const MAX_OUTBOX_BYTES = 256 * 1024;
const MAX_AGE_MS = 60 * 60 * 1000;

/** An account-scoped, bounded outbox survives relay outages until durable server acceptance. */
export class MobilePushOutbox {
  private pending = new Map<string, MobilePushNotice>();
  private tail = Promise.resolve();
  readonly ready: Promise<void>;
  private readonly file: string;
  constructor(root: string, accountId: string, private readonly log: (event: string) => void = () => {}) {
    this.file = join(root, 'mobile-push', createHash('sha256').update(accountId).digest('hex') + '.json');
    this.ready = this.load();
  }
  private async load(): Promise<void> {
    try {
      const handle = await open(this.file, 'r');
      let text: string;
      try {
        if ((await handle.stat()).size > MAX_OUTBOX_BYTES) throw new Error('Outbox exceeds limit');
        const buffer = Buffer.alloc(MAX_OUTBOX_BYTES + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
          if (bytesRead === 0) break; length += bytesRead;
        }
        if (length > MAX_OUTBOX_BYTES) throw new Error('Outbox exceeds limit');
        text = buffer.subarray(0, length).toString('utf8');
      } finally { await handle.close(); }
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return;
      for (const value of parsed.slice(-MAX_PENDING)) if (valid(value) && value.occurredAt > Date.now() - MAX_AGE_MS) this.pending.set(value.eventId, value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('push_outbox_load_failed');
    }
  }
  enqueue(notice: MobilePushNotice): Promise<void> {
    return this.change(() => {
      if (!valid(notice) || this.pending.has(notice.eventId) && !notice.resolved) return;
      this.prune();
      if (this.pending.size >= MAX_PENDING) {
        this.pending.delete(this.pending.keys().next().value!); this.log('push_outbox_overflow');
      }
      this.pending.set(notice.eventId, notice);
    });
  }
  acknowledge(eventId: string, resolved = false): Promise<void> { return this.change(() => {
    if (Boolean(this.pending.get(eventId)?.resolved) === resolved) this.pending.delete(eventId);
  }); }
  notices(): MobilePushNotice[] { this.prune(); return [...this.pending.values()]; }
  private prune(): void {
    const cutoff = Date.now() - MAX_AGE_MS;
    for (const [id, row] of this.pending) if (row.occurredAt <= cutoff) this.pending.delete(id);
  }
  private change(change: () => void): Promise<void> {
    const operation = this.tail.then(async () => {
      await this.ready; change();
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const temporary = this.file + '.tmp';
      await writeFile(temporary, JSON.stringify([...this.pending.values()]), { mode: 0o600 });
      await rename(temporary, this.file);
    });
    this.tail = operation.catch(() => { this.log('push_outbox_save_failed'); });
    return operation;
  }
  flush(): Promise<void> { return this.tail; }
}
function valid(value: unknown): value is MobilePushNotice {
  if (!value || typeof value !== 'object') return false;
  const row = value as MobilePushNotice;
  const validLabel = (label: unknown, maxLength: number): boolean =>
    label === undefined || (typeof label === 'string' && label.length > 0 && graphemeLength(label) <= maxLength && !hasForbiddenNotificationChars(label, { allowNewlines: false }));
  const validText = (text: unknown, maxLength: number): boolean =>
    text === undefined || (typeof text === 'string' && text.length > 0 && graphemeLength(text) <= maxLength && !hasForbiddenNotificationChars(text, { allowNewlines: true }));
  const validPermissionPreview = (preview: unknown): boolean => {
    if (preview === undefined) return true;
    if (!preview || typeof preview !== 'object' || Array.isArray(preview)) return false;
    const p = preview as MobilePushPermissionPreview;
    return typeof p.requestId === 'string' && p.requestId.length > 0 && p.requestId.length <= 256 && !hasForbiddenNotificationChars(p.requestId, { allowNewlines: false })
      && typeof p.toolName === 'string' && p.toolName.length > 0 && graphemeLength(p.toolName) <= 80 && !hasForbiddenNotificationChars(p.toolName, { allowNewlines: false })
      && validLabel(p.message, 160)
      && validLabel(p.target, 180)
      && validLabel(p.toolCallId, 256);
  };
  return typeof row.eventId === 'string' && row.eventId.length > 0 && row.eventId.length <= 512
    && typeof row.sessionId === 'string' && row.sessionId.length > 0 && row.sessionId.length <= 512
    && ['done', 'failed', 'permission', 'elicitation', 'question'].includes(row.kind)
    && Number.isFinite(row.occurredAt) && row.occurredAt > 0 && row.occurredAt <= Date.now() + 300_000
    && validLabel(row.deviceName, 80)
    && validLabel(row.sessionTitle, 120)
    && validLabel(row.turnId, 256)
    && validText(row.previewText, 240)
    && validPermissionPreview(row.permissionPreview);
}
