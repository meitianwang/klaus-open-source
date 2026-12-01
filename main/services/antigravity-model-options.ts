import { antigravityModelOptionForValue, isAntigravityHarnessAlias, type AntigravityModelVariant } from '../../shared/antigravity-model-catalog';
import { object, string, type JsonObject } from './service-types';

interface Member {
  family: string;
  label: string;
  level: string;
  defaultLevel?: string;
  budget?: number;
  nativeLevel?: number;
  toggle?: boolean;
  fromServiceGroup?: boolean;
}

const EFFORT_SUFFIX = /\s*\((extra\s+low|extra\s+high|low|medium|high|xhigh|max)(?:\s+thinking)?\)\s*$/i;
const SUFFIX_LEVELS: Record<string, string> = {
  off: 'off',
  none: 'off',
  minimal: 'low',
  'extra-low': 'low',
  'extra low': 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  'extra-high': 'xhigh',
  'extra high': 'xhigh',
  xhigh: 'xhigh',
  max: 'max',
};
const NATIVE_LEVEL_NAMES: Record<number, string> = { 1: 'low', 2: 'medium', 3: 'high', 4: 'low', 5: 'xhigh', 6: 'max', 100: 'xhigh', 200: 'max' };
const LEGACY_GEMINI_BUDGETS: Record<string, number> = { low: 1000, medium: 4000, high: -1 };

/** Historical wire IDs whose concrete keys do not follow `${family}-${suffix}` or act as local toggles. */
const LEGACY_WIRE_MEMBERS: Record<string, Member> = {
  'gemini-3.5-flash-extra-low': { family: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', level: 'low', budget: 1000 },
  'gemini-3.5-flash-low': { family: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', level: 'medium', budget: 4000 },
  'gemini-3-flash-agent': { family: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', level: 'high', budget: -1 },
  // Concrete historical aliases that share the service's user-facing Flash Lite name.
  'gemini-2.5-flash': { family: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', level: 'low', nativeLevel: 1 },
  'gemini-2.5-flash-lite': { family: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', level: 'low', nativeLevel: 1 },
  'gemini-2.5-flash-thinking': { family: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite', level: 'low', nativeLevel: 1 },
  // Local boolean thinking toggles on historical 4.6 entries.
  'claude-sonnet-4-6': { family: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', level: 'high', budget: 1024, toggle: true },
  'claude-opus-4-6-thinking': { family: 'claude-opus-4-6', label: 'Claude Opus 4.6', level: 'high', budget: 1024, toggle: true },
};

function normalizeGroupLevel(suffix: string, displayName?: string): string | undefined {
  const normalizedSuffix = suffix.trim().toLowerCase().replace(/_/g, '-');
  if (SUFFIX_LEVELS[normalizedSuffix]) return SUFFIX_LEVELS[normalizedSuffix];
  const normalizedDisplay = (displayName ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  return SUFFIX_LEVELS[normalizedDisplay];
}

function isTieredRouteEntry(key: string, entry: JsonObject): boolean {
  return entry.inTieredModels === true || /(?:^|-)tiered(?:-|$)/i.test(key);
}

function strippedBaseLabel(entry: JsonObject, row: JsonObject): string {
  const raw = string(row.label) || string(entry.display_name) || string(entry.displayName);
  return raw ? raw.replace(EFFORT_SUFFIX, '').trim() : '';
}

function serviceGroupedMembers(groupedModels?: JsonObject): {
  byKey: Map<string, Member>;
  ownedFamilies: Set<string>;
  ownedLabels: Set<string>;
} {
  const byKey = new Map<string, Member>();
  const ownedFamilies = new Set<string>();
  const ownedLabels = new Set<string>();
  for (const [rawFamily, rawSpec] of Object.entries(object(groupedModels))) {
    const family = rawFamily.trim().toLowerCase();
    const spec = object(rawSpec);
    if (!family) continue;
    const label = (string(spec.displayName) || string(spec.display_name) || rawFamily.trim()).trim();
    const defaultSuffix = string(spec.defaultThinkingSuffix) || string(spec.default_thinking_suffix);
    const defaultLevel = defaultSuffix ? normalizeGroupLevel(defaultSuffix) : undefined;
    const rawLevels = Array.isArray(spec.supportedThinkingLevels)
      ? spec.supportedThinkingLevels
      : Array.isArray(spec.supported_thinking_levels)
        ? spec.supported_thinking_levels
        : [];
    const chosenByLevel = new Map<string, string>();
    for (const rawLevel of rawLevels) {
      const item = object(rawLevel);
      const suffix = (string(item.thinkingSuffix) || string(item.thinking_suffix)).trim().toLowerCase();
      if (!suffix) continue;
      const display = string(item.thinkingDisplayName) || string(item.thinking_display_name);
      const level = normalizeGroupLevel(suffix, display);
      if (!level) continue;
      const existing = chosenByLevel.get(level);
      if (!existing || suffix === level) chosenByLevel.set(level, suffix);
    }
    if (!chosenByLevel.size) continue;
    ownedFamilies.add(family);
    if (label) ownedLabels.add(label.toLowerCase());
    for (const [level, suffix] of chosenByLevel) {
      byKey.set(`${family}-${suffix}`, {
        family,
        label: label || rawFamily.trim(),
        level,
        ...(defaultLevel ? { defaultLevel } : {}),
        fromServiceGroup: true,
      });
    }
  }
  return { byKey, ownedFamilies, ownedLabels };
}

function entryGroupMember(entry: JsonObject, row: JsonObject): Member | undefined {
  if (isTieredRouteEntry(string(entry.key), entry)) return undefined;
  const group = object(entry.modelGroup);
  const family = string(group.familyId).trim().toLowerCase();
  const suffix = string(group.thinkingSuffix).trim().toLowerCase();
  if (!family || !suffix) return undefined;
  const level = normalizeGroupLevel(suffix, string(group.thinkingDisplayName));
  if (!level) return undefined;
  const defaultSuffix = string(group.defaultThinkingSuffix);
  const defaultLevel = defaultSuffix ? normalizeGroupLevel(defaultSuffix) : undefined;
  const label = (string(group.displayName) || strippedBaseLabel(entry, row) || family).trim();
  return {
    family,
    label,
    level,
    ...(defaultLevel ? { defaultLevel } : {}),
    fromServiceGroup: true,
  };
}

/** Fallback resolution for pre-refresh snapshots or historical entries outside `groupedModels`. */
function fallbackMember(key: string, entry: JsonObject, row: JsonObject): Member | undefined {
  if (LEGACY_WIRE_MEMBERS[key]) return LEGACY_WIRE_MEMBERS[key];
  if (isTieredRouteEntry(key, entry) && entry.inRecommendedSort !== true && row.inRecommendedSort !== true) {
    return undefined;
  }
  const label = string(row.label) || string(entry.display_name) || string(entry.displayName);
  const suffix = label ? EFFORT_SUFFIX.exec(label) : null;
  if (suffix) {
    const base = label.slice(0, suffix.index).trim();
    const level = SUFFIX_LEVELS[suffix[1]!.toLowerCase().replace(/\s+/g, ' ')];
    if (base && level) {
      const keyMatch = /^([a-z0-9][a-z0-9._-]*)-(?:extra-low|extra-high|low|medium|high|xhigh|max)$/i.exec(key);
      const family = keyMatch && !/(?:^|-)tiered$/i.test(keyMatch[1]!)
        ? keyMatch[1]!.toLowerCase()
        : base.toLowerCase().replace(/\s+/g, '-');
      return { family, label: base, level };
    }
  }
  const native = object(entry.providerMetadata).thinkingLevel ?? entry.thinkingLevel;
  if (typeof native === 'number' && NATIVE_LEVEL_NAMES[native]) {
    return { family: key, label: string(row.label) || label, level: NATIVE_LEVEL_NAMES[native]!, nativeLevel: native };
  }
  return undefined;
}

function matches(entry: JsonObject, definition: Member): boolean {
  const details = { ...object(entry.providerMetadata), ...entry };
  if (definition.fromServiceGroup) {
    return details.supportsThinking !== false || definition.level === 'off';
  }
  const label = string(entry.display_name) || string(entry.displayName);
  if (label && label !== definition.label && label.replace(EFFORT_SUFFIX, '').trim() !== definition.label) return false;
  if (details.supportsThinking === false) return false;
  const provider = string(details.modelProvider);
  if (provider && (definition.family.startsWith('claude-') ? provider !== 'MODEL_PROVIDER_ANTHROPIC'
    : definition.family.startsWith('gpt-') ? provider !== 'MODEL_PROVIDER_OPENAI'
    : definition.family.startsWith('gemini-') ? provider !== 'MODEL_PROVIDER_GOOGLE' : false)) return false;
  // A declared native level takes precedence over the legacy budget form.
  if (details.thinkingLevel !== undefined && details.thinkingLevel !== null) {
    if (definition.nativeLevel !== undefined) return details.thinkingLevel === definition.nativeLevel;
    return typeof details.thinkingLevel === 'number' && NATIVE_LEVEL_NAMES[details.thinkingLevel] === definition.level;
  }
  if (definition.budget !== undefined) return details.thinkingBudget === definition.budget;
  if (typeof details.thinkingBudget !== 'number') return false;
  if (definition.family.startsWith('gemini-')) {
    return LEGACY_GEMINI_BUDGETS[definition.level] !== undefined && details.thinkingBudget === LEGACY_GEMINI_BUDGETS[definition.level];
  }
  return details.thinkingBudget > 0 || details.thinkingBudget === -1;
}

/** A validated concrete model supplies its effective native thinking selection. */
export function antigravityModelThinkingLevel(entry: JsonObject, groupedModels?: JsonObject): string | undefined {
  const key = string(entry.key);
  const row = { label: string(entry.display_name) || string(entry.displayName) || key };
  const service = serviceGroupedMembers(groupedModels);
  const definition = service.byKey.get(key.toLowerCase()) ?? entryGroupMember(entry, row) ?? fallbackMember(key, entry, row);
  return definition && matches(entry, definition) ? definition.level : undefined;
}

/** Derive the grouped family ID for a concrete selection when no catalog snapshot is cached yet. */
export function antigravityFamilyIdForSelection(selection: string): string | undefined {
  const key = selection.trim().replace(/^antigravity:/i, '');
  if (!key || isAntigravityHarnessAlias(key) || key === 'gpt-oss-120b-medium' || /(?:^|-)tiered(?:-|$)/i.test(key)) return undefined;
  const legacy = LEGACY_WIRE_MEMBERS[key];
  if (legacy) return legacy.family;
  const suffixed = /^([a-z0-9][a-z0-9._-]*)-(?:extra-low|extra-high|low|medium|high|xhigh|max)$/i.exec(key);
  return suffixed ? suffixed[1]!.toLowerCase() : undefined;
}

/** The conversation catalog groups service-declared families (with suffix fallback) without changing wire IDs. */
export function antigravityModelOptions(entries: JsonObject[], options: JsonObject[], groupedModels?: JsonObject): JsonObject[] {
  const byValue = new Map(options.map(row => [string(row.value), row]));
  const service = serviceGroupedMembers(groupedModels);
  const curatedCatalog = entries.some(entry => entry.inRecommendedSort === true)
    || options.some(row => row.inRecommendedSort === true);
  const curatedSlots = new Set<string>();
  if (curatedCatalog) {
    for (const entry of entries) {
      const key = string(entry.key), row = byValue.get(`antigravity:${key}`);
      if (!row || isAntigravityHarnessAlias(key)) continue;
      if (entry.inRecommendedSort !== true && row.inRecommendedSort !== true) continue;
      const definition = service.byKey.get(key.toLowerCase()) ?? entryGroupMember(entry, row) ?? fallbackMember(key, entry, row);
      if (definition && matches(entry, definition)) curatedSlots.add(`${definition.family}:${definition.level}`);
    }
  }

  const families = new Map<string, { definition: Member; members: AntigravityModelVariant[]; rows: JsonObject[] }>();
  const order: Array<{ family: string } | { row: JsonObject }> = [];
  for (const entry of entries) {
    const key = string(entry.key), row = byValue.get(`antigravity:${key}`);
    if (!row || isAntigravityHarnessAlias(key)) continue;
    if (entry.purpose !== undefined && entry.purpose !== 'chat') continue;
    const serviceMember = service.byKey.get(key.toLowerCase()) ?? entryGroupMember(entry, row);
    const definition = serviceMember ?? fallbackMember(key, entry, row);
    if (!definition || !matches(entry, definition)) { order.push({ row }); continue; }
    // Once a family is declared in `groupedModels`, unlisted keys with similar labels cannot merge into it.
    if (!definition.fromServiceGroup && (service.ownedFamilies.has(definition.family) || service.ownedLabels.has(definition.label.toLowerCase()))) {
      order.push({ row });
      continue;
    }
    // On pre-refresh snapshots without `groupedModels`, uncurated duplicates cannot collide with curated family rungs.
    const isCurated = entry.inRecommendedSort === true || row.inRecommendedSort === true;
    if (!definition.fromServiceGroup && !LEGACY_WIRE_MEMBERS[key] && curatedCatalog && !isCurated
      && curatedSlots.has(`${definition.family}:${definition.level}`)) {
      order.push({ row });
      continue;
    }
    let family = families.get(definition.family);
    if (!family) { family = { definition, members: [], rows: [] }; families.set(definition.family, family); order.push({ family: definition.family }); }
    const variant: AntigravityModelVariant = { value: string(row.value), thinkingLevel: definition.level, available: row.available !== false,
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      ...(typeof row.reason === 'string' ? { reason: row.reason } : {}),
      ...(Array.isArray(row.mediaInputMimeTypes) ? { mediaInputMimeTypes: row.mediaInputMimeTypes.filter((value): value is string => typeof value === 'string') } : {}),
      ...(typeof entry.contextWindow === 'number' ? { contextTokens: entry.contextWindow } : {}) };
    family.members.push(variant); family.rows.push(row);
  }
  return order.map(item => {
    if ('row' in item) return item.row;
    const family = families.get(item.family)!;
    // A lone declared variant is the model itself; keep its service label unless `groupedModels` explicitly grouped it.
    if (family.members.length === 1 && !family.definition.toggle && !family.definition.fromServiceGroup) return family.rows[0]!;
    const offered = family.members.filter(variant => variant.available);
    const candidates = offered.length ? offered : family.members;
    const representative = candidates.find(variant => variant.isDefault)
      ?? (family.definition.defaultLevel ? candidates.find(variant => variant.thinkingLevel === family.definition.defaultLevel) : undefined)
      ?? candidates.find(variant => variant.thinkingLevel === 'medium')
      ?? candidates[0]!;
    const row = family.rows.find(row => row.value === representative.value)!;
    const grouped: JsonObject = { ...row, label: family.definition.label,
      ...(row.description === row.label ? { description: family.definition.label } : {}),
      antigravityFamilyId: item.family, antigravityVariants: family.members as unknown as JsonObject[],
      ...(family.definition.toggle ? { antigravityThinkingToggle: true } : {}),
      ...(family.rows.some(member => member.inRecommendedSort === true) ? { inRecommendedSort: true } : {}) };
    return antigravityModelOptionForValue(grouped, representative.value)!;
  });
}
