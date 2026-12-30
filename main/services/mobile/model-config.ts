import { pickAntigravityModelMetadata } from '../../../shared/antigravity-model-catalog';
import { isConcreteLanguageModelOption, visibleLanguageModelOptions } from '../../../shared/language-model-options';
import { isTraeNativeEffort, pickTraeModelMetadata, traeThinkingLevels, traeThinkingLevel, traeVariantForThinking } from '../../../shared/trae-model-catalog';
import { isKiroNativeEffort, pickKiroModelMetadata, kiroThinkingLevels, kiroThinkingLevel, kiroVariantForThinking } from '../../../shared/kiro-model-catalog';
import { pickFastModeMetadata } from '../../../shared/model-fast-mode';
import type { Json } from '../../ipc/contract';
import { MODEL_SOURCES, THINKING_LEVELS, modelSource } from '../session-store';
import { object, string, type JsonObject } from '../service-types';
import { authMode, badRequest, mainModel, MobileError, nonempty, optionText, thinking, type MobileCall } from './protocol';
import { cursorVariantForFast, cursorVariantForThinkingAndFast, modelOptionForValue, modelOptionHasValue, modelOptionIsSelectable, modelOptionsForValue, pickCursorModelMetadata } from '../../../shared/cursor-model-catalog';

const SOURCE_ROWS = [
  ['subscription', 'Claude Subscription', 'auth:status'], ['codex', 'Codex', 'codex-auth:status'],
  ['cursor', 'Cursor', 'cursor-auth:status'],
  ['qoder', 'Qoder', 'qoder-auth:status'], ['qwenwork', 'QwenWork', 'qwenwork-auth:status'],
  ['workbuddy', 'WorkBuddy', 'workbuddy-auth:status'], ['antigravity', 'Antigravity', 'antigravity-auth:status'], ['gemini', 'Gemini API Key', 'gemini-auth:status'], ['trae', 'TRAE CN', 'trae-auth:status'], ['kiro', 'Kiro', 'kiro-auth:status'], ['kimi', 'Kimi', 'kimi-auth:status'],
  ['bailian', 'Bailian Token Plan', 'bailian-auth:status'], ['minimax', 'MiniMax M Plan', 'minimax-auth:status'],
  ['zhipu', 'Zhipu Coding Plan', 'zhipu-auth:status'], ['ark', 'Ark Coding Plan', 'ark-auth:status'], ['custom', 'Custom', 'settings:models:list'],
] as const;
const LEVELS: readonly string[] = THINKING_LEVELS;
const SOURCE_TIMEOUT_MS = 1_500;
const QUERY_TIMEOUT_MS = 10_000;
const MAX_MODELS = 500;

export interface MobileModelPreference { source: string; selection: string; thinkingLevel: string; ultraMode?: boolean; orchestrationMode?: boolean; fastMode?: boolean }
export interface MobileModelUpdate { sessionId: string | null; source?: string; selection?: string; thinkingLevel?: string; ultraMode?: boolean; orchestrationMode?: boolean; fastMode?: boolean }

export function modelConfigSession(value: unknown, required = false): string | null {
  if ((value === undefined && !required) || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 128) throw badRequest('sessionId must be a session id or null');
  return value;
}

export function modelConfigUpdate(payload: JsonObject, sourceHint?: string): MobileModelUpdate {
  if (Object.keys(payload).some(key => !['sessionId', 'source', 'selection', 'thinkingLevel', 'ultraMode', 'orchestrationMode', 'fastMode'].includes(key))) throw badRequest('Unknown model configuration field');
  if (!Object.hasOwn(payload, 'sessionId')) throw badRequest('sessionId must be explicit');
  const sessionId = modelConfigSession(payload.sessionId, true);
  const source = payload.source === undefined ? undefined : authMode(payload.source);
  const selection = payload.selection === undefined ? undefined : mainModel(payload.selection);
  const thinkingSource = source ?? (selection ? modelSource(selection) : undefined) ?? sourceHint;
  const thinkingLevel = payload.thinkingLevel === undefined ? undefined
    : (thinkingSource === 'trae' && isTraeNativeEffort(payload.thinkingLevel)
      || thinkingSource === 'kiro' && isKiroNativeEffort(payload.thinkingLevel)) ? payload.thinkingLevel : thinking(payload.thinkingLevel);
  if (payload.fastMode !== undefined && typeof payload.fastMode !== 'boolean') throw badRequest('fastMode must be a boolean');
  const fastMode = payload.fastMode;
  if (payload.ultraMode !== undefined && typeof payload.ultraMode !== 'boolean') throw badRequest('ultraMode must be a boolean');
  const ultraMode = payload.ultraMode;
  if (payload.orchestrationMode !== undefined && typeof payload.orchestrationMode !== 'boolean') throw badRequest('orchestrationMode must be a boolean');
  const orchestrationMode = payload.orchestrationMode;
  if (ultraMode === true && orchestrationMode === true) throw badRequest('ultraMode and orchestrationMode cannot both be enabled');
  if (selection && selection.length > 1024) throw badRequest('selection is too long');
  if (source === undefined && selection === undefined && thinkingLevel === undefined && ultraMode === undefined && orchestrationMode === undefined && fastMode === undefined) throw badRequest('Provide a model configuration change');
  if (source && selection && modelSource(selection) && modelSource(selection) !== source) throw badRequest('The model does not belong to this source');
  return { sessionId, ...(source === undefined ? {} : { source }), ...(selection === undefined ? {} : { selection }), ...(thinkingLevel === undefined ? {} : { thinkingLevel }), ...(fastMode === undefined ? {} : { fastMode }), ...(ultraMode === undefined ? {} : { ultraMode }), ...(orchestrationMode === undefined ? {} : { orchestrationMode }) };
}

export function modelPreference(value: Json | undefined): MobileModelPreference | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest('modelPreference must be an object');
  const row = object(value);
  if (!['source', 'selection', 'thinkingLevel'].every(key => Object.hasOwn(row, key))) throw badRequest('modelPreference must include source, selection and thinkingLevel');
  if (Object.keys(row).some(key => !['source', 'selection', 'thinkingLevel', 'ultraMode', 'orchestrationMode', 'fastMode'].includes(key))) throw badRequest('Unknown modelPreference field');
  const update = modelConfigUpdate({ ...row, sessionId: null });
  return { source: update.source!, selection: update.selection!, thinkingLevel: update.thinkingLevel!, ...(update.fastMode === undefined ? {} : { fastMode: update.fastMode }), ...(update.ultraMode === undefined ? {} : { ultraMode: update.ultraMode }), ...(update.orchestrationMode === undefined ? {} : { orchestrationMode: update.orchestrationMode }) };
}

async function bounded<T>(pending: Promise<T>, timeoutMs = QUERY_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new MobileError(503, 'model_catalog_unavailable', 'The model catalog is unavailable')), timeoutMs); })]); }
  finally { if (timer) clearTimeout(timer); }
}

type MobileModelRow = JsonObject & { value: string; inRecommendedSort?: boolean };

function stripCatalogCuration(rows: readonly MobileModelRow[]): JsonObject[] {
  return rows.map(row => {
    if (!Object.hasOwn(row, 'inRecommendedSort')) return row;
    const { inRecommendedSort: _, ...clean } = row;
    return clean;
  });
}

function visibleMobileModels(rawModels: readonly MobileModelRow[], source: string, projectedSelection: string, preserveSelected: boolean): JsonObject[] {
  const projected = projectedSelection ? modelOptionsForValue(rawModels, projectedSelection) : rawModels;
  const visible = visibleLanguageModelOptions(projected, source);
  if (preserveSelected && projectedSelection && !visible.some(row => row.value === projectedSelection || modelOptionHasValue(row, projectedSelection))) {
    const current = modelOptionForValue(projected, projectedSelection);
    if (current && isConcreteLanguageModelOption(current, source)) visible.push(current);
  }
  return stripCatalogCuration(visible);
}

/** One bounded discovery batch can serve multiple explicitly scoped snapshots. */
export class MobileModelConfigProjection {
  private sourceEntries?: Map<string, Promise<JsonObject>>;
  private readonly catalogs = new Map<string, Promise<MobileModelRow[]>>();
  constructor(private readonly call: MobileCall, private readonly revision: () => number = () => 0) {}

  private ensureSourceEntries(): Map<string, Promise<JsonObject>> {
    if (this.sourceEntries) return this.sourceEntries;
    const entries = new Map<string, Promise<JsonObject>>();
    for (const [value, label, channel] of SOURCE_ROWS) {
      entries.set(value, (async () => {
        try {
          const answer = await bounded(this.call(channel), SOURCE_TIMEOUT_MS);
          const needsReimport = value === 'cursor' && object(answer).needsReimport === true;
          const available = value === 'custom' ? Array.isArray(answer) && answer.length > 0 : object(answer).loggedIn === true && !needsReimport && object(answer).needsLogin !== true;
          return { value, label, available, ...(available ? {} : { reason: needsReimport ? 'Import the current local Cursor login again on this device.' : value === 'custom' ? 'No custom models are configured on this device.' : 'Sign in to this source on this device.' }) };
        } catch { return { value, label, available: false, reason: 'The source status is unavailable. Retry on this device.' }; }
      })());
    }
    this.sourceEntries = entries;
    return entries;
  }

  private sourceEntry(source: string): Promise<JsonObject> {
    return this.ensureSourceEntries().get(source) ?? Promise.resolve({ value: source, label: source, available: false, reason: 'Sign in to this source on this device.' });
  }

  sources(): Promise<JsonObject[]> {
    const entries = this.ensureSourceEntries();
    return Promise.all(SOURCE_ROWS.map(([value]) => entries.get(value)!));
  }

  models(source: string, catalogRead: 'warm' | 'cached' = 'warm'): Promise<MobileModelRow[]> {
    if (!MODEL_SOURCES.includes(source)) throw badRequest('source is invalid');
    const cacheKey = `${source}:${catalogRead}`;
    const existing = this.catalogs.get(cacheKey); if (existing) return existing;
    const params: JsonObject = catalogRead === 'cached' ? { source, read: 'cached' } : { source };
    const pending = bounded(this.call('session:get-main-model-options', params)).then(answer => {
      const rows = object(answer).options, seen = new Set<string>(), models: MobileModelRow[] = [];
      if (!Array.isArray(rows)) throw new MobileError(503, 'model_catalog_unavailable', 'The model catalog is unavailable');
      for (const raw of rows) {
        const row = object(raw), value = nonempty(row.value);
        if (!value || modelSource(value) !== source || seen.has(value)) continue;
        if (models.length >= MAX_MODELS) throw new MobileError(503, 'model_catalog_too_large', 'The model catalog exceeds the mobile limit');
        seen.add(value); const model: MobileModelRow = { value, label: optionText(row.label) || value };
        const description = optionText(row.description); if (description && source !== 'antigravity' && source !== 'trae' && source !== 'kiro') model.description = description;
        if (Array.isArray(row.supportedThinkingLevels)) model.supportedThinkingLevels = LEVELS.filter(level => (row.supportedThinkingLevels as Json[]).includes(level));
        if (typeof row.defaultThinkingLevel === 'string' && LEVELS.includes(row.defaultThinkingLevel)) model.defaultThinkingLevel = row.defaultThinkingLevel;
        const traeMetadata = pickTraeModelMetadata(row);
        const kiroMetadata = pickKiroModelMetadata(row);
        Object.assign(model, pickCursorModelMetadata(row), pickAntigravityModelMetadata(row), traeMetadata, kiroMetadata, pickFastModeMetadata(row));
        if (source === 'kiro' && kiroMetadata.kiroVariants?.length) {
          model.supportedThinkingLevels = kiroThinkingLevels(kiroMetadata);
          const native = kiroThinkingLevel(kiroMetadata, value);
          if (native) model.defaultThinkingLevel = native;
        }
        if (source === 'trae' && traeMetadata.traeVariants?.length) {
          model.supportedThinkingLevels = traeThinkingLevels(traeMetadata);
          const native = traeThinkingLevel(traeMetadata, value);
          if (native !== undefined) model.defaultThinkingLevel = native;
        }
        if (typeof row.available === 'boolean') model.available = row.available;
        if (typeof row.reason === 'string') model.reason = row.reason;
        if (source === 'antigravity' && row.inRecommendedSort === true) model.inRecommendedSort = true;
        models.push(model);
      }
      return models;
    });
    this.catalogs.set(cacheKey, pending); return pending;
  }

  async snapshot(sessionId: string | null, previewSource?: string): Promise<JsonObject> {
    if (previewSource !== undefined) authMode(previewSource);
    const params: JsonObject = sessionId ? { sessionId } : {};
    for (let attempt = 0; attempt < 3; attempt++) {
      const revision = this.revision();
      const allSourcesPromise = this.sources();
      const [mainRaw, levelRaw, fastRaw, ultraRaw, orchestrationRaw] = await Promise.all([
        this.call('session:get-main-model', params),
        this.call('session:get-thinking-level', params),
        this.call('session:get-fast-mode', params),
        this.call('session:get-ultra-mode', params),
        this.call('session:get-orchestration-mode', params),
      ]);
      const fast = object(fastRaw);
      const main = object(mainRaw), source = nonempty(main.source);
      if (!source || !MODEL_SOURCES.includes(source)) throw new MobileError(500, 'invalid_model_config', 'Desktop returned an invalid model source');
      const selection = mainModel(main.mode), rawLevel = object(levelRaw).level;
      const thinkingLevel = source === 'trae' && isTraeNativeEffort(rawLevel) || source === 'kiro' && isKiroNativeEffort(rawLevel) ? rawLevel : thinking(rawLevel), catalogSource = previewSource ?? source;
      let catalogFailed = false;
      const activeCatalogPromise = (async (): Promise<[MobileModelRow[], string | null]> => {
        const targetSource = await this.sourceEntry(catalogSource);
        if (targetSource.available !== true) return [[], null];
        const catalog = this.models(catalogSource, 'cached').catch(() => {
          catalogFailed = true;
          return [];
        });
        const defaultSelection = previewSource === undefined ? Promise.resolve(null) : this.call('session:get-main-model', { ...params, previewSource }).then(value => nonempty(object(value).resolvedMode));
        return Promise.all([catalog, defaultSelection]);
      })();
      const [discovered, [rawModels, catalogDefaultSelection]] = await Promise.all([allSourcesPromise, activeCatalogPromise]);
      const sources = discovered.map(row => row.value === catalogSource && catalogFailed
        ? { ...row, available: false, reason: 'The model catalog is unavailable. Retry on this device.' }
        : { ...row });
      const projectedSelection = previewSource === undefined
        ? (selection === 'auto' ? (nonempty(main.resolvedMode) ?? selection) : selection)
        : (catalogDefaultSelection ?? '');
      const models = catalogFailed ? [] : visibleMobileModels(rawModels, catalogSource, projectedSelection, previewSource === undefined);
      // Discovery and model resolution can outlast a desktop or phone edit. Verify
      // persisted values again, so the response never combines separate epochs.
      const [latestMain, latestLevel, latestFastRaw, latestUltra, latestOrchestration] = await Promise.all([
        this.call('session:get-main-model', { ...params, resolve: false }),
        this.call('session:get-thinking-level', params),
        this.call('session:get-fast-mode', params),
        this.call('session:get-ultra-mode', params),
        this.call('session:get-orchestration-mode', params),
      ]);
      const latestFast = object(latestFastRaw);
      if (revision !== this.revision() || object(latestMain).source !== source || object(latestMain).mode !== selection || object(latestLevel).level !== thinkingLevel
        || object(latestUltra).enabled !== object(ultraRaw).enabled || object(latestOrchestration).enabled !== object(orchestrationRaw).enabled
        || latestFast.enabled !== fast.enabled || latestFast.supported !== fast.supported || latestFast.billing !== fast.billing) {
        this.sourceEntries = undefined; this.catalogs.clear(); continue;
      }
      return { sessionId, source, selection, resolvedSelection: nonempty(main.resolvedMode), thinkingLevel,
        ultraMode: object(ultraRaw).enabled === true, orchestrationMode: object(orchestrationRaw).enabled === true,
        fastMode: fast.enabled === true, fastModeSupported: fast.supported === true,
        ...(fast.billing === 'extraCredits' ? { fastModeBilling: 'extraCredits' } : {}), catalogSource, sources, models,
        ...(previewSource === undefined ? {} : { catalogDefaultSelection }) };
    }
    throw new MobileError(409, 'model_configuration_changed', 'The model configuration changed during discovery. Retry on this device.');
  }

  async validate(preference: MobileModelPreference, includeThinking = true): Promise<void> {
    if (!(await this.sources()).some(row => row.value === preference.source && row.available === true)) throw new MobileError(409, 'model_source_unavailable', 'This model source is not configured on this device');
    const models = await this.models(preference.source);
    if (!models.length || preference.selection !== 'auto' && !models.some(row => (preference.source !== 'antigravity' || modelOptionIsSelectable(row, preference.source)) && modelOptionHasValue(row, preference.selection))) throw new MobileError(409, 'model_selection_unavailable', 'This model is not available on this device');
    if (includeThinking && preference.source === 'trae' && preference.thinkingLevel !== 'ultra') {
      const selection = preference.selection === 'auto'
        ? string(object(await this.call('session:get-main-model', { previewSource: preference.source })).resolvedMode) : preference.selection;
      const selected = modelOptionForValue(models, selection);
      const metadata = pickTraeModelMetadata(selected);
      if (traeThinkingLevels(metadata).length && !traeVariantForThinking(metadata, selection, preference.thinkingLevel)) {
        throw new MobileError(409, 'model_selection_unavailable', 'The selected reasoning level is unavailable');
      }
    }
    if (includeThinking && preference.source === 'kiro' && preference.thinkingLevel !== 'ultra') {
      const selection = preference.selection === 'auto'
        ? string(object(await this.call('session:get-main-model', { previewSource: preference.source })).resolvedMode) : preference.selection;
      const metadata = pickKiroModelMetadata(modelOptionForValue(models, selection));
      if (kiroThinkingLevels(metadata).length && !kiroVariantForThinking(metadata, selection, preference.thinkingLevel)) {
        throw new MobileError(409, 'model_selection_unavailable', 'The selected reasoning level is unavailable');
      }
    }
    if (preference.fastMode !== undefined) {
      const selection = preference.selection === 'auto'
        ? string(object(await this.call('session:get-main-model', { previewSource: preference.source })).resolvedMode) : preference.selection;
      const selected = modelOptionForValue(models, selection);
      const cursorMetadata = preference.source === 'cursor' ? pickCursorModelMetadata(selected) : undefined;
      const supported = preference.source === 'cursor'
        ? (includeThinking && preference.thinkingLevel !== 'ultra' ? cursorVariantForThinkingAndFast(cursorMetadata, selection, preference.thinkingLevel, preference.fastMode)
          : cursorVariantForFast(cursorMetadata, selection, preference.fastMode)) !== undefined : selected?.supportsFastMode === true;
      if (!supported) throw new MobileError(409, 'model_selection_unavailable', 'Fast mode is unavailable for this model');
    }
    // The persisted thinking level remains the user's preference. The model and
    // engine derive the supported effective level without overwriting that pick.
  }
}

export async function applyModelPreference(call: MobileCall, sessionId: string | null, preference: MobileModelPreference, updateDefaults = true, includeThinking = true, includeSource = true): Promise<void> {
  const scope: JsonObject = sessionId ? { sessionId } : {};
  const check = (value: Json): void => {
    const row = object(value);
    if (row.ok !== true) throw new MobileError(409, 'model_configuration_rejected', string(row.error) || 'Desktop did not accept the model configuration');
  };
  const payload: JsonObject = { ...scope, mode: preference.selection, ...(includeSource ? { source: preference.source } : {}), updateDefaults };
  if (includeThinking) payload.thinkingLevel = preference.thinkingLevel;
  if (preference.fastMode !== undefined) payload.fastMode = preference.fastMode;
  if (preference.ultraMode !== undefined) payload.ultraMode = preference.ultraMode;
  check(await call('session:set-main-model', payload));
  if (preference.orchestrationMode !== undefined) {
    check(await call('session:set-orchestration-mode', { ...scope, enabled: preference.orchestrationMode, updateDefaults }));
  }
}
