/**
 * Incremental streaming action-DSL fence parser for Screen Companion turns.
 *
 * Extracts compact single-line action DSL blocks delimited by either:
 *   <<<ACTION_DSL ... >>>
 * or:
 *   ```action-dsl ... ```
 * from live assistant `text_delta` chunks so each newline-terminated DSL
 * command is dispatched immediately while the model is still streaming, while
 * prose outside the fence flows cleanly to the user without leaking raw DSL
 * syntax.
 */

export interface CompanionDslStreamCallbacks {
  onProseDelta?: (text: string) => void;
  onDslLine: (line: string, dispatchedAtMs: number) => void;
  onDslComplete?: (completedAtMs: number) => void;
  now?: () => number;
}

export interface CompanionDslStreamSummary {
  dslLineCount: number;
  dslDispatchedBeforeCompletionCount: number;
  firstDslDispatchedAtMs: number | null;
  completedAtMs: number | null;
  preemptionLeadMs: number;
  cancelled: boolean;
}

const MAX_PENDING_LINE_BYTES = 64 * 1024;

type FenceKind = 'angle' | 'backtick';

function isFenceOpenLine(trimmed: string): FenceKind | null {
  if (trimmed === '<<<ACTION_DSL' || trimmed === '<<<action_dsl') return 'angle';
  if (/^```(?:action-dsl|action_dsl|companion-dsl)$/i.test(trimmed)) return 'backtick';
  return null;
}

function isFenceCloseLine(trimmed: string, kind: FenceKind): boolean {
  if (kind === 'angle') return trimmed === '>>>';
  return trimmed === '```';
}

function looksLikePartialFencePrefix(fragment: string): boolean {
  if (!fragment) return false;
  const trimmedStart = fragment.replace(/^[ \t]+/, '');
  if (!trimmedStart) return true;
  if (isFenceOpenLine(trimmedStart.trimEnd())) return true;
  if ('<<<ACTION_DSL'.startsWith(trimmedStart.toUpperCase())) return true;
  if ('```action-dsl'.startsWith(trimmedStart.toLowerCase())) return true;
  if ('```action_dsl'.startsWith(trimmedStart.toLowerCase())) return true;
  if ('```companion-dsl'.startsWith(trimmedStart.toLowerCase())) return true;
  return false;
}

export class CompanionTurnDslStream {
  private readonly callbacks: CompanionDslStreamCallbacks;
  private readonly now: () => number;
  private activeFence: FenceKind | null = null;
  private lineBuffer = '';
  private discardingOversizeLine = false;
  private proseLineStarted = false;
  private dslLineCount = 0;
  private dslDispatchedBeforeCompletionCount = 0;
  private firstDslDispatchedAtMs: number | null = null;
  private completedAtMs: number | null = null;
  private completed = false;
  private cancelled = false;

  constructor(callbacks: CompanionDslStreamCallbacks) {
    this.callbacks = callbacks;
    this.now = callbacks.now ?? (() => Date.now());
  }

  pushDelta(delta: string): void {
    if (this.cancelled || this.completed || !delta) return;
    let cursor = 0;
    while (cursor < delta.length) {
      const nl = delta.indexOf('\n', cursor);
      if (nl === -1) {
        this.appendFragment(delta.slice(cursor));
        break;
      }
      this.appendFragment(delta.slice(cursor, nl));
      this.processCompletedLine(true);
      cursor = nl + 1;
    }

    // Outside a fence, stream safe prose immediately unless the current
    // unterminated line could still turn into a fence opener.
    if (
      !this.activeFence &&
      !this.discardingOversizeLine &&
      this.lineBuffer.length > 0 &&
      !looksLikePartialFencePrefix(this.lineBuffer)
    ) {
      const prose = this.lineBuffer;
      this.lineBuffer = '';
      this.proseLineStarted = true;
      this.callbacks.onProseDelta?.(prose);
    }
  }

  complete(): CompanionDslStreamSummary {
    if (this.cancelled || this.completed) return this.summary();
    this.completed = true;
    if (this.lineBuffer.length > 0 || this.discardingOversizeLine) {
      this.processCompletedLine(false);
    }
    this.completedAtMs = this.now();
    if (this.dslLineCount > 0) {
      this.callbacks.onDslComplete?.(this.completedAtMs);
    }
    return this.summary();
  }

  cancel(): CompanionDslStreamSummary {
    this.cancelled = true;
    this.lineBuffer = '';
    this.discardingOversizeLine = false;
    this.activeFence = null;
    return this.summary();
  }

  summary(): CompanionDslStreamSummary {
    const lead =
      this.firstDslDispatchedAtMs !== null && this.completedAtMs !== null
        ? Math.max(0, this.completedAtMs - this.firstDslDispatchedAtMs)
        : 0;
    return {
      dslLineCount: this.dslLineCount,
      dslDispatchedBeforeCompletionCount: this.dslDispatchedBeforeCompletionCount,
      firstDslDispatchedAtMs: this.firstDslDispatchedAtMs,
      completedAtMs: this.completedAtMs,
      preemptionLeadMs: lead,
      cancelled: this.cancelled,
    };
  }

  private appendFragment(fragment: string): void {
    if (this.discardingOversizeLine) return;
    if (Buffer.byteLength(this.lineBuffer, 'utf8') + Buffer.byteLength(fragment, 'utf8') > MAX_PENDING_LINE_BYTES) {
      if (!this.activeFence) {
        // Flush prose outside a fence rather than dropping normal reply text.
        const out = this.lineBuffer + fragment;
        this.lineBuffer = '';
        this.proseLineStarted = true;
        this.callbacks.onProseDelta?.(out);
      } else {
        this.lineBuffer = '';
        this.discardingOversizeLine = true;
      }
      return;
    }
    this.lineBuffer += fragment;
  }

  private processCompletedLine(hadNewline: boolean): void {
    if (this.discardingOversizeLine) {
      this.discardingOversizeLine = false;
      this.lineBuffer = '';
      return;
    }
    const rawLine = this.lineBuffer.endsWith('\r') ? this.lineBuffer.slice(0, -1) : this.lineBuffer;
    this.lineBuffer = '';
    const trimmed = rawLine.trim();

    if (!this.activeFence) {
      // A delta boundary in ordinary prose is not a new command line.
      const opened = this.proseLineStarted ? null : isFenceOpenLine(trimmed);
      this.proseLineStarted = false;
      if (opened) {
        this.activeFence = opened;
        return;
      }
      if (rawLine.length > 0 || hadNewline) {
        this.callbacks.onProseDelta?.(hadNewline ? `${rawLine}\n` : rawLine);
      }
      return;
    }

    if (isFenceCloseLine(trimmed, this.activeFence)) {
      this.activeFence = null;
      return;
    }

    if (!hadNewline || !trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      return;
    }

    const ts = this.now();
    this.dslLineCount += 1;
    if (!this.completed) {
      this.dslDispatchedBeforeCompletionCount += 1;
    }
    if (this.firstDslDispatchedAtMs === null) {
      this.firstDslDispatchedAtMs = ts;
    }
    this.callbacks.onDslLine(trimmed, ts);
  }
}

/**
 * Strip complete or trailing companion action-DSL fences from a final assistant
 * text payload so user-visible capsule/TTS copy never exposes raw commands.
 */
export function stripCompanionActionDsl(text: string): string {
  if (!text) return '';
  let prose = '';
  const stream = new CompanionTurnDslStream({
    onProseDelta: (chunk) => {
      prose += chunk;
    },
    onDslLine: () => {
      // Stripping only; execution already occurred incrementally.
    },
  });
  stream.pushDelta(text);
  stream.complete();
  return prose.replace(/\n{3,}/g, '\n\n').trim();
}
