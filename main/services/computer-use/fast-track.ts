import { randomUUID } from 'node:crypto';
import { readFeatureModelReference } from '../model-features';
import { MODEL_SOURCES } from '../session-store';

export const FAST_TRACK_DEFAULT_TIMEOUT_MS = 3000;
export const FAST_TRACK_MAX_TIMEOUT_MS = 3000;
const FAST_TRACK_MAX_OUTPUT_TOKENS = 256;
const FAST_TRACK_MAX_ELEMENTS_CHARS = 8000;

export interface SameSourceCatalogModel {
  source: string;
  modelId: string;
  supportsVision?: boolean;
  capabilities?: { vision?: boolean };
}

export interface SameSourceVisionFastResolution {
  source: string;
  modelId: string;
  sameSource: boolean;
  reason: 'explicit_override' | 'same_source_fast_tier' | 'dynamic_vision_fast_tier' | 'current_model_fallback';
}

/**
 * Default same-source vision-capable fast-tier priority lists for the 12
 * managed/subscription sources. Runtime resolution always checks the local
 * catalog's vision capability before selecting a candidate and falls back to
 * the session's active model rather than switching across sources.
 */
export const SAME_SOURCE_VISION_FAST_CANDIDATES: Readonly<Record<string, readonly string[]>> = {
  codex: ['gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6-luna'],
  subscription: ['haiku'],
  antigravity: ['gemini-flash', 'flash'],
  gemini: ['gemini-2.5-flash', 'gemini-flash', 'flash'],
  cursor: ['flash', 'haiku', 'mini', 'terra'],
  qoder: ['fast', 'efficient', 'qfmodel'],
  qwenwork: ['flash', 'qwen3.8-flash', 'deepseek-flash', 'minimax-m3.1-flash'],
  workbuddy: ['fast-model', 'hy4flash', 'deepseek-v4.1-flash'],
  kimi: ['k3.2-flash', 'kimi-for-coding-highspeed'],
  zhipu: ['glm-5.3-flash', 'glm-4.5-air', 'glm-5-turbo'],
  minimax: ['MiniMax-M3.1-Flash', 'DeepSeek-Flash', 'MiniMax-M2.7-highspeed'],
  ark: ['doubao-seed-2.0-mini', '2.1-lite', 'glm-5.3-flash', 'deepseek-v4.1-flash'],
  bailian: ['qwen3.8-flash', 'qwen3.6-flash', 'deepseek-v4.1-flash'],
};

const DYNAMIC_FAST_TIER_PATTERN = /(?:flash|haiku|mini|lite|fast|turbo|terra|luna|highspeed)/i;

function catalogModelHasVision(model: SameSourceCatalogModel): boolean {
  if (typeof model.capabilities?.vision === 'boolean') return model.capabilities.vision;
  if (typeof model.supportsVision === 'boolean') return model.supportsVision;
  return false;
}

function matchesCandidateToken(modelId: string, candidate: string): boolean {
  const id = modelId.trim().toLowerCase();
  const token = candidate.trim().toLowerCase();
  if (!id || !token) return false;
  if (id === token) return true;
  if (token === 'gemini-flash') {
    return id.includes('gemini') && id.includes('flash');
  }
  return id.includes(token);
}

/**
 * Resolve the fastest vision-capable model within the caller's own active
 * subscription/API source without silently switching across sources.
 */
export function resolveSameSourceVisionFastTier(options: {
  source: string;
  currentModelId: string;
  availableModels?: readonly SameSourceCatalogModel[];
  configuredOverride?: { source: string; modelId: string } | null;
  allowCrossSourceOverride?: boolean;
}): SameSourceVisionFastResolution {
  const source = options.source.trim();
  const currentModelId = options.currentModelId.trim();
  const override = options.configuredOverride;
  if (override && override.source.trim() && override.modelId.trim()) {
    const sameSource = override.source.trim() === source;
    if (sameSource || options.allowCrossSourceOverride === true) {
      return {
        source: override.source.trim(),
        modelId: override.modelId.trim(),
        sameSource,
        reason: 'explicit_override',
      };
    }
  }

  const sameSourceVisionModels = (options.availableModels ?? []).filter(
    model => model.source.trim() === source && catalogModelHasVision(model) && model.modelId.trim().length > 0,
  );

  const prioritized = SAME_SOURCE_VISION_FAST_CANDIDATES[source];
  if (prioritized && sameSourceVisionModels.length > 0) {
    for (const candidate of prioritized) {
      const exact = sameSourceVisionModels.find(m => m.modelId.trim().toLowerCase() === candidate.toLowerCase());
      if (exact) {
        return { source, modelId: exact.modelId.trim(), sameSource: true, reason: 'same_source_fast_tier' };
      }
      const fuzzy = sameSourceVisionModels.find(m => matchesCandidateToken(m.modelId, candidate));
      if (fuzzy) {
        return { source, modelId: fuzzy.modelId.trim(), sameSource: true, reason: 'same_source_fast_tier' };
      }
    }
  } else if (sameSourceVisionModels.length > 0) {
    // Sources without a built-in priority list (trae, kiro, custom) dynamically
    // select a vision-verified fast-tier model within the same source.
    const dynamicFast = sameSourceVisionModels.find(m => DYNAMIC_FAST_TIER_PATTERN.test(m.modelId));
    if (dynamicFast) {
      return { source, modelId: dynamicFast.modelId.trim(), sameSource: true, reason: 'dynamic_vision_fast_tier' };
    }
  }

  return {
    source,
    modelId: currentModelId,
    sameSource: true,
    reason: 'current_model_fallback',
  };
}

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

export type FastTrackImageMimeType = 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif';
export type FastTrackImageDetail = 'auto' | 'low' | 'high' | 'original';

export interface FastTrackMultimodalImage {
  mimeType: FastTrackImageMimeType;
  base64: string;
  detail?: FastTrackImageDetail;
}

export interface FastTrackCompleteMultimodalRequest {
  operationId: string;
  source: string;
  modelId: string;
  system: string;
  prompt: string;
  images: readonly FastTrackMultimodalImage[];
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface FastTrackCompleteMultimodalResponse {
  source: string;
  modelId: string;
  text: string;
}

export interface VisualTargetCandidate {
  x: number;
  y: number;
  label?: string;
  confidence?: number;
}

export interface VisualScreeningRequest {
  instruction: string;
  images: readonly FastTrackMultimodalImage[];
  activeSource: string;
  activeModelId: string;
  availableModels?: readonly SameSourceCatalogModel[];
  allowCrossSourceOverride?: boolean;
  appName?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface VisualScreeningResult {
  usedFastTrack: boolean;
  source?: string;
  modelId?: string;
  routingReason?: SameSourceVisionFastResolution['reason'];
  targets?: VisualTargetCandidate[];
  guidanceText?: string;
  durationMs: number;
  reason: 'ok' | 'unconfigured' | 'unsupported' | 'invalid_request' | 'cross_source_blocked' | 'timeout' | 'cancelled' | 'error' | 'invalid_response';
}

export interface ComputerUseFastTrackDependencies {
  configRoot: string;
  completeText(request: FastTrackCompleteTextRequest): Promise<FastTrackCompleteTextResponse>;
  cancelTextCompletion?(operationId: string): Promise<void> | void;
  completeMultimodal?(request: FastTrackCompleteMultimodalRequest): Promise<FastTrackCompleteMultimodalResponse>;
  cancelMultimodalCompletion?(operationId: string): Promise<void> | void;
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

const FAST_TRACK_VISUAL_SYSTEM_PROMPT = [
  'You locate clickable visual targets in the provided screenshot(s) for a single user goal.',
  'Return strict JSON only: {"targets":[{"x":123,"y":456,"label":"short label","confidence":0.9}],"guidanceText":"short hint"}.',
  'Coordinates must be screenshot pixel integers. Pick at most 3 targets, or [] if none match.',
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

function parseVisualFastTrackJson(raw: string): { targets: VisualTargetCandidate[]; guidanceText?: string } | null {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return null;
  try {
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rawTargets = Array.isArray(parsed.targets) ? parsed.targets : [];
    const targets: VisualTargetCandidate[] = [];
    for (const item of rawTargets) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.x !== 'number' || typeof row.y !== 'number' || !Number.isFinite(row.x) || !Number.isFinite(row.y)) continue;
      const label = typeof row.label === 'string' && row.label.trim() ? row.label.trim().slice(0, 120) : undefined;
      const confidence = typeof row.confidence === 'number' && Number.isFinite(row.confidence)
        ? Math.max(0, Math.min(1, row.confidence))
        : undefined;
      targets.push({
        x: Math.round(row.x),
        y: Math.round(row.y),
        ...(label ? { label } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
      });
      if (targets.length >= 3) break;
    }
    const guidanceText = typeof parsed.guidanceText === 'string' && parsed.guidanceText.trim()
      ? parsed.guidanceText.trim().slice(0, 240)
      : undefined;
    return { targets, ...(guidanceText ? { guidanceText } : {}) };
  } catch {
    return null;
  }
}

/**
 * Host-owned fast-track AX and multimodal screening helper built on the
 * `engine/completeText` and `engine/completeMultimodal` facade methods.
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

  hasMultimodalTrack(): boolean {
    return typeof this.deps.completeMultimodal === 'function';
  }

  resolveSameSourceVisionTarget(options: {
    source: string;
    currentModelId: string;
    availableModels?: readonly SameSourceCatalogModel[];
    allowCrossSourceOverride?: boolean;
  }): SameSourceVisionFastResolution {
    return resolveSameSourceVisionFastTier({
      source: options.source,
      currentModelId: options.currentModelId,
      availableModels: options.availableModels,
      configuredOverride: this.configuredTarget(),
      allowCrossSourceOverride: options.allowCrossSourceOverride,
    });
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
      Math.min(FAST_TRACK_MAX_TIMEOUT_MS, Math.floor(request.timeoutMs ?? this.deps.defaultTimeoutMs ?? FAST_TRACK_DEFAULT_TIMEOUT_MS)),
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

  async screenVisualTargets(request: VisualScreeningRequest): Promise<VisualScreeningResult> {
    const started = Date.now();
    if (!this.deps.completeMultimodal) {
      return { usedFastTrack: false, durationMs: Date.now() - started, reason: 'unsupported' };
    }
    const activeSource = request.activeSource.trim();
    const activeModelId = request.activeModelId.trim();
    if (!activeSource || !activeModelId || !request.instruction.trim()
      || request.images.length < 1 || request.images.length > 2
      || request.images.some(img => !img.base64.trim())) {
      return { usedFastTrack: false, durationMs: Date.now() - started, reason: 'invalid_request' };
    }

    const configured = this.configuredTarget();
    if (
      configured
      && configured.source.trim()
      && configured.source.trim() !== activeSource
      && request.allowCrossSourceOverride !== true
    ) {
      return {
        usedFastTrack: false,
        source: configured.source.trim(),
        modelId: configured.modelId.trim(),
        durationMs: Date.now() - started,
        reason: 'cross_source_blocked',
      };
    }

    const resolution = this.resolveSameSourceVisionTarget({
      source: activeSource,
      currentModelId: activeModelId,
      availableModels: request.availableModels,
      allowCrossSourceOverride: request.allowCrossSourceOverride === true,
    });
    if (resolution.reason === 'current_model_fallback') {
      return {
        usedFastTrack: false,
        source: resolution.source,
        modelId: resolution.modelId,
        routingReason: resolution.reason,
        durationMs: Date.now() - started,
        reason: 'unconfigured',
      };
    }
    if (request.signal?.aborted) {
      return {
        usedFastTrack: false,
        source: resolution.source,
        modelId: resolution.modelId,
        routingReason: resolution.reason,
        durationMs: Date.now() - started,
        reason: 'cancelled',
      };
    }

    const operationId = `cu-vfast-${randomUUID()}`;
    const timeoutMs = Math.max(
      250,
      Math.min(FAST_TRACK_MAX_TIMEOUT_MS, Math.floor(request.timeoutMs ?? this.deps.defaultTimeoutMs ?? FAST_TRACK_DEFAULT_TIMEOUT_MS)),
    );
    const prompt = [
      request.appName ? `App: ${request.appName}` : '',
      `Instruction: ${request.instruction.trim().slice(0, 500)}`,
    ].filter(Boolean).join('\n');

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = (): void => {
      try { void Promise.resolve(this.deps.cancelMultimodalCompletion?.(operationId)).catch(() => {}); } catch { /* ignore */ }
    };
    const onAbort = (): void => { cancel(); };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const completion = this.deps.completeMultimodal({
        operationId,
        source: resolution.source,
        modelId: resolution.modelId,
        system: FAST_TRACK_VISUAL_SYSTEM_PROMPT,
        prompt,
        images: request.images,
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
        return { usedFastTrack: false, source: resolution.source, modelId: resolution.modelId, routingReason: resolution.reason, durationMs: Date.now() - started, reason: 'cancelled' };
      }
      if (response.source !== resolution.source || response.modelId !== resolution.modelId || typeof response.text !== 'string') {
        return { usedFastTrack: false, source: resolution.source, modelId: resolution.modelId, routingReason: resolution.reason, durationMs: Date.now() - started, reason: 'invalid_response' };
      }
      const parsed = parseVisualFastTrackJson(response.text);
      if (!parsed) {
        return { usedFastTrack: false, source: resolution.source, modelId: resolution.modelId, routingReason: resolution.reason, durationMs: Date.now() - started, reason: 'invalid_response' };
      }
      return {
        usedFastTrack: true,
        source: resolution.source,
        modelId: resolution.modelId,
        routingReason: resolution.reason,
        targets: parsed.targets,
        ...(parsed.guidanceText ? { guidanceText: parsed.guidanceText } : {}),
        durationMs: Date.now() - started,
        reason: 'ok',
      };
    } catch (error) {
      const reason = request.signal?.aborted ? 'cancelled' : timedOut ? 'timeout' : 'error';
      if (reason === 'error') {
        this.deps.log?.(`multimodal fast-track degraded to main model: ${String(error)}`);
      }
      return { usedFastTrack: false, source: resolution.source, modelId: resolution.modelId, routingReason: resolution.reason, durationMs: Date.now() - started, reason };
    } finally {
      if (timer) clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }
}
