import { randomUUID } from 'node:crypto';
import { antigravityReplacementModelId, isAntigravityHarnessAlias } from '../../shared/antigravity-model-catalog';
import type { AppServerClient } from '../engine/client';
import type { Json } from '../ipc/contract';
import { configRootFrom } from './config-root';
import { readFeatureModelReference } from './model-features';
import { isCursorModelAlias } from './model-sources';
import { readSessionModel, sourceTierSelections } from './session-store';
import { errorMessage, object, string } from './service-types';

export const DRAFT_POLISH_MAX_CHARS = 20_000;
export const DRAFT_POLISH_MAX_OUTPUT_CHARS = 24_000;
export const DRAFT_POLISH_TIMEOUT_MS = 25_000;
const CANCEL_TIMEOUT_MS = 3_000;
const RESOLVE_TIMEOUT_MS = 15_000;
const MAX_CONTEXT_ITEMS = 32;
const MAX_CONTEXT_LABEL_CHARS = 240;

export type DraftPolishErrorCode =
  | 'empty_draft'
  | 'draft_too_long'
  | 'engine_unavailable'
  | 'model_unavailable'
  | 'model_auth_failed'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'invalid_response'
  | 'failed';

export interface DraftPolishTokenHint {
  placeholder: string;
  label: string;
}

export interface DraftPolishInput {
  sessionId?: string;
  text: string;
  tokens?: DraftPolishTokenHint[];
  attachments?: string[];
  operationId?: string;
}

export type DraftPolishResult =
  | { ok: true; text: string; source: string; modelId: string }
  | { ok: false; errorCode: DraftPolishErrorCode; message?: string };

export interface DraftPolishEngineConnection {
  generation: number;
  client: Pick<AppServerClient, 'isClosed' | 'requestWithTimeout'>;
}

export interface DraftPolishDeps {
  configRoot?: string;
  getEngine: () => DraftPolishEngineConnection | undefined;
  timeoutMs?: number;
}

interface ActiveOperation {
  ownerId: number;
  operationId: string;
  controller: AbortController;
}

export const DRAFT_POLISH_SYSTEM_PROMPT = [
  'You revise rough user message drafts before they are sent to an AI coding and writing assistant.',
  'Rules:',
  '- Improve clarity, grammar, punctuation, and logical flow of dictated or hurried prose.',
  '- Remove accidental repetitions, stutters, and verbal filler while keeping the original intent and tone.',
  '- Preserve every original fact, constraint, technical term, identifier, file path, URL, number, command, inline code span, and fenced code block verbatim.',
  '- When placeholders such as [[KLS_REF_0]] appear, keep EVERY placeholder verbatim, unchanged, and exactly once in the right grammatical position. Never delete, rename, translate, split, duplicate, or invent placeholders.',
  '- Keep the original language (Chinese stays Chinese, English stays English, mixed text stays mixed).',
  '- Never invent requirements, fabricate facts, answer the request, or add extra tasks.',
  '- For multi-part requests, organize sentences cleanly or use short bullet points only when it genuinely improves clarity.',
  '- Output ONLY the revised draft text. No preamble, no explanation, no surrounding quotes, and no outer markdown fence wrapping the entire reply.',
].join('\n');

function sanitizeHint(value: unknown): string {
  return string(value).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_CONTEXT_LABEL_CHARS);
}

export function buildDraftPolishPrompt(input: {
  text: string;
  tokens?: DraftPolishTokenHint[];
  attachments?: string[];
}): string {
  const sections: string[] = [];
  const tokenLines = (input.tokens ?? [])
    .slice(0, MAX_CONTEXT_ITEMS)
    .map(item => ({ placeholder: sanitizeHint(item.placeholder), label: sanitizeHint(item.label) }))
    .filter(item => item.placeholder && item.label)
    .map(item => `- ${item.placeholder}: ${item.label}`);
  if (tokenLines.length) {
    sections.push(`Protected inline references (read-only legend; keep every placeholder verbatim in the draft):\n${tokenLines.join('\n')}`);
  }
  const attachmentLines = (input.attachments ?? [])
    .slice(0, MAX_CONTEXT_ITEMS)
    .map(sanitizeHint)
    .filter(Boolean)
    .map(name => `- ${name}`);
  if (attachmentLines.length) {
    sections.push(`Attached items (read-only context, do not list them back unless already mentioned in the draft):\n${attachmentLines.join('\n')}`);
  }
  sections.push(`Draft to revise:\n${input.text}`);
  return sections.join('\n\n');
}

function describeFailure(error: unknown): { kind: string; code?: number; detail: string } {
  const value = object(error);
  const kind = string(value.kind);
  const code = typeof value.code === 'number' ? value.code : undefined;
  const data = object(value.data);
  const detail = [
    errorMessage(error),
    string(data.code),
    string(data.message),
  ].filter(Boolean).join(' ');
  return { kind, code, detail };
}

function classifyError(error: unknown, timedOut: boolean, aborted: boolean): DraftPolishErrorCode {
  if (timedOut) return 'timeout';
  if (aborted) return 'cancelled';
  const { kind, code, detail } = describeFailure(error);
  if (kind === 'closed' || kind === 'io') return 'engine_unavailable';
  if (kind === 'timeout') return 'timeout';
  if (code === -32800) return 'cancelled';
  if (detail === 'draft_polish_engine_changed' || detail === 'draft_polish_engine_unavailable') return 'engine_unavailable';
  if (detail === 'draft_polish_model_unavailable') return 'model_unavailable';
  if (/text_completion_timed_out|\btimed?[ _-]?out\b/i.test(detail)) return 'timeout';
  if (/provider_operation_cancelled|draft_polish_cancelled|\bcancel(?:led|ed)?\b|\babort(?:ed)?\b/i.test(detail)) return 'cancelled';
  if (/\b429\b|rate[ _-]?limit|too many requests|server overloaded|\boverloaded\b/i.test(detail)) return 'rate_limited';
  if (/\b(?:401|402|403)\b|\bforbidden\b|\bunauthorized\b|\bunauthenticated\b|login[ _-]?expired|not[ _-]?signed[ _-]?in|signed[ _-]?out|key[ _-]?rejected|invalid[ _-]?api[ _-]?key|credential[ _-]?invalid|pricingurl|\bquota\b|insufficient[ _-]?quota|payment[ _-]?required|plan[ _-]?required|subscription.*expired/i.test(detail)) {
    return 'model_auth_failed';
  }
  if (/text_completion_model_unavailable|model_target_unavailable|target_unavailable|model_unavailable|models_unavailable|not_configured|missing_credential|no stored api key|no_model|model[ _-]?not[ _-]?found|\b404\b/i.test(detail)) {
    return 'model_unavailable';
  }
  if (/text_completion_(?:empty|incomplete|tools_not_allowed|result_too_large|non_scalar_text|invalid_request)|\binvalid\b/i.test(detail)) {
    return 'invalid_response';
  }
  return 'failed';
}

function normalizeTokenHints(raw: unknown): DraftPolishTokenHint[] {
  if (!Array.isArray(raw)) return [];
  const out: DraftPolishTokenHint[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const placeholder = sanitizeHint(row.placeholder);
    const label = sanitizeHint(row.label);
    if (placeholder && label) out.push({ placeholder, label });
    if (out.length >= MAX_CONTEXT_ITEMS) break;
  }
  return out;
}

function normalizeAttachments(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    const label = sanitizeHint(item);
    if (label) out.push(label);
    if (out.length >= MAX_CONTEXT_ITEMS) break;
  }
  return out;
}

/**
 * Host-owned single-shot draft revision service.
 *
 * Reuses the existing `voice_refinement` auxiliary model preference when
 * configured, otherwise follows the active session's resolved main model
 * (falling back to the global default preference for unsaved welcome drafts).
 * Requests execute through `engine/completeText` so provider credentials and
 * network proxy routing stay owned by the engine process.
 */
export class DraftPolishService {
  private readonly configRoot: string;
  private readonly timeoutMs: number;
  private readonly active = new Map<string, ActiveOperation>();
  private closed = false;

  constructor(private readonly deps: DraftPolishDeps) {
    this.configRoot = deps.configRoot ?? configRootFrom();
    this.timeoutMs = deps.timeoutMs ?? DRAFT_POLISH_TIMEOUT_MS;
  }

  private key(ownerId: number, operationId: string): string {
    return `${ownerId}:${operationId}`;
  }

  async polish(ownerId: number, rawInput: DraftPolishInput): Promise<DraftPolishResult> {
    if (this.closed) return { ok: false, errorCode: 'engine_unavailable' };
    const text = typeof rawInput.text === 'string' ? rawInput.text : '';
    if (!text.trim()) return { ok: false, errorCode: 'empty_draft' };
    if (text.length > DRAFT_POLISH_MAX_CHARS) return { ok: false, errorCode: 'draft_too_long' };

    const sessionId = typeof rawInput.sessionId === 'string' ? rawInput.sessionId.trim() : '';
    const requestedId = typeof rawInput.operationId === 'string' ? rawInput.operationId.trim() : '';
    const operationId = /^[\w-]{1,120}$/.test(requestedId) ? `draft-polish-${requestedId}` : `draft-polish-${randomUUID()}`;
    const mapKey = this.key(ownerId, operationId);
    // Cancel any previous operation sharing the same explicit operation id.
    this.cancelOperation(ownerId, operationId);

    const controller = new AbortController();
    let timedOut = false;
    const entry: ActiveOperation = { ownerId, operationId, controller };
    this.active.set(mapKey, entry);

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('draft_polish_timeout'));
    }, this.timeoutMs);

    const engine = this.deps.getEngine();
    if (!engine || engine.client.isClosed()) {
      clearTimeout(timer);
      if (this.active.get(mapKey) === entry) this.active.delete(mapKey);
      return { ok: false, errorCode: 'engine_unavailable' };
    }

    const assertCurrent = (): void => {
      controller.signal.throwIfAborted();
      if (this.closed) throw new Error('draft_polish_engine_unavailable');
      const live = this.deps.getEngine();
      if (!live || live.client !== engine.client || live.generation !== engine.generation || live.client.isClosed()) {
        throw new Error('draft_polish_engine_changed');
      }
    };

    const deadline = Date.now() + this.timeoutMs;
    const remainingMs = (): number => Math.max(1, deadline - Date.now());

    let cancelling: Promise<unknown> | undefined;
    let activeOperationId: string | null = null;
    const cancelEngine = (): void => {
      if (!activeOperationId || cancelling || engine.client.isClosed()) return;
      const targetId = activeOperationId;
      cancelling = engine.client
        .requestWithTimeout('engine/cancelTextCompletion', { operationId: targetId }, CANCEL_TIMEOUT_MS)
        .catch(() => {});
    };
    controller.signal.addEventListener('abort', cancelEngine, { once: true });

    const localSessionId = /^(?:device|bot-group):/.test(sessionId) ? '' : sessionId;
    const resolveMainTarget = async (): Promise<{ source: string; modelId: string }> => {
      assertCurrent();
      let main: { source: string; mode: string };
      try {
        main = readSessionModel(localSessionId, this.configRoot);
      } catch {
        throw new Error('draft_polish_model_unavailable');
      }
      const tierSelections = sourceTierSelections(main.source, this.configRoot);
      const resolveParams: Record<string, unknown> = {
        source: main.source,
        selection: main.mode,
        ...(Object.keys(tierSelections).length > 0 ? { modelTierSelections: tierSelections } : {}),
      };
      const resolved = object(await engine.client.requestWithTimeout(
        'model/selection/resolve',
        resolveParams as unknown as Json,
        Math.min(RESOLVE_TIMEOUT_MS, remainingMs()),
        { signal: controller.signal },
      ));
      assertCurrent();
      const selection = typeof resolved.selection === 'string' ? resolved.selection : '';
      const prefix = `${main.source}:`;
      if (resolved.source !== main.source || !selection.startsWith(prefix) || selection.length <= prefix.length) {
        throw new Error('draft_polish_model_unavailable');
      }
      const rawModelId = selection.slice(prefix.length);
      const modelId = main.source === 'antigravity'
        ? (antigravityReplacementModelId(rawModelId) ?? rawModelId)
        : rawModelId;
      if (
        !modelId
        || modelId !== modelId.trim()
        || (main.source === 'cursor' && isCursorModelAlias(modelId))
        || (main.source === 'antigravity' && isAntigravityHarnessAlias(modelId))
      ) {
        throw new Error('draft_polish_model_unavailable');
      }
      return { source: main.source, modelId };
    };

    try {
      assertCurrent();
      const prompt = buildDraftPolishPrompt({
        text,
        tokens: normalizeTokenHints(rawInput.tokens),
        attachments: normalizeAttachments(rawInput.attachments),
      });
      const maxOutputTokens = Math.min(8_192, Math.max(1_024, Array.from(text).length * 2 + 256));

      const runCompletion = async (
        target: { source: string; modelId: string },
        targetOperationId: string,
      ): Promise<DraftPolishResult> => {
        assertCurrent();
        activeOperationId = targetOperationId;
        let result: Record<string, Json>;
        try {
          result = object(await engine.client.requestWithTimeout(
            'engine/completeText',
            {
              operationId: targetOperationId,
              source: target.source,
              modelId: target.modelId,
              system: DRAFT_POLISH_SYSTEM_PROMPT,
              prompt,
              maxOutputTokens,
            } as unknown as Json,
            remainingMs(),
          ));
        } finally {
          activeOperationId = null;
        }
        assertCurrent();
        if (
          result.source !== target.source
          || result.modelId !== target.modelId
          || typeof result.text !== 'string'
        ) {
          return { ok: false, errorCode: 'invalid_response' };
        }
        const polished = result.text.trim();
        if (!polished || polished.length > DRAFT_POLISH_MAX_OUTPUT_CHARS) {
          return { ok: false, errorCode: 'invalid_response' };
        }
        return { ok: true, text: polished, source: target.source, modelId: target.modelId };
      };

      const configuredTarget = readFeatureModelReference('voice_refinement', this.configRoot);
      if (!configuredTarget) {
        const mainTarget = await resolveMainTarget();
        return await runCompletion(mainTarget, operationId);
      }

      try {
        return await runCompletion(configuredTarget, operationId);
      } catch (primaryError) {
        const primaryCode = classifyError(primaryError, timedOut, controller.signal.aborted);
        if (
          timedOut
          || controller.signal.aborted
          || Date.now() >= deadline
          || primaryCode === 'engine_unavailable'
          || primaryCode === 'cancelled'
          || primaryCode === 'timeout'
        ) {
          throw primaryError;
        }
        let fallbackTarget: { source: string; modelId: string } | null = null;
        try {
          const candidate = await resolveMainTarget();
          if (candidate.source !== configuredTarget.source || candidate.modelId !== configuredTarget.modelId) {
            fallbackTarget = candidate;
          }
        } catch {
          // Keep the primary error when no distinct main model can be resolved.
        }
        if (!fallbackTarget) throw primaryError;
        return await runCompletion(fallbackTarget, `${operationId}-fallback`);
      }
    } catch (error) {
      const errorCode = classifyError(error, timedOut, controller.signal.aborted);
      return { ok: false, errorCode };
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', cancelEngine);
      if (cancelling) await cancelling;
      if (this.active.get(mapKey) === entry) this.active.delete(mapKey);
    }
  }

  cancel(ownerId: number, requestedOperationId?: string): boolean {
    if (requestedOperationId) {
      const trimmed = requestedOperationId.trim();
      const normalized = trimmed.startsWith('draft-polish-') ? trimmed : `draft-polish-${trimmed}`;
      return this.cancelOperation(ownerId, normalized);
    }
    let cancelled = false;
    for (const [key, entry] of this.active) {
      if (entry.ownerId !== ownerId) continue;
      this.active.delete(key);
      entry.controller.abort(new Error('draft_polish_cancelled'));
      cancelled = true;
    }
    return cancelled;
  }

  private cancelOperation(ownerId: number, operationId: string): boolean {
    const key = this.key(ownerId, operationId);
    const entry = this.active.get(key);
    if (!entry) return false;
    this.active.delete(key);
    entry.controller.abort(new Error('draft_polish_cancelled'));
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, entry] of this.active) {
      entry.controller.abort(new Error('draft_polish_cancelled'));
    }
    this.active.clear();
  }
}
