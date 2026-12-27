import { antigravityThinkingLevels, antigravityVariantForThinking, pickAntigravityModelMetadata } from '../../shared/antigravity-model-catalog';
import { pickTraeModelMetadata, traeThinkingLevels, traeVariantForThinking } from '../../shared/trae-model-catalog';
import { kiroThinkingLevels, kiroVariantForThinking, pickKiroModelMetadata } from '../../shared/kiro-model-catalog';
import type { Json } from '../ipc/contract';
import { IpcHandlerError } from '../ipc/registry';
import { ComposerService } from './composer';
import type { EngineSettings } from './engine-settings';
import { MODEL_SOURCES, modelSource, readLastSourceModel } from './session-store';
import { withSettingsDb } from './settings';
import { MODEL_TIERS, type ModelTierMapping, type ModelReference } from './model-tier-settings';
import { type EngineRequest, type JsonObject, object, string, errorMessage } from './service-types';
import { visibleLanguageModelOptions } from '../../shared/language-model-options';
import { cursorThinkingLevels, cursorVariantForThinking, modelOptionForValue, modelOptionIsSelectable, pickCursorModelMetadata } from '../../shared/cursor-model-catalog';

export interface TierCatalogDeps {
  configRoot: string;
  request: EngineRequest;
  engine: EngineSettings;
  sourceStatus?: (source: string) => Promise<Json>;
  catalogTimeoutMs?: number;
  /** Diagnostic timing sink; the catalog fans out across every source and the
   *  per-source split is the only way to tell a slow engine RPC from a slow
   *  credential read without guessing. */
  log?: (kind: string, detail: string) => void;
}
async function bounded<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new IpcHandlerError('MODEL_CATALOG_TIMEOUT', 'The model source did not respond in time')), timeoutMs);
    })]);
  } finally { if (timer !== undefined) clearTimeout(timer); }
}
export async function sourceTierCatalog(source: string, deps: TierCatalogDeps): Promise<JsonObject> {
  if (!MODEL_SOURCES.includes(source)) throw new IpcHandlerError('BAD_REQUEST', 'Unknown model source');
  const startedAt = Date.now();
  let statusMs = 0, optionsMs = 0;
  const work = async (): Promise<JsonObject> => {
    if (source !== 'custom') {
      if (!deps.sourceStatus) throw new IpcHandlerError('MODEL_SOURCE_STATUS_UNAVAILABLE', 'The model source login status is unavailable');
      const statusStartedAt = Date.now();
      const state = object(await deps.sourceStatus(source));
      statusMs = Date.now() - statusStartedAt;
      if (source === 'antigravity' && state.needsLogin === true) throw new IpcHandlerError('MODEL_SOURCE_NOT_SIGNED_IN', 'Reconnect the Antigravity account before using this source');
      if (source === 'trae' && state.needsLogin === true) throw new IpcHandlerError('MODEL_SOURCE_NOT_SIGNED_IN', 'Reconnect the TRAE CN account before using this source');
      if (source === 'kiro' && state.needsLogin === true) throw new IpcHandlerError('MODEL_SOURCE_NOT_SIGNED_IN', 'Reconnect the Kiro account before using this source');
      if (source === 'cursor' && state.needsLogin === true) {
        throw new IpcHandlerError('MODEL_SOURCE_NOT_SIGNED_IN', 'Sign in to Cursor again before using this source');
      }
      if (source === 'cursor' && state.needsReimport === true) {
        throw new IpcHandlerError('MODEL_SOURCE_NEEDS_REIMPORT', 'Import the current local Cursor login again before using this source');
      }
      if (state.loggedIn !== true && state.logged_in !== true && state.authenticated !== true) {
        throw new IpcHandlerError('MODEL_SOURCE_NOT_SIGNED_IN', 'Sign in to this model source before using it');
      }
    }
    const composer = new ComposerService({
      configRoot: deps.configRoot, request: deps.request, engineSettings: deps.engine,
      push: () => {}, onSessionConfigChanged: () => {},
    });
    const optionsStartedAt = Date.now();
    const rows = await composer.options(source, false, 'cached');
    optionsMs = Date.now() - optionsStartedAt;
    const options: (JsonObject & { modelId: string; inRecommendedSort?: boolean })[] = [];
    for (const raw of rows) {
      const row = object(raw), prefix = source + ':', value = string(row.value);
      if (!value.startsWith(prefix) || value.length === prefix.length) continue;
      const modelId = value.slice(prefix.length);
      const item: typeof options[number] = { modelId, label: string(row.label) || modelId };
      if (row.inRecommendedSort === true) item.inRecommendedSort = true;
      if (typeof row.description === 'string') item.description = row.description;
      if (row.supportedThinkingLevels !== undefined) item.supportedThinkingLevels = row.supportedThinkingLevels;
      if (typeof row.defaultThinkingLevel === 'string') item.defaultThinkingLevel = row.defaultThinkingLevel;
      Object.assign(item, pickCursorModelMetadata(row), pickAntigravityModelMetadata(row), pickTraeModelMetadata(row), pickKiroModelMetadata(row));
      if (typeof row.available === 'boolean') item.available = row.available;
      if (typeof row.reason === 'string') item.reason = row.reason;
      options.push(item);
    }
    const ready = visibleLanguageModelOptions(options, source).some(row => modelOptionIsSelectable(row, source));
    return { source, options, status: ready ? 'ready' : 'unavailable', ...(ready ? {} : options.length
      ? { reason: 'The model catalog contains no selectable entries', reasonCode: 'MODEL_SOURCE_UNAVAILABLE' }
      : { reason: 'No models are configured for this source', reasonCode: 'NO_MODELS_CONFIGURED' }) };
  };
  try { return await bounded(work(), deps.catalogTimeoutMs ?? 10_000); }
  catch (error) {
    const code = error instanceof IpcHandlerError ? error.code : '';
    return { source, options: [], status: ['MODEL_SOURCE_NOT_SIGNED_IN', 'MODEL_SOURCE_NEEDS_REIMPORT'].includes(code) ? 'unavailable' : 'error', reason: errorMessage(error), reasonCode: code };
  }
  finally {
    try {
      deps.log?.('model-tier-catalog', JSON.stringify({
        source, totalMs: Date.now() - startedAt, statusMs, optionsMs,
      }));
    } catch { /* Diagnostics cannot stall normal work. */ }
  }
}
export function modelSourceCatalog(deps: TierCatalogDeps): Promise<JsonObject[]> {
  return Promise.all(MODEL_SOURCES.map(source => sourceTierCatalog(source, deps)));
}
export async function modelTierCatalog(mappingInput: ModelTierMapping | Promise<ModelTierMapping>, deps: TierCatalogDeps): Promise<JsonObject> {
  // The source fan-out is the slow half (engine RPCs, credential reads); the
  // mapping read is a local sqlite row. Starting both together keeps the
  // mapping off the catalog's critical path.
  const sourcesPromise = modelSourceCatalog(deps);
  const [mapping, sources] = await Promise.all([Promise.resolve(mappingInput), sourcesPromise]);
  const tiers: JsonObject = {};
  for (const tier of MODEL_TIERS) {
    const target = mapping[tier];
    if (!target) { tiers[tier] = { status: 'inherit' }; continue; }
    const source = sources.find(row => row.source === target.source)!;
    const options = Array.isArray(source.options) ? source.options.map(object) : [];
    const found = modelOptionForValue(options, target.modelId);
    const reason = !found ? string(source.reason) || 'The selected model is no longer in this source catalog'
      : !modelOptionIsSelectable(found, target.source) ? string(found.reason) || 'The selected model is unavailable for this account' : '';
    tiers[tier] = { status: reason ? 'unavailable' : 'ready', label: string(found?.label) || target.modelId, ...(reason ? { reason } : {}) };
  }
  return { ok: true, revision: mapping.revision, sources, tiers };
}
export async function validateTierTarget(reference: ModelReference, deps: TierCatalogDeps): Promise<void> {
  const source = await sourceTierCatalog(reference.source, deps);
  const rows = Array.isArray(source.options) ? source.options.map(object) : [];
  const model = modelOptionForValue(rows, reference.modelId);
  // Menu readiness is not eligibility for a saved catalog member.
  if (!modelOptionIsSelectable(model, reference.source)) {
    throw new IpcHandlerError('MODEL_TIER_TARGET_UNAVAILABLE', string(model?.reason) || string(source.reason) || 'The selected model is not available in this source');
  }
}

export interface ResolvedExplicitModelSelection {
  source: string;
  modelId: string;
  selection: string;
  supportedThinkingLevels?: string[];
}

export function supportedThinkingLevelsForCatalogOption(
  source: string,
  modelId: string,
  option: JsonObject | undefined,
): string[] | undefined {
  if (!option) return undefined;
  const fullValue = `${source}:${modelId}`;
  if (source === 'cursor') {
    const meta = pickCursorModelMetadata(option);
    if (meta.cursorVariants?.length) return cursorThinkingLevels(meta, fullValue);
  }
  if (source === 'antigravity') {
    const meta = pickAntigravityModelMetadata(option);
    if (meta.antigravityVariants?.length) return antigravityThinkingLevels(meta, fullValue);
  }
  if (source === 'trae') {
    const meta = pickTraeModelMetadata(option);
    if (meta.traeVariants?.length) return traeThinkingLevels(meta);
  }
  if (source === 'kiro') {
    const meta = pickKiroModelMetadata(option);
    if (meta.kiroVariants?.length) return kiroThinkingLevels(meta);
  }
  if (Array.isArray(option.supportedThinkingLevels)) {
    return option.supportedThinkingLevels
      .filter((level): level is string => typeof level === 'string' && level.trim().length > 0)
      .map(level => level.trim());
  }
  return undefined;
}

export function isThinkingLevelSupportedByCatalog(
  level: string | null | undefined,
  supportedThinkingLevels: readonly string[] | undefined,
): boolean {
  const normalized = typeof level === 'string' ? level.trim() : '';
  if (!normalized) return true;
  if (supportedThinkingLevels === undefined) return true;
  return supportedThinkingLevels.length > 1 && supportedThinkingLevels.includes(normalized);
}

function resolvedEntry(
  source: string,
  modelId: string,
  option?: JsonObject,
): ResolvedExplicitModelSelection {
  const supportedThinkingLevels = supportedThinkingLevelsForCatalogOption(source, modelId, option);
  return {
    source,
    modelId,
    selection: `${source}:${modelId}`,
    ...(supportedThinkingLevels !== undefined ? { supportedThinkingLevels } : {}),
  };
}

const SOURCE_ALIASES: Readonly<Record<string, string>> = {
  claude: 'subscription',
  anthropic: 'subscription',
  openai: 'codex',
};

function selectableCatalogEntries(sourceRow: JsonObject): Array<{ source: string; modelId: string }> {
  const source = string(sourceRow.source);
  if (!source) return [];
  const options = Array.isArray(sourceRow.options) ? sourceRow.options.map(object) : [];
  return visibleLanguageModelOptions(options, source)
    .filter(row => modelOptionIsSelectable(row, source))
    .map(row => ({ source, modelId: string(row.modelId) }))
    .filter(entry => Boolean(entry.modelId));
}

function formatCandidateHint(candidates: ReadonlyArray<{ source: string; modelId: string }>, maxItems = 12): string {
  if (candidates.length === 0) return '';
  const shown = candidates.slice(0, maxItems).map(item => `${item.source}:${item.modelId}`);
  const more = candidates.length > maxItems ? `, +${candidates.length - maxItems} more` : '';
  return ` Available models: ${shown.join(', ')}${more}.`;
}

function pickDefaultSelectableForSource(
  source: string,
  sourceRow: JsonObject,
  configRoot: string,
): ResolvedExplicitModelSelection | null {
  const rows = Array.isArray(sourceRow.options) ? sourceRow.options.map(object) : [];
  if (rows.length === 0) return null;
  let rememberedMode: string | undefined;
  try {
    rememberedMode = withSettingsDb(configRoot, db => readLastSourceModel(db, source));
  } catch {
    rememberedMode = undefined;
  }
  if (rememberedMode && rememberedMode.startsWith(source + ':')) {
    const rememberedId = rememberedMode.slice(source.length + 1);
    const remembered = modelOptionForValue(rows, rememberedId);
    if (remembered && modelOptionIsSelectable(remembered, source)) {
      const canonical = string(remembered.modelId) || rememberedId;
      return resolvedEntry(source, canonical, remembered);
    }
  }
  const visible = visibleLanguageModelOptions(rows, source);
  const recommended = visible.find(row => row.inRecommendedSort === true && modelOptionIsSelectable(row, source))
    ?? visible.find(row => modelOptionIsSelectable(row, source));
  if (!recommended) return null;
  const canonical = string(recommended.modelId);
  return canonical ? resolvedEntry(source, canonical, recommended) : null;
}

/**
 * Resolve an explicit model request (`"<source>:<modelId>"`, `"<source>"`, or a bare `"<modelId>"`)
 * against the active catalog before creating a conversation, refusing signed-out or unknown targets
 * upfront so no orphan conversation or worktree is left behind.
 */
export async function resolveExplicitModelSelection(
  requestedModel: string,
  preferredSource: string | undefined,
  deps: TierCatalogDeps,
): Promise<ResolvedExplicitModelSelection> {
  const trimmed = requestedModel.trim();
  if (!trimmed || trimmed === 'auto' || trimmed === 'inherit') {
    throw new IpcHandlerError('INVALID_MODEL', 'Specify a concrete "<source>:<modelId>" model or omit the model parameter to use the default.');
  }

  const normalizedAliasSource = (() => {
    const lower = trimmed.toLowerCase();
    if (MODEL_SOURCES.includes(lower)) return { source: lower, modelId: '' };
    if (SOURCE_ALIASES[lower]) return { source: SOURCE_ALIASES[lower]!, modelId: '' };
    const colon = trimmed.indexOf(':');
    if (colon > 0) {
      const prefix = trimmed.slice(0, colon).toLowerCase();
      const rest = trimmed.slice(colon + 1).trim();
      const mapped = MODEL_SOURCES.includes(prefix) ? prefix : SOURCE_ALIASES[prefix];
      if (mapped) return { source: mapped, modelId: rest === 'auto' ? '' : rest };
    }
    const direct = modelSource(trimmed);
    if (direct) {
      const rest = trimmed.slice(direct.length + 1).trim();
      return { source: direct, modelId: rest === 'auto' ? '' : rest };
    }
    return null;
  })();

  if (normalizedAliasSource) {
    const { source, modelId } = normalizedAliasSource;
    const sourceRow = await sourceTierCatalog(source, deps);
    if (!modelId) {
      const picked = pickDefaultSelectableForSource(source, sourceRow, deps.configRoot);
      if (picked) return picked;
      throw new IpcHandlerError(
        'MODEL_SELECTION_UNAVAILABLE',
        string(sourceRow.reason) || `Model source "${source}" has no available models right now.`,
      );
    }
    const rows = Array.isArray(sourceRow.options) ? sourceRow.options.map(object) : [];
    const matched = modelOptionForValue(rows, modelId);
    if (matched && modelOptionIsSelectable(matched, source)) {
      const canonical = string(matched.modelId) || modelId;
      return resolvedEntry(source, canonical, matched);
    }
    const candidates = selectableCatalogEntries(sourceRow);
    const reason = matched
      ? (string(matched.reason) || `Model "${source}:${modelId}" is unavailable for this account.`)
      : (sourceRow.status !== 'ready' && string(sourceRow.reason)
        ? string(sourceRow.reason)
        : `Model "${modelId}" was not found in source "${source}".`);
    throw new IpcHandlerError('MODEL_SELECTION_UNAVAILABLE', `${reason}${formatCandidateHint(candidates)}`);
  }

  if (preferredSource && MODEL_SOURCES.includes(preferredSource)) {
    const preferredCatalog = await sourceTierCatalog(preferredSource, deps);
    const preferredRows = Array.isArray(preferredCatalog.options) ? preferredCatalog.options.map(object) : [];
    const preferredMatch = modelOptionForValue(preferredRows, trimmed);
    if (preferredMatch && modelOptionIsSelectable(preferredMatch, preferredSource)) {
      const canonical = string(preferredMatch.modelId) || trimmed;
      return resolvedEntry(preferredSource, canonical, preferredMatch);
    }
  }

  const allSources = await modelSourceCatalog(deps);
  const matches: ResolvedExplicitModelSelection[] = [];
  const allCandidates: Array<{ source: string; modelId: string }> = [];
  for (const sourceRow of allSources) {
    const source = string(sourceRow.source);
    if (!source) continue;
    for (const candidate of selectableCatalogEntries(sourceRow)) {
      allCandidates.push(candidate);
    }
    if (source === preferredSource) continue;
    const rows = Array.isArray(sourceRow.options) ? sourceRow.options.map(object) : [];
    const found = modelOptionForValue(rows, trimmed);
    if (found && modelOptionIsSelectable(found, source)) {
      const canonical = string(found.modelId) || trimmed;
      matches.push(resolvedEntry(source, canonical, found));
    }
  }

  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new IpcHandlerError(
      'AMBIGUOUS_MODEL_SELECTION',
      `Model "${trimmed}" matches multiple signed-in sources (${matches.map(item => item.selection).join(', ')}). Pass "<source>:<modelId>" explicitly.`,
    );
  }
  throw new IpcHandlerError(
    'MODEL_SELECTION_UNAVAILABLE',
    `Model "${trimmed}" is not available in any signed-in model source.${formatCandidateHint(allCandidates)}`,
  );
}

/**
 * Resolve a concrete `<source>:<modelId>` model together with an optional
 * thinking effort, mapping variant-encoded providers (Cursor, Antigravity,
 * TRAE, Kiro) to their matching concrete variant when an explicit effort is
 * requested.
 */
export async function resolveExplicitModelSelectionWithThinking(
  requestedModel: string,
  thinkingLevel: string | null | undefined,
  deps: TierCatalogDeps,
  preferredSource?: string,
): Promise<ResolvedExplicitModelSelection> {
  const resolved = await resolveExplicitModelSelection(requestedModel, preferredSource, deps);
  const effort = typeof thinkingLevel === 'string' ? thinkingLevel.trim() : '';
  if (!effort) return resolved;
  if (!['cursor', 'antigravity', 'trae', 'kiro'].includes(resolved.source)) {
    return resolved;
  }
  const sourceRow = await sourceTierCatalog(resolved.source, deps);
  const rows = Array.isArray(sourceRow.options) ? sourceRow.options.map(object) : [];
  const matched = modelOptionForValue(rows, resolved.modelId);
  if (!matched) return resolved;
  const fullValue = `${resolved.source}:${resolved.modelId}`;
  if (resolved.source === 'cursor') {
    const meta = pickCursorModelMetadata(matched);
    const target = cursorVariantForThinking(meta, fullValue, effort);
    if (target?.value && target.value.startsWith('cursor:')) {
      return resolvedEntry('cursor', target.value.slice('cursor:'.length), matched);
    }
  } else if (resolved.source === 'antigravity') {
    const meta = pickAntigravityModelMetadata(matched);
    const target = antigravityVariantForThinking(meta, fullValue, effort);
    if (target?.value && target.value.startsWith('antigravity:')) {
      return resolvedEntry('antigravity', target.value.slice('antigravity:'.length), matched);
    }
  } else if (resolved.source === 'trae') {
    const meta = pickTraeModelMetadata(matched);
    if (traeThinkingLevels(meta).length > 0) {
      const target = traeVariantForThinking(meta, fullValue, effort);
      if (target?.value && target.value.startsWith('trae:')) {
        return resolvedEntry('trae', target.value.slice('trae:'.length), matched);
      }
    }
  } else if (resolved.source === 'kiro') {
    const meta = pickKiroModelMetadata(matched);
    if (kiroThinkingLevels(meta).length > 0) {
      const target = kiroVariantForThinking(meta, fullValue, effort);
      if (target?.value && target.value.startsWith('kiro:')) {
        return resolvedEntry('kiro', target.value.slice('kiro:'.length), matched);
      }
    }
  }
  return resolved;
}

