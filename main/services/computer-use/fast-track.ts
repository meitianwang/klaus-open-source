import { randomUUID } from 'node:crypto';
import { readFeatureModelReference } from '../model-features';
import { MODEL_SOURCES } from '../session-store';

export const FAST_TRACK_DEFAULT_TIMEOUT_MS = 3500;
const FAST_TRACK_MAX_OUTPUT_TOKENS = 256;
const FAST_TRACK_MAX_ELEMENTS_CHARS = 8000;

export interface ModelVisionCapability {
  source: string;
  modelId: string;
  supportsVision: boolean;
}

export interface CustomModelCapabilityRow {
  id?: unknown;
  model?: unknown;
  name?: unknown;
  supportsVision?: unknown;
  capabilities?: unknown;
}

const KNOWN_TEXT_ONLY_MODEL_PATTERNS: readonly RegExp[] = [
  /(?:^|\/|-)deepseek-(?:chat|reasoner|r1|v3)(?:$|[.-])/i,
  /(?:^|\/|-)qwen[\d.]*-coder/i,
  /(?:^|\/|-)qwq(?:-|$)/i,
  /(?:^|\/|-)o1-mini(?:$|[.-])/i,
  /(?:^|\/|-)o3-mini(?:$|[.-])/i,
  /(?:^|\/|-)codestral(?:$|[.-])/i,
  /(?:^|\/|-)glm-4-(?:air|flash|long|plus)(?:$|[.-])/i,
  /(?:^|\/|-)text-only(?:$|[.-])/i,
];

const KNOWN_VISION_MODEL_PATTERNS: readonly RegExp[] = [
  /(?:^|\/|-)claude-/i,
  /(?:^|\/|-)gpt-(?:4o|4\.1|5|6)/i,
  /(?:^|\/|-)o4-mini/i,
  /(?:^|\/|-)gemini-/i,
  /(?:^|\/|-)qwen[\d.]*-vl/i,
  /(?:^|\/|-)glm-4v/i,
  /(?:^|\/|-)kimi-k2\.5/i,
  /(?:^|\/|-)vl(?:$|[.-])/i,
  /vision/i,
];

/**
 * Determine whether a session's active model accepts image inputs across all 15
 * supported model sources.
 *
 * For `custom` models, strictly reads the configured `supportsVision` /
 * `capabilities.vision` flag from engine settings. Returns `undefined` when the
 * model cannot be identified so callers preserve conservative default behavior.
 */
export function resolveModelVisionCapability(
  source: string,
  modelId: string,
  customModels?: readonly CustomModelCapabilityRow[],
  catalogVision?: boolean,
): ModelVisionCapability | undefined {
  const normalizedSource = source.trim();
  const normalizedModel = modelId.trim();
  if (!normalizedSource || !MODEL_SOURCES.includes(normalizedSource) || !normalizedModel) {
    return undefined;
  }

  if (normalizedSource === 'custom') {
    if (Array.isArray(customModels)) {
      const matched = customModels.find(row =>
        row.id === normalizedModel || row.model === normalizedModel || row.name === normalizedModel,
      );
      if (matched) {
        const caps = matched.capabilities && typeof matched.capabilities === 'object'
          ? matched.capabilities as Record<string, unknown>
          : undefined;
        const explicitVision = typeof matched.supportsVision === 'boolean'
          ? matched.supportsVision
          : typeof caps?.vision === 'boolean'
            ? caps.vision
            : undefined;
        if (explicitVision !== undefined) {
          return { source: normalizedSource, modelId: normalizedModel, supportsVision: explicitVision };
        }
      }
    }
    if (typeof catalogVision === 'boolean') {
      return { source: normalizedSource, modelId: normalizedModel, supportsVision: catalogVision };
    }
    if (KNOWN_TEXT_ONLY_MODEL_PATTERNS.some(pattern => pattern.test(normalizedModel))) {
      return { source: normalizedSource, modelId: normalizedModel, supportsVision: false };
    }
    if (KNOWN_VISION_MODEL_PATTERNS.some(pattern => pattern.test(normalizedModel))) {
      return { source: normalizedSource, modelId: normalizedModel, supportsVision: true };
    }
    return undefined;
  }

  if (typeof catalogVision === 'boolean') {
    return { source: normalizedSource, modelId: normalizedModel, supportsVision: catalogVision };
  }
  if (KNOWN_TEXT_ONLY_MODEL_PATTERNS.some(pattern => pattern.test(normalizedModel))) {
    return { source: normalizedSource, modelId: normalizedModel, supportsVision: false };
  }
  if (KNOWN_VISION_MODEL_PATTERNS.some(pattern => pattern.test(normalizedModel))) {
    return { source: normalizedSource, modelId: normalizedModel, supportsVision: true };
  }
  // Subscription and managed multimodal sources default to vision-capable unless
  // their catalog or model identifier explicitly marks them text-only.
  return { source: normalizedSource, modelId: normalizedModel, supportsVision: true };
}

export interface FastTrackCompleteTextRequest {
  operationId: string;
  source: string;
  modelId: string;
  system: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface FastTrackCompleteTextResponse {
  source: string;
  modelId: string;
  text: string;
}

export interface ComputerUseFastTrackDependencies {
  configRoot: string;
  completeText(request: FastTrackCompleteTextRequest): Promise<FastTrackCompleteTextResponse>;
  cancelTextCompletion?(operationId: string): Promise<void> | void;
  defaultTimeoutMs?: number;
  log?(message: string): void;
}

export interface AccessibilityScreeningRequest {
  instruction: string;
  elementsSummary: string;
  appName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AccessibilityScreeningResult {
  usedFastTrack: boolean;
  source?: string;
  modelId?: string;
  candidateIndices?: string[];
  guidanceText?: string;
  durationMs: number;
  reason: 'ok' | 'unconfigured' | 'timeout' | 'cancelled' | 'error' | 'invalid_response';
}

const FAST_TRACK_SYSTEM_PROMPT = [
  'You rank desktop accessibility elements for a single user goal.',
  'Return strict JSON only: {"candidateIndices":["1","2"],"guidanceText":"short hint"}.',
  'Pick at most 3 element indices that best match the instruction, or [] if none match.',
].join('\n');

function parseFastTrackJson(raw: string): { candidateIndices: string[]; guidanceText?: string } | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawIndices = Array.isArray(parsed.candidateIndices) ? parsed.candidateIndices : [];
    const candidateIndices = rawIndices
      .map(item => (typeof item === 'number' ? String(item) : typeof item === 'string' ? item.trim() : ''))
      .filter(item => /^[0-9]+$/.test(item))
      .slice(0, 3);
    const guidanceText = typeof parsed.guidanceText === 'string' && parsed.guidanceText.trim()
      ? parsed.guidanceText.trim().slice(0, 240)
      : undefined;
    return { candidateIndices, ...(guidanceText ? { guidanceText } : {}) };
  } catch {
    return null;
  }
}

/**
 * Host-owned fast-track text/AX screening helper built directly on the existing
 * `engine/completeText` facade method (zero Rust engine changes).
 *
 * Every call carries an independent `operationId` and strict timeout ceiling so
 * timeouts, cancellations, or unavailable fast models degrade immediately to
 * the session's strong-track main model without stalling control.
 */
export class ComputerUseFastTrack {
  constructor(private readonly deps: ComputerUseFastTrackDependencies) {}

  configuredTarget(): { source: string; modelId: string } | null {
    return readFeatureModelReference('computer_use_fast', this.deps.configRoot);
  }

  async screenAccessibilityTargets(request: AccessibilityScreeningRequest): Promise<AccessibilityScreeningResult> {
    const started = Date.now();
    const target = this.configuredTarget();
    if (!target) {
      return { usedFastTrack: false, durationMs: Date.now() - started, reason: 'unconfigured' };
    }
    if (request.signal?.aborted) {
      return { usedFastTrack: false, source: target.source, modelId: target.modelId, durationMs: Date.now() - started, reason: 'cancelled' };
    }

    const operationId = `cu-fast-${randomUUID()}`;
    const timeoutMs = Math.max(
      250,
      Math.min(15_000, Math.floor(request.timeoutMs ?? this.deps.defaultTimeoutMs ?? FAST_TRACK_DEFAULT_TIMEOUT_MS)),
    );
    const clippedElements = request.elementsSummary.slice(0, FAST_TRACK_MAX_ELEMENTS_CHARS);
    const prompt = [
      request.appName ? `App: ${request.appName}` : '',
      `Instruction: ${request.instruction.trim().slice(0, 500)}`,
      'Accessibility elements:',
      clippedElements,
    ].filter(Boolean).join('\n');

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (): void => {
      try { void Promise.resolve(this.deps.cancelTextCompletion?.(operationId)).catch(() => {}); } catch { /* ignore */ }
    };
    const onAbort = (): void => { cancel(); };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const completion = this.deps.completeText({
        operationId,
        source: target.source,
        modelId: target.modelId,
        system: FAST_TRACK_SYSTEM_PROMPT,
        prompt,
        maxOutputTokens: FAST_TRACK_MAX_OUTPUT_TOKENS,
        timeoutMs,
      });
      const response = await Promise.race([
        completion,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            cancel();
            reject(new Error('fast_track_timeout'));
          }, timeoutMs);
        }),
      ]);
      if (request.signal?.aborted) {
        return { usedFastTrack: false, source: target.source, modelId: target.modelId, durationMs: Date.now() - started, reason: 'cancelled' };
      }
      if (response.source !== target.source || response.modelId !== target.modelId || typeof response.text !== 'string') {
        return { usedFastTrack: false, source: target.source, modelId: target.modelId, durationMs: Date.now() - started, reason: 'invalid_response' };
      }
      const parsed = parseFastTrackJson(response.text);
      if (!parsed) {
        return { usedFastTrack: false, source: target.source, modelId: target.modelId, durationMs: Date.now() - started, reason: 'invalid_response' };
      }
      return {
        usedFastTrack: true,
        source: target.source,
        modelId: target.modelId,
        candidateIndices: parsed.candidateIndices,
        ...(parsed.guidanceText ? { guidanceText: parsed.guidanceText } : {}),
        durationMs: Date.now() - started,
        reason: 'ok',
      };
    } catch (error) {
      const reason = request.signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : 'error';
      if (reason === 'error') {
        this.deps.log?.(`fast-track screening degraded to main model: ${String(error)}`);
      }
      return { usedFastTrack: false, source: target.source, modelId: target.modelId, durationMs: Date.now() - started, reason };
    } finally {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
