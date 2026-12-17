import { basename } from 'node:path';
import type { GenerationContext } from './contract';
import { isDiagnosticCode } from './errors';

export interface ImageTraceSink { write(kind: string, detail: string): void }

function identifier(value?: string): string | null {
  return value && /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,191}$/u.test(value) ? value : null;
}

/** One invocation, independent of every other in-flight call. This local trace is
 * separate from the tool result and the shareable, strictly enumerated failure log. */
export class ImageTrace {
  private request?: { sessionId: string; turnId: string | null; callId: string | null; requestedModel: string | null };
  constructor(private readonly sink: ImageTraceSink) {}

  start(context: GenerationContext, model: string | undefined, secrets: string[]): void {
    const sessionId = identifier(context.sessionId);
    if (!sessionId) return;
    // Only accept a bounded model identifier from the outbound request. An opaque
    // service default stays null; never infer it from chat settings or response text.
    const requestedModel = model && model.length <= 128 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9_.-]*)?$/u.test(model)
      && !secrets.some(secret => secret && model.includes(secret)) ? model : null;
    this.request = { sessionId, turnId: identifier(context.turnId), callId: identifier(context.callId), requestedModel };
    this.write('started');
  }

  published(paths: string[]): void {
    this.write('succeeded', { files: paths.map(path => basename(path)) });
  }

  failed(cancelled: boolean, code?: string): void {
    this.write(cancelled ? 'cancelled' : 'failed', !cancelled && code && isDiagnosticCode(code) ? { code } : {});
  }

  private write(status: string, detail: { files?: string[]; code?: string } = {}): void {
    if (!this.request) return;
    try { this.sink.write('image-generation', JSON.stringify({ ...this.request, status, ...detail })); }
    catch { /* A local diagnostic must never change a generation result. */ }
  }
}
